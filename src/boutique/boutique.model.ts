import { Column, Entity, JoinTable, ManyToMany, PrimaryGeneratedColumn } from "typeorm";
import { Produit } from "../produit/produit.model";

@Entity()
export class Boutique {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column()
    nom!: string;

    // Champs additionnels pour aligner le backend avec le frontend
    @Column({ nullable: true })
    description?: string;

    @Column({ nullable: true })
    category?: string;

    @Column({ nullable: true })
    location?: string;

    @Column({ nullable: true })
    address?: string;

    @Column({ nullable: true })
    logo?: string;

    /** Point exact de la boutique sur la carte : départ des livreurs et calcul du prix de livraison. */
    @Column({ type: 'double precision', nullable: true })
    latitude?: number | null;

    @Column({ type: 'double precision', nullable: true })
    longitude?: number | null;

    @Column({ type: 'boolean', default: true })
    active!: boolean;

    // Nombre de produits actuellement associés à cette boutique.
    @Column({ type: 'int', default: 0 })
    nombreProduits!: number;
    
    @ManyToMany(() => Produit)
    @JoinTable({name: "boutique_produit"})
    produits!: Produit[];

    @Column({ nullable: true })
    proprietaireId!: number;

    @Column()
    dateCreation!: Date;
}
