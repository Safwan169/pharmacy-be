import { MigrationInterface, QueryRunner } from 'typeorm';

export class SaleCustomerPhoneSnapshot1796109178232
  implements MigrationInterface
{
  name = 'SaleCustomerPhoneSnapshot1796109178232';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "sales"
        ADD COLUMN "customer_phone_snapshot" varchar(20)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "sales"
        DROP COLUMN "customer_phone_snapshot"
    `);
  }
}
