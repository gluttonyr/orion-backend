import { MigrationInterface, QueryRunner } from 'typeorm';

/** Suivi en direct : dernière position du livreur, gardée seulement pendant la livraison. */
export class SuiviLivreur20261223000000 implements MigrationInterface {
  name = 'SuiviLivreur20261223000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "livraison" ADD COLUMN IF NOT EXISTS "positionLatitude" double precision');
    await queryRunner.query('ALTER TABLE "livraison" ADD COLUMN IF NOT EXISTS "positionLongitude" double precision');
    await queryRunner.query('ALTER TABLE "livraison" ADD COLUMN IF NOT EXISTS "positionAt" TIMESTAMP WITH TIME ZONE');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "livraison" DROP COLUMN IF EXISTS "positionAt"');
    await queryRunner.query('ALTER TABLE "livraison" DROP COLUMN IF EXISTS "positionLongitude"');
    await queryRunner.query('ALTER TABLE "livraison" DROP COLUMN IF EXISTS "positionLatitude"');
  }
}
