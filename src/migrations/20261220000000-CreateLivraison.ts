import { MigrationInterface, QueryRunner } from 'typeorm';

/** Services de livraison partenaires, livreurs, livraisons, mode de réception des commandes et caisse des services. */
export class CreateLivraison20261220000000 implements MigrationInterface {
  name = 'CreateLivraison20261220000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "utilisateur_role_enum" ADD VALUE IF NOT EXISTS 'GESTIONNAIRE_LIVRAISON'`);
    await queryRunner.query(`ALTER TYPE "utilisateur_role_enum" ADD VALUE IF NOT EXISTS 'LIVREUR'`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "service_livraison" (
        "id" SERIAL NOT NULL,
        "nom" character varying(120) NOT NULL,
        "logo" character varying(255),
        "telephone" character varying(30),
        "email" character varying(160),
        "adresse" character varying(255),
        "statut" character varying(20) NOT NULL DEFAULT 'actif',
        "createdAt" timestamp NOT NULL DEFAULT now(),
        "updatedAt" timestamp NOT NULL DEFAULT now(),
        CONSTRAINT "PK_service_livraison_id" PRIMARY KEY ("id")
      )
    `);

    await queryRunner.query(`ALTER TABLE "utilisateur" ADD COLUMN IF NOT EXISTS "serviceLivraisonId" integer`);
    await queryRunner.query(`ALTER TABLE "utilisateur" DROP CONSTRAINT IF EXISTS "FK_utilisateur_service_livraison"`);
    await queryRunner.query(`ALTER TABLE "utilisateur" ADD CONSTRAINT "FK_utilisateur_service_livraison" FOREIGN KEY ("serviceLivraisonId") REFERENCES "service_livraison"("id") ON DELETE SET NULL`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "livreur" (
        "id" SERIAL NOT NULL,
        "utilisateurId" integer NOT NULL,
        "serviceLivraisonId" integer NOT NULL,
        "vehicule" character varying(40) NOT NULL DEFAULT 'moto',
        "immatriculation" character varying(30),
        "statut" character varying(20) NOT NULL DEFAULT 'actif',
        "disponible" boolean NOT NULL DEFAULT false,
        "creeParId" integer,
        "createdAt" timestamp NOT NULL DEFAULT now(),
        "updatedAt" timestamp NOT NULL DEFAULT now(),
        CONSTRAINT "PK_livreur_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_livreur_utilisateur" FOREIGN KEY ("utilisateurId") REFERENCES "utilisateur"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_livreur_service" FOREIGN KEY ("serviceLivraisonId") REFERENCES "service_livraison"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_livreur_utilisateur" ON "livreur" ("utilisateurId")');
    await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_livreur_service" ON "livreur" ("serviceLivraisonId")');

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "livraison" (
        "id" SERIAL NOT NULL,
        "venteId" integer NOT NULL,
        "serviceLivraisonId" integer,
        "livreurId" integer,
        "statut" character varying(20) NOT NULL DEFAULT 'a_attribuer',
        "adresse" text,
        "frais" integer NOT NULL DEFAULT 0,
        "priseEnChargeAt" timestamp,
        "attribueeParId" integer,
        "attribueeAt" timestamp,
        "recupereeAt" timestamp,
        "enRouteAt" timestamp,
        "livreeAt" timestamp,
        "codeRemise" character varying(6),
        "tentativesCode" integer NOT NULL DEFAULT 0,
        "createdAt" timestamp NOT NULL DEFAULT now(),
        "updatedAt" timestamp NOT NULL DEFAULT now(),
        CONSTRAINT "PK_livraison_id" PRIMARY KEY ("id"),
        CONSTRAINT "CK_livraison_frais" CHECK ("frais" >= 0),
        CONSTRAINT "FK_livraison_vente" FOREIGN KEY ("venteId") REFERENCES "vente"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_livraison_service" FOREIGN KEY ("serviceLivraisonId") REFERENCES "service_livraison"("id") ON DELETE SET NULL,
        CONSTRAINT "FK_livraison_livreur" FOREIGN KEY ("livreurId") REFERENCES "livreur"("id") ON DELETE SET NULL
      )
    `);
    await queryRunner.query('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_livraison_vente" ON "livraison" ("venteId")');
    await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_livraison_service" ON "livraison" ("serviceLivraisonId")');
    await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_livraison_livreur" ON "livraison" ("livreurId")');
    await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_livraison_statut" ON "livraison" ("statut")');

    await queryRunner.query(`ALTER TABLE "vente" ADD COLUMN IF NOT EXISTS "modeLivraison" character varying(20) NOT NULL DEFAULT 'retrait'`);
    await queryRunner.query(`ALTER TABLE "retrait" ADD COLUMN IF NOT EXISTS "beneficiaire" character varying(20) NOT NULL DEFAULT 'commercant'`);
    await queryRunner.query(`ALTER TABLE "retrait" ADD COLUMN IF NOT EXISTS "serviceLivraisonId" integer`);
    await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_retrait_service_livraison" ON "retrait" ("serviceLivraisonId")');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX IF EXISTS "IDX_retrait_service_livraison"');
    await queryRunner.query('ALTER TABLE "retrait" DROP COLUMN IF EXISTS "serviceLivraisonId"');
    await queryRunner.query('ALTER TABLE "retrait" DROP COLUMN IF EXISTS "beneficiaire"');
    await queryRunner.query('ALTER TABLE "vente" DROP COLUMN IF EXISTS "modeLivraison"');
    await queryRunner.query('DROP TABLE IF EXISTS "livraison"');
    await queryRunner.query('DROP TABLE IF EXISTS "livreur"');
    await queryRunner.query('ALTER TABLE "utilisateur" DROP CONSTRAINT IF EXISTS "FK_utilisateur_service_livraison"');
    await queryRunner.query('ALTER TABLE "utilisateur" DROP COLUMN IF EXISTS "serviceLivraisonId"');
    await queryRunner.query('DROP TABLE IF EXISTS "service_livraison"');
    // Les valeurs ajoutées à utilisateur_role_enum ne peuvent pas être retirées sans recréer le type : elles restent.
  }
}
