import { MigrationInterface, QueryRunner } from 'typeorm';

export class SupplierPhoneUnique1796281570739 implements MigrationInterface {
  name = 'SupplierPhoneUnique1796281570739';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE "suppliers"
      SET "phone" = NULLIF(regexp_replace("phone", '[^0-9+]', '', 'g'), '')
      WHERE "phone" IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uq_suppliers_phone"
      ON "suppliers" ("phone")
      WHERE "phone" IS NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "uq_suppliers_phone"`);
  }
}
