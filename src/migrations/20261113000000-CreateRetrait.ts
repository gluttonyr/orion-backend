import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateRetrait20261113000000 implements MigrationInterface {
  name = 'CreateRetrait20261113000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "retrait" (
        "id" SERIAL NOT NULL,
        "commercantId" integer NOT NULL,
        "reference" character varying(40) NOT NULL,
        "montant" integer NOT NULL,
        "mode" character varying(40) NOT NULL,
        "telephone" character varying(30) NOT NULL,
        "pays" character varying(2) NOT NULL,
        "statut" character varying(20) NOT NULL DEFAULT 'en_cours',
        "fedapayPayoutId" character varying(40),
        "fedapayStatut" character varying(30),
        "erreur" text,
        "createdAt" timestamp NOT NULL DEFAULT now(),
        "updatedAt" timestamp NOT NULL DEFAULT now(),
        CONSTRAINT "PK_retrait_id" PRIMARY KEY ("id"),
        CONSTRAINT "CK_retrait_montant" CHECK ("montant" > 0),
        CONSTRAINT "FK_retrait_commercant" FOREIGN KEY ("commercantId") REFERENCES "utilisateur"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_retrait_commercant" ON "retrait" ("commercantId")');
    await queryRunner.query('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_retrait_reference" ON "retrait" ("reference")');
    await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_retrait_payout" ON "retrait" ("fedapayPayoutId")');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS "retrait"');
  }
}
