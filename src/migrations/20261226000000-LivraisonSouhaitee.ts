import { MigrationInterface, QueryRunner } from 'typeorm';

/** Jour au plus tard choisi par le client ; vide pour les commandes passées avant cette option. */
export class LivraisonSouhaitee20261226000000 implements MigrationInterface {
  name = 'LivraisonSouhaitee20261226000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "vente" ADD COLUMN IF NOT EXISTS "livraisonSouhaitee" date');
    await queryRunner.query('ALTER TABLE "livraison" ADD COLUMN IF NOT EXISTS "livraisonSouhaitee" date');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "livraison" DROP COLUMN IF EXISTS "livraisonSouhaitee"');
    await queryRunner.query('ALTER TABLE "vente" DROP COLUMN IF EXISTS "livraisonSouhaitee"');
  }
}
