import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import { Utilisateur } from '../utilisateur/utilisateur.model';

/** Un téléphone où l'application est installée, rattaché au dernier compte connecté dessus. */
@Entity('appareil_mobile')
export class AppareilMobile {
  /** Adresse d'envoi fournie par Expo (« ExponentPushToken[…] »). */
  @PrimaryColumn({ type: 'text' })
  token!: string;

  @Index('IDX_appareil_mobile_user')
  @Column({ type: 'integer' })
  userId!: number;

  @ManyToOne(() => Utilisateur, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  utilisateur?: Utilisateur;

  @UpdateDateColumn()
  updatedAt!: Date;
}
