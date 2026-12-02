import { MigrationInterface, QueryRunner } from 'typeorm';

export class DesktopSyncCommands1796098680144 implements MigrationInterface {
  name = 'DesktopSyncCommands1796098680144';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "desktop_sync_commands" (
        "device_id" INTEGER NOT NULL,
        "command_id" VARCHAR(36) NOT NULL,
        "command_type" VARCHAR(40) NOT NULL,
        "response_json" TEXT NOT NULL,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "pk_desktop_sync_commands" PRIMARY KEY ("device_id", "command_id"),
        CONSTRAINT "fk_desktop_sync_commands_device" FOREIGN KEY ("device_id")
          REFERENCES "desktop_sync_devices"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`
      CREATE TABLE "desktop_sync_entities" (
        "device_id" INTEGER NOT NULL,
        "client_id" VARCHAR(100) NOT NULL,
        "entity_type" VARCHAR(30) NOT NULL,
        "server_id" INTEGER NOT NULL,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "pk_desktop_sync_entities" PRIMARY KEY ("device_id", "client_id"),
        CONSTRAINT "fk_desktop_sync_entities_device" FOREIGN KEY ("device_id")
          REFERENCES "desktop_sync_devices"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "idx_desktop_sync_entities_server" ON "desktop_sync_entities" ("entity_type", "server_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "idx_desktop_sync_entities_server"`);
    await queryRunner.query(`DROP TABLE "desktop_sync_entities"`);
    await queryRunner.query(`DROP TABLE "desktop_sync_commands"`);
  }
}
