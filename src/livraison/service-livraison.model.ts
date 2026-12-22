import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** Entreprise de livraison partenaire d'Orion. Ses gestionnaires et livreurs sont des Utilisateur rattachés par serviceLivraisonId. */
@Entity('service_livraison')
export class ServiceLivraison {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 120 })
  nom!: string;

  /** Nom du fichier dans /upload/services-livraison. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  logo!: string | null;

  @Column({ type: 'varchar', length: 30, nullable: true })
  telephone!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  email!: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  adresse!: string | null;

  /** actif : reçoit les nouvelles livraisons ; suspendu : ses comptes ne peuvent plus agir. */
  @Column({ type: 'varchar', length: 20, default: 'actif' })
  statut!: 'actif' | 'suspendu';

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
