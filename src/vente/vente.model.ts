import { Column, Entity, PrimaryGeneratedColumn, ManyToOne, JoinColumn, ManyToMany, JoinTable } from "typeorm";
import { Utilisateur } from "../utilisateur/utilisateur.model";
import { Produit } from "../produit/produit.model";

@Entity()
export class Vente {

  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => Utilisateur, { nullable: true })
  @JoinColumn({ name: 'utilisateurId' })
  utilisateur!: Utilisateur | null;

  @Column({ type: 'integer', nullable: true })
  utilisateurId!: number | null;

  @Column({ type: 'text', nullable: true, select: false })
  clientPrenom!: string | null;

  @Column({ type: 'text', nullable: true, select: false })
  clientNom!: string | null;

  @Column({ type: 'text', nullable: true, select: false })
  clientEmail!: string | null;

  @Column({ type: 'text', nullable: true, select: false })
  clientTelephone!: string | null;

  @Column({ type: 'text', nullable: true, select: false })
  adresseLivraison!: string | null;

  /** retrait : le client récupère en boutique ; livraison : un livreur Orion lui apporte la commande. */
  @Column({ type: 'varchar', length: 20, default: 'retrait' })
  modeLivraison!: 'retrait' | 'livraison';

  /** Point de livraison choisi sur la carte. */
  @Column({ type: 'double precision', nullable: true, select: false })
  livraisonLatitude!: number | null;

  @Column({ type: 'double precision', nullable: true, select: false })
  livraisonLongitude!: number | null;

  /** Livraison : jour au plus tard choisi par le client (AAAA-MM-JJ). */
  @Column({ type: 'date', nullable: true })
  livraisonSouhaitee!: string | null;

  /** Distance estimée par la route, boutiques → client. */
  @Column({ type: 'float', nullable: true })
  distanceKm!: number | null;

  /** Frais de livraison payés par le client (inclus dans prix_total) : part du service + part Orion. */
  @Column({ type: 'integer', default: 0 })
  fraisLivraison!: number;

  @Column({ type: 'integer', default: 0 })
  fraisOrion!: number;

  @Column({ type: 'integer', nullable: true })
  liveSessionId!: number | null;

  @ManyToMany(() => Produit)
  @JoinTable({
    name: 'vente_produit',
    joinColumn: { name: 'venteId', referencedColumnName: 'id' },
    inverseJoinColumn: { name: 'produitId', referencedColumnName: 'id' }
  })
  produits!: Produit[];

  @Column('simple-array')
  quantites!: number[];

  @Column('simple-array', { nullable: true })
  prix_unitaires!: number[] | null;

  // @Column({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  @Column()
  date_achat!: Date;

  @Column('float')
  prix_total!: number;

  @Column()
  reference!: string;

  @Column({ default: 'en_cours' })
  statut!: string;
}
