import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In } from 'typeorm';
import { randomBytes } from 'crypto';
import { Retrait } from './retrait.model';
import { FedaPayRefusedError, FedaPayService } from './fedapay.service';
import { computeSoldesRetrait, RETRAIT_DELAI_HEURES } from './retrait-balance';
import { Utilisateur } from '../utilisateur/utilisateur.model';
import { NotificationService } from '../notification/notification.service';
import { computeSoldesLivraison } from '../livraison/livraison-balance';

type Beneficiaire = Retrait['beneficiaire'];
/** Espace de verrous transactionnels pour sérialiser les retraits d'une même caisse de service de livraison. */
const DELIVERY_WALLET_LOCK_SPACE = 4207;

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
      delaiHeures: RETRAIT_DELAI_HEURES,
      maximum: RETRAIT_MAX,
      modes: PAYOUT_MODES.filter((item) => item.pays === country).map(({ mode, label }) => ({ mode, label })),
    };
  }

  /** Solde retirable (délai de 24 h après chaque libération) : voir retrait-balance.ts. */
  soldes(merchantId: number, manager: EntityManager = this.dataSource.manager) {
    return computeSoldesRetrait(manager, merchantId);
  }

  list(merchantId: number) {
    return this.dataSource.getRepository(Retrait).find({ where: { commercantId: merchantId, beneficiaire: 'commercant' }, order: { createdAt: 'DESC' }, take: 50 });
  }

  /** Caisse d'un service de livraison (partagée par ses gestionnaires). */
  deliverySoldes(serviceId: number, manager: EntityManager = this.dataSource.manager) {
    return computeSoldesLivraison(manager, serviceId);
  }

  listDelivery(serviceId: number) {
    return this.dataSource.getRepository(Retrait).find({ where: { beneficiaire: 'livraison', serviceLivraisonId: serviceId }, order: { createdAt: 'DESC' }, take: 50 });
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
   * Si FedaPay ne répond pas à l'envoi, il reste « en cours » : rendre le montant permettrait un double versement.
   */
  request(merchantId: number, body: { montant?: unknown; mode?: unknown; telephone?: unknown }) {
    return this.launch(merchantId, body, 'commercant', null);
  }

  /** Retrait de la caisse d'un service de livraison, demandé par un de ses gestionnaires (gardé comme demandeur). */
  requestForDelivery(managerId: number, serviceId: number, body: { montant?: unknown; mode?: unknown; telephone?: unknown }) {
    return this.launch(managerId, body, 'livraison', serviceId);
  }

  private async launch(merchantId: number, body: { montant?: unknown; mode?: unknown; telephone?: unknown }, beneficiaire: Beneficiaire, serviceId: number | null) {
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
      if (!merchant) throw new NotFoundException('Compte introuvable.');
      if (serviceId !== null) await manager.query('SELECT pg_advisory_xact_lock($1, $2)', [DELIVERY_WALLET_LOCK_SPACE, serviceId]);
      const pending = await manager.count(Retrait, { where: serviceId !== null
        ? { beneficiaire, serviceLivraisonId: serviceId, statut: In(['en_cours']) }
        : { commercantId: merchantId, beneficiaire, statut: In(['en_cours']) } });
      if (pending > 0) throw new ConflictException('Un retrait est déjà en cours. Attendez sa confirmation avant d’en demander un autre.');
      const { disponible, enAttenteDelai } = serviceId !== null ? await this.deliverySoldes(serviceId, manager) : await this.soldes(merchantId, manager);
      if (montant > disponible) {
        const delay = enAttenteDelai > 0 ? ` ${enAttenteDelai.toLocaleString('fr-FR')} FCFA libérés récemment deviendront retirables ${RETRAIT_DELAI_HEURES} h après leur libération.` : '';
        throw new BadRequestException(`Solde insuffisant : vous pouvez retirer au maximum ${disponible.toLocaleString('fr-FR')} FCFA pour le moment.${delay}`);
      }
      const retrait = await manager.save(Retrait, manager.create(Retrait, {
        commercantId: merchantId,
        reference: `RET-${Date.now()}-${randomBytes(3).toString('hex').toUpperCase()}`,
        montant, mode, telephone, pays: this.country, beneficiaire, serviceLivraisonId: serviceId,
        statut: 'en_cours', fedapayPayoutId: null, fedapayStatut: null, erreur: null,
      }));
      return { retrait, merchant };
    });

    const repo = this.dataSource.getRepository(Retrait);
    let payoutId: string;
    try {
      const payout = await this.fedapay.createPayout({
        amount: montant, mode, phone: telephone, country: this.country, reference: retrait.reference,
        customer: { firstname: merchant.prenom || 'Commerçant', lastname: merchant.nom || 'Orion', email: merchant.email },
      });
      payoutId = payout.id;
      // Gardé avant l'envoi : même si la suite échoue, le retrait reste rattaché à son payout.
      await repo.update({ id: retrait.id }, { fedapayPayoutId: payoutId, fedapayStatut: payout.status });
      retrait.fedapayPayoutId = payoutId;
      retrait.fedapayStatut = payout.status;
    } catch (error) {
      // Le payout n'a pas été déclenché : aucun argent n'est parti.
      return this.failLaunch(retrait, error);
    }

    let status: string;
    try {
      status = await this.fedapay.startPayout(payoutId);
    } catch (error) {
      if (error instanceof FedaPayRefusedError) return this.failLaunch(retrait, error);
      // Réponse perdue : l'argent est peut-être parti. Le montant reste réservé jusqu'au statut réel (webhook ou « actualiser »).
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Envoi du payout ${payoutId} incertain pour ${retrait.reference} : ${message}`);
      await this.notifications.notifyAdmins(`admin-retrait-${retrait.id}-uncertain`, 'admin_withdrawal_failed', 'Retrait à vérifier chez FedaPay',
        `Le retrait ${retrait.reference} (${montant.toLocaleString('fr-FR')} FCFA) est sans réponse de FedaPay. Vérifiez le payout ${payoutId} : s’il est encore « en attente », lancez-le depuis FedaPay.`, retrait.id);
      return retrait;
    }

    const statut = FedaPayService.payoutStatusToRetrait(status);
    const erreur = statut === 'echoue' ? `Payout FedaPay ${status}` : null;
    // Un webhook a pu terminer le retrait entre-temps : on n'écrase jamais un statut final.
    const claim = await repo.update({ id: retrait.id, statut: 'en_cours' }, { statut, fedapayStatut: status, erreur });
    if (!claim.affected) return (await repo.findOne({ where: { id: retrait.id } })) ?? retrait;
    Object.assign(retrait, { statut, fedapayStatut: status, erreur });
    if (statut !== 'en_cours') await this.notifications.notifyWithdrawal(merchantId, retrait.id, montant, statut === 'envoye', erreur);
    return retrait;
  }

  /** Lancement refusé avec certitude : le retrait passe en « échoué » et le montant redevient disponible. */
  private async failLaunch(retrait: Retrait, error: unknown): Promise<never> {
    const message = error instanceof HttpException ? error.message : 'FedaPay est momentanément indisponible.';
    this.logger.error(`Payout refusé pour ${retrait.reference} : ${message}`);
    await this.dataSource.getRepository(Retrait).update({ id: retrait.id, statut: 'en_cours' }, { statut: 'echoue', erreur: message });
    await this.notifications.notifyAdmins(`admin-retrait-${retrait.id}-failed`, 'admin_withdrawal_failed', 'Un retrait a échoué',
      `Le retrait ${retrait.reference} (${retrait.montant.toLocaleString('fr-FR')} FCFA) n’a pas pu être lancé : ${message}`, retrait.id);
    throw new BadRequestException(`Le retrait n’a pas pu être lancé : ${message} Le montant reste disponible dans votre portefeuille.`);
  }

  /** Relit le statut chez FedaPay (secours si le webhook n'est pas encore arrivé). */
  async refresh(merchantId: number, id: number, serviceId: number | null = null) {
    const retrait = await this.dataSource.getRepository(Retrait).findOne({ where: serviceId !== null
      ? { id, beneficiaire: 'livraison', serviceLivraisonId: serviceId }
      : { id, commercantId: merchantId, beneficiaire: 'commercant' } });
    if (!retrait) throw new NotFoundException('Retrait introuvable.');
    if (retrait.statut !== 'en_cours' || !retrait.fedapayPayoutId) return retrait;
    return (await this.fedapay.syncPayout(retrait.fedapayPayoutId)) ?? retrait;
  }
}
