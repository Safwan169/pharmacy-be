import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import { CheckoutDto } from '../sales/dto/checkout.dto';
import { CreateReturnDto, VoidSaleDto } from '../sales/dto/return.dto';
import { ReturnsService } from '../sales/returns.service';
import { SalesService } from '../sales/sales.service';
import {
  CreateDuePaymentDto,
  CreateCustomerDto,
} from '../customers/dto/customer.dto';
import { CustomersService } from '../customers/customers.service';
import { CreateReceiptDto } from '../stock/dto/receipt.dto';
import { ReceiptsService } from '../stock/receipts.service';
import { Supplier } from '../suppliers/entities/supplier.entity';
import { SyncCommandsDto, DesktopCommandDto } from './dto/sync-commands.dto';
import { SettingsService } from '../settings/settings.service';
import { CreateVariantDto } from '../product-variants/dto/create-variant.dto';
import { ProductVariantsService } from '../product-variants/product-variants.service';
import { DesktopSyncDevice } from './entities/desktop-sync-device.entity';
import { PairDeviceDto } from './dto/pair-device.dto';

type DeviceRole = 'owner' | 'cashier';
type EntityMapping = {
  client_id: string;
  entity_type: string;
  server_id: number;
};

function objectValue(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException(`Invalid ${name}`);
  }
  return value as Record<string, unknown>;
}

function numberValue(value: unknown, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new BadRequestException(`Invalid ${name}`);
  }
  return parsed;
}

function stringValue(value: unknown, name: string): string {
  if (typeof value !== 'string') {
    throw new BadRequestException(`Invalid ${name}`);
  }
  return value;
}

function optionalString(value: unknown, name: string): string | undefined {
  return value == null ? undefined : stringValue(value, name);
}

function moneyValue(value: unknown, name: string): number {
  if (typeof value !== 'number') {
    throw new BadRequestException(`Invalid ${name}`);
  }
  const parsed = value;
  const minorUnits = Math.round(parsed * 100);
  if (
    !Number.isFinite(parsed) ||
    parsed < 0 ||
    !Number.isSafeInteger(minorUnits) ||
    Math.abs(parsed * 100 - minorUnits) > 1e-8
  ) {
    throw new BadRequestException(`Invalid ${name}`);
  }
  return parsed;
}

function enumValue<const T extends string>(
  value: unknown,
  allowed: readonly T[],
  name: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new BadRequestException(`Invalid ${name}`);
  }
  return value as T;
}

function rowsFromQuery<T>(value: unknown): T[] {
  if (!Array.isArray(value)) {
    throw new Error('Database returned an invalid query result');
  }
  return value as T[];
}

async function queryRows<T>(
  dataSource: DataSource,
  sql: string,
  parameters: unknown[] = [],
): Promise<T[]> {
  const result: unknown = await dataSource.query(sql, parameters);
  return rowsFromQuery<T>(result);
}

function messageFrom(error: unknown): string {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === 'string') return response;
    if (response && typeof response === 'object' && 'message' in response) {
      const message = (response as { message?: unknown }).message;
      return Array.isArray(message) ? message.join('; ') : String(message);
    }
    return error.message;
  }
  return error instanceof Error
    ? error.message
    : 'Command could not be applied';
}

@Injectable()
export class DesktopSyncService {
  constructor(
    @InjectRepository(DesktopSyncDevice)
    private readonly devices: Repository<DesktopSyncDevice>,
    @InjectRepository(Supplier)
    private readonly suppliers: Repository<Supplier>,
    private readonly dataSource: DataSource,
    private readonly settingsService: SettingsService,
    private readonly salesService: SalesService,
    private readonly returnsService: ReturnsService,
    private readonly customersService: CustomersService,
    private readonly receiptsService: ReceiptsService,
    private readonly variantsService: ProductVariantsService,
  ) {}

  async syncCommands(
    device: DesktopSyncDevice,
    input: SyncCommandsDto,
  ): Promise<{ results: Array<Record<string, unknown>> }> {
    const results: Array<Record<string, unknown>> = [];
    for (const command of input.commands) {
      results.push(await this.applyCommand(device, command));
    }
    return { results };
  }

  private async applyCommand(
    device: DesktopSyncDevice,
    command: DesktopCommandDto,
  ): Promise<Record<string, unknown>> {
    if (command.command_version !== 1) {
      return {
        command_id: command.command_id,
        status: 'rejected',
        retryable: false,
        message: 'This desktop command version is not supported.',
      };
    }
    const previous = await queryRows<{ response_json: string }>(
      this.dataSource,
      `SELECT response_json FROM desktop_sync_commands
       WHERE device_id = $1 AND command_id = $2`,
      [device.id, command.command_id],
    );
    if (previous.length) {
      return objectValue(
        JSON.parse(previous[0].response_json),
        'stored command result',
      );
    }

    try {
      const { result, mappings } = await this.executeCommand(device, command);
      const response = {
        command_id: command.command_id,
        status: 'applied',
        result,
        entity_mappings: mappings,
      };
      await this.dataSource.transaction(async (manager) => {
        await manager.query(
          `INSERT INTO desktop_sync_commands
             (device_id, command_id, command_type, response_json)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (device_id, command_id) DO NOTHING`,
          [
            device.id,
            command.command_id,
            command.command_type,
            JSON.stringify(response),
          ],
        );
        for (const mapping of mappings) {
          await manager.query(
            `INSERT INTO desktop_sync_entities (device_id, client_id, entity_type, server_id)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (device_id, client_id)
             DO UPDATE SET entity_type = EXCLUDED.entity_type, server_id = EXCLUDED.server_id`,
            [
              device.id,
              mapping.client_id,
              mapping.entity_type,
              mapping.server_id,
            ],
          );
        }
      });
      return response;
    } catch (error) {
      const status = error instanceof HttpException ? error.getStatus() : 500;
      return {
        command_id: command.command_id,
        status: 'rejected',
        retryable: status >= 500,
        message: messageFrom(error),
      };
    }
  }

  private async executeCommand(
    device: DesktopSyncDevice,
    command: DesktopCommandDto,
  ): Promise<{ result: unknown; mappings: EntityMapping[] }> {
    const payload = objectValue(command.payload, 'command payload');
    const mappings: EntityMapping[] = [];

    if (command.command_type === 'variant.create') {
      if (device.role !== 'owner') {
        throw new ForbiddenException(
          'Only an owner device can add medicines to the catalogue.',
        );
      }
      const brandName = stringValue(payload.brand_name, 'brand name').trim();
      const manufacturerName = stringValue(
        payload.manufacturer_name,
        'manufacturer name',
      ).trim();
      const genericName =
        payload.generic_name == null
          ? undefined
          : stringValue(payload.generic_name, 'generic name').trim();
      const dosageForm = stringValue(payload.dosage_form, 'dosage form').trim();
      const strength =
        payload.strength == null
          ? undefined
          : stringValue(payload.strength, 'strength').trim();
      const packSize =
        payload.pack_size == null
          ? undefined
          : numberValue(payload.pack_size, 'pack size');
      if (!brandName || brandName.length > 255) {
        throw new BadRequestException(
          'Medicine name must be 1-255 characters.',
        );
      }
      if (!manufacturerName || manufacturerName.length > 255) {
        throw new BadRequestException('Manufacturer must be 1-255 characters.');
      }
      if (genericName && genericName.length > 255) {
        throw new BadRequestException(
          'Generic name must be 255 characters or fewer.',
        );
      }
      if (!dosageForm || dosageForm.length > 100) {
        throw new BadRequestException('Dosage form must be 1-100 characters.');
      }
      if (strength && strength.length > 100) {
        throw new BadRequestException(
          'Strength must be 100 characters or fewer.',
        );
      }
      if (packSize !== undefined && (packSize < 1 || packSize > 100_000)) {
        throw new BadRequestException('Pack size must be from 1 to 100000.');
      }
      const variant = await this.variantsService.create({
        brand_name: brandName,
        manufacturer_name: manufacturerName,
        ...(genericName ? { generic_name: genericName } : {}),
        ...(payload.type == null
          ? {}
          : {
              type: enumValue(
                payload.type,
                ['allopathic', 'herbal'] as const,
                'medicine type',
              ),
            }),
        dosage_form: dosageForm,
        ...(strength ? { strength } : {}),
        ...(packSize === undefined ? {} : { pack_size: packSize }),
      } satisfies CreateVariantDto);
      mappings.push(
        {
          client_id: stringValue(
            payload.variant_client_id,
            'variant client id',
          ),
          entity_type: 'variant',
          server_id: variant.id,
        },
        {
          client_id: stringValue(
            payload.product_client_id,
            'product client id',
          ),
          entity_type: 'product',
          server_id: variant.productId,
        },
      );
      return { result: variant, mappings };
    }

    if (command.command_type === 'supplier.create') {
      if (device.role !== 'owner') {
        throw new ForbiddenException(
          'Only an owner device can create suppliers.',
        );
      }
      const clientId = stringValue(
        payload.client_id ?? command.related_entity_uuid,
        'supplier client id',
      );
      const name = stringValue(payload.name, 'supplier name').trim();
      const phone = optionalString(payload.phone, 'supplier phone')
        ?.replace(/[^\d+]/g, '')
        .trim();
      if (!name || name.length > 150) {
        throw new BadRequestException(
          'Supplier name must be 1-150 characters.',
        );
      }
      if (phone && phone.length > 30) {
        throw new BadRequestException(
          'Supplier phone must be 30 characters or fewer.',
        );
      }
      let supplier = await this.suppliers
        .createQueryBuilder('supplier')
        .where('LOWER(supplier.name) = LOWER(:name)', { name })
        .getOne();
      if (phone) {
        const phoneOwner = await this.suppliers.findOne({
          where: { phone },
        });
        if (phoneOwner && phoneOwner.id !== supplier?.id) {
          throw new ConflictException(
            `${phoneOwner.name} already has that phone number.`,
          );
        }
      }
      if (!supplier) {
        supplier = await this.suppliers.save(
          this.suppliers.create({ name, phone: phone || null }),
        );
      } else if (!supplier.isActive) {
        supplier.isActive = true;
        if (phone && !supplier.phone) supplier.phone = phone;
        supplier = await this.suppliers.save(supplier);
      }
      mappings.push({
        client_id: clientId,
        entity_type: 'supplier',
        server_id: supplier.id,
      });
      return { result: supplier, mappings };
    }

    if (command.command_type === 'supplier.deactivate') {
      if (device.role !== 'owner') {
        throw new ForbiddenException(
          'Only an owner device can deactivate suppliers.',
        );
      }
      const clientId = stringValue(
        payload.client_id ?? command.related_entity_uuid,
        'supplier client id',
      );
      const serverIdMatch = /^server:(\d+)$/.exec(clientId);
      const mappedId = serverIdMatch
        ? numberValue(serverIdMatch[1], 'supplier id')
        : await this.findMappedId(device, clientId);
      let supplier = mappedId
        ? await this.suppliers.findOne({ where: { id: mappedId } })
        : null;
      if (!supplier) {
        const name = optionalString(payload.name, 'supplier name')?.trim();
        if (name) {
          supplier = await this.suppliers
            .createQueryBuilder('supplier')
            .where('LOWER(supplier.name) = LOWER(:name)', { name })
            .getOne();
        }
      }
      if (!supplier) throw new NotFoundException('Supplier was not found.');
      supplier.isActive = false;
      const deactivatedSupplier = await this.suppliers.save(supplier);
      mappings.push({
        client_id: clientId,
        entity_type: 'supplier',
        server_id: deactivatedSupplier.id,
      });
      return { result: deactivatedSupplier, mappings };
    }

    if (command.command_type === 'customer.create') {
      const customer = await this.customersService.create({
        name: stringValue(payload.name, 'customer name'),
        phone: optionalString(payload.phone, 'customer phone'),
      } satisfies CreateCustomerDto);
      mappings.push({
        client_id: stringValue(
          payload.client_id ?? command.related_entity_uuid,
          'customer client id',
        ),
        entity_type: 'customer',
        server_id: customer.id,
      });
      return { result: customer, mappings };
    }

    if (command.command_type === 'customer.due_payment') {
      const customerId = await this.resolveId(
        device,
        payload.customer_client_id,
        'customer',
      );
      const amountMinor = numberValue(payload.amount_minor, 'payment amount');
      const payment = await this.customersService.recordPayment(
        customerId,
        {
          amount: amountMinor / 100,
          method: enumValue(
            payload.method,
            ['cash', 'bkash'] as const,
            'payment method',
          ),
          bkash_trx_id: optionalString(
            payload.bkash_trx_id,
            'bKash transaction id',
          ),
          note: optionalString(payload.note, 'payment note'),
        } satisfies CreateDuePaymentDto,
        device.userId,
      );
      mappings.push({
        client_id: stringValue(payload.client_id, 'payment client id'),
        entity_type: 'due_payment',
        server_id: payment.id,
      });
      return { result: payment, mappings };
    }

    if (command.command_type === 'sale.checkout') {
      const sourceItems = Array.isArray(payload.items) ? payload.items : [];
      if (!sourceItems.length)
        throw new BadRequestException('Sale has no items');
      const items: CheckoutDto['items'] = [];
      const sourceItemRefs: Array<{
        source: unknown;
        item: CheckoutDto['items'][number];
      }> = [];
      for (const source of sourceItems) {
        const row = objectValue(source, 'sale line');
        const variantId = await this.resolveId(
          device,
          row.variant_id,
          'variant',
        );
        const unitId = await this.resolveUnitId(
          device,
          row.unit_id,
          variantId,
          row.unit_name,
          row.qty_in_base,
        );
        const item: CheckoutDto['items'][number] = {
          variant_id: variantId,
          unit_id: unitId,
          quantity: numberValue(row.quantity, 'sale quantity'),
          ...(row.stock_source === 'old_stock' ||
          row.stock_source === 'borrowed'
            ? {
                stock_source: row.stock_source,
                ...(row.source_store_name
                  ? {
                      source_store_name: stringValue(
                        row.source_store_name,
                        'source store name',
                      ),
                    }
                  : {}),
              }
            : {}),
        };
        items.push(item);
        sourceItemRefs.push({ source, item });
      }
      const customerId =
        payload.customer_client_id == null
          ? undefined
          : await this.resolveId(
              device,
              payload.customer_client_id,
              'customer',
            );
      const discountMinor = numberValue(
        payload.discount_minor ?? 0,
        'discount',
      );
      let customer: CheckoutDto['customer'];
      if (payload.customer != null) {
        const customerPayload = objectValue(payload.customer, 'customer');
        customer = {
          name: stringValue(customerPayload.name, 'customer name'),
          phone: optionalString(customerPayload.phone, 'customer phone'),
        };
      }
      const dto: CheckoutDto = {
        items,
        payment_method: enumValue(
          payload.payment_method,
          ['cash', 'bkash', 'due'] as const,
          'payment method',
        ),
        ...(discountMinor > 0
          ? { discount: { type: 'flat', value: discountMinor / 100 } }
          : {}),
        ...(payload.amount_tendered_minor == null
          ? {}
          : {
              amount_tendered:
                numberValue(payload.amount_tendered_minor, 'cash tendered') /
                100,
            }),
        ...(payload.paid_now_minor == null
          ? {}
          : {
              paid_now:
                numberValue(payload.paid_now_minor, 'partial payment') / 100,
              paid_now_method: enumValue(
                payload.paid_now_method,
                ['cash', 'bkash'] as const,
                'partial payment method',
              ),
            }),
        ...(payload.bkash_trx_id == null
          ? {}
          : {
              bkash_trx_id: stringValue(
                payload.bkash_trx_id,
                'bKash transaction id',
              ),
            }),
        ...(payload.bank_name == null
          ? {}
          : { bank_name: stringValue(payload.bank_name, 'bank name') }),
        ...(payload.customer_phone == null
          ? {}
          : {
              customer_phone: stringValue(
                payload.customer_phone,
                'customer phone',
              ),
            }),
        ...(customerId === undefined ? {} : { customer_id: customerId }),
        ...(customer === undefined ? {} : { customer }),
      };
      const sale = await this.salesService.checkout(dto, device.userId);
      const saleClientId = stringValue(
        command.related_entity_uuid ?? payload.client_id,
        'sale client id',
      );
      mappings.push({
        client_id: saleClientId,
        entity_type: 'sale',
        server_id: sale.id,
      });
      const mappedSaleItemIds = new Set<number>();
      for (const { source, item } of sourceItemRefs) {
        const row = objectValue(source, 'sale line');
        const saleItem = sale.items.find(
          (candidate) =>
            !mappedSaleItemIds.has(candidate.id) &&
            candidate.productVariantId === item.variant_id &&
            candidate.qtyInBase ===
              numberValue(row.qty_in_base, 'sale base quantity') &&
            (candidate.unitNameSnapshot === row.unit_name ||
              candidate.unitNameSnapshot ===
                `${String(row.unit_name)} (old price)`),
        );
        if (row.desktop_item_client_id && saleItem) {
          mappedSaleItemIds.add(saleItem.id);
          mappings.push({
            client_id: stringValue(
              row.desktop_item_client_id,
              'sale item client id',
            ),
            entity_type: 'sale_item',
            server_id: saleItem.id,
          });
        }
      }
      return { result: sale, mappings };
    }

    if (command.command_type === 'sale.return') {
      const saleId = await this.resolveId(
        device,
        payload.sale_client_id,
        'sale',
      );
      const sourceItems = Array.isArray(payload.items) ? payload.items : [];
      const items: CreateReturnDto['items'] = [];
      for (const source of sourceItems) {
        const row = objectValue(source, 'return line');
        items.push({
          sale_item_id: await this.resolveId(
            device,
            row.sale_item_id,
            'sale_item',
          ),
          quantity: numberValue(row.quantity, 'return quantity'),
          restock: row.restock !== false,
        });
      }
      const dto: CreateReturnDto = {
        items,
        refund_method: enumValue(
          payload.refund_method,
          ['cash', 'bkash', 'due_adjust'] as const,
          'refund method',
        ),
        ...(payload.reason == null
          ? {}
          : { reason: stringValue(payload.reason, 'return reason') }),
      };
      await this.returnsService.createReturn(saleId, dto, device.userId);
      const sale = await this.salesService.findOne(saleId);
      const localReturnId = optionalString(
        payload.client_id,
        'return client id',
      );
      const lastReturn = sale.returns?.[sale.returns.length - 1];
      if (localReturnId && lastReturn) {
        mappings.push({
          client_id: localReturnId,
          entity_type: 'sale_return',
          server_id: lastReturn.id,
        });
      }
      return { result: sale, mappings };
    }

    if (command.command_type === 'sale.void') {
      if (device.role !== 'owner') {
        throw new ForbiddenException('Only an owner device can void a sale.');
      }
      const saleId = await this.resolveId(
        device,
        payload.sale_client_id,
        'sale',
      );
      const dto: VoidSaleDto = {
        reason: stringValue(payload.reason, 'void reason'),
      };
      await this.returnsService.voidSale(saleId, dto, device.userId);
      return { result: await this.salesService.findOne(saleId), mappings };
    }

    const sourceItems = Array.isArray(payload.items) ? payload.items : [];
    if (!sourceItems.length)
      throw new BadRequestException('Receipt has no items');
    if (
      device.role !== 'owner' &&
      sourceItems.some((source) => {
        const row = objectValue(source, 'receipt line');
        return (
          (Array.isArray(row.sell_prices) && row.sell_prices.length > 0) ||
          row.minimum_price_minor !== undefined ||
          row.mrp_minor !== undefined
        );
      })
    ) {
      throw new ForbiddenException(
        'Only an owner device can change medicine prices.',
      );
    }
    const supplierName =
      typeof payload.supplier_name === 'string'
        ? payload.supplier_name.trim()
        : '';
    let supplierId: number | undefined;
    if (supplierName) {
      let supplier = await this.suppliers
        .createQueryBuilder('supplier')
        .where('LOWER(supplier.name) = LOWER(:name)', { name: supplierName })
        .getOne();
      if (!supplier && device.role === 'owner') {
        supplier = await this.suppliers.save(
          this.suppliers.create({ name: supplierName }),
        );
      }
      supplierId = supplier?.id;
    }
    const items: CreateReceiptDto['items'] = [];
    for (const source of sourceItems) {
      const row = objectValue(source, 'receipt line');
      const variantId = await this.resolveId(device, row.variant_id, 'variant');
      let unitId: number | undefined;
      if (row.unit_id != null) {
        unitId = await this.resolveUnitId(device, row.unit_id, variantId);
      }
      const prices: NonNullable<
        CreateReceiptDto['items'][number]['sell_prices']
      > = [];
      if (Array.isArray(row.sell_prices)) {
        for (const sourcePrice of row.sell_prices) {
          const priceRow = objectValue(sourcePrice, 'selling price');
          const unit =
            priceRow.unit_id == null
              ? null
              : await this.findUnit(device, priceRow.unit_id, variantId);
          const unitName =
            priceRow.unit_name == null
              ? (unit?.name ?? '')
              : stringValue(priceRow.unit_name, 'selling unit name');
          const qtyInBase = numberValue(
            priceRow.qty_in_base ?? unit?.qty_in_base,
            'selling unit quantity',
          );
          const price =
            priceRow.price_minor == null
              ? moneyValue(priceRow.price, 'selling price')
              : numberValue(priceRow.price_minor, 'selling price') / 100;
          prices.push({ unit_name: unitName, qty_in_base: qtyInBase, price });
          if (priceRow.unit_client_id) {
            const resolvedUnit = await queryRows<{ id: number }>(
              this.dataSource,
              `SELECT id FROM variant_units
               WHERE variant_id = $1 AND lower(name) = lower($2) AND qty_in_base = $3
               ORDER BY id LIMIT 1`,
              [variantId, unitName, qtyInBase],
            );
            if (resolvedUnit[0]) {
              mappings.push({
                client_id: stringValue(
                  priceRow.unit_client_id,
                  'unit client id',
                ),
                entity_type: 'unit',
                server_id: resolvedUnit[0].id,
              });
            }
          }
        }
      }
      items.push({
        variant_id: variantId,
        ...(unitId === undefined ? {} : { unit_id: unitId }),
        quantity: numberValue(row.quantity, 'received quantity'),
        ...(row.unit_cost == null
          ? {}
          : { unit_cost: numberValue(row.unit_cost, 'unit cost') / 100 }),
        ...(row.batch_no
          ? { batch_no: stringValue(row.batch_no, 'batch number') }
          : {}),
        ...(row.expiry_date
          ? { expiry_date: stringValue(row.expiry_date, 'expiry date') }
          : {}),
        ...(prices.length ? { sell_prices: prices } : {}),
        ...(row.minimum_price_minor === undefined
          ? {}
          : {
              minimum_price:
                row.minimum_price_minor === null
                  ? null
                  : numberValue(row.minimum_price_minor, 'minimum price') / 100,
            }),
        ...(row.mrp_minor == null
          ? {}
          : { new_mrp: numberValue(row.mrp_minor, 'MRP') / 100 }),
      });
    }
    const paidAmount =
      device.role === 'owner' && payload.paid_amount != null
        ? moneyValue(payload.paid_amount, 'paid amount')
        : device.role === 'owner'
          ? undefined
          : 0;
    if (
      device.role !== 'owner' &&
      moneyValue(payload.paid_amount ?? 0, 'paid amount') > 0
    ) {
      throw new ForbiddenException(
        'Cashier devices cannot record supplier payments.',
      );
    }
    if (
      paidAmount === 0 &&
      !supplierId &&
      payload.source_type !== 'borrow' &&
      payload.source_type !== 'uncounted_old'
    ) {
      throw new BadRequestException(
        'Choose a supplier for stock received on account.',
      );
    }
    const dto: CreateReceiptDto = {
      ...(payload.source_type == null
        ? {}
        : {
            source_type: enumValue(
              payload.source_type,
              ['supplier', 'borrow', 'uncounted_old'] as const,
              'receipt source',
            ),
          }),
      ...(payload.source_type === 'borrow' && payload.source_name != null
        ? { source_name: stringValue(payload.source_name, 'source name') }
        : {}),
      ...(payload.source_type === 'borrow' && payload.source_phone != null
        ? { source_phone: stringValue(payload.source_phone, 'source phone') }
        : {}),
      ...(supplierId === undefined ? {} : { supplier_id: supplierId }),
      ...(payload.supplier_invoice_no == null
        ? {}
        : {
            supplier_invoice_no: stringValue(
              payload.supplier_invoice_no,
              'supplier invoice number',
            ),
          }),
      ...(payload.received_at == null
        ? {}
        : { received_at: stringValue(payload.received_at, 'received date') }),
      ...(payload.note == null
        ? {}
        : { note: stringValue(payload.note, 'receipt note') }),
      ...(paidAmount === undefined ? {} : { paid_amount: paidAmount }),
      ...(payload.paid_method === 'bkash' || payload.paid_method === 'cash'
        ? { paid_method: payload.paid_method }
        : {}),
      ...(device.role === 'owner' &&
      typeof payload.paid_from_drawer === 'boolean'
        ? { paid_from_drawer: payload.paid_from_drawer }
        : {}),
      items,
    };
    const receipt = await this.receiptsService.create(dto, device.userId);
    const receiptClientId = stringValue(
      command.related_entity_uuid ?? payload.client_id,
      'receipt client id',
    );
    mappings.push({
      client_id: receiptClientId,
      entity_type: 'stock_receipt',
      server_id: receipt.id,
    });
    for (const [index, source] of sourceItems.entries()) {
      const row = objectValue(source, 'receipt line');
      const receiptItem = receipt.items[index];
      if (row.batch_client_id && receiptItem) {
        mappings.push({
          client_id: stringValue(row.batch_client_id, 'batch client id'),
          entity_type: 'batch',
          server_id: receiptItem.batchId,
        });
      }
      for (const sourcePrice of Array.isArray(row.sell_prices)
        ? row.sell_prices
        : []) {
        const priceRow = objectValue(sourcePrice, 'selling price');
        if (!priceRow.unit_client_id) continue;
        const unitName = stringValue(priceRow.unit_name, 'selling unit name');
        const qtyInBase = numberValue(
          priceRow.qty_in_base,
          'selling unit quantity',
        );
        const units = await queryRows<{ id: number }>(
          this.dataSource,
          `SELECT id FROM variant_units
           WHERE variant_id = $1 AND lower(name) = lower($2) AND qty_in_base = $3
           ORDER BY id LIMIT 1`,
          [items[index].variant_id, unitName, qtyInBase],
        );
        if (units[0]) {
          mappings.push({
            client_id: stringValue(priceRow.unit_client_id, 'unit client id'),
            entity_type: 'unit',
            server_id: units[0].id,
          });
        }
      }
    }
    return { result: receipt, mappings };
  }

  private async resolveId(
    device: DesktopSyncDevice,
    value: unknown,
    entityType: string,
  ): Promise<number> {
    if (typeof value === 'number')
      return numberValue(value, `${entityType} id`);
    if (typeof value !== 'string' || value.length === 0) {
      throw new BadRequestException(`Missing ${entityType} id`);
    }
    const serverId = /^server:(\d+)$/.exec(value);
    if (serverId) return numberValue(serverId[1], `${entityType} id`);
    const mappedId = await this.findMappedId(device, value);
    if (mappedId !== null) return mappedId;
    throw new BadRequestException(
      `This desktop has not synced the ${entityType} reference yet.`,
    );
  }

  private async findMappedId(
    device: DesktopSyncDevice,
    clientId: string,
  ): Promise<number | null> {
    const rows = await queryRows<{ server_id: number }>(
      this.dataSource,
      `SELECT server_id FROM desktop_sync_entities
       WHERE device_id = $1 AND client_id = $2`,
      [device.id, clientId],
    );
    return rows[0]?.server_id ?? null;
  }

  private async resolveUnitId(
    device: DesktopSyncDevice,
    value: unknown,
    variantId: number,
    unitName?: unknown,
    qtyInBase?: unknown,
  ): Promise<number> {
    if (value != null) {
      if (typeof value === 'number') return numberValue(value, 'unit id');
      if (typeof value === 'string') {
        const serverId = /^server:(\d+)$/.exec(value);
        if (serverId) return numberValue(serverId[1], 'unit id');
        const mappedId = await this.findMappedId(device, value);
        if (mappedId !== null) return mappedId;
      }
      if (unitName == null || qtyInBase == null) {
        throw new BadRequestException('Selling unit has not synced yet.');
      }
    }
    const rows = await queryRows<{ id: number }>(
      this.dataSource,
      `SELECT id FROM variant_units
       WHERE variant_id = $1 AND lower(name) = lower($2) AND qty_in_base = $3
         AND is_sellable = true AND price IS NOT NULL
       ORDER BY id LIMIT 1`,
      [
        variantId,
        optionalString(unitName, 'selling unit name') ?? '',
        numberValue(qtyInBase, 'selling unit quantity'),
      ],
    );
    if (!rows.length)
      throw new BadRequestException('Selling unit has not synced yet.');
    return rows[0].id;
  }

  private async findUnit(
    device: DesktopSyncDevice,
    value: unknown,
    variantId: number,
  ): Promise<{ id: number; name: string; qty_in_base: number } | null> {
    let id: number;
    if (typeof value === 'number') {
      id = numberValue(value, 'unit id');
    } else if (typeof value === 'string') {
      const serverId = /^server:(\d+)$/.exec(value);
      if (serverId) id = numberValue(serverId[1], 'unit id');
      else {
        const mappedId = await this.findMappedId(device, value);
        if (mappedId === null) return null;
        id = mappedId;
      }
    } else {
      return null;
    }
    const rows = await queryRows<{
      id: number;
      name: string;
      qty_in_base: number;
    }>(
      this.dataSource,
      'SELECT id, name, qty_in_base FROM variant_units WHERE id = $1 AND variant_id = $2',
      [id, variantId],
    );
    return rows[0] ?? null;
  }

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
        queryRows<Record<string, unknown>>(
          this.dataSource,
          `
          SELECT p.id AS server_id, 'server:' || p.id AS client_id,
                 p.brand_name AS name, NULL::text AS strength,
                 NULL::text AS dosage_form, true AS is_active,
                 p.updated_at
          FROM products p
          ORDER BY p.id
        `,
        ),
        queryRows<Record<string, unknown>>(
          this.dataSource,
          `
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
        `,
        ),
        queryRows<Record<string, unknown>>(
          this.dataSource,
          `
          SELECT u.id AS server_id, 'server:' || u.id AS client_id,
                 'server:' || u.variant_id AS variant_client_id, u.name,
                 u.qty_in_base,
                 CASE WHEN u.price IS NULL THEN NULL
                      ELSE ROUND(u.price * 100)::integer END AS price_minor,
                 u.is_sellable, u.is_default
          FROM variant_units u
          ORDER BY u.variant_id, u.sort_order, u.id
        `,
        ),
        queryRows<Record<string, unknown>>(
          this.dataSource,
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
        queryRows<Record<string, unknown>>(
          this.dataSource,
          `
          SELECT id AS server_id, 'server:' || id AS client_id,
                 name, phone, address, is_active
          FROM suppliers
          ORDER BY id
        `,
        ),
        queryRows<Record<string, unknown>>(
          this.dataSource,
          `
          SELECT id AS server_id, 'server:' || id AS client_id,
                 name, phone, address,
                 ROUND(due_balance * 100)::bigint AS due_balance_minor,
                 is_active
          FROM customers
          ORDER BY id
        `,
        ),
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
