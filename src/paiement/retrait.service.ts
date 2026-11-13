import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In } from 'typeorm';
import { randomBytes } from 'crypto';
import { Retrait } from './retrait.model';
import { FedaPayService } from './fedapay.service';
import { VenteRemise } from '../vente/vente-remise.model';
import { Utilisateur } from '../utilisateur/utilisateur.model';
import { NotificationService } from '../notification/notification.service';

/** Opérateurs Mobile Money acceptés par les payouts FedaPay, par pays. */
export const PAYOUT_MODES = [
  { mode: 'togocel', label: 'T-Money (Togocel)', pays: 'tg' },
  { mode: 'moov_tg', label: 'Flooz (Moov Africa Togo)', pays: 'tg' },
  { mode: 'mtn_open', label: 'MTN Mobile Money Bénin', pays: 'bj' },
  { mode: 'moov', label: 'Moov Money Bénin', pays: 'bj' },
] as const;

/** Longueur du numéro local (sans indicatif) par pays. */
const LOCAL_PHONE_LENGTH: Record<string, number> = { tg: 8, bj: 10 };
const DIAL_CODE: Record<string, string> = { tg: '228', bj: '229' };

export const RETRAIT_MIN = 500;
export const RETRAIT_MAX = 1_000_000;

@Injectable()
export class RetraitService {
  private readonly logger = new Logger(RetraitService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly fedapay: FedaPayService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationService,
  ) {}

  private get country() {
    return (this.config.get<string>('FEDAPAY_COUNTRY') ?? 'TG').trim().toLowerCase();
  }

  modes() {
    const country = this.country;
    return {
      pays: country,
      indicatif: `+${DIAL_CODE[country] ?? ''}`,
      longueurNumero: LOCAL_PHONE_LENGTH[country] ?? null,
      minimum: RETRAIT_MIN,
      maximum: RETRAIT_MAX,
      modes: PAYOUT_MODES.filter((item) => item.pays === country).map(({ mode, label }) => ({ mode, label })),
    };
  }

  /** Solde retirable = remises libérées − retraits en cours ou envoyés (un retrait échoué rend le montant). */
  async soldes(merchantId: number, manager: EntityManager = this.dataSource.manager) {
    const libere = Number((await manager.createQueryBuilder(VenteRemise, 'remise')
      .select('COALESCE(SUM(remise.montant), 0)', 'total')
      .where('remise.commercantId = :merchantId AND remise.statut = :statut', { merchantId, statut: 'liberee' })
      .getRawOne<{ total: string }>())?.total ?? 0);
    const rows = await manager.createQueryBuilder(Retrait, 'retrait')
      .select('retrait.statut', 'statut').addSelect('COALESCE(SUM(retrait.montant), 0)', 'total')
      .where('retrait.commercantId = :merchantId AND retrait.statut IN (:...statuts)', { merchantId, statuts: ['en_cours', 'envoye'] })
      .groupBy('retrait.statut')
      .getRawMany<{ statut: string; total: string }>();
    const enCours = Number(rows.find((row) => row.statut === 'en_cours')?.total ?? 0);
    const retire = Number(rows.find((row) => row.statut === 'envoye')?.total ?? 0);
    return { libere, enCours, retire, disponible: Math.max(0, libere - enCours - retire) };
  }

  list(merchantId: number) {
    return this.dataSource.getRepository(Retrait).find({ where: { commercantId: merchantId }, order: { createdAt: 'DESC' }, take: 50 });
  }

  private normalizePhone(raw: unknown) {
    const country = this.country;
    let digits = typeof raw === 'string' ? raw.replace(/\D/g, '') : '';
    const dial = DIAL_CODE[country];
    if (dial && digits.startsWith(dial) && digits.length > (LOCAL_PHONE_LENGTH[country] ?? 0)) digits = digits.slice(dial.length);
    const expected = LOCAL_PHONE_LENGTH[country];
    if (!digits || (expected && digits.length !== expected)) {
      throw new BadRequestException(`Saisissez un numéro Mobile Money valide${expected ? ` (${expected} chiffres, sans l’indicatif)` : ''}.`);
    }
    return digits;
  }

  /**
   * Demande de retrait : le montant est réservé dans une transaction verrouillée sur le commerçant
   * (deux demandes simultanées ne peuvent pas dépenser le même solde), puis le payout FedaPay est lancé.
   * Si FedaPay refuse, le retrait passe en « échoué » et le montant redevient disponible.
   */
  async request(merchantId: number, body: { montant?: unknown; mode?: unknown; telephone?: unknown }) {
    const montant = Number(body?.montant);
    if (!Number.isSafeInteger(montant) || montant < RETRAIT_MIN) throw new BadRequestException(`Le montant minimum de retrait est de ${RETRAIT_MIN.toLocaleString('fr-FR')} FCFA.`);
    if (montant > RETRAIT_MAX) throw new BadRequestException(`Le montant maximum par retrait est de ${RETRAIT_MAX.toLocaleString('fr-FR')} FCFA.`);
    const mode = typeof body?.mode === 'string' ? body.mode : '';
    if (!this.modes().modes.some((item) => item.mode === mode)) throw new BadRequestException('Choisissez votre opérateur Mobile Money.');
    const telephone = this.normalizePhone(body?.telephone);

    const { retrait, merchant } = await this.dataSource.transaction(async (manager) => {
      // Verrou sur la ligne du commerçant : sérialise ses demandes de retrait.
      const merchant = await manager.createQueryBuilder(Utilisateur, 'user').setLock('pessimistic_write')
        .where('user.id = :merchantId', { merchantId }).getOne();
      if (!merchant) throw new NotFoundException('Compte commerçant introuvable.');
      const pending = await manager.count(Retrait, { where: { commercantId: merchantId, statut: In(['en_cours']) } });
      if (pending > 0) throw new ConflictException('Un retrait est déjà en cours. Attendez sa confirmation avant d’en demander un autre.');
      const { disponible } = await this.soldes(merchantId, manager);
      if (montant > disponible) throw new BadRequestException(`Solde insuffisant : vous pouvez retirer au maximum ${disponible.toLocaleString('fr-FR')} FCFA.`);
      const retrait = await manager.save(Retrait, manager.create(Retrait, {
        commercantId: merchantId,
        reference: `RET-${Date.now()}-${randomBytes(3).toString('hex').toUpperCase()}`,
        montant, mode, telephone, pays: this.country,
        statut: 'en_cours', fedapayPayoutId: null, fedapayStatut: null, erreur: null,
      }));
      return { retrait, merchant };
    });

    try {
      const payout = await this.fedapay.createAndStartPayout({
        amount: montant, mode, phone: telephone, country: this.country, reference: retrait.reference,
        customer: { firstname: merchant.prenom || 'Commerçant', lastname: merchant.nom || 'Orion', email: merchant.email },
      });
      retrait.fedapayPayoutId = payout.id;
      retrait.fedapayStatut = payout.status;
      retrait.statut = FedaPayService.payoutStatusToRetrait(payout.status);
      if (retrait.statut === 'echoue') retrait.erreur = `Payout FedaPay ${payout.status}`;
      await this.dataSource.getRepository(Retrait).save(retrait);
      if (retrait.statut !== 'en_cours') {
        await this.notifications.notifyWithdrawal(merchantId, retrait.id, montant, retrait.statut === 'envoye', retrait.erreur);
      }
      return retrait;
    } catch (error) {
      const message = error instanceof HttpException ? error.message : 'FedaPay est momentanément indisponible.';
      this.logger.error(`Payout refusé pour ${retrait.reference} : ${message}`);
      retrait.statut = 'echoue';
      retrait.erreur = message;
      await this.dataSource.getRepository(Retrait).save(retrait);
      throw new BadRequestException(`Le retrait n’a pas pu être lancé : ${message} Le montant reste disponible dans votre portefeuille.`);
    }
  }

  /** Relit le statut chez FedaPay (secours si le webhook n'est pas encore arrivé). */
  async refresh(merchantId: number, id: number) {
    const retrait = await this.dataSource.getRepository(Retrait).findOne({ where: { id, commercantId: merchantId } });
    if (!retrait) throw new NotFoundException('Retrait introuvable.');
    if (retrait.statut !== 'en_cours' || !retrait.fedapayPayoutId) return retrait;
    return (await this.fedapay.syncPayout(retrait.fedapayPayoutId)) ?? retrait;
  }
}
