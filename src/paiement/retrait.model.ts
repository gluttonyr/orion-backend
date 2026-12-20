import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** en_cours : montant réservé, payout FedaPay lancé ; envoye : reçu par le commerçant ; echoue : montant rendu au solde. */
export type RetraitStatut = 'en_cours' | 'envoye' | 'echoue';

/** Retrait des gains d'un commerçant vers son Mobile Money (payout FedaPay). */
@Entity('retrait')
export class Retrait {
  @PrimaryGeneratedColumn()
  id!: number;

  @Index()
  @Column()
  commercantId!: number;

  @Index({ unique: true })
  @Column({ length: 40 })
  reference!: string;

  /** Montant en XOF (entier). */
  @Column({ type: 'integer' })
  montant!: number;

  /** Mode FedaPay (ex. togocel, moov_tg). */
  @Column({ length: 40 })
  mode!: string;

  @Column({ length: 30 })
  telephone!: string;

  @Column({ length: 2 })
  pays!: string;

  /** commercant : gains d'un vendeur ; livraison : caisse commune du service de livraison (demandé par un gestionnaire). */
  @Column({ type: 'varchar', length: 20, default: 'commercant' })
  beneficiaire!: 'commercant' | 'livraison';

  /** Service de livraison dont la caisse est débitée (beneficiaire = livraison). */
  @Index()
  @Column({ type: 'integer', nullable: true })
  serviceLivraisonId!: number | null;

  @Column({ type: 'varchar', length: 20, default: 'en_cours' })
  statut!: RetraitStatut;

  @Index()
  @Column({ type: 'varchar', length: 40, nullable: true })
  fedapayPayoutId!: string | null;

  /** Dernier statut renvoyé par FedaPay (pending, started, processing, sent, failed…). */
  @Column({ type: 'varchar', length: 30, nullable: true })
  fedapayStatut!: string | null;

  @Column({ type: 'text', nullable: true })
  erreur!: string | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
