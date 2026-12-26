import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * a_attribuer : commande payée, en attente d'un service puis d'un livreur ; attribuee : livreur choisi par le gestionnaire ;
 * recuperee : colis récupéré à la boutique ; en_route : le client peut suivre le livreur ; livree : remise confirmée.
 */
export type LivraisonStatut = 'a_attribuer' | 'attribuee' | 'recuperee' | 'en_route' | 'livree' | 'annulee';

export const LIVRAISON_STATUTS: LivraisonStatut[] = ['a_attribuer', 'attribuee', 'recuperee', 'en_route', 'livree', 'annulee'];

@Entity('livraison')
export class Livraison {
  @PrimaryGeneratedColumn()
  id!: number;

  /** Une seule livraison par commande. */
  @Index({ unique: true })
  @Column({ type: 'integer' })
  venteId!: number;

  /** Service qui a pris la livraison en charge (null : dans la file commune, visible par tous les services). */
  @Index()
  @Column({ type: 'integer', nullable: true })
  serviceLivraisonId!: number | null;

  @Index()
  @Column({ type: 'integer', nullable: true })
  livreurId!: number | null;

  @Index()
  @Column({ type: 'varchar', length: 20, default: 'a_attribuer' })
  statut!: LivraisonStatut;

  /** Lieu de livraison choisi par le client (lien Google Maps ou adresse). */
  @Column({ type: 'text', nullable: true })
  adresse!: string | null;

  /** Point de livraison choisi sur la carte. */
  @Column({ type: 'double precision', nullable: true })
  latitude!: number | null;

  @Column({ type: 'double precision', nullable: true })
  longitude!: number | null;

  /** Jour au plus tard choisi par le client (AAAA-MM-JJ) ; vide pour les commandes d'avant cette option. */
  @Column({ type: 'date', nullable: true })
  livraisonSouhaitee!: string | null;

  @Column({ type: 'float', nullable: true })
  distanceKm!: number | null;

  /** Part du service de livraison, en XOF : entre dans sa caisse à la remise. */
  @Column({ type: 'integer', default: 0 })
  frais!: number;

  /** Part Orion ajoutée au prix payé par le client (déjà créditée à la plateforme au paiement). */
  @Column({ type: 'integer', default: 0 })
  fraisOrion!: number;

  @Column({ type: 'timestamp', nullable: true })
  priseEnChargeAt!: Date | null;

  @Column({ type: 'integer', nullable: true })
  attribueeParId!: number | null;

  @Column({ type: 'timestamp', nullable: true })
  attribueeAt!: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  recupereeAt!: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  enRouteAt!: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  livreeAt!: Date | null;

  /** Code à 6 chiffres que le client montre (QR ou chiffres) et que le livreur scanne pour confirmer la remise. */
  @Column({ type: 'varchar', length: 6, nullable: true, select: false })
  codeRemise!: string | null;

  /** Essais de code faux ; au-delà de la limite le livreur doit passer par son gestionnaire. */
  @Column({ type: 'integer', default: 0 })
  tentativesCode!: number;

  /** Dernière position envoyée par le livreur ; effacée à la remise du colis. Lue seulement par le suivi du client et du gestionnaire. */
  @Column({ type: 'double precision', nullable: true, select: false })
  positionLatitude!: number | null;

  @Column({ type: 'double precision', nullable: true, select: false })
  positionLongitude!: number | null;

  @Column({ type: 'timestamp with time zone', nullable: true, select: false })
  positionAt!: Date | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
