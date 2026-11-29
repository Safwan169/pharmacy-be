import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import { SettingsService } from '../settings/settings.service';
import { DesktopSyncDevice } from './entities/desktop-sync-device.entity';
import { PairDeviceDto } from './dto/pair-device.dto';

type DeviceRole = 'owner' | 'cashier';

@Injectable()
export class DesktopSyncService {
  constructor(
    @InjectRepository(DesktopSyncDevice)
    private readonly devices: Repository<DesktopSyncDevice>,
    private readonly dataSource: DataSource,
    private readonly settingsService: SettingsService,
  ) {}

  async pairDevice(
    userId: number,
    role: string,
    input: PairDeviceDto,
  ): Promise<{
    id: number;
    device_uuid: string;
    name: string;
    role: DeviceRole;
    token: string;
  }> {
    const name = input.name.trim();
    if (!name) {
      throw new BadRequestException('Device name must not be empty.');
    }
    if (role !== 'owner' && role !== 'cashier') {
      throw new ForbiddenException(
        'This account does not have a supported role.',
      );
    }
    const existing = await this.devices.findOne({
      where: { deviceUuid: input.device_uuid },
    });
    if (existing && existing.userId !== userId) {
      throw new ConflictException({
        message: 'This desktop device is paired to a different owner.',
        reason: 'desktop_device_already_paired',
      });
    }

    const token = `dsk_${randomBytes(32).toString('hex')}`;
    const device = existing ?? this.devices.create();
    device.deviceUuid = input.device_uuid;
    device.name = name;
    device.tokenHash = createHash('sha256').update(token).digest('hex');
    device.userId = userId;
    device.role = role;
    device.isActive = true;
    device.lastSeenAt = null;
    const saved = await this.devices.save(device);
    return {
      id: saved.id,
      device_uuid: saved.deviceUuid,
      name: saved.name,
      role: saved.role,
      token,
    };
  }

  async listDevices(userId: number) {
    const devices = await this.devices.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
    return devices.map((device) => ({
      id: device.id,
      device_uuid: device.deviceUuid,
      name: device.name,
      role: device.role,
      is_active: device.isActive,
      last_seen_at: device.lastSeenAt,
      created_at: device.createdAt,
    }));
  }

  async revokeDevice(
    userId: number,
    deviceId: number,
  ): Promise<{ revoked: true }> {
    const device = await this.devices.findOne({
      where: { id: deviceId, userId },
    });
    if (!device) throw new NotFoundException('Desktop device was not found');
    device.isActive = false;
    await this.devices.save(device);
    return { revoked: true };
  }

  async bootstrap(device: DesktopSyncDevice): Promise<Record<string, unknown>> {
    const [products, variants, units, batches, suppliers, customers] =
      await Promise.all([
        this.dataSource.query(`
          SELECT p.id AS server_id, 'server:' || p.id AS client_id,
                 p.brand_name AS name, NULL::text AS strength,
                 NULL::text AS dosage_form, true AS is_active,
                 p.updated_at
          FROM products p
          ORDER BY p.id
        `),
        this.dataSource.query(`
          SELECT v.id AS server_id, 'server:' || v.id AS client_id,
                 'server:' || p.id AS product_client_id,
                 p.brand_name AS name, NULL::text AS barcode,
                 COALESCE(v.stock_quantity, 0) AS stock_quantity,
                 CASE WHEN v.minimum_price IS NULL THEN NULL
                      ELSE ROUND(v.minimum_price * 100)::integer END AS minimum_price_minor,
                 CASE WHEN v.mrp IS NULL THEN NULL
                      ELSE ROUND(v.mrp * 100)::integer END AS mrp_minor,
                 v.is_active, v.strength, v.dosage_form, v.updated_at
          FROM product_variants v
          JOIN products p ON p.id = v.product_id
          ORDER BY v.id
        `),
        this.dataSource.query(`
          SELECT u.id AS server_id, 'server:' || u.id AS client_id,
                 'server:' || u.variant_id AS variant_client_id, u.name,
                 u.qty_in_base,
                 CASE WHEN u.price IS NULL THEN NULL
                      ELSE ROUND(u.price * 100)::integer END AS price_minor,
                 u.is_sellable, u.is_default
          FROM variant_units u
          ORDER BY u.variant_id, u.sort_order, u.id
        `),
        this.dataSource.query(
          `
          SELECT b.id AS server_id, 'server:' || b.id AS client_id,
                 'server:' || b.variant_id AS variant_client_id,
                 b.batch_no, b.expiry_date::text AS expiry_date,
                 CASE WHEN $1 = 'owner' AND b.cost_price IS NOT NULL
                      THEN ROUND(b.cost_price * 100)::integer
                      ELSE NULL END AS cost_price_minor,
                 b.quantity, NULL::text AS source_receipt
          FROM stock_batches b
          ORDER BY b.variant_id, b.id
        `,
          [device.role],
        ),
        this.dataSource.query(`
          SELECT id AS server_id, 'server:' || id AS client_id,
                 name, phone, address, is_active
          FROM suppliers
          ORDER BY id
        `),
        this.dataSource.query(`
          SELECT id AS server_id, 'server:' || id AS client_id,
                 name, phone, address,
                 ROUND(due_balance * 100)::bigint AS due_balance_minor,
                 is_active
          FROM customers
          ORDER BY id
        `),
      ]);
    const allSettings = await this.settingsService.getAll();
    const settings =
      device.role === 'owner'
        ? allSettings
        : {
            shop_name: allSettings.shop_name,
            shop_address: allSettings.shop_address,
            shop_phone: allSettings.shop_phone,
            drug_license_no: allSettings.drug_license_no,
            receipt_footer: allSettings.receipt_footer,
            low_stock_threshold: allSettings.low_stock_threshold,
            receipt_width_mm: allSettings.receipt_width_mm,
            bank_names: allSettings.bank_names,
          };
    const bankNames = await this.settingsService.bankNames();

    return {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      settings,
      products,
      variants,
      units,
      batches,
      suppliers: device.role === 'owner' ? suppliers : [],
      customers,
      banks: bankNames.map((name, index) => ({
        server_id: null,
        client_id: `server-bank:${index}`,
        name,
        is_active: true,
      })),
    };
  }
}
