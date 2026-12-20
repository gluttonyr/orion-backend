import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

@Entity()
export class ParametrePlateforme {
  @PrimaryColumn({ type: 'integer', default: 1 }) id!: number;
  @Column({ type: 'float', default: 5 }) commissionPourcentage!: number;
  /** Grille de livraison et part Orion (voir livraison/tarif-livraison.ts) ; null : grille provisoire par défaut. */
  @Column({ type: 'jsonb', nullable: true }) grilleLivraison!: Record<string, unknown> | null;
  @UpdateDateColumn() updatedAt!: Date;
}
