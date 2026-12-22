import { MigrationInterface, QueryRunner } from 'typeorm';

/** Gestionnaires de livraison : mot de passe provisoire à remplacer à la première connexion. */
export class MotDePasseProvisoire20261222000000 implements MigrationInterface {
  name = 'MotDePasseProvisoire20261222000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "utilisateur" ADD COLUMN IF NOT EXISTS "doitChangerMotDePasse" boolean NOT NULL DEFAULT false');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "utilisateur" DROP COLUMN IF EXISTS "doitChangerMotDePasse"');
  }
}
