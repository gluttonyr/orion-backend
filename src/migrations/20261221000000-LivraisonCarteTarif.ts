import { MigrationInterface, QueryRunner } from 'typeorm';

/** Carte et prix de livraison : point des boutiques, point du client, distance, frais (service + part Orion), grille. */
export class LivraisonCarteTarif20261221000000 implements MigrationInterface {
  name = 'LivraisonCarteTarif20261221000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "boutique" ADD COLUMN IF NOT EXISTS "latitude" double precision');
    await queryRunner.query('ALTER TABLE "boutique" ADD COLUMN IF NOT EXISTS "longitude" double precision');
    await queryRunner.query('ALTER TABLE "vente" ADD COLUMN IF NOT EXISTS "livraisonLatitude" double precision');
    await queryRunner.query('ALTER TABLE "vente" ADD COLUMN IF NOT EXISTS "livraisonLongitude" double precision');
    await queryRunner.query('ALTER TABLE "vente" ADD COLUMN IF NOT EXISTS "distanceKm" double precision');
    await queryRunner.query('ALTER TABLE "vente" ADD COLUMN IF NOT EXISTS "fraisLivraison" integer NOT NULL DEFAULT 0');
    await queryRunner.query('ALTER TABLE "vente" ADD COLUMN IF NOT EXISTS "fraisOrion" integer NOT NULL DEFAULT 0');
    await queryRunner.query('ALTER TABLE "livraison" ADD COLUMN IF NOT EXISTS "latitude" double precision');
    await queryRunner.query('ALTER TABLE "livraison" ADD COLUMN IF NOT EXISTS "longitude" double precision');
    await queryRunner.query('ALTER TABLE "livraison" ADD COLUMN IF NOT EXISTS "distanceKm" double precision');
    await queryRunner.query('ALTER TABLE "livraison" ADD COLUMN IF NOT EXISTS "fraisOrion" integer NOT NULL DEFAULT 0');
    // Table créée jusqu'ici par synchronize : on la crée si une base ne l'a pas encore.
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "parametre_plateforme" (
        "id" integer NOT NULL DEFAULT 1,
        "commissionPourcentage" double precision NOT NULL DEFAULT 5,
        "updatedAt" timestamp NOT NULL DEFAULT now(),
        CONSTRAINT "PK_parametre_plateforme_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query('ALTER TABLE "parametre_plateforme" ADD COLUMN IF NOT EXISTS "grilleLivraison" jsonb');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "parametre_plateforme" DROP COLUMN IF EXISTS "grilleLivraison"');
    for (const column of ['fraisOrion', 'distanceKm', 'longitude', 'latitude']) await queryRunner.query(`ALTER TABLE "livraison" DROP COLUMN IF EXISTS "${column}"`);
    for (const column of ['fraisOrion', 'fraisLivraison', 'distanceKm', 'livraisonLongitude', 'livraisonLatitude']) await queryRunner.query(`ALTER TABLE "vente" DROP COLUMN IF EXISTS "${column}"`);
    await queryRunner.query('ALTER TABLE "boutique" DROP COLUMN IF EXISTS "longitude"');
    await queryRunner.query('ALTER TABLE "boutique" DROP COLUMN IF EXISTS "latitude"');
  }
}
