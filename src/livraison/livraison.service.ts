import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull } from 'typeorm';
import * as bcrypt from 'bcrypt';
import * as QRCode from 'qrcode';
import { randomInt } from 'crypto';
import { Utilisateur, UserRole } from '../utilisateur/utilisateur.model';
import { Vente } from '../vente/vente.model';
import { VenteRemise } from '../vente/vente-remise.model';
import { NotificationService } from '../notification/notification.service';
import { MailService, deliveryEmail } from '../mail/mail.service';
import { ServiceLivraison } from './service-livraison.model';
import { Livreur, type LivreurStatut } from './livreur.model';
import { Livraison, type LivraisonStatut } from './livraison.model';
import { computeSoldesLivraison } from './livraison-balance';
import { ParametrePlateforme } from '../plateforme/parametre-plateforme.model';
import { GRILLE_PAR_DEFAUT, isNight, mapsLink, pointFromMapsLink, priceFor, routeKm, routeOrder, validateGrille, type GrilleLivraison, type Point } from './tarif-livraison';

export type ManagerContext = { user: Utilisateur; service: ServiceLivraison };
export type CourierContext = { user: Utilisateur; service: ServiceLivraison; livreur: Livreur };

type AccountInput = { prenom?: unknown; nom?: unknown; email?: unknown; telephone?: unknown; motDePasse?: unknown };
type ServiceInput = { nom?: unknown; telephone?: unknown; email?: unknown; adresse?: unknown; statut?: unknown };
type CourierInput = AccountInput & { vehicule?: unknown; immatriculation?: unknown; statut?: unknown };

/** Filtres de la liste des livraisons côté gestionnaire. */
export const DELIVERY_FILTERS = ['file', 'a_attribuer', 'en_cours', 'livrees', 'toutes'] as const;
export type DeliveryFilter = (typeof DELIVERY_FILTERS)[number];

const IN_PROGRESS: LivraisonStatut[] = ['attribuee', 'recuperee', 'en_route'];
/** Étapes que le livreur déclare lui-même ; « livree » viendra du scan du QR. */
const COURIER_STEPS: Partial<Record<LivraisonStatut, LivraisonStatut>> = { attribuee: 'recuperee', recuperee: 'en_route' };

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
      select: { id: true, prenom: true, nom: true, email: true, contact: true, serviceLivraisonId: true },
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
        .map(({ id, prenom, nom, email, contact }) => ({ id, prenom, nom, email, telephone: contact })),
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
    service.telephone = text(input.telephone, 30) || null;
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
    const user = await this.createAccount(this.dataSource.manager, input, UserRole.GESTIONNAIRE_LIVRAISON, serviceId);
    return { id: user.id, prenom: user.prenom, nom: user.nom, email: user.email, telephone: user.contact };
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
    const distanceKm = routeKm(placed, customer);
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
      for (const manager of managers) {
        await this.notifications.notifyDeliveryEvent(manager.id, `livraison-${created}-nouvelle`, 'delivery_new', 'Nouvelle commande à livrer',
          `La commande ${reference} attend un service de livraison. Prenez-la en charge pour l’attribuer à un livreur.`, created);
        await this.sendMail(manager, deliveryEmail({
          firstName: manager.prenom, kicker: 'NOUVELLE LIVRAISON', title: `Commande ${reference} à livrer`,
          intro: 'une nouvelle commande payée attend un service de livraison sur Orion.',
          lines: [['Commande', reference], ['Client', `${sale.clientPrenom ?? ''} ${sale.clientNom ?? ''}`.trim() || '—'], ['Montant', `${Number(sale.prix_total).toLocaleString('fr-FR')} FCFA`]],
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
      repo.count({ where: { serviceLivraisonId: IsNull(), statut: 'a_attribuer' } }),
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
    if (filter === 'file') qb.where('livraison.serviceLivraisonId IS NULL AND livraison.statut = :statut', { statut: 'a_attribuer' });
    else {
      qb.where('livraison.serviceLivraisonId = :serviceId', { serviceId: ctx.service.id });
      if (filter === 'a_attribuer') qb.andWhere('livraison.statut = :statut', { statut: 'a_attribuer' });
      if (filter === 'en_cours') qb.andWhere('livraison.statut IN (:...statuts)', { statuts: IN_PROGRESS });
      if (filter === 'livrees') qb.andWhere('livraison.statut = :statut', { statut: 'livree' });
    }
    const deliveries = await qb.orderBy('livraison.createdAt', 'DESC').take(take).getMany();
    return this.describe(deliveries, filter === 'file');
  }

  /** Le premier service qui clique récupère la livraison (mise à jour conditionnelle : pas de double prise en charge). */
  async claim(ctx: ManagerContext, id: number) {
    const result = await this.dataSource.getRepository(Livraison).createQueryBuilder().update(Livraison)
      .set({ serviceLivraisonId: ctx.service.id, priseEnChargeAt: new Date() })
      .where('id = :id AND "serviceLivraisonId" IS NULL AND statut = :statut', { id, statut: 'a_attribuer' })
      .execute();
    if (!result.affected) {
      const exists = await this.dataSource.getRepository(Livraison).exists({ where: { id } });
      if (!exists) throw new NotFoundException('Livraison introuvable.');
      throw new ConflictException('Cette livraison a déjà été prise en charge par un autre service.');
    }
    return (await this.describe([await this.mine(ctx, id)]))[0];
  }

  async assign(ctx: ManagerContext, id: number, livreurIdRaw: unknown) {
    const livreurId = Number(livreurIdRaw);
    if (!Number.isSafeInteger(livreurId) || livreurId <= 0) throw new BadRequestException('Choisissez un livreur.');
    const livreur = await this.dataSource.getRepository(Livreur).findOne({ where: { id: livreurId, serviceLivraisonId: ctx.service.id }, relations: { utilisateur: true } });
    if (!livreur) throw new NotFoundException('Ce livreur ne fait pas partie de votre service.');
    if (livreur.statut !== 'actif') throw new BadRequestException('Ce livreur est suspendu.');
    const delivery = await this.mine(ctx, id);
    if (!['a_attribuer', 'attribuee'].includes(delivery.statut)) throw new BadRequestException('Le colis a déjà été récupéré : la livraison ne peut plus changer de livreur.');
    const result = await this.dataSource.getRepository(Livraison).createQueryBuilder().update(Livraison)
      .set({ livreurId: livreur.id, statut: 'attribuee', attribueeAt: new Date(), attribueeParId: ctx.user.id })
      .where('id = :id AND "serviceLivraisonId" = :serviceId AND statut IN (:...statuts)', { id, serviceId: ctx.service.id, statuts: ['a_attribuer', 'attribuee'] })
      .execute();
    if (!result.affected) throw new ConflictException('La livraison a changé entre-temps. Actualisez la page.');
    const [described] = await this.describe([await this.mine(ctx, id)]);
    const courier = livreur.utilisateur;
    await this.notifications.notifyDeliveryEvent(courier.id, `livraison-${id}-attribuee-${livreur.id}-${Date.now()}`, 'delivery_assigned', 'Nouvelle course',
      `La commande ${described.commande.reference} vous est attribuée. Récupérez le colis puis indiquez votre départ dans l’app.`, id);
    await this.sendMail(courier, deliveryEmail({
      firstName: courier.prenom, kicker: 'NOUVELLE COURSE', title: `Course ${described.commande.reference}`,
      intro: `${ctx.service.nom} vous a attribué une livraison.`,
      lines: [['Commande', described.commande.reference], ['Client', described.client.nom || '—'], ['Récupération', described.boutiques.map((shop) => shop.nom).join(', ') || '—']],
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
      .addSelect(`SUM(CASE WHEN livraison.statut = 'livree' THEN 1 ELSE 0 END)`, 'livrees')
      .where('livraison.livreurId IN (:...ids)', { ids }).groupBy('livraison.livreurId')
      .getRawMany<{ livreurId: number; enCours: string; livrees: string }>();
    return couriers.map((courier) => this.courierView(courier, rows.find((row) => Number(row.livreurId) === courier.id)));
  }

  async createCourier(ctx: ManagerContext, input: CourierInput) {
    const livreur = await this.dataSource.transaction(async (manager) => {
      const user = await this.createAccount(manager, input, UserRole.LIVREUR, ctx.service.id);
      return manager.save(Livreur, manager.create(Livreur, {
        utilisateurId: user.id, utilisateur: user, serviceLivraisonId: ctx.service.id,
        vehicule: text(input.vehicule, 40) || 'moto', immatriculation: text(input.immatriculation, 30) || null,
        statut: 'actif', disponible: false, creeParId: ctx.user.id,
      }));
    });
    return this.courierView(livreur);
  }

  async updateCourier(ctx: ManagerContext, id: number, input: CourierInput) {
    return this.dataSource.transaction(async (manager) => {
      const livreur = await manager.findOne(Livreur, { where: { id, serviceLivraisonId: ctx.service.id }, relations: { utilisateur: true } });
      if (!livreur) throw new NotFoundException('Livreur introuvable dans votre service.');
      const user = livreur.utilisateur;
      if (input.prenom !== undefined) user.prenom = text(input.prenom, 80) || user.prenom;
      if (input.nom !== undefined) user.nom = text(input.nom, 80) || user.nom;
      if (input.telephone !== undefined) user.contact = text(input.telephone, 30) || user.contact;
      if (input.motDePasse !== undefined && input.motDePasse !== '') {
        if (typeof input.motDePasse !== 'string' || input.motDePasse.length < 8) throw new BadRequestException('Le mot de passe doit contenir au moins 8 caractères.');
        user.password = await bcrypt.hash(input.motDePasse, await bcrypt.genSalt());
      }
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
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    if (period === 'semaine') start.setDate(start.getDate() - 6);
    if (period === 'mois') start.setDate(start.getDate() - 29);
    if (period === 'annee') { start.setMonth(start.getMonth() - 11, 1); }

    const deliveries = await this.dataSource.getRepository(Livraison).createQueryBuilder('livraison')
      .where('livraison.serviceLivraisonId = :serviceId AND COALESCE(livraison.priseEnChargeAt, livraison.createdAt) >= :start', { serviceId: ctx.service.id, start })
      .getMany();

    const bucketKey = (date: Date) => period === 'annee'
      ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
      : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const buckets = new Map<string, { periode: string; livrees: number; recues: number; frais: number }>();
    const cursor = new Date(start);
    while (cursor <= now) {
      const key = bucketKey(cursor);
      buckets.set(key, { periode: key, livrees: 0, recues: 0, frais: 0 });
      if (period === 'annee') cursor.setMonth(cursor.getMonth() + 1); else cursor.setDate(cursor.getDate() + 1);
    }

    let livrees = 0; let annulees = 0; let enCours = 0; let frais = 0; let totalMinutes = 0; let timed = 0;
    const perCourier = new Map<number, number>();
    for (const delivery of deliveries) {
      const received = buckets.get(bucketKey(delivery.priseEnChargeAt ?? delivery.createdAt));
      if (received) received.recues += 1;
      if (delivery.statut === 'livree') {
        livrees += 1; frais += delivery.frais;
        const done = delivery.livreeAt ?? delivery.updatedAt;
        const bucket = buckets.get(bucketKey(done));
        if (bucket) { bucket.livrees += 1; bucket.frais += delivery.frais; }
        const from = delivery.priseEnChargeAt ?? delivery.createdAt;
        const minutes = (done.getTime() - from.getTime()) / 60000;
        if (minutes > 0) { totalMinutes += minutes; timed += 1; }
        if (delivery.livreurId) perCourier.set(delivery.livreurId, (perCourier.get(delivery.livreurId) ?? 0) + 1);
      } else if (delivery.statut === 'annulee') annulees += 1;
      else if (IN_PROGRESS.includes(delivery.statut)) enCours += 1;
    }

    const topIds = [...perCourier.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    const couriers = topIds.length ? await this.dataSource.getRepository(Livreur).find({ where: { id: In(topIds.map(([courierId]) => courierId)) }, relations: { utilisateur: true } }) : [];
    return {
      periode: period,
      depuis: start.toISOString(),
      totaux: { recues: deliveries.length, livrees, enCours, annulees, frais, dureeMoyenneMinutes: timed ? Math.round(totalMinutes / timed) : null },
      serie: [...buckets.values()],
      meilleursLivreurs: topIds.map(([courierId, count]) => {
        const courier = couriers.find((item) => item.id === courierId);
        return { id: courierId, nom: courier ? `${courier.utilisateur.prenom} ${courier.utilisateur.nom}`.trim() : 'Livreur', livrees: count };
      }),
    };
  }

  // ---------------------------------------------------------------- livreur (app mobile, étape suivante)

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
    if (COURIER_STEPS[delivery.statut] !== next) throw new BadRequestException('Cette étape n’est pas possible pour cette livraison.');
    const now = new Date();
    const changes: Partial<Livraison> = next === 'recuperee' ? { statut: 'recuperee', recupereeAt: now } : { statut: 'en_route', enRouteAt: now };
    const result = await this.dataSource.getRepository(Livraison).update({ id, livreurId: ctx.livreur.id, statut: delivery.statut }, changes);
    if (!result.affected) throw new ConflictException('La livraison a changé entre-temps.');
    const [view] = await this.describe([{ ...delivery, ...changes } as Livraison]);
    if (next === 'en_route') await this.notifyCustomer(delivery, `livraison-${id}-en-route`, 'delivery_on_way', 'Votre livreur arrive',
      `${ctx.user.prenom} est en route avec votre commande ${view.commande.reference}. À son arrivée, montrez-lui le code de remise affiché dans « Mes commandes ».`);
    return view;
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
      const result = await manager.update(Livraison, { id, livreurId: ctx.livreur.id, statut: delivery.statut }, { statut: 'livree', livreeAt: now, codeRemise: null });
      if (!result.affected) throw new ConflictException('La livraison a changé entre-temps.');
      const remises = await manager.find(VenteRemise, { where: { venteId: delivery.venteId, statut: 'bloquee' } });
      if (remises.length) await manager.update(VenteRemise, { id: In(remises.map((remise) => remise.id)), statut: 'bloquee' }, { statut: 'liberee', qrTokenHash: null, dateRemise: now });
      return remises;
    });
    const [view] = await this.describe([{ ...delivery, statut: 'livree', livreeAt: now } as Livraison]);
    const sale = await this.dataSource.getRepository(Vente).findOne({ where: { id: delivery.venteId } });
    try {
      if (sale?.utilisateurId) for (const remise of released) await this.notifications.notifyHandoverConfirmed(sale.id, sale.utilisateurId, remise.commercantId, remise.montant);
      await this.notifyCustomer(delivery, `livraison-${id}-livree`, 'delivery_done', 'Commande livrée', `Votre commande ${view.commande.reference} est livrée. Merci d’avoir choisi Orion !`);
      const managers = await this.dataSource.getRepository(Utilisateur).find({ where: { role: UserRole.GESTIONNAIRE_LIVRAISON, serviceLivraisonId: ctx.service.id } });
      for (const manager of managers) await this.notifications.notifyDeliveryEvent(manager.id, `livraison-${id}-livree`, 'delivery_done', 'Livraison terminée',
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
        frais: delivery.frais + delivery.fraisOrion, distanceKm: delivery.distanceKm,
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
    return deliveries.map((delivery) => {
      const sale = sales.find((item) => item.id === delivery.venteId);
      const courier = couriers.find((item) => item.id === delivery.livreurId);
      return {
        id: delivery.id,
        statut: delivery.statut,
        frais: delivery.frais,
        fraisOrion: delivery.fraisOrion,
        distanceKm: delivery.distanceKm,
        adresse: delivery.adresse,
        point: delivery.latitude != null && delivery.longitude != null ? { latitude: delivery.latitude, longitude: delivery.longitude } : null,
        serviceLivraisonId: delivery.serviceLivraisonId,
        dates: { creee: delivery.createdAt, priseEnCharge: delivery.priseEnChargeAt, attribuee: delivery.attribueeAt, recuperee: delivery.recupereeAt, enRoute: delivery.enRouteAt, livree: delivery.livreeAt },
        commande: {
          id: delivery.venteId,
          reference: sale?.reference || `#${delivery.venteId}`,
          montant: Number(sale?.prix_total ?? 0),
          articles: (sale?.produits ?? []).map((product) => product.nom),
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
        livreur: courier ? { id: courier.id, nom: `${courier.utilisateur.prenom} ${courier.utilisateur.nom}`.trim(), telephone: courier.utilisateur.contact } : null,
      };
    });
  }

  private courierView(livreur: Livreur, counts?: { enCours: string; livrees: string }) {
    const user = livreur.utilisateur;
    return {
      id: livreur.id,
      utilisateurId: livreur.utilisateurId,
      prenom: user?.prenom ?? '',
      nom: user?.nom ?? '',
      email: user?.email ?? '',
      telephone: user?.contact ?? '',
      vehicule: livreur.vehicule,
      immatriculation: livreur.immatriculation,
      statut: livreur.statut,
      disponible: livreur.disponible,
      livraisonsEnCours: Number(counts?.enCours ?? 0),
      livraisonsTerminees: Number(counts?.livrees ?? 0),
      createdAt: livreur.createdAt,
    };
  }

  /**
   * Crée un compte de connexion. Livreur : mot de passe choisi par son gestionnaire. Gestionnaire : mot de passe
   * provisoire donné par l'administrateur, que le gestionnaire remplace à sa première connexion.
   */
  private async createAccount(manager: EntityManager, input: AccountInput, role: UserRole, serviceId: number) {
    const prenom = text(input.prenom, 80);
    const nom = text(input.nom, 80);
    const email = text(input.email, 160).toLowerCase();
    const telephone = text(input.telephone, 30);
    if (!prenom || !nom) throw new BadRequestException('Indiquez le prénom et le nom.');
    if (!EMAIL_RE.test(email)) throw new BadRequestException('Indiquez une adresse e-mail valide : elle sert d’identifiant de connexion.');
    if (!telephone) throw new BadRequestException('Indiquez un numéro de téléphone.');
    if (typeof input.motDePasse !== 'string' || input.motDePasse.length < 8) throw new BadRequestException('Le mot de passe doit contenir au moins 8 caractères.');
    const taken = await manager.getRepository(Utilisateur).createQueryBuilder('user').where('LOWER(TRIM(user.email)) = :email', { email }).getExists();
    if (taken) throw new ConflictException('Cette adresse e-mail est déjà utilisée par un autre compte.');
    try {
      return await manager.save(Utilisateur, manager.create(Utilisateur, {
        prenom, nom, email, contact: telephone, role, serviceLivraisonId: serviceId,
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
