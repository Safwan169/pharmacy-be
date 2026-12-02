import { MigrationInterface, QueryRunner } from 'typeorm';

export class StockReceiptSourcePhone1796107855058 implements MigrationInterface {
  name = 'StockReceiptSourcePhone1796107855058';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "stock_receipts"
        ADD COLUMN "source_phone" varchar(20),
        ADD CONSTRAINT "chk_stock_receipts_source_phone"
          CHECK ("source_phone" IS NULL OR "source_type" = 'borrow')
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "stock_receipts"
        DROP CONSTRAINT "chk_stock_receipts_source_phone",
        DROP COLUMN "source_phone"
    `);
  }
}
