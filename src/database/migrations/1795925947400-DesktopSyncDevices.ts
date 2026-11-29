import { MigrationInterface, QueryRunner } from 'typeorm';

export class DesktopSyncDevices1795925947400 implements MigrationInterface {
  name = 'DesktopSyncDevices1795925947400';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "desktop_sync_devices" (
        "id" SERIAL NOT NULL,
        "device_uuid" VARCHAR(36) NOT NULL,
        "name" VARCHAR(100) NOT NULL,
        "token_hash" VARCHAR(64) NOT NULL,
        "user_id" INTEGER NOT NULL,
        "role" VARCHAR(20) NOT NULL DEFAULT 'cashier',
        "is_active" BOOLEAN NOT NULL DEFAULT true,
        "last_seen_at" TIMESTAMPTZ,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "pk_desktop_sync_devices" PRIMARY KEY ("id"),
        CONSTRAINT "uq_desktop_sync_devices_uuid" UNIQUE ("device_uuid"),
        CONSTRAINT "uq_desktop_sync_devices_token_hash" UNIQUE ("token_hash"),
        CONSTRAINT "fk_desktop_sync_devices_user" FOREIGN KEY ("user_id")
          REFERENCES "users"("id") ON DELETE CASCADE,
        CONSTRAINT "chk_desktop_sync_devices_role"
          CHECK ("role" IN ('owner', 'cashier'))
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "idx_desktop_sync_devices_user" ON "desktop_sync_devices" ("user_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_desktop_sync_devices_active" ON "desktop_sync_devices" ("is_active")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "idx_desktop_sync_devices_active"`);
    await queryRunner.query(`DROP INDEX "idx_desktop_sync_devices_user"`);
    await queryRunner.query(`DROP TABLE "desktop_sync_devices"`);
  }
}
