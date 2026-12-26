import {
  BadGatewayException,
  BadRequestException,
  Logger,
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { Webhook } from 'fedapay';
import { randomUUID } from 'crypto';
import { DataSource, EntityManager, In, LessThan, Not } from 'typeorm';
import { getProductSellingPrice, Produit } from '../produit/produit.model';
import { ProduitService } from '../produit/produit.service';
import { Transaction, TransactionStatus } from '../transaction/transaction.model';
import { TransactionService } from '../transaction/transaction.service';
import { VenteService } from '../vente/vente.service';
import { LiveSessionService } from '../live/live-session.service';
import { Vente } from '../vente/vente.model';
import { VenteRemise } from '../vente/vente-remise.model';
import { UtilisateurService } from '../utilisateur/utilisateur.service';
import { MissionService } from '../mission/mission.service';
import { Mission, StatutMission } from '../mission/mission.model';
import { TransactionPurpose } from '../transaction/transaction.model';
import { NotificationService } from '../notification/notification.service';
import { PlateformeFinanceService } from '../plateforme/plateforme-finance.service';
import { Retrait, type RetraitStatut } from './retrait.model';
import { LivraisonService, type DeliveryQuote } from '../livraison/livraison.service';
import { dateSouhaitee } from '../livraison/date-souhaitee';
import { mapsLink, pointFromMapsLink, readPoint } from '../livraison/tarif-livraison';

export interface FedaPayCheckoutDto {
  produitIds: number[];
  quantites: number[];
  liveSessionId?: number;
  platform?: 'web' | 'mobile';
  /** Google Maps link chosen at checkout, same format as a store location. Falls back to the profile address. */
  adresseLivraison?: string;
  /** retrait (par défaut) : le client récupère en boutique ; livraison : un service de livraison Orion apporte la commande. */
  modeLivraison?: 'retrait' | 'livraison';
  /** Point de livraison posé sur la carte (obligatoire pour la livraison, sauf lien Maps contenant des coordonnées). */
  latitude?: number;
  longitude?: number;
  /** Livraison : dans combien de jours au plus tard (0 = aujourd'hui, 5 au maximum). Obligatoire. */
  delaiJours?: number;
}

const MAPS_HOSTS = new Set(['maps.app.goo.gl', 'goo.gl', 'www.google.com', 'google.com', 'maps.google.com']);

export function parseDeliveryLocation(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.trim().length > 500) throw new BadRequestException('L’adresse de livraison est invalide');
  try {
    const url = new URL(value.trim());
    const host = url.hostname.toLowerCase();
    const isMaps = url.protocol === 'https:' && MAPS_HOSTS.has(host) && (host.endsWith('goo.gl') || host === 'maps.google.com' || url.pathname.startsWith('/maps'));
    if (isMaps) return url.toString();
  } catch { /* handled below */ }
  throw new BadRequestException('L’adresse de livraison doit être un lien Google Maps ou votre position actuelle');
}

type FedaPayResource = Record<string, unknown>;

/** Codes par lesquels FedaPay rejette clairement une requête sans l'exécuter. */
const REFUSED_STATUSES = new Set([400, 401, 403, 404, 422]);

/** FedaPay a répondu et a refusé la requête : rien n'a été exécuté (contrairement à une coupure ou une erreur 5xx). */
export class FedaPayRefusedError extends BadGatewayException {}

/** Au-delà, les articles d'une commande non payée redeviennent disponibles pour les autres clients. */
const UNPAID_HOLD_MS = 30 * 60_000;
const UNPAID_SWEEP_MS = 5 * 60_000;

@Injectable()
export class FedaPayService implements OnApplicationBootstrap, OnModuleDestroy {
  private sweepTimer?: NodeJS.Timeout;
  private sweeping = false;
  private readonly logger = new Logger(FedaPayService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly venteService: VenteService,
    private readonly produitService: ProduitService,
    private readonly transactionService: TransactionService,
    private readonly liveSessionService: LiveSessionService,
    private readonly utilisateurService: UtilisateurService,
    private readonly missionService: MissionService,
    private readonly notificationService: NotificationService,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly plateformeFinance: PlateformeFinanceService,
    private readonly livraisonService: LivraisonService,
  ) {}

  onApplicationBootstrap() {
    this.sweepTimer = setInterval(() => void this.releaseAbandonedStock(), UNPAID_SWEEP_MS);
    this.sweepTimer.unref();
    void this.releaseAbandonedStock();
  }

  onModuleDestroy() { clearInterval(this.sweepTimer); }

  /**
   * Rend au catalogue les articles des paiements laissés sans suite. FedaPay est interrogé d'abord : un paiement
   * réussi dont l'avis s'est perdu est confirmé. Le paiement reste « en attente » car son lien peut encore servir.
   */
  async releaseAbandonedStock(): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    let released = 0;
    try {
      const abandoned = await this.dataSource.getRepository(Transaction).find({
        where: { status: TransactionStatus.PENDING, stockReserved: true, createdAt: LessThan(new Date(Date.now() - UNPAID_HOLD_MS)) },
        relations: ['vente', 'vente.produits'], order: { id: 'ASC' }, take: 200,
      });
      for (const transaction of abandoned) {
        try {
          if (transaction.providerTransactionId) {
            try {
              if ((await this.confirmPayment(transaction)).status !== TransactionStatus.PENDING) continue;
            } catch (error) {
              // FedaPay injoignable : on ne sait pas si c'est payé, nouvel essai au prochain passage.
              if (!(error instanceof FedaPayRefusedError)) throw error;
            }
          }
          if (await this.releaseReservation(transaction)) released += 1;
        } catch (error) {
          this.logger.warn(`Stock du paiement ${transaction.id} non libéré : ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (released) this.logger.log(`Stock rendu pour ${released} paiement(s) abandonné(s).`);
    } catch (error) {
      this.logger.error(`Contrôle des paiements abandonnés impossible : ${error instanceof Error ? error.message : String(error)}`);
    } finally { this.sweeping = false; }
    return released;
  }

  private releaseReservation(transaction: Transaction) {
    return this.dataSource.transaction(async (manager) => {
      // Même verrou que le changement de statut par l'administration.
      await manager.createQueryBuilder(Vente, 'sale').setLock('pessimistic_write').where('sale.id = :id', { id: transaction.venteId }).getOne();
      const claim = await manager.update(Transaction, { id: transaction.id, status: TransactionStatus.PENDING, stockReserved: true }, { stockReserved: false });
      if (!claim.affected) return false;
      await this.restoreSaleStock(manager, transaction);
      return true;
    });
  }

  /** Clôt un paiement en attente ; « held » dit si ses articles étaient encore réservés à cet instant précis. */
  private async claimPending(manager: EntityManager, id: number, status: TransactionStatus) {
    const held = await manager.update(Transaction, { id, status: TransactionStatus.PENDING, stockReserved: true }, { status, stockReserved: false });
    if (held.affected) return { claimed: true, held: true };
    const claim = await manager.update(Transaction, { id, status: TransactionStatus.PENDING }, { status, stockReserved: false });
    return { claimed: Boolean(claim.affected), held: false };
  }

  private get apiKey() {
    const key = this.config.get<string>('FEDAPAY_SECRET_KEY');
    if (!key) {
      throw new ServiceUnavailableException('FedaPay n’est pas configuré : FEDAPAY_SECRET_KEY manque dans .env');
    }
    return key;
  }

  private get apiBaseUrl() {
    const environment = this.config.get<string>('FEDAPAY_ENVIRONMENT') ?? 'live';
    if (environment !== 'sandbox' && environment !== 'live') {
      throw new ServiceUnavailableException('FEDAPAY_ENVIRONMENT doit valoir sandbox ou live');
    }
    return environment === 'live' ? 'https://api.fedapay.com/v1' : 'https://sandbox-api.fedapay.com/v1';
  }

  private unwrap(payload: FedaPayResource, resourceName: string): FedaPayResource {
    const wrapped = payload[`v1/${resourceName}`] ?? payload.data ?? payload;
    if (Array.isArray(wrapped)) {
      const [resource] = wrapped;
      if (resource && typeof resource === 'object') return resource as FedaPayResource;
    }
    if (wrapped && typeof wrapped === 'object') return wrapped as FedaPayResource;
    throw new BadGatewayException('Réponse FedaPay illisible');
  }

  private async request(path: string, init: RequestInit = {}): Promise<FedaPayResource> {
    let response: Response;
    try {
      response = await fetch(`${this.apiBaseUrl}${path}`, {
        ...init,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          ...init.headers,
        },
      });
    } catch {
      throw new BadGatewayException('FedaPay est momentanément inaccessible');
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new BadGatewayException('FedaPay a retourné une réponse invalide');
    }
    if (!response.ok) {
      const detail = payload && typeof payload === 'object'
        ? (payload as { message?: string; error?: string }).message ??
          (payload as { error?: string }).error
        : undefined;
      const message = detail || `FedaPay a refusé la requête (${response.status})`;
      throw REFUSED_STATUSES.has(response.status) ? new FedaPayRefusedError(message) : new BadGatewayException(message);
    }
    if (!payload || typeof payload !== 'object') {
      throw new BadGatewayException('FedaPay a retourné une réponse invalide');
    }
    return payload as FedaPayResource;
  }

  async initPayment(input: FedaPayCheckoutDto, utilisateurId: number) {
    if (
      !input ||
      !Array.isArray(input.produitIds) ||
      input.produitIds.length === 0 ||
      input.produitIds.length !== input.quantites?.length ||
      input.produitIds.some((id) => !Number.isSafeInteger(Number(id)) || Number(id) <= 0) ||
      input.quantites.some((quantity) => !Number.isSafeInteger(Number(quantity)) || Number(quantity) <= 0)
    ) {
      throw new BadRequestException('Les produits et quantités de la commande sont invalides');
    }
    if (new Set(input.produitIds.map(Number)).size !== input.produitIds.length) {
      throw new BadRequestException('Un même produit ne peut apparaître qu’une fois dans la commande');
    }
    if (input.platform !== undefined && input.platform !== 'web' && input.platform !== 'mobile') {
      throw new BadRequestException('Le canal de paiement indiqué est invalide');
    }
    if (input.modeLivraison !== undefined && input.modeLivraison !== 'retrait' && input.modeLivraison !== 'livraison') {
      throw new BadRequestException('Le mode de réception doit être « retrait » ou « livraison »');
    }
    const mode = input.modeLivraison ?? 'retrait';
    const mapPoint = readPoint(input.latitude, input.longitude);
    const deliveryLocation = mapPoint && !input.adresseLivraison ? mapsLink(mapPoint) : parseDeliveryLocation(input.adresseLivraison);
    // Livraison : il faut un point précis (carte, ou lien Maps qui contient des coordonnées).
    const deliveryPoint = mode === 'livraison' ? mapPoint ?? pointFromMapsLink(deliveryLocation) : null;
    if (mode === 'livraison' && !deliveryPoint) throw new BadRequestException('Placez votre point de livraison sur la carte avant de payer.');
    const livraisonSouhaitee = mode === 'livraison' ? dateSouhaitee(input.delaiJours) : null;
    const customer = await this.utilisateurService.findOne(utilisateurId);
    if (!customer.prenom?.trim() || !customer.nom?.trim() || !customer.email?.trim()) {
      throw new BadRequestException('Complète ton prénom, ton nom et ton e-mail dans ton profil avant de commander');
    }
    // Retrait en boutique : aucune adresse à fournir, c'est le client qui se déplace.
    const adresseLivraison = deliveryLocation ?? null;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email.trim())) {
      throw new BadRequestException('L’adresse e-mail enregistrée dans le profil est invalide');
    }
    const appBaseUrl = this.config.get<string>('APP_BASE_URL');
    if (!appBaseUrl) {
      throw new ServiceUnavailableException('APP_BASE_URL doit être configuré pour les paiements FedaPay');
    }
    if (!this.config.get<string>('FEDAPAY_SECRET_KEY')) {
      throw new ServiceUnavailableException('FedaPay n’est pas configuré : FEDAPAY_SECRET_KEY manque dans .env');
    }
    const environment = this.config.get<string>('FEDAPAY_ENVIRONMENT') ?? 'live';
    if (environment !== 'sandbox' && environment !== 'live') {
      throw new ServiceUnavailableException('FEDAPAY_ENVIRONMENT doit valoir sandbox ou live');
    }
    try {
      const callbackOrigin = new URL(appBaseUrl);
      if (callbackOrigin.protocol !== 'http:' && callbackOrigin.protocol !== 'https:') throw new Error('Invalid callback protocol');
    } catch {
      throw new ServiceUnavailableException('APP_BASE_URL doit être une URL HTTP ou HTTPS valide');
    }

    const products = await Promise.all(input.produitIds.map((id) => this.produitService.findPublishedOne(Number(id))));
    const own = products.find((product) => Number(product.proprietaireId) === Number(utilisateurId));
    if (own) throw new BadRequestException(`« ${own.nom} » est votre propre produit : vous ne pouvez pas l’acheter. Retirez-le du panier pour continuer.`);
    if (products.some((product, index) => input.quantites[index] > product.stock)) {
      throw new BadRequestException('Le stock est insuffisant pour un ou plusieurs produits');
    }
    let liveSessionId: number | null = null;
    if (input.liveSessionId !== undefined) {
      if (!Number.isInteger(Number(input.liveSessionId)) || Number(input.liveSessionId) <= 0) {
        throw new BadRequestException('La session Live indiquée est invalide');
      }
      const session = await this.liveSessionService.findAttributableSession(
        Number(input.liveSessionId),
        products.map((product) => product.id),
      );
      if (session) liveSessionId = session.id;
    }

    // Prix de livraison recalculé ici : le devis affiché au client n'est jamais pris tel quel.
    const quote: DeliveryQuote | null = deliveryPoint
      ? await this.livraisonService.quote(products.map((product) => product.id), deliveryPoint)
      : null;
    const total = products.reduce(
      (sum, product, index) => sum + getProductSellingPrice(product) * Number(input.quantites[index]),
      0,
    ) + (quote?.total ?? 0);
    if (!Number.isSafeInteger(total) || total <= 0) {
      throw new BadRequestException('Le total de la commande doit être un montant XOF entier et positif');
    }
    const sale = await this.venteService.create({
      utilisateurId: customer.id,
      clientPrenom: customer.prenom.trim(),
      clientNom: customer.nom.trim(),
      clientEmail: customer.email.trim().toLowerCase(),
      clientTelephone: customer.contact?.trim() || null,
      adresseLivraison,
      modeLivraison: mode,
      livraisonLatitude: deliveryPoint?.latitude ?? null,
      livraisonLongitude: deliveryPoint?.longitude ?? null,
      livraisonSouhaitee,
      distanceKm: quote?.distanceKm ?? null,
      fraisLivraison: quote?.total ?? 0,
      fraisOrion: quote?.fraisOrion ?? 0,
      produits: products,
      quantites: input.quantites.map(Number),
      prix_unitaires: products.map(getProductSellingPrice),
      date_achat: new Date(),
      prix_total: total,
      statut: 'en_attente',
      liveSessionId,
    });

    const reference = `ORION-${randomUUID().replace(/-/g, '')}`;
    let localTransaction: Transaction;
    try {
      localTransaction = await this.transactionService.create({
        reference,
        amount: total,
        venteId: sale.id,
        methode: 'FedaPay',
        description: `Paiement commande #${sale.id}`,
        stockReserved: false,
      });
    } catch (error) {
      await this.dataSource.getRepository(Vente).update(sale.id, { statut: 'echouee' });
      throw error;
    }
    try {
      await this.dataSource.transaction(async (manager) => {
        await this.reserveSaleStockInManager(manager, products, input.quantites.map(Number));
        await manager.update(Transaction, localTransaction.id, { stockReserved: true });
      });
      localTransaction.stockReserved = true;
    } catch (error) {
      await this.dataSource.transaction(async (manager) => {
        await manager.update(Transaction, localTransaction.id, { status: TransactionStatus.FAILED });
        await manager.update(Vente, sale.id, { statut: 'echouee' });
      });
      throw error;
    }

    let providerTransaction: FedaPayResource;
    try {
      const rawTransaction = await this.request('/transactions', {
        method: 'POST',
        body: JSON.stringify({
          description: `Commande Orion #${sale.id}`,
          amount: total,
          currency: { iso: 'XOF' },
          callback_url: `${appBaseUrl.replace(/\/$/, '')}/checkout?fedapay_reference=${encodeURIComponent(reference)}${input.platform === 'mobile' ? '&orion_mobile=1' : ''}`,
          custom_metadata: { orion_reference: reference, orion_sale_id: sale.id },
          customer: {
            firstname: customer.prenom.trim(),
            lastname: customer.nom.trim(),
            email: customer.email.trim().toLowerCase(),
            ...(customer.contact
              ? {
                  phone_number: {
                    number: customer.contact.replace(/\D/g, ''),
                    country: this.config.get<string>('FEDAPAY_COUNTRY') ?? 'TG',
                  },
                }
              : {}),
          },
        }),
      });
      providerTransaction = this.unwrap(rawTransaction, 'transaction');
    } catch (error) {
      await this.failAndReleaseStock(localTransaction.id, sale.id);
      throw error;
    }

    const providerId = providerTransaction.id;
    if (providerId === undefined || providerId === null) {
      await this.failAndReleaseStock(localTransaction.id, sale.id);
      throw new BadGatewayException('FedaPay n’a pas retourné l’identifiant du paiement');
    }
    try {
      await this.transactionService.attachProviderTransactionId(localTransaction.id, String(providerId));
      const rawToken = await this.request(`/transactions/${encodeURIComponent(String(providerId))}/token`, {
        method: 'POST',
      });
      const token = this.unwrap(rawToken, 'token');
      const paymentUrl = token.url;
      if (typeof paymentUrl !== 'string' || !/^https:\/\//i.test(paymentUrl)) {
        throw new BadGatewayException('FedaPay n’a pas retourné de lien de paiement valide');
      }
      return { payment_url: paymentUrl, reference, venteId: sale.id };
    } catch (error) {
      await this.failAndReleaseStock(localTransaction.id, sale.id);
      throw error;
    }
  }

  async initMissionPublicationPayment(missionId: number, merchantId: number, platform?: 'web' | 'mobile') {
    if (!Number.isSafeInteger(missionId) || missionId <= 0) throw new BadRequestException('Mission invalide');
    if (platform !== undefined && platform !== 'web' && platform !== 'mobile') throw new BadRequestException('Canal de paiement invalide');
    const mission = await this.missionService.getMissionForPublication(missionId, merchantId);
    const pending = await this.dataSource.getRepository(Transaction).findOne({
      where: { missionId, purpose: TransactionPurpose.MISSION_PUBLICATION, status: TransactionStatus.PENDING },
      relations: ['mission'],
    });
    if (pending?.providerTransactionId) {
      const rawToken = await this.request(`/transactions/${encodeURIComponent(pending.providerTransactionId)}/token`, { method: 'POST' });
      const token = this.unwrap(rawToken, 'token');
      if (typeof token.url === 'string' && /^https:\/\//i.test(token.url)) return { payment_url: token.url, reference: pending.reference, missionId };
    }

    const merchant = await this.utilisateurService.findOne(merchantId);
    if (!merchant.prenom?.trim() || !merchant.nom?.trim() || !merchant.email?.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(merchant.email.trim())) {
      throw new BadRequestException('Complète ton prénom, ton nom et ton e-mail dans ton profil avant de payer la publication');
    }
    const appBaseUrl = this.config.get<string>('APP_BASE_URL');
    if (!appBaseUrl) throw new ServiceUnavailableException('APP_BASE_URL doit être configuré pour les paiements FedaPay');
    try {
      const callbackOrigin = new URL(appBaseUrl);
      if (callbackOrigin.protocol !== 'http:' && callbackOrigin.protocol !== 'https:') throw new Error('Invalid callback protocol');
    } catch {
      throw new ServiceUnavailableException('APP_BASE_URL doit être une URL HTTP ou HTTPS valide');
    }
    const reference = `ORION-MISSION-${randomUUID().replace(/-/g, '')}`;
    const transaction = await this.transactionService.create({
      reference, amount: 500, missionId, purpose: TransactionPurpose.MISSION_PUBLICATION,
      methode: 'FedaPay', description: `Frais de publication mission #${mission.id}`, stockReserved: false,
    });
    try {
      const rawPayment = await this.request('/transactions', {
        method: 'POST',
        body: JSON.stringify({
          description: `Publication de mission Orion #${mission.id}`,
          amount: 500,
          currency: { iso: 'XOF' },
          callback_url: `${appBaseUrl.replace(/\/$/, '')}/checkout?purpose=mission&fedapay_reference=${encodeURIComponent(reference)}${platform === 'mobile' ? '&orion_mobile=1' : ''}`,
          custom_metadata: { orion_reference: reference, orion_mission_id: mission.id, purpose: 'mission_publication' },
          customer: {
            firstname: merchant.prenom.trim(), lastname: merchant.nom.trim(), email: merchant.email.trim().toLowerCase(),
            ...(merchant.contact ? { phone_number: { number: merchant.contact.replace(/\D/g, ''), country: this.config.get<string>('FEDAPAY_COUNTRY') ?? 'TG' } } : {}),
          },
        }),
      });
      const providerPayment = this.unwrap(rawPayment, 'transaction');
      if (providerPayment.id === undefined || providerPayment.id === null) throw new BadGatewayException('FedaPay n’a pas retourné l’identifiant du paiement');
      await this.transactionService.attachProviderTransactionId(transaction.id, String(providerPayment.id));
      const rawToken = await this.request(`/transactions/${encodeURIComponent(String(providerPayment.id))}/token`, { method: 'POST' });
      const token = this.unwrap(rawToken, 'token');
      if (typeof token.url !== 'string' || !/^https:\/\//i.test(token.url)) throw new BadGatewayException('FedaPay n’a pas retourné de lien de paiement valide');
      return { payment_url: token.url, reference, missionId };
    } catch (error) {
      await this.dataSource.getRepository(Transaction).update(transaction.id, { status: TransactionStatus.FAILED });
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Payouts (retraits commerçants vers Mobile Money)
  // ---------------------------------------------------------------------------

  /** Statut FedaPay d'un payout -> statut Orion d'un retrait. */
  static payoutStatusToRetrait(status: string): RetraitStatut {
    const value = status.toLowerCase();
    if (value === 'sent') return 'envoye';
    if (['failed', 'canceled', 'cancelled', 'declined', 'rejected'].includes(value)) return 'echoue';
    return 'en_cours';
  }

  /** Crée le payout sans l'envoyer : FedaPay ne verse rien avant l'appel à startPayout. */
  async createPayout(input: {
    amount: number;
    mode: string;
    phone: string;
    country: string;
    reference: string;
    customer: { firstname: string; lastname: string; email: string };
  }): Promise<{ id: string; status: string }> {
    const created = this.unwrap(await this.request('/payouts', {
      method: 'POST',
      body: JSON.stringify({
        amount: input.amount,
        currency: { iso: 'XOF' },
        mode: input.mode,
        merchant_reference: input.reference,
        customer: {
          firstname: input.customer.firstname,
          lastname: input.customer.lastname,
          email: input.customer.email,
          phone_number: { number: input.phone, country: input.country },
        },
      }),
    }), 'payout');
    const id = created.id;
    if (id === undefined || id === null) throw new BadGatewayException('FedaPay n’a pas renvoyé d’identifiant de payout');
    return { id: String(id), status: String(created.status ?? 'pending') };
  }

  /**
   * Déclenche l'envoi d'un payout déjà créé et renvoie son statut.
   * Seule une FedaPayRefusedError garantit que l'argent n'est pas parti ; toute autre erreur laisse un doute.
   */
  async startPayout(payoutId: string): Promise<string> {
    const started = await this.request('/payouts/start', {
      method: 'PUT',
      body: JSON.stringify({ payouts: [{ id: Number.isSafeInteger(Number(payoutId)) ? Number(payoutId) : payoutId }] }),
    });
    const list = (started.payouts ?? (started.data as FedaPayResource | undefined)?.payouts) as FedaPayResource[] | undefined;
    const status = String((Array.isArray(list) ? list[0]?.status : undefined) ?? 'pending');
    this.logger.log(`FedaPay payout ${payoutId} started (${status}).`);
    return status;
  }

  async getPayoutStatus(payoutId: string): Promise<string> {
    const payout = this.unwrap(await this.request(`/payouts/${encodeURIComponent(payoutId)}`), 'payout');
    return String(payout.status ?? 'pending');
  }

  /**
   * Relit le statut du payout chez FedaPay et met le retrait à jour.
   * Un retrait déjà terminé (envoyé ou échoué) n'est jamais modifié.
   */
  async syncPayout(payoutId: string): Promise<Retrait | null> {
    const status = await this.getPayoutStatus(payoutId);
    const next = FedaPayService.payoutStatusToRetrait(status);
    const repo = this.dataSource.getRepository(Retrait);
    const claim = await repo.createQueryBuilder().update(Retrait)
      .set({ statut: next, fedapayStatut: status, erreur: next === 'echoue' ? `Payout FedaPay ${status}` : null })
      .where('"fedapayPayoutId" = :payoutId AND statut = :pending', { payoutId, pending: 'en_cours' })
      .execute();
    const retrait = await repo.findOne({ where: { fedapayPayoutId: payoutId } });
    if (retrait && claim.affected && next !== 'en_cours') {
      await this.notificationService.notifyWithdrawal(retrait.commercantId, retrait.id, retrait.montant, next === 'envoye', retrait.erreur);
    }
    return retrait;
  }

  /** La publication est déjà payée et en ligne : une notification en échec ne doit pas la remettre en cause. */
  private async notifyMissionPublished(missionId: number, amount: number) {
    try {
      const mission = await this.dataSource.getRepository(Mission).findOne({ where: { id: missionId }, relations: ['commercant'] });
      if (mission) await this.notificationService.notifyMissionPublished(mission.commercant?.id, mission.id, mission.titre, amount);
    } catch (error) {
      this.logger.warn(`Publication ${missionId} non notifiée : ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async handleWebhook(payload: Buffer, signature: string | undefined) {
    const secret = this.config.get<string>('FEDAPAY_WEBHOOK_SECRET');
    if (!secret) {
      this.logger.error('Webhook received, but FEDAPAY_WEBHOOK_SECRET is not configured.');
      throw new ServiceUnavailableException('FEDAPAY_WEBHOOK_SECRET doit être configuré');
    }
    if (!signature) {
      this.logger.warn('Webhook received without x-fedapay-signature.');
      throw new UnauthorizedException('Signature FedaPay manquante');
    }

    let event: FedaPayResource;
    try {
      event = Webhook.constructEvent(payload, signature, secret) as FedaPayResource;
    } catch (error) {
      const reason = error && typeof error === 'object' && 'message' in error
        ? String(error.message)
        : 'Unknown signature error';
      this.logger.warn(`Webhook rejected: FedaPay signature validation failed (${reason}).`);
      throw new UnauthorizedException('Signature FedaPay invalide');
    }
    const eventData = event.data && typeof event.data === 'object'
      ? event.data as FedaPayResource
      : {};
    const eventObject = event.object && typeof event.object === 'object'
      ? event.object as FedaPayResource
      : {};
    const dataObject = eventData.object && typeof eventData.object === 'object'
      ? eventData.object as FedaPayResource
      : {};
    const eventName = String(event.name ?? event.type ?? '').toLowerCase();
    this.logger.log(`Verified FedaPay webhook event: ${eventName || 'unnamed'}.`);
    if (eventName.startsWith('payout.')) {
      const payoutId = eventObject.id ?? dataObject.id ?? eventData.id;
      if (payoutId === undefined || payoutId === null) {
        this.logger.warn(`FedaPay ${eventName} without payout ID.`);
        return { received: true, processed: false };
      }
      const retrait = await this.syncPayout(String(payoutId));
      this.logger.log(`FedaPay payout ${String(payoutId)} synced (${retrait ? retrait.statut : 'aucun retrait Orion'}).`);
      return { received: true, processed: Boolean(retrait) };
    }
    if (eventName && !eventName.startsWith('transaction.')) {
      this.logger.warn(`Ignoring unsupported FedaPay event: ${eventName}.`);
      return { received: true, processed: false };
    }
    if (eventName === 'transaction.created') {
      this.logger.log('Ignoring transaction.created; waiting for a terminal payment event.');
      return { received: true, processed: false };
    }
    const providerId = eventObject.id ?? dataObject.id ?? eventData.id;
    if (providerId === undefined || providerId === null) {
      this.logger.error(`FedaPay event ${eventName || 'unnamed'} has no transaction ID.`);
      throw new BadRequestException('Identifiant de transaction absent du webhook FedaPay');
    }
    try {
      const transaction = await this.confirmPaymentByProviderId(String(providerId));
      this.logger.log(`FedaPay transaction ${String(providerId)} processed with Orion status ${transaction.status}.`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Unknown processing error';
      this.logger.error(`FedaPay transaction ${String(providerId)} could not be processed: ${detail}`);
      throw error;
    }
    return { received: true };
  }

  async check(reference: string) {
    const transaction = await this.transactionService.findByReference(reference);
    if (transaction.methode !== 'FedaPay' || !transaction.providerTransactionId) {
      this.logger.warn(`Manual FedaPay status check rejected for Orion transaction ${transaction.id}: provider transaction ID is missing or method differs.`);
      throw new BadRequestException('Cette référence ne correspond pas à un paiement FedaPay');
    }
    try {
      const confirmed = await this.confirmPayment(transaction);
      this.logger.log(`Manual FedaPay status check for Orion transaction ${transaction.id}: ${confirmed.status}.`);
      return confirmed;
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Unknown confirmation error';
      this.logger.error(`Manual FedaPay status check failed for Orion transaction ${transaction.id}: ${detail}`);
      throw error;
    }
  }

  private async confirmPaymentByProviderId(providerId: string) {
    const transaction = await this.transactionService.findByProviderTransactionId(providerId);
    return this.confirmPayment(transaction);
  }

  private async confirmPayment(transaction: Transaction) {
    if (
      transaction.status !== TransactionStatus.PENDING &&
      !(transaction.status === TransactionStatus.SUCCESS && transaction.stockReserved === false)
    ) return transaction;
    const providerTransactionId = transaction.providerTransactionId;
    if (!providerTransactionId) {
      throw new BadRequestException('Identifiant fournisseur absent de la transaction');
    }
    const raw = await this.request(`/transactions/${encodeURIComponent(providerTransactionId)}?include=currency`);
    const payment = this.unwrap(raw, 'transaction');
    if (payment.id !== undefined && String(payment.id) !== providerTransactionId) {
      throw new BadGatewayException('L’identifiant confirmé par FedaPay ne correspond pas à la transaction Orion');
    }
    if (Number(payment.amount) !== transaction.amount) {
      throw new BadGatewayException('Le montant confirmé par FedaPay ne correspond pas à la commande Orion');
    }
    const currencyValue = payment.currency;
    const currencyIso = typeof currencyValue === 'string'
      ? currencyValue
      : currencyValue && typeof currencyValue === 'object'
        ? String((currencyValue as FedaPayResource).iso ?? '')
        : String(payment.currency_iso ?? '');
    if (currencyIso.trim().toUpperCase() !== 'XOF') {
      this.logger.error(`FedaPay transaction ${providerTransactionId} returned an unexpected currency (iso=${currencyIso || 'missing'}, currency_id=${String(payment.currency_id ?? 'missing')}, relation=${typeof currencyValue}).`);
      throw new BadGatewayException('La devise confirmée par FedaPay ne correspond pas à la commande Orion');
    }
    const status = String(payment.status ?? '').toLowerCase();
    if (transaction.purpose === TransactionPurpose.MISSION_PUBLICATION) {
      if (!transaction.missionId) throw new BadRequestException('Mission associée absente de la transaction');
      if (status === 'approved' || status === 'transferred') {
        const published = await this.dataSource.transaction(async (manager) => {
          const claim = await manager.update(Transaction, { id: transaction.id, status: TransactionStatus.PENDING }, { status: TransactionStatus.SUCCESS });
          if (claim.affected) {
            await manager.update(Mission, { id: transaction.missionId, publicationPayee: false }, { publicationPayee: true, statut: StatutMission.OUVERTE, datePublication: new Date() });
            // Les frais de publication (500 F) reviennent entièrement à Orion.
            await this.plateformeFinance.creditCommission(manager, Number(transaction.amount ?? 0));
          }
          const saved = await manager.findOne(Transaction, { where: { id: transaction.id }, relations: ['mission'] });
          if (!saved) throw new BadRequestException('Transaction de publication introuvable');
          return { saved, isNew: Boolean(claim.affected) };
        });
        if (published.isNew) await this.notifyMissionPublished(transaction.missionId, Number(transaction.amount ?? 0));
        return published.saved;
      }
      if (status === 'refunded') {
        return this.dataSource.transaction(async (manager) => {
          const claim = await manager.update(Transaction, { id: transaction.id, status: TransactionStatus.SUCCESS }, { status: TransactionStatus.REFUNDED });
          if (claim.affected) {
            await manager.update(Mission, { id: transaction.missionId, publicationPayee: true }, { publicationPayee: false, statut: StatutMission.BROUILLON });
            await this.plateformeFinance.reverseCommission(manager, Number(transaction.amount ?? 0));
          }
          return (await manager.findOne(Transaction, { where: { id: transaction.id }, relations: ['mission'] })) ?? transaction;
        });
      }
      if (status === 'canceled' || status === 'cancelled' || status === 'declined') {
        await this.dataSource.getRepository(Transaction).update({ id: transaction.id, status: TransactionStatus.PENDING }, { status: TransactionStatus.FAILED });
        return (await this.dataSource.getRepository(Transaction).findOne({ where: { id: transaction.id }, relations: ['mission'] })) ?? transaction;
      }
      return transaction;
    }
    if (!transaction.venteId) throw new BadRequestException('Commande absente de la transaction');
    if (!transaction.vente) throw new BadRequestException('Détails de commande absents de la transaction');
    const sale = transaction.vente;
    if (status === 'refunded') {
      const saved = await this.dataSource.transaction(async (manager) => {
        if (transaction.status === TransactionStatus.SUCCESS) {
          const claim = await manager.update(Transaction, { id: transaction.id, status: TransactionStatus.SUCCESS }, { status: TransactionStatus.REFUNDED });
          if (claim.affected) {
            const remises = await manager.find(VenteRemise, { where: { venteId: transaction.venteId } });
            for (const remise of remises) await this.plateformeFinance.reverseCommission(manager, remise.commissionMontant ?? 0);
            await this.plateformeFinance.reverseCommission(manager, Number(sale.fraisOrion ?? 0));
          }
          await manager.update(Vente, transaction.venteId, { statut: 'remboursee' });
          await manager.update(VenteRemise, { venteId: transaction.venteId, statut: In(['bloquee', 'liberee']) }, { statut: 'remboursee', qrTokenHash: null });
        } else if (transaction.status === TransactionStatus.PENDING) {
          const claim = await this.claimPending(manager, transaction.id, TransactionStatus.REFUNDED);
          if (claim.held) await this.restoreSaleStock(manager, transaction);
          await manager.update(Vente, transaction.venteId, { statut: 'remboursee' });
        }
        const saved = await manager.findOne(Transaction, {
          where: { id: transaction.id },
          relations: ['vente', 'vente.produits'],
        });
        if (!saved) throw new BadRequestException('Transaction locale introuvable après remboursement FedaPay');
        return saved;
      });
      if (transaction.status === TransactionStatus.SUCCESS) {
        await this.notificationService.notifyRefund(sale);
      }
      return saved;
    }
    if (status === 'approved' || status === 'transferred') {
      let missing: string[] = [];
      const saved = await this.dataSource.transaction(async (manager) => {
        const claim = await this.claimPending(manager, transaction.id, TransactionStatus.SUCCESS);
        if (!claim.claimed) {
          const saved = await manager.findOne(Transaction, {
            where: { id: transaction.id },
            relations: ['vente', 'vente.produits'],
          });
          if (!saved) throw new BadRequestException('Transaction locale introuvable après confirmation FedaPay');
          return saved;
        }
        // Après le claim seulement : un paiement déjà confirmé (webhook rejoué, page de paiement) ne retouche pas au stock.
        if (!claim.held) missing = await this.takePaidStock(manager, sale);
        const paidClaim = await manager.update(Vente, { id: transaction.venteId, statut: Not('payee') }, { statut: 'payee' });
        if (paidClaim.affected) await this.plateformeFinance.creditCommission(manager, Number(sale.fraisOrion ?? 0));
        await this.createSellerRemises(manager, sale);
        const saved = await manager.findOne(Transaction, {
          where: { id: transaction.id },
          relations: ['vente', 'vente.produits'],
        });
        if (!saved) throw new BadRequestException('Transaction locale introuvable après confirmation FedaPay');
        return saved;
      });
      await this.notificationService.notifyOrderPaid(sale);
      await this.livraisonService.onOrderPaid(sale.id);
      if (missing.length) {
        await this.notificationService.notifyAdmins(`admin-sale-${sale.id}-stock`, 'admin_order', 'Commande payée sans stock suffisant',
          `Commande ${sale.reference || `#${sale.id}`} payée en retard. Stock insuffisant : ${missing.join(', ')}. Voyez avec le vendeur, ou remboursez le client.`, sale.id);
      }
      return saved;
    }
    if (status === 'canceled' || status === 'cancelled' || status === 'declined' || status === 'expired') {
      return this.dataSource.transaction(async (manager) => {
        const claim = await this.claimPending(manager, transaction.id, TransactionStatus.FAILED);
        if (claim.claimed) {
          if (claim.held) await this.restoreSaleStock(manager, transaction);
          await manager.update(Vente, transaction.venteId, { statut: 'echouee' });
        }
        const saved = await manager.findOne(Transaction, {
          where: { id: transaction.id },
          relations: ['vente', 'vente.produits'],
        });
        if (!saved) throw new BadRequestException('Transaction locale introuvable après confirmation FedaPay');
        return saved;
      });
    }
    return transaction;
  }

  private async createSellerRemises(manager: EntityManager, sale: Vente) {
    const totals = new Map<number, { montant: number; articles: Array<{ produitId: number; nom: string; quantite: number; prixUnitaire: number }> }>();
    (sale.produits ?? []).forEach((product, index) => {
      if (!product.proprietaireId) return;
      const quantity = Number(sale.quantites[index] ?? 1);
      const summary = totals.get(product.proprietaireId) ?? { montant: 0, articles: [] };
      const unitPrice = Number(sale.prix_unitaires?.[index] ?? getProductSellingPrice(product));
      summary.montant += Math.round(unitPrice * quantity);
      summary.articles.push({ produitId: product.id, nom: product.nom, quantite: quantity, prixUnitaire: unitPrice });
      totals.set(product.proprietaireId, summary);
    });
    const repo = manager.getRepository(VenteRemise);
    const rate = await this.plateformeFinance.getCommissionRate(manager);
    for (const [commercantId, summary] of totals) {
      const commission = Math.round(summary.montant * rate / 100);
      const existing = await repo.findOne({ where: { venteId: sale.id, commercantId } });
      if (!existing) await this.plateformeFinance.creditCommission(manager, commission);
      await repo.upsert({
        venteId: sale.id, commercantId, montant: summary.montant - commission,
        montantBrut: summary.montant, commissionMontant: commission, commissionPourcentage: rate,
        articlesJson: JSON.stringify(summary.articles), statut: 'bloquee', qrTokenHash: null, dateRemise: null,
      }, ['venteId', 'commercantId']);
    }
  }

  private async reserveSaleStockInManager(manager: EntityManager, products: Produit[], quantities: number[]) {
    for (let index = 0; index < products.length; index++) {
      const product = products[index];
      const quantity = Number(quantities[index] ?? 1);
      const result = await manager
        .createQueryBuilder()
        .update(Produit)
        .set({ stock: () => `stock - ${quantity}` })
        .where('id = :id AND stock >= :quantity', { id: product.id, quantity })
        .execute();
      if (!result.affected) {
        throw new BadRequestException(`Stock insuffisant pour le produit « ${product.nom} »`);
      }
    }
  }

  /** L'argent est déjà reçu : la commande est toujours acceptée. Rend les produits dont il ne restait pas assez. */
  private async takePaidStock(manager: EntityManager, sale: Vente): Promise<string[]> {
    const missing: string[] = [];
    for (let index = 0; index < sale.produits.length; index++) {
      const product = sale.produits[index];
      const quantity = Number(sale.quantites[index] ?? 1);
      const taken = await manager.createQueryBuilder().update(Produit).set({ stock: () => `stock - ${quantity}` })
        .where('id = :id AND stock >= :quantity', { id: product.id, quantity }).execute();
      if (taken.affected) continue;
      missing.push(product.nom);
      await manager.update(Produit, product.id, { stock: 0 });
    }
    return missing;
  }

  private async restoreSaleStock(manager: EntityManager, transaction: Transaction) {
    const sale = await manager.findOne(Vente, {
      where: { id: transaction.venteId },
      relations: ['produits'],
    });
    if (!sale) throw new BadRequestException('Commande introuvable pendant la libération du stock');
    for (let index = 0; index < sale.produits.length; index++) {
      const product = sale.produits[index];
      const quantity = Number(sale.quantites[index] ?? 1);
      await manager
        .createQueryBuilder()
        .update(Produit)
        .set({ stock: () => `stock + ${quantity}` })
        .where('id = :id', { id: product.id })
        .execute();
    }
  }

  private async failAndReleaseStock(transactionId: number, saleId: number) {
    await this.dataSource.transaction(async (manager) => {
      const transaction = await manager.findOne(Transaction, { where: { id: transactionId } });
      if (transaction?.status === TransactionStatus.PENDING && transaction.stockReserved) {
        const claim = await manager.update(
          Transaction,
          { id: transactionId, status: TransactionStatus.PENDING, stockReserved: true },
          { status: TransactionStatus.FAILED, stockReserved: false },
        );
        if (claim.affected) await this.restoreSaleStock(manager, transaction);
      } else {
        await manager.update(Transaction, transactionId, { status: TransactionStatus.FAILED });
      }
      await manager.update(Vente, saleId, { statut: 'echouee' });
    });
  }
}
