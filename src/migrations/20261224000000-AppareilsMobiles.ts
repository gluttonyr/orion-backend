import { MigrationInterface, QueryRunner } from 'typeorm';

/** Téléphones à faire sonner : un par application installée, rattaché au compte connecté. */
export class AppareilsMobiles20261224000000 implements MigrationInterface {
  name = 'AppareilsMobiles20261224000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "appareil_mobile" (
      "token" text PRIMARY KEY,
      "userId" integer NOT NULL REFERENCES "utilisateur"("id") ON DELETE CASCADE,
      "updatedAt" TIMESTAMP NOT NULL DEFAULT now()
    )`);
    await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_appareil_mobile_user" ON "appareil_mobile" ("userId")');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS "appareil_mobile"');
  }
}
