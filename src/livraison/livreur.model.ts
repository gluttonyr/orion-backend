import { Column, CreateDateColumn, Entity, Index, JoinColumn, OneToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { Utilisateur } from '../utilisateur/utilisateur.model';

/** actif : peut recevoir des livraisons ; suspendu : ne peut plus se connecter ni recevoir de course. */
export type LivreurStatut = 'actif' | 'suspendu';

/** Fiche d'un livreur. Son compte de connexion est un Utilisateur de rôle LIVREUR (avec serviceLivraisonId), créé par un gestionnaire de ce service. */
@Entity('livreur')
export class Livreur {
  @PrimaryGeneratedColumn()
  id!: number;

  @Index({ unique: true })
  @Column({ type: 'integer' })
  utilisateurId!: number;

  @OneToOne(() => Utilisateur, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'utilisateurId' })
  utilisateur!: Utilisateur;

  /** Moto, voiture, vélo… */
  @Index()
  @Column({ type: 'integer' })
  serviceLivraisonId!: number;

  @Column({ type: 'varchar', length: 40, default: 'moto' })
  vehicule!: string;

  @Column({ type: 'varchar', length: 30, nullable: true })
  immatriculation!: string | null;

  @Column({ type: 'varchar', length: 20, default: 'actif' })
  statut!: LivreurStatut;

  /** Le livreur se déclare disponible depuis l'app. */
  @Column({ type: 'boolean', default: false })
  disponible!: boolean;

  @Column({ type: 'integer', nullable: true })
  creeParId!: number | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
