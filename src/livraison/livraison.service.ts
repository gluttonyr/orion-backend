import { parsePhone } from '../utilisateur/phone';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull } from 'typeorm';
import * as bcrypt from 'bcrypt';
import * as QRCode from 'qrcode';
import { randomBytes, randomInt } from 'crypto';
import { Utilisateur, UserRole } from '../utilisateur/utilisateur.model';
import { ACTIVATION_JOURS, creerJeton } from '../utilisateur/activation';
import { Vente } from '../vente/vente.model';
import { VenteRemise } from '../vente/vente-remise.model';
import { NotificationService } from '../notification/notification.service';
import { MailService, deliveryEmail } from '../mail/mail.service';
import { ServiceLivraison } from './service-livraison.model';
import { Livreur, type LivreurStatut } from './livreur.model';
import { Livraison, type LivraisonStatut } from './livraison.model';
import { computeSoldesLivraison } from './livraison-balance';
import { RETRAIT_DELAI_HEURES } from '../paiement/retrait-balance';
import { computeStatistics, periodBounds } from './statistiques';
import { ParametrePlateforme } from '../plateforme/parametre-plateforme.model';
import { jourLisible } from './date-souhaitee';
import { roadKm } from './distance-route';
import { oublierTrajet, trajetRestant, type TrajetRestant } from './suivi-trajet';
import { GRILLE_PAR_DEFAUT, isNight, mapsLink, pointFromMapsLink, priceFor, routeOrder, validateGrille, type GrilleLivraison, type Point } from './tarif-livraison';

export type ManagerContext = { user: Utilisateur; service: ServiceLivraison };
export type CourierContext = { user: Utilisateur; service: ServiceLivraison; livreur: Livreur };

type AccountInput = { prenom?: unknown; nom?: unknown; email?: unknown; telephone?: unknown; motDePasse?: unknown };
type ServiceInput = { nom?: unknown; telephone?: unknown; email?: unknown; adresse?: unknown; statut?: unknown };
type CourierInput = AccountInput & { vehicule?: unknown; immatriculation?: unknown; statut?: unknown };

/** Filtres de la liste des livraisons côté gestionnaire. */
export const DELIVERY_FILTERS = ['file', 'a_attribuer', 'en_cours', 'livrees', 'toutes'] as const;
export type DeliveryFilter = (typeof DELIVERY_FILTERS)[number];

const IN_PROGRESS: LivraisonStatut[] = ['attribuee', 'recuperee', 'en_route'];
/** Étapes où le livreur a le colis en main : le client peut le suivre. */
const TRACKED: LivraisonStatut[] = ['recuperee', 'en_route'];
/** Numéro réel, à appeler par le client. Un ancien numéro mal saisi ne bloque rien tant qu'il n'est pas modifié. */
const checkedPhone = (value: unknown, current?: string | null): string => {
  const raw = text(value, 30);
  const phone = raw === current ? raw : parsePhone(raw);
  if (!phone) throw new BadRequestException('Ce numéro de téléphone n’est pas valide. Vérifiez-le (exemple : +228 90 11 23 45).');
  return phone;
};

/** Sans nouvelle de l'application depuis ce délai, la page web du livreur peut prendre le relais. */
const APP_PRIORITY_MS = 30_000;
/** Étapes que le livreur déclare lui-même ; « livree » viendra du scan du QR. */
/** Récupérer le colis peut lancer la livraison dans le même geste ; avec plusieurs colis, les suivants attendent « en main ». */
const COURIER_STEPS: Partial<Record<LivraisonStatut, LivraisonStatut[]>> = { attribuee: ['recuperee', 'en_route'], recuperee: ['en_route'] };

/** Articles à remettre, avec leur quantité et leur photo. */
function orderLines(remises: VenteRemise[], products: Array<{ id: number; nom: string; image?: string | null }>) {
  const lines = remises.flatMap((remise) => {
    try { return JSON.parse(remise.articlesJson) as Array<{ produitId?: number; nom: string; quantite: number }>; }
    catch { return []; }
  });
  return (lines.length ? lines : products.map((product) => ({ produitId: product.id, nom: product.nom, quantite: 1 })))
    .map((line) => ({ nom: line.nom, quantite: Number(line.quantite) || 1, image: products.find((product) => product.id === line.produitId)?.image ?? null }));
}

type ShopRow = { venteId: number; id: number; nom: string; adresse: string | null; localisation: string | null; latitude: number | null; longitude: number | null };

/** Point d'une boutique : celui placé sur la carte, sinon celui de son lien Google Maps. */
const shopPoint = (row: { latitude?: number | null; longitude?: number | null; localisation?: string | null }): Point | null =>
  row.latitude != null && row.longitude != null ? { latitude: Number(row.latitude), longitude: Number(row.longitude) } : pointFromMapsLink(row.localisation);

export type DeliveryQuote = {
  distanceKm: number; nuit: boolean; fraisService: number; fraisOrion: number; total: number; grilleProvisoire: boolean;
  /** Boutiques du panier dans l'ordre de passage du livreur : sert à tracer le trajet jusqu'au client. */
  boutiques: PickupShop[];
};

/** Boutique où se trouvent des articles du panier. Le point est absent si le commerçant ne l'a pas encore placé. */
export type PickupShop = { id: number; nom: string; address: string | null; latitude: number | null; longitude: number | null };

/** Préfixe du QR de remise d'une livraison : ORION-LIVRAISON:<id livraison>:<code>. */
const QR_PREFIX = 'ORION-LIVRAISON';
/** Au-delà, le code est bloqué : le livreur appelle son gestionnaire (évite de deviner le code). */
const MAX_CODE_TRIES = 5;
const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');

const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Boutique d'un produit « p » : celle de son commerçant, comme partout ailleurs dans Orion.
 * La table boutique_produit n'est pas remplie à la création d'un produit ; elle ne sert qu'à départager
 * un commerçant qui aurait plusieurs boutiques.
 */
const SHOP_OF_PRODUCT = `JOIN LATERAL (
  SELECT shop.* FROM boutique shop
    LEFT JOIN boutique_produit bp ON bp."boutiqueId" = shop.id AND bp."produitId" = p.id
   WHERE bp."produitId" IS NOT NULL OR shop."proprietaireId" = p."proprietaireId"
   ORDER BY (bp."produitId" IS NULL), shop.active DESC NULLS LAST, shop.id LIMIT 1) b ON TRUE`;

@Injectable()
export class LivraisonService {
  private readonly logger = new Logger(LivraisonService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly notifications: NotificationService,
    private readonly mail: MailService,
  ) {}

  // ---------------------------------------------------------------- contextes

  /** Gestionnaire connecté + son service (refusé si le service est suspendu). */
  async managerContext(userId: number): Promise<ManagerContext> {
    const user = await this.dataSource.getRepository(Utilisateur).findOne({ where: { id: userId } });
    if (!user || user.role !== UserRole.GESTIONNAIRE_LIVRAISON || !user.serviceLivraisonId) throw new ForbiddenException('Accès réservé aux gestionnaires de livraison.');
    const service = await this.dataSource.getRepository(ServiceLivraison).findOne({ where: { id: user.serviceLivraisonId } });
    if (!service) throw new ForbiddenException('Service de livraison introuvable.');
    if (service.statut !== 'actif') throw new ForbiddenException('Ce service de livraison est suspendu. Contactez l’administration Orion.');
    return { user, service };
  }

  async courierContext(userId: number): Promise<CourierContext> {
    const user = await this.dataSource.getRepository(Utilisateur).findOne({ where: { id: userId } });
    if (!user || user.role !== UserRole.LIVREUR || !user.serviceLivraisonId) throw new ForbiddenException('Accès réservé aux livreurs.');
    const [service, livreur] = await Promise.all([
      this.dataSource.getRepository(ServiceLivraison).findOne({ where: { id: user.serviceLivraisonId } }),
      this.dataSource.getRepository(Livreur).findOne({ where: { utilisateurId: user.id } }),
    ]);
    if (!service || !livreur) throw new ForbiddenException('Compte livreur incomplet.');
    if (service.statut !== 'actif' || livreur.statut !== 'actif') throw new ForbiddenException('Ce compte livreur est suspendu.');
    return { user, service, livreur };
  }

  // ---------------------------------------------------------------- administration Orion

  async listServices() {
    const services = await this.dataSource.getRepository(ServiceLivraison).find({ order: { createdAt: 'DESC' } });
    if (!services.length) return [];
    const ids = services.map((service) => service.id);
    const managers = await this.dataSource.getRepository(Utilisateur).find({
      where: { role: UserRole.GESTIONNAIRE_LIVRAISON, serviceLivraisonId: In(ids) },
      select: { id: true, prenom: true, nom: true, email: true, contact: true, serviceLivraisonId: true, doitChangerMotDePasse: true },
    });
    const couriers = await this.dataSource.getRepository(Livreur).createQueryBuilder('livreur')
      .select('livreur.serviceLivraisonId', 'serviceId').addSelect('COUNT(*)', 'total')
      .where('livreur.serviceLivraisonId IN (:...ids)', { ids }).groupBy('livreur.serviceLivraisonId')
      .getRawMany<{ serviceId: number; total: string }>();
    const delivered = await this.dataSource.getRepository(Livraison).createQueryBuilder('livraison')
      .select('livraison.serviceLivraisonId', 'serviceId').addSelect('COUNT(*)', 'total')
      .where('livraison.serviceLivraisonId IN (:...ids) AND livraison.statut = :statut', { ids, statut: 'livree' })
      .groupBy('livraison.serviceLivraisonId').getRawMany<{ serviceId: number; total: string }>();
    return services.map((service) => ({
      ...service,
      gestionnaires: managers.filter((manager) => manager.serviceLivraisonId === service.id)
        .map(({ id, prenom, nom, email, contact, doitChangerMotDePasse }) => ({ id, prenom, nom, email, telephone: contact, enAttente: Boolean(doitChangerMotDePasse) })),
      livreurs: Number(couriers.find((row) => Number(row.serviceId) === service.id)?.total ?? 0),
      livraisonsTerminees: Number(delivered.find((row) => Number(row.serviceId) === service.id)?.total ?? 0),
    }));
  }

  async saveService(input: ServiceInput, logo: string | undefined, id?: number) {
    const repo = this.dataSource.getRepository(ServiceLivraison);
    const service = id ? await repo.findOne({ where: { id } }) : repo.create({ statut: 'actif', logo: null });
    if (!service) throw new NotFoundException('Service de livraison introuvable.');
    const nom = text(input.nom, 120);
    if (!nom) throw new BadRequestException('Indiquez le nom du service de livraison.');
    const email = text(input.email, 160).toLowerCase();
    if (email && !EMAIL_RE.test(email)) throw new BadRequestException('L’adresse e-mail du service est invalide.');
    service.nom = nom;
    service.telephone = text(input.telephone, 30) ? checkedPhone(input.telephone, service.telephone) : null;
    service.email = email || null;
    service.adresse = text(input.adresse, 255) || null;
    if (input.statut === 'actif' || input.statut === 'suspendu') service.statut = input.statut;
    if (logo) service.logo = `services-livraison/${logo}`;
    return repo.save(service);
  }

  /** Compte gestionnaire rattaché à un service (créé par l'administration Orion). */
  async createManager(serviceId: number, input: AccountInput) {
    const service = await this.dataSource.getRepository(ServiceLivraison).findOne({ where: { id: serviceId } });
    if (!service) throw new NotFoundException('Service de livraison introuvable.');
    // Personne ne connaît ce premier mot de passe : le gestionnaire choisit le sien avec son lien personnel.
    const user = await this.createAccount(this.dataSource.manager, { ...input, motDePasse: randomBytes(32).toString('base64url') }, UserRole.GESTIONNAIRE_LIVRAISON, serviceId);
    const jeton = creerJeton(user);
    await this.sendMail(user, deliveryEmail({
      firstName: user.prenom, kicker: 'BIENVENUE', title: 'Votre espace livraison Orion',
      intro: `vous êtes maintenant gestionnaire de ${service.nom}. Choisissez votre mot de passe pour ouvrir votre tableau de bord.`,
      lines: [['E-mail de connexion', user.email], ['Lien valable', `${ACTIVATION_JOURS} jours`]],
      ctaLabel: 'Choisir mon mot de passe', ctaPath: `/activer-mon-compte#${jeton}`,
    }));
    return { id: user.id, prenom: user.prenom, nom: user.nom, email: user.email, telephone: user.contact, jeton };
  }

  /** Lien à redonner tant que le gestionnaire n'a pas choisi son mot de passe. */
  async managerLink(id: number) {
    const user = await this.dataSource.getRepository(Utilisateur).findOne({ where: { id, role: UserRole.GESTIONNAIRE_LIVRAISON } });
    if (!user) throw new NotFoundException('Gestionnaire introuvable.');
    if (!user.doitChangerMotDePasse) throw new BadRequestException('Ce gestionnaire a déjà choisi son mot de passe. S’il l’a perdu, il utilise « Mot de passe oublié ».');
    return { id: user.id, prenom: user.prenom, nom: user.nom, email: user.email, telephone: user.contact, jeton: creerJeton(user) };
  }

  // ---------------------------------------------------------------- prix de livraison

  async getGrille(): Promise<GrilleLivraison> {
    const row = await this.dataSource.getRepository(ParametrePlateforme).findOne({ where: { id: 1 } });
    return row?.grilleLivraison ? { ...GRILLE_PAR_DEFAUT, ...(row.grilleLivraison as Partial<GrilleLivraison>) } : GRILLE_PAR_DEFAUT;
  }

  /** Enregistrée par l'administration Orion ; s'applique aux commandes suivantes. */
  async setGrille(input: Record<string, unknown>) {
    const grille = validateGrille(input ?? {});
    const repo = this.dataSource.getRepository(ParametrePlateforme);
    if (await repo.findOne({ where: { id: 1 } })) await repo.update(1, { grilleLivraison: grille });
    else await repo.save({ id: 1, commissionPourcentage: 5, grilleLivraison: grille });
    return grille;
  }

  /**
   * Prix d'une livraison : distance par la route depuis les boutiques des produits jusqu'au point du client,
   * tarif du service (grille jour/nuit) + part Orion. Refusé si une boutique n'est pas encore placée sur la carte.
   */
  async quote(produitIds: number[], customer: Point, at = new Date()): Promise<DeliveryQuote> {
    const shops = await this.pickupShops(produitIds);
    if (!shops.length) throw new BadRequestException('Ce produit n’est rattaché à aucune boutique : la livraison n’est pas possible pour le moment.');
    const placed = shops.map((shop) => {
      if (shop.latitude === null || shop.longitude === null) {
        throw new BadRequestException(`La boutique « ${shop.nom} » n’a pas encore placé son adresse sur la carte : la livraison n’est pas possible. Vous pouvez choisir « Retrait en boutique » et aller chercher la commande vous-même.`);
      }
      return { ...shop, latitude: shop.latitude, longitude: shop.longitude };
    });
    const grille = await this.getGrille();
    const distanceKm = await roadKm(placed, customer);
    const nuit = isNight(grille, at);
    return { distanceKm, nuit, ...priceFor(grille, distanceKm, nuit), grilleProvisoire: grille.provisoire, boutiques: routeOrder(placed, customer) };
  }

  /** Boutiques des articles d'un panier (retrait : où aller chercher la commande ; livraison : départ du trajet). */
  async pickupShops(produitIds: number[]): Promise<PickupShop[]> {
    const ids = [...new Set(produitIds.map(Number))].filter((id) => Number.isSafeInteger(id) && id > 0);
    if (!ids.length) throw new BadRequestException('Aucun produit dans cette commande.');
    const rows = await this.dataSource.query(
      `SELECT DISTINCT b.id AS id, b.nom AS nom, b.address AS address, b.location AS localisation, b.latitude AS latitude, b.longitude AS longitude
         FROM produit p ${SHOP_OF_PRODUCT} WHERE p.id = ANY($1) ORDER BY b.id`,
      [ids],
    ) as Array<{ id: number; nom: string; address: string | null; localisation: string | null; latitude: number | null; longitude: number | null }>;
    return rows.map((row) => {
      const point = shopPoint(row);
      return { id: row.id, nom: row.nom, address: row.address, latitude: point?.latitude ?? null, longitude: point?.longitude ?? null };
    });
  }

  // ---------------------------------------------------------------- arrivée des commandes

  /**
   * Appelé quand une commande est payée. Si le client a choisi la livraison, la livraison entre dans la file commune
   * et tous les gestionnaires des services actifs sont prévenus (notification + e-mail). Idempotent.
   */
  async onOrderPaid(saleId: number) {
    try {
      const sale = await this.dataSource.getRepository(Vente).createQueryBuilder('sale')
        .addSelect(['sale.adresseLivraison', 'sale.clientPrenom', 'sale.clientNom', 'sale.livraisonLatitude', 'sale.livraisonLongitude'])
        .where('sale.id = :saleId', { saleId }).getOne();
      if (!sale || sale.modeLivraison !== 'livraison') return;
      const insert = await this.dataSource.createQueryBuilder().insert().into(Livraison)
        .values({
          venteId: sale.id, statut: 'a_attribuer', adresse: sale.adresseLivraison,
          latitude: sale.livraisonLatitude, longitude: sale.livraisonLongitude, distanceKm: sale.distanceKm,
          livraisonSouhaitee: sale.livraisonSouhaitee,
          frais: Math.max(0, (sale.fraisLivraison ?? 0) - (sale.fraisOrion ?? 0)), fraisOrion: sale.fraisOrion ?? 0,
          serviceLivraisonId: null, livreurId: null, codeRemise: newCode(),
        })
        .orIgnore().returning(['id']).execute();
      const created = insert.identifiers[0]?.id as number | undefined;
      if (!created) return; // déjà créée (webhook rejoué)
      const managers = await this.dataSource.getRepository(Utilisateur).createQueryBuilder('user')
        .innerJoin(ServiceLivraison, 'service', 'service.id = user.serviceLivraisonId AND service.statut = :actif', { actif: 'actif' })
        .where('user.role = :role', { role: UserRole.GESTIONNAIRE_LIVRAISON })
        .getMany();
      const reference = sale.reference || `#${sale.id}`;
      const limite = sale.livraisonSouhaitee ? jourLisible(sale.livraisonSouhaitee) : null;
      for (const manager of managers) {
        await this.notifications.notifyDeliveryEvent(manager.id, `livraison-${created}-nouvelle`, 'delivery_new', 'Nouvelle commande à livrer',
          `La commande ${reference} attend un service de livraison${limite ? `, à livrer au plus tard le ${limite}` : ''}. Choisissez un livreur pour la prendre en charge.`, created);
        await this.sendMail(manager, deliveryEmail({
          firstName: manager.prenom, kicker: 'NOUVELLE LIVRAISON', title: `Commande ${reference} à livrer`,
          intro: 'une nouvelle commande payée attend un service de livraison sur Orion.',
          lines: [['Commande', reference], ['Client', `${sale.clientPrenom ?? ''} ${sale.clientNom ?? ''}`.trim() || '—'], ...(limite ? [['À livrer au plus tard', limite] as [string, string]] : []), ['Montant', `${Number(sale.prix_total).toLocaleString('fr-FR')} FCFA`]],
          ctaLabel: 'Voir les livraisons', ctaPath: '/dashboard/livraisons',
        }));
      }
    } catch (error) {
      // Ne jamais faire échouer la confirmation d'un paiement à cause de la livraison.
      this.logger.error(`Livraison non créée pour la vente ${saleId} : ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ---------------------------------------------------------------- gestionnaire : livraisons

  async overview(ctx: ManagerContext) {
    const repo = this.dataSource.getRepository(Livraison);
    const serviceId = ctx.service.id;
    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    const [file, aAttribuer, enCours, livreesAujourdhui, livreurs, disponibles, soldes, recentes] = await Promise.all([
      repo.count({ where: [{ serviceLivraisonId: IsNull(), statut: 'a_attribuer' }, { serviceLivraisonId: serviceId, statut: 'a_attribuer' }] }),
      repo.count({ where: { serviceLivraisonId: serviceId, statut: 'a_attribuer' } }),
      repo.count({ where: { serviceLivraisonId: serviceId, statut: In(IN_PROGRESS) } }),
      repo.createQueryBuilder('livraison').where('livraison.serviceLivraisonId = :serviceId AND livraison.statut = :statut AND livraison.livreeAt >= :start', { serviceId, statut: 'livree', start: startOfDay }).getCount(),
      this.dataSource.getRepository(Livreur).count({ where: { serviceLivraisonId: serviceId, statut: 'actif' } }),
      this.dataSource.getRepository(Livreur).count({ where: { serviceLivraisonId: serviceId, statut: 'actif', disponible: true } }),
      computeSoldesLivraison(this.dataSource.manager, serviceId),
      this.listDeliveries(ctx, 'toutes', 6),
    ]);
    return {
      service: { id: ctx.service.id, nom: ctx.service.nom, logo: ctx.service.logo },
      compteurs: { file, aAttribuer, enCours, livreesAujourdhui, livreurs, livreursDisponibles: disponibles },
      soldeDisponible: soldes.disponible,
      recentes,
    };
  }

  async listDeliveries(ctx: ManagerContext, filter: DeliveryFilter = 'toutes', take = 100) {
    const qb = this.dataSource.getRepository(Livraison).createQueryBuilder('livraison');
    // Avec celles que ce service avait prises en charge sans livreur (avant que ce soit un seul geste) : elles ne doivent pas être oubliées.
    if (filter === 'file') qb.where('(livraison.serviceLivraisonId IS NULL OR livraison.serviceLivraisonId = :serviceId) AND livraison.statut = :statut', { serviceId: ctx.service.id, statut: 'a_attribuer' }).orderBy('livraison.serviceLivraisonId', 'ASC', 'NULLS LAST');
    else {
      qb.where('livraison.serviceLivraisonId = :serviceId', { serviceId: ctx.service.id });
      if (filter === 'a_attribuer') qb.andWhere('livraison.statut = :statut', { statut: 'a_attribuer' });
      if (filter === 'en_cours') qb.andWhere('livraison.statut IN (:...statuts)', { statuts: IN_PROGRESS });
      if (filter === 'livrees') qb.andWhere('livraison.statut = :statut', { statut: 'livree' });
    }
    const deliveries = await qb.addOrderBy('livraison.createdAt', 'DESC').take(take).getMany();
    return this.describe(deliveries, filter === 'file');
  }

  /** Le premier service qui choisit un livreur récupère la livraison (mise à jour conditionnelle : pas de double prise en charge). */
  async claim(ctx: ManagerContext, id: number, livreurIdRaw: unknown) {
    const livreur = await this.eligibleCourier(ctx, livreurIdRaw);
    const now = new Date();
    // Une seule écriture : la commande ne peut pas rester dans un service sans livreur.
    const result = await this.dataSource.getRepository(Livraison).createQueryBuilder().update(Livraison)
      .set({ serviceLivraisonId: ctx.service.id, priseEnChargeAt: now, livreurId: livreur.id, statut: 'attribuee', attribueeAt: now, attribueeParId: ctx.user.id })
      .where('id = :id AND ("serviceLivraisonId" IS NULL OR "serviceLivraisonId" = :serviceId) AND statut = :statut', { id, serviceId: ctx.service.id, statut: 'a_attribuer' })
      .execute();
    if (!result.affected) {
      const exists = await this.dataSource.getRepository(Livraison).exists({ where: { id } });
      if (!exists) throw new NotFoundException('Livraison introuvable.');
      throw new ConflictException('Cette livraison a déjà été prise en charge.');
    }
    return this.announceAssignment(ctx, id, livreur);
  }

  /** Changer de livreur tant que le colis n'a pas été récupéré. */
  async assign(ctx: ManagerContext, id: number, livreurIdRaw: unknown) {
    const livreur = await this.eligibleCourier(ctx, livreurIdRaw);
    const delivery = await this.mine(ctx, id);
    if (!['a_attribuer', 'attribuee'].includes(delivery.statut)) throw new BadRequestException('Le colis a déjà été récupéré : la livraison ne peut plus changer de livreur.');
    const result = await this.dataSource.getRepository(Livraison).createQueryBuilder().update(Livraison)
      .set({ livreurId: livreur.id, statut: 'attribuee', attribueeAt: new Date(), attribueeParId: ctx.user.id })
      .where('id = :id AND "serviceLivraisonId" = :serviceId AND statut IN (:...statuts)', { id, serviceId: ctx.service.id, statuts: ['a_attribuer', 'attribuee'] })
      .execute();
    if (!result.affected) throw new ConflictException('La livraison a changé entre-temps. Actualisez la page.');
    return this.announceAssignment(ctx, id, livreur);
  }

  private async eligibleCourier(ctx: ManagerContext, livreurIdRaw: unknown) {
    const livreurId = Number(livreurIdRaw);
    if (!Number.isSafeInteger(livreurId) || livreurId <= 0) throw new BadRequestException('Choisissez le livreur qui fera cette livraison.');
    const livreur = await this.dataSource.getRepository(Livreur).findOne({ where: { id: livreurId, serviceLivraisonId: ctx.service.id }, relations: { utilisateur: true } });
    if (!livreur) throw new NotFoundException('Ce livreur ne fait pas partie de votre service.');
    if (livreur.statut !== 'actif') throw new BadRequestException('Ce livreur est suspendu.');
    return livreur;
  }

  private async announceAssignment(ctx: ManagerContext, id: number, livreur: Livreur) {
    const [described] = await this.describe([await this.mine(ctx, id)]);
    const courier = livreur.utilisateur;
    const limite = described.livraisonSouhaitee ? jourLisible(described.livraisonSouhaitee) : null;
    await this.notifications.notifyDeliveryEvent(courier.id, `livraison-${id}-attribuee-${livreur.id}-${Date.now()}`, 'delivery_assigned', 'Nouvelle course',
      `La commande ${described.commande.reference} vous est attribuée${limite ? `, à livrer au plus tard le ${limite}` : ''}. Allez récupérer le colis, puis appuyez sur « J’ai récupéré le colis ».`, id);
    await this.sendMail(courier, deliveryEmail({
      firstName: courier.prenom, kicker: 'NOUVELLE COURSE', title: `Course ${described.commande.reference}`,
      intro: `${ctx.service.nom} vous a attribué une livraison.`,
      lines: [['Commande', described.commande.reference], ['Client', described.client.nom || '—'], ...(limite ? [['À livrer au plus tard', limite] as [string, string]] : []), ['Récupération', described.boutiques.map((shop) => shop.nom).join(', ') || '—']],
    }));
    return described;
  }

  // ---------------------------------------------------------------- gestionnaire : livreurs

  async listCouriers(ctx: ManagerContext) {
    const couriers = await this.dataSource.getRepository(Livreur).find({ where: { serviceLivraisonId: ctx.service.id }, relations: { utilisateur: true }, order: { createdAt: 'DESC' } });
    if (!couriers.length) return [];
    const ids = couriers.map((courier) => courier.id);
    const rows = await this.dataSource.getRepository(Livraison).createQueryBuilder('livraison')
      .select('livraison.livreurId', 'livreurId')
      .addSelect(`SUM(CASE WHEN livraison.statut IN ('attribuee','recuperee','en_route') THEN 1 ELSE 0 END)`, 'enCours')
      .addSelect(`SUM(CASE WHEN livraison.statut IN ('recuperee','en_route') THEN 1 ELSE 0 END)`, 'commencees')
      .addSelect(`SUM(CASE WHEN livraison.statut = 'livree' THEN 1 ELSE 0 END)`, 'livrees')
      .where('livraison.livreurId IN (:...ids)', { ids }).groupBy('livraison.livreurId')
      .getRawMany<{ livreurId: number; enCours: string; commencees: string; livrees: string }>();
    return couriers.map((courier) => this.courierView(courier, rows.find((row) => Number(row.livreurId) === courier.id)));
  }

  async createCourier(ctx: ManagerContext, input: CourierInput, photo?: string) {
    const livreur = await this.dataSource.transaction(async (manager) => {
      const user = await this.createAccount(manager, input, UserRole.LIVREUR, ctx.service.id, photo);
      return manager.save(Livreur, manager.create(Livreur, {
        utilisateurId: user.id, utilisateur: user, serviceLivraisonId: ctx.service.id,
        vehicule: text(input.vehicule, 40) || 'moto', immatriculation: text(input.immatriculation, 30) || null,
        statut: 'actif', disponible: false, creeParId: ctx.user.id,
      }));
    });
    return this.courierView(livreur);
  }

  async updateCourier(ctx: ManagerContext, id: number, input: CourierInput, photo?: string) {
    return this.dataSource.transaction(async (manager) => {
      const livreur = await manager.findOne(Livreur, { where: { id, serviceLivraisonId: ctx.service.id }, relations: { utilisateur: true } });
      if (!livreur) throw new NotFoundException('Livreur introuvable dans votre service.');
      const user = livreur.utilisateur;
      if (input.prenom !== undefined) user.prenom = text(input.prenom, 80) || user.prenom;
      if (input.nom !== undefined) user.nom = text(input.nom, 80) || user.nom;
      if (input.telephone !== undefined) user.contact = text(input.telephone, 30) ? checkedPhone(input.telephone, user.contact) : user.contact;
      if (input.motDePasse !== undefined && input.motDePasse !== '') {
        if (typeof input.motDePasse !== 'string' || input.motDePasse.length < 8) throw new BadRequestException('Le mot de passe doit contenir au moins 8 caractères.');
        user.password = await bcrypt.hash(input.motDePasse, await bcrypt.genSalt());
      }
      if (photo) user.image = photo;
      await manager.save(Utilisateur, user);
      if (input.vehicule !== undefined) livreur.vehicule = text(input.vehicule, 40) || livreur.vehicule;
      if (input.immatriculation !== undefined) livreur.immatriculation = text(input.immatriculation, 30) || null;
      if (input.statut === 'actif' || input.statut === 'suspendu') {
        livreur.statut = input.statut as LivreurStatut;
        if (livreur.statut === 'suspendu') livreur.disponible = false;
      }
      return this.courierView(await manager.save(Livreur, livreur));
    });
  }

  // ---------------------------------------------------------------- gestionnaire : statistiques

  async statistics(ctx: ManagerContext, periodRaw: unknown) {
    const period = periodRaw === 'mois' || periodRaw === 'annee' ? periodRaw : 'semaine';
    const now = new Date();
    const { previousStart } = periodBounds(period, now);
    const deliveries = await this.dataSource.getRepository(Livraison).createQueryBuilder('livraison')
      .where('livraison.serviceLivraisonId = :serviceId', { serviceId: ctx.service.id })
      .andWhere('(COALESCE(livraison.priseEnChargeAt, livraison.createdAt) >= :start OR COALESCE(livraison.livreeAt, livraison.updatedAt) >= :start)', { start: previousStart })
      .getMany();
    const stats = computeStatistics(deliveries, period, now);
    const couriers = stats.livreurs.length ? await this.dataSource.getRepository(Livreur).find({ where: { id: In(stats.livreurs.map((row) => row.id)) }, relations: { utilisateur: true } }) : [];
    return {
      ...stats,
      livreurs: stats.livreurs.map((row) => {
        const user = couriers.find((item) => item.id === row.id)?.utilisateur;
        return { ...row, nom: user ? `${user.prenom} ${user.nom}`.trim() : 'Livreur', image: user?.image ?? null };
      }),
    };
  }

  /** Portefeuille : ce que chaque livraison terminée a rapporté, et les gains récents. */
  async earnings(ctx: ManagerContext) {
    const now = new Date();
    const since = (days: number) => { const date = new Date(now); date.setHours(0, 0, 0, 0); date.setDate(date.getDate() - days); return date; };
    const paid = () => this.dataSource.getRepository(Livraison).createQueryBuilder('livraison')
      .where('livraison.serviceLivraisonId = :serviceId AND livraison.statut = :statut AND livraison.frais > 0', { serviceId: ctx.service.id, statut: 'livree' });
    const sum = async (start: Date) => Number((await paid().select('COALESCE(SUM(livraison.frais), 0)', 'total')
      .andWhere('COALESCE(livraison.livreeAt, livraison.updatedAt) >= :start', { start }).getRawOne<{ total: string }>())?.total ?? 0);
    const [aujourdhui, semaine, mois, deliveries] = await Promise.all([
      sum(since(0)), sum(since(6)), sum(since(29)), paid().orderBy('livraison.livreeAt', 'DESC', 'NULLS LAST').take(200).getMany(),
    ]);
    const views = await this.describe(deliveries);
    return {
      periodes: { aujourdhui, semaine, mois },
      gains: views.map((view, index) => {
        const date = deliveries[index].livreeAt ?? deliveries[index].updatedAt;
        const available = new Date(date.getTime() + RETRAIT_DELAI_HEURES * 3600_000);
        return { id: view.id, reference: view.commande.reference, livreur: view.livreur?.nom ?? null, montant: view.frais, date, disponibleLe: available > now ? available : null };
      }),
    };
  }

  // ---------------------------------------------------------------- livreur (site et app)

  async courierDeliveries(ctx: CourierContext) {
    const deliveries = await this.dataSource.getRepository(Livraison).find({
      where: { livreurId: ctx.livreur.id, statut: In([...IN_PROGRESS, 'livree']) }, order: { updatedAt: 'DESC' }, take: 50,
    });
    return { livreur: this.courierView({ ...ctx.livreur, utilisateur: ctx.user }), livraisons: await this.describe(deliveries) };
  }

  async setAvailability(ctx: CourierContext, available: unknown) {
    ctx.livreur.disponible = available === true;
    await this.dataSource.getRepository(Livreur).update(ctx.livreur.id, { disponible: ctx.livreur.disponible });
    return { disponible: ctx.livreur.disponible };
  }

  async advance(ctx: CourierContext, id: number, next: unknown) {
    const delivery = await this.dataSource.getRepository(Livraison).findOne({ where: { id, livreurId: ctx.livreur.id } });
    if (!delivery) throw new NotFoundException('Livraison introuvable.');
    if (!COURIER_STEPS[delivery.statut]?.includes(next as LivraisonStatut)) throw new BadRequestException('Cette étape n’est pas possible pour cette livraison.');
    const now = new Date();
    const pickedUp = delivery.statut === 'attribuee';
    const changes: Partial<Livraison> = { ...(pickedUp ? { recupereeAt: now } : {}), ...(next === 'en_route' ? { statut: 'en_route', enRouteAt: now } : { statut: 'recuperee' }) };
    const result = await this.dataSource.getRepository(Livraison).update({ id, livreurId: ctx.livreur.id, statut: delivery.statut }, changes);
    if (!result.affected) throw new ConflictException('La livraison a changé entre-temps.');
    const [view] = await this.describe([{ ...delivery, ...changes } as Livraison]);
    if (next === 'recuperee') await this.notifyCustomer(delivery, `livraison-${id}-recuperee`, 'delivery_picked_up', 'Colis récupéré',
      `${ctx.user.prenom} a récupéré votre commande ${view.commande.reference}. Suivez sa position en direct sur la carte.`);
    if (pickedUp) await this.notifyManagers(ctx.service.id, `livraison-${id}-commencee`, 'delivery_started', 'Livraison commencée',
      `${ctx.user.prenom} ${ctx.user.nom} a récupéré le colis de la commande ${view.commande.reference}.`, id);
    if (next === 'en_route') await this.notifyCustomer(delivery, `livraison-${id}-en-route`, 'delivery_on_way', 'Votre livreur arrive',
      `${ctx.user.prenom} ${pickedUp ? 'a récupéré votre colis et arrive' : 'est en route'} avec votre commande ${view.commande.reference}. Suivez-le en direct sur la carte. À son arrivée, montrez-lui le code de remise affiché dans « Mes commandes ».`);
    return view;
  }

  // ---------------------------------------------------------------- suivi en direct

  /** Dernier envoi de l'application par livreur : elle passe avant une page web restée ouverte ailleurs. */
  private readonly lastFromApp = new Map<number, number>();

  /** Enregistre la position sur chaque colis que le livreur a en main ; rien n'est gardé s'il n'en a pas. */
  async savePosition(ctx: CourierContext, point: Point, known?: unknown, fromWeb = false) {
    const autreAppareil = fromWeb && Date.now() - (this.lastFromApp.get(ctx.livreur.id) ?? 0) < APP_PRIORITY_MS;
    if (autreAppareil) return { suivies: [], livraisonId: null, ...this.trajetView(null), autreAppareil };
    if (!fromWeb) this.lastFromApp.set(ctx.livreur.id, Date.now());
    // SQL direct : « updatedAt » ne doit pas bouger toutes les 5 s, il sert à trier les courses.
    const [rows] = await this.dataSource.query(
      `UPDATE "livraison" SET "positionLatitude" = $1, "positionLongitude" = $2, "positionAt" = now()
        WHERE "livreurId" = $3 AND statut = ANY($4) RETURNING id, statut, latitude, longitude, "enRouteAt"`,
      [point.latitude, point.longitude, ctx.livreur.id, TRACKED],
    ) as [Array<{ id: number; statut: LivraisonStatut; latitude: number | null; longitude: number | null; enRouteAt: Date | null }>, number];
    // Trajet à montrer au livreur : la dernière course qu'il a commencée, ou la seule qu'il ait.
    const onWay = rows.filter((row) => row.statut === 'en_route').sort((a, b) => (b.enRouteAt?.getTime() ?? 0) - (a.enRouteAt?.getTime() ?? 0));
    const target = onWay[0] ?? (rows.length === 1 ? rows[0] : null);
    const trajet = target && target.latitude != null && target.longitude != null
      ? await trajetRestant(target.id, point, { latitude: target.latitude, longitude: target.longitude }) : null;
    return { suivies: rows.map((row) => row.id), livraisonId: target?.id ?? null, ...this.trajetView(trajet, known), autreAppareil };
  }

  /** Où est le livreur, pour le client de la commande et lui seul. */
  async customerTracking(userId: number, id: number, known?: unknown) {
    const delivery = await this.dataSource.getRepository(Livraison).createQueryBuilder('livraison')
      .addSelect(['livraison.positionLatitude', 'livraison.positionLongitude', 'livraison.positionAt'])
      .innerJoin(Vente, 'sale', 'sale.id = livraison.venteId')
      .where('livraison.id = :id AND sale.utilisateurId = :userId', { id, userId }).getOne();
    if (!delivery) throw new NotFoundException('Livraison introuvable.');
    return this.trackingView(delivery, known);
  }

  /** Le même suivi pour le gestionnaire, seulement sur les livraisons de son service. */
  async managerTracking(ctx: ManagerContext, id: number, known?: unknown) {
    const delivery = await this.dataSource.getRepository(Livraison).createQueryBuilder('livraison')
      .addSelect(['livraison.positionLatitude', 'livraison.positionLongitude', 'livraison.positionAt'])
      .where('livraison.id = :id AND livraison.serviceLivraisonId = :serviceId', { id, serviceId: ctx.service.id }).getOne();
    if (!delivery) throw new NotFoundException('Livraison introuvable dans votre service.');
    return this.trackingView(delivery, known);
  }

  private async trackingView(delivery: Livraison, known?: unknown) {
    const destination = delivery.latitude != null && delivery.longitude != null ? { latitude: delivery.latitude, longitude: delivery.longitude } : null;
    const position = TRACKED.includes(delivery.statut) && delivery.positionLatitude != null && delivery.positionLongitude != null && delivery.positionAt
      ? { latitude: delivery.positionLatitude, longitude: delivery.positionLongitude } : null;
    if (!position) return { statut: delivery.statut, destination, position: null, ageSecondes: null, autresCourses: false, ...this.trajetView(null) };
    // Avec d'autres colis en main, il peut s'arrêter ailleurs avant : on n'annonce pas de durée.
    const others = await this.dataSource.getRepository(Livraison).count({ where: { livreurId: delivery.livreurId!, statut: In(TRACKED) } }) > 1;
    const trajet = destination && !others ? await trajetRestant(delivery.id, position, destination) : null;
    return {
      statut: delivery.statut, destination, position,
      ageSecondes: Math.max(0, Math.round((Date.now() - delivery.positionAt!.getTime()) / 1000)),
      autresCourses: others, ...this.trajetView(trajet, known),
    };
  }

  /** Le tracé est long : on ne le renvoie que s'il a changé depuis la version connue de l'appelant. */
  private trajetView(trajet: TrajetRestant | null, known?: unknown) {
    return {
      arrivee: trajet ? { distanceKm: trajet.distanceKm, minutes: trajet.minutes } : null,
      trajetVersion: trajet?.version ?? null,
      trajet: trajet && String(known) !== String(trajet.version) ? trajet.points : null,
    };
  }

  /**
   * Remise au client : le livreur scanne le QR du client (ou tape ses 6 chiffres). La livraison passe à « livrée »,
   * les frais entrent dans la caisse du service et l'argent des vendeurs est débloqué, car le client a bien reçu sa commande.
   */
  async handOver(ctx: CourierContext, id: number, raw: unknown) {
    const input = typeof raw === 'string' ? raw.trim() : '';
    let code = input.replace(/\s/g, '');
    if (input.startsWith(`${QR_PREFIX}:`)) {
      const [, qrId, qrCode] = input.split(':');
      if (Number(qrId) !== id) throw new BadRequestException('Ce QR concerne une autre commande. Vérifiez que vous êtes chez le bon client.');
      code = qrCode ?? '';
    }
    if (!/^\d{6}$/.test(code)) throw new BadRequestException('Scannez le QR du client ou tapez les 6 chiffres de son code.');
    const repo = this.dataSource.getRepository(Livraison);
    const delivery = await repo.createQueryBuilder('livraison').addSelect('livraison.codeRemise')
      .where('livraison.id = :id AND livraison.livreurId = :livreurId', { id, livreurId: ctx.livreur.id }).getOne();
    if (!delivery) throw new NotFoundException('Livraison introuvable.');
    if (delivery.statut === 'livree') throw new ConflictException('Cette livraison est déjà confirmée.');
    if (delivery.statut !== 'recuperee' && delivery.statut !== 'en_route') throw new BadRequestException('Récupérez d’abord le colis à la boutique.');
    if (delivery.tentativesCode >= MAX_CODE_TRIES) throw new ForbiddenException('Trop de codes faux pour cette livraison. Appelez votre gestionnaire.');
    if (!delivery.codeRemise || delivery.codeRemise !== code) {
      await repo.increment({ id }, 'tentativesCode', 1);
      const left = MAX_CODE_TRIES - delivery.tentativesCode - 1;
      throw new BadRequestException(left > 0 ? `Code incorrect. Encore ${left} essai${left > 1 ? 's' : ''}.` : 'Code incorrect. Le code est maintenant bloqué : appelez votre gestionnaire.');
    }
    const now = new Date();
    const released = await this.dataSource.transaction(async (manager) => {
      const result = await manager.update(Livraison, { id, livreurId: ctx.livreur.id, statut: delivery.statut }, { statut: 'livree', livreeAt: now, codeRemise: null, positionLatitude: null, positionLongitude: null, positionAt: null });
      if (!result.affected) throw new ConflictException('La livraison a changé entre-temps.');
      const remises = await manager.find(VenteRemise, { where: { venteId: delivery.venteId, statut: 'bloquee' } });
      if (remises.length) await manager.update(VenteRemise, { id: In(remises.map((remise) => remise.id)), statut: 'bloquee' }, { statut: 'liberee', qrTokenHash: null, dateRemise: now });
      return remises;
    });
    oublierTrajet(id);
    const [view] = await this.describe([{ ...delivery, statut: 'livree', livreeAt: now } as Livraison]);
    const sale = await this.dataSource.getRepository(Vente).findOne({ where: { id: delivery.venteId } });
    try {
      if (sale?.utilisateurId) for (const remise of released) await this.notifications.notifyHandoverConfirmed(sale.id, sale.utilisateurId, remise.commercantId, remise.montant);
      await this.notifyCustomer(delivery, `livraison-${id}-livree`, 'delivery_done', 'Commande livrée', `Votre commande ${view.commande.reference} est livrée. Merci d’avoir choisi Orion !`);
      await this.notifyManagers(ctx.service.id, `livraison-${id}-livree`, 'delivery_done', 'Livraison terminée',
        `${ctx.user.prenom} ${ctx.user.nom} a livré la commande ${view.commande.reference}.`, id);
    } catch (error) {
      this.logger.warn(`Notifications de remise non envoyées : ${error instanceof Error ? error.message : String(error)}`);
    }
    return view;
  }

  // ---------------------------------------------------------------- client

  /** Livraisons du client connecté, avec le code de remise à montrer au livreur tant que la commande n'est pas livrée. */
  async customerDeliveries(userId: number) {
    const deliveries = await this.dataSource.getRepository(Livraison).createQueryBuilder('livraison').addSelect('livraison.codeRemise')
      .innerJoin(Vente, 'sale', 'sale.id = livraison.venteId')
      .where('sale.utilisateurId = :userId AND livraison.statut <> :annulee', { userId, annulee: 'annulee' })
      .orderBy('livraison.createdAt', 'DESC').take(50).getMany();
    const views = await this.describe(deliveries, true);
    const serviceIds = [...new Set(deliveries.map((delivery) => delivery.serviceLivraisonId).filter((value): value is number => Boolean(value)))];
    const services = serviceIds.length ? await this.dataSource.getRepository(ServiceLivraison).find({ where: { id: In(serviceIds) } }) : [];
    return Promise.all(deliveries.map(async (delivery, index) => {
      const view = views[index];
      const service = services.find((item) => item.id === delivery.serviceLivraisonId);
      // Le code n'apparaît qu'une fois un livreur choisi : avant, personne ne peut venir le scanner.
      const showCode = Boolean(delivery.codeRemise) && IN_PROGRESS.includes(delivery.statut);
      const qrContent = showCode ? `${QR_PREFIX}:${delivery.id}:${delivery.codeRemise}` : null;
      return {
        id: delivery.id, venteId: delivery.venteId, reference: view.commande.reference, statut: delivery.statut, dates: view.dates,
        service: service ? { nom: service.nom, logo: service.logo, telephone: service.telephone } : null,
        livreur: view.livreur,
        frais: delivery.frais + delivery.fraisOrion, distanceKm: delivery.distanceKm, livraisonSouhaitee: view.livraisonSouhaitee,
        codeRemise: showCode ? delivery.codeRemise : null,
        qrDataUrl: qrContent ? await QRCode.toDataURL(qrContent, { errorCorrectionLevel: 'M', margin: 2, width: 320 }) : null,
      };
    }));
  }

  // ---------------------------------------------------------------- outils

  private async notifyCustomer(delivery: Livraison, eventKey: string, type: string, title: string, message: string) {
    try {
      const sale = await this.dataSource.getRepository(Vente).findOne({ where: { id: delivery.venteId } });
      if (sale?.utilisateurId) await this.notifications.notifyDeliveryEvent(sale.utilisateurId, eventKey, type, title, message, delivery.id);
    } catch (error) {
      this.logger.warn(`Notification client non envoyée : ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async notifyManagers(serviceId: number, eventKey: string, type: string, title: string, message: string, id: number) {
    try {
      const managers = await this.dataSource.getRepository(Utilisateur).find({ where: { role: UserRole.GESTIONNAIRE_LIVRAISON, serviceLivraisonId: serviceId } });
      for (const manager of managers) await this.notifications.notifyDeliveryEvent(manager.id, eventKey, type, title, message, id);
    } catch (error) {
      this.logger.warn(`Notification gestionnaire non envoyée : ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async mine(ctx: ManagerContext, id: number) {
    const delivery = await this.dataSource.getRepository(Livraison).findOne({ where: { id, serviceLivraisonId: ctx.service.id } });
    if (!delivery) throw new NotFoundException('Livraison introuvable dans votre service.');
    return delivery;
  }

  /** Ajoute commande, client, boutiques et livreur. Dans la file commune, le téléphone du client reste masqué. */
  private async describe(deliveries: Livraison[], masked = false) {
    if (!deliveries.length) return [];
    const sales = await this.dataSource.getRepository(Vente).createQueryBuilder('sale')
      .leftJoinAndSelect('sale.produits', 'produit')
      .addSelect(['sale.clientPrenom', 'sale.clientNom', 'sale.clientTelephone'])
      .where('sale.id IN (:...ids)', { ids: deliveries.map((delivery) => delivery.venteId) })
      .getMany();
    const courierIds = [...new Set(deliveries.map((delivery) => delivery.livreurId).filter((value): value is number => Boolean(value)))];
    const couriers = courierIds.length ? await this.dataSource.getRepository(Livreur).find({ where: { id: In(courierIds) }, relations: { utilisateur: true } }) : [];
    const shopRows = sales.length ? await this.dataSource.query(
      `SELECT DISTINCT vp."venteId" AS "venteId", b.id AS id, b.nom AS nom, b.address AS adresse, b.location AS localisation, b.latitude AS latitude, b.longitude AS longitude
         FROM vente_produit vp JOIN produit p ON p.id = vp."produitId" ${SHOP_OF_PRODUCT}
        WHERE vp."venteId" = ANY($1)`,
      [sales.map((sale) => sale.id)],
    ) as ShopRow[] : [];
    const remises = sales.length ? await this.dataSource.getRepository(VenteRemise).find({ where: { venteId: In(sales.map((item) => item.id)) } }) : [];
    return deliveries.map((delivery) => {
      const sale = sales.find((item) => item.id === delivery.venteId);
      const courier = couriers.find((item) => item.id === delivery.livreurId);
      return {
        id: delivery.id,
        statut: delivery.statut,
        frais: delivery.frais,
        fraisOrion: delivery.fraisOrion,
        distanceKm: delivery.distanceKm,
        livraisonSouhaitee: delivery.livraisonSouhaitee ?? null,
        adresse: delivery.adresse,
        point: delivery.latitude != null && delivery.longitude != null ? { latitude: delivery.latitude, longitude: delivery.longitude } : null,
        serviceLivraisonId: delivery.serviceLivraisonId,
        dates: { creee: delivery.createdAt, priseEnCharge: delivery.priseEnChargeAt, attribuee: delivery.attribueeAt, recuperee: delivery.recupereeAt, enRoute: delivery.enRouteAt, livree: delivery.livreeAt },
        commande: {
          id: delivery.venteId,
          reference: sale?.reference || `#${delivery.venteId}`,
          montant: Number(sale?.prix_total ?? 0),
          articles: (sale?.produits ?? []).map((product) => product.nom),
          lignes: orderLines(remises.filter((remise) => remise.venteId === delivery.venteId), sale?.produits ?? []),
        },
        client: {
          nom: `${sale?.clientPrenom ?? ''} ${sale?.clientNom ?? ''}`.trim(),
          telephone: masked ? null : sale?.clientTelephone ?? null,
        },
        /** Où récupérer le colis (adresse et lien Maps de chaque boutique concernée). */
        boutiques: shopRows.filter((row) => Number(row.venteId) === delivery.venteId)
          .map((row) => {
            const point = shopPoint(row);
            return { id: Number(row.id), nom: row.nom, adresse: row.adresse, localisation: point ? mapsLink(point) : row.localisation, point };
          }),
        livreur: courier ? { id: courier.id, nom: `${courier.utilisateur.prenom} ${courier.utilisateur.nom}`.trim(), telephone: courier.utilisateur.contact, image: courier.utilisateur.image ?? null } : null,
      };
    });
  }

  private courierView(livreur: Livreur, counts?: { enCours: string; commencees: string; livrees: string }) {
    const user = livreur.utilisateur;
    return {
      id: livreur.id,
      utilisateurId: livreur.utilisateurId,
      prenom: user?.prenom ?? '',
      nom: user?.nom ?? '',
      email: user?.email ?? '',
      telephone: user?.contact ?? '',
      image: user?.image ?? null,
      vehicule: livreur.vehicule,
      immatriculation: livreur.immatriculation,
      statut: livreur.statut,
      disponible: livreur.disponible,
      livraisonsEnCours: Number(counts?.enCours ?? 0),
      /** Parmi celles en cours : le livreur a déjà récupéré le colis. */
      livraisonsCommencees: Number(counts?.commencees ?? 0),
      livraisonsTerminees: Number(counts?.livrees ?? 0),
      createdAt: livreur.createdAt,
    };
  }

  /**
   * Crée un compte de connexion. Livreur : mot de passe choisi par son gestionnaire. Gestionnaire : il choisit
   * lui-même son mot de passe, avec le lien personnel reçu à la création.
   */
  private async createAccount(manager: EntityManager, input: AccountInput, role: UserRole, serviceId: number, image?: string) {
    const prenom = text(input.prenom, 80);
    const nom = text(input.nom, 80);
    const email = text(input.email, 160).toLowerCase();
        if (!prenom || !nom) throw new BadRequestException('Indiquez le prénom et le nom.');
    if (!EMAIL_RE.test(email)) throw new BadRequestException('Indiquez une adresse e-mail valide : elle sert d’identifiant de connexion.');
    if (!text(input.telephone, 30)) throw new BadRequestException('Indiquez un numéro de téléphone.');
    const telephone = checkedPhone(input.telephone);
    if (typeof input.motDePasse !== 'string' || input.motDePasse.length < 8) throw new BadRequestException('Le mot de passe doit contenir au moins 8 caractères.');
    const taken = await manager.getRepository(Utilisateur).createQueryBuilder('user').where('LOWER(TRIM(user.email)) = :email', { email }).getExists();
    if (taken) throw new ConflictException('Cette adresse e-mail est déjà utilisée par un autre compte.');
    try {
      return await manager.save(Utilisateur, manager.create(Utilisateur, {
        prenom, nom, email, contact: telephone, role, serviceLivraisonId: serviceId, ...(image ? { image } : {}),
        doitChangerMotDePasse: role === UserRole.GESTIONNAIRE_LIVRAISON,
        password: await bcrypt.hash(input.motDePasse, await bcrypt.genSalt()),
      }));
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') throw new ConflictException('Cette adresse e-mail est déjà utilisée par un autre compte.');
      throw error;
    }
  }

  private async sendMail(user: Pick<Utilisateur, 'email'>, message: { subject: string; html: string; text: string }) {
    if (!user.email) return;
    try { await this.mail.send({ to: user.email, ...message }); }
    catch (error) { this.logger.warn(`E-mail de livraison non envoyé : ${error instanceof Error ? error.message : String(error)}`); }
  }
}
