import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { PaginatedDto, paginate } from '../../common/dto/paginated.dto';
import { adjustCustomerBalance } from '../customers/customer-balance';
import { applyDuePayment } from '../customers/apply-due-payment';
import { PHARMACY_TIME_ZONE } from '../dashboard/date-range';
import { Customer } from '../customers/entities/customer.entity';
import { ProductVariant } from '../product-variants/entities/product-variant.entity';
import { VariantUnit } from '../product-variants/entities/variant-unit.entity';
import { PendingPriceService } from '../pricing/pending-price.service';
import { SettingsService } from '../settings/settings.service';
import { BatchAllocation, StockService } from '../stock/stock.service';
import { computeCheckoutTotals, formatInvoiceNumber } from './checkout-totals';
import { CheckoutItemFailureDto } from './dto/checkout-failure.dto';
import { CheckoutDto } from './dto/checkout.dto';
import { ListSalesQueryDto } from './dto/list-sales-query.dto';
import { SaleItem } from './entities/sale-item.entity';
import { Sale } from './entities/sale.entity';

import {
  fromMinorUnits,
  toMinorUnits,
  toWholeTakaMinor,
} from '../../common/money';

/** A basket item after pricing — possibly one of two halves of a split line. */
interface PricedSaleLine {
  item: CheckoutDto['items'][number];
  unit: VariantUnit;
  unitPrice: number;
  quantity: number;
  allocations: BatchAllocation[];
  /** True for the half sold from older batches at the price they carried. */
  oldPrice: boolean;
  discountMinor?: number;
}

function checkoutLineKey(
  item: Pick<CheckoutDto['items'][number], 'variant_id' | 'unit_id'>,
): string {
  return `${item.variant_id}:${item.unit_id}`;
}

/** Split a bill-level flat discount in cents, with rounding remainder preserved. */
function allocateProportionally(
  totalMinor: number,
  weights: number[],
): number[] {
  const sum = weights.reduce((total, weight) => total + weight, 0);
  if (sum <= 0 || totalMinor <= 0) return weights.map(() => 0);
  const exact = weights.map((weight) => (totalMinor * weight) / sum);
  const shares = exact.map(Math.floor);
  let remainder =
    totalMinor - shares.reduce((total, share) => total + share, 0);
  const order = exact
    .map((value, index) => ({ index, remainder: value - shares[index] }))
    .sort((a, b) => b.remainder - a.remainder);
  for (let i = 0; i < remainder; i += 1)
    shares[order[i % order.length].index] += 1;
  return shares;
}

function wholeTakaDiscount(amountMinor: number): number {
  return Math.ceil(amountMinor / 100) * 100;
}

function wholeTakaCapacity(amountMinor: number): number {
  return Math.floor(amountMinor / 100) * 100;
}

function normalisePhone(phone: string | undefined | null): string | null {
  const digits = (phone ?? '').replace(/[^\d+]/g, '');
  return digits === '' ? null : digits;
}
const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;

interface InvoiceSequenceRow {
  day_key: string;
  last_value: number | string;
}

@Injectable()
export class SalesService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(Sale) private readonly salesRepository: Repository<Sale>,
    private readonly stockService: StockService,
    private readonly pendingPrices: PendingPriceService,
    private readonly settingsService: SettingsService,
  ) {}

  /**
   * Direct POS checkout. All or nothing: if any line is unsellable, nothing is
   * written. Tracked stock is deducted with a conditional UPDATE so two
   * simultaneous checkouts can never oversell the same variant.
   */
  async checkout(dto: CheckoutDto, userId: number): Promise<Sale> {
    const duplicates = findDuplicateVariants(dto.items);
    if (duplicates.length > 0) {
      throw rejectCheckout(duplicates);
    }
    if (dto.paid_now !== undefined && dto.payment_method !== 'due') {
      throw new BadRequestException({
        message:
          'Part payment belongs to a bill that goes on account. Send payment_method "due".',
        reason: 'paid_now_not_due',
      });
    }
    if (
      dto.payment_method === 'due' &&
      dto.customer_id === undefined &&
      dto.customer === undefined
    ) {
      throw new BadRequestException({
        message:
          'A due sale needs a customer: send customer_id or customer { name, phone }.',
        reason: 'customer_required',
      });
    }
    let bankName: string | null = null;
    if (dto.payment_method === 'bank') {
      const requestedBank = dto.bank_name?.trim();
      if (!requestedBank) {
        throw new BadRequestException({
          message: 'Choose a bank for this payment.',
          reason: 'bank_required',
        });
      }
      bankName =
        (await this.settingsService.bankNames()).find(
          (name) =>
            name.toLocaleLowerCase() === requestedBank.toLocaleLowerCase(),
        ) ?? null;
      if (bankName === null) {
        throw new BadRequestException({
          message: 'That bank is not configured in settings.',
          reason: 'bank_not_configured',
        });
      }
    } else if (dto.bank_name !== undefined) {
      throw new BadRequestException({
        message: 'A bank name is only allowed with a bank payment.',
        reason: 'bank_not_allowed',
      });
    }

    const saleId = await this.dataSource.transaction(async (manager) => {
      const variants = await manager.find(ProductVariant, {
        where: { id: In(dto.items.map((item) => item.variant_id)) },
        relations: { product: true, units: true },
      });
      const variantsById = new Map(variants.map((v) => [v.id, v]));
      // Resolved per line: the unit sold and how many base units that moves.
      const lineUnits = new Map<string, VariantUnit>();
      const lineMinimumPrices = new Map<number, number | null>();
      // Which batches each line draws from, soonest expiry first.
      const lineBatches = new Map<string, BatchAllocation[]>();
      const requestedStockByVariant = new Map<number, number>();

      const failures: CheckoutItemFailureDto[] = [];
      for (const item of dto.items) {
        const variant = variantsById.get(item.variant_id);
        if (variant === undefined) {
          failures.push({
            variant_id: item.variant_id,
            reason: 'not_found',
            message: 'No product variant with this id.',
            requested_quantity: item.quantity,
          });
          continue;
        }
        // Checked before price and stock: a withdrawn SKU isn't sellable at any
        // price, so "no price set" would be misleading advice here.
        if (!variant.isActive) {
          failures.push({
            variant_id: item.variant_id,
            reason: 'inactive',
            message:
              'This item has been withdrawn from the catalogue and cannot be sold.',
            requested_quantity: item.quantity,
          });
          continue;
        }
        const unit = variant.units.find((u) => u.id === item.unit_id);
        if (unit === undefined) {
          failures.push({
            variant_id: item.variant_id,
            unit_id: item.unit_id,
            reason: 'unit_not_found',
            message: 'This item is not sold in that unit any more.',
            requested_quantity: item.quantity,
          });
          continue;
        }
        if (!unit.isSellable) {
          failures.push({
            variant_id: item.variant_id,
            unit_id: item.unit_id,
            reason: 'unit_not_sellable',
            message: `This item is not sold by the ${unit.name}.`,
            requested_quantity: item.quantity,
          });
          continue;
        }
        if (unit.price === null) {
          failures.push({
            variant_id: item.variant_id,
            unit_id: item.unit_id,
            reason: 'not_priced',
            message: `This item has no ${unit.name} price set yet and cannot be sold.`,
            requested_quantity: item.quantity,
          });
          continue;
        }
        const lineKey = checkoutLineKey(item);
        lineUnits.set(lineKey, unit);
        lineMinimumPrices.set(item.variant_id, variant.minimumPrice);
        if (item.stock_source !== undefined) {
          if (
            item.stock_source === 'borrowed' &&
            !item.source_store_name?.trim()
          ) {
            throw new BadRequestException(
              'A borrowed stock line needs the name of the other store.',
            );
          }
          lineBatches.set(lineKey, []);
          continue;
        }
        requestedStockByVariant.set(
          variant.id,
          (requestedStockByVariant.get(variant.id) ?? 0) +
            item.quantity * unit.qtyInBase,
        );
      }

      for (const [
        variantId,
        requestedBaseQuantity,
      ] of requestedStockByVariant) {
        // Allocate once per variant so separate unit lines cannot reserve the
        // same batch stock more than once.
        const allocation = await this.stockService.allocate(
          manager,
          variantId,
          requestedBaseQuantity,
        );
        if (!allocation.ok) {
          let requestedBeforeLine = 0;
          for (const item of dto.items) {
            if (
              item.variant_id !== variantId ||
              item.stock_source !== undefined
            ) {
              continue;
            }
            const variant = variantsById.get(variantId)!;
            const unit = variant.units.find(
              (candidate) => candidate.id === item.unit_id,
            )!;
            const lineBaseQuantity = item.quantity * unit.qtyInBase;
            if (requestedBeforeLine + lineBaseQuantity > allocation.available) {
              const available = Math.floor(
                Math.max(0, allocation.available - requestedBeforeLine) /
                  unit.qtyInBase,
              );
              failures.push({
                variant_id: item.variant_id,
                unit_id: item.unit_id,
                reason:
                  allocation.reason === 'expired_only'
                    ? 'expired_only'
                    : 'insufficient_stock',
                message:
                  allocation.reason === 'expired_only'
                    ? 'The only stock left has expired and cannot be sold.'
                    : `Only ${available} ${unit.name} in stock, ${item.quantity} requested.`,
                requested_quantity: item.quantity,
                available_quantity: available,
              });
              break;
            }
            requestedBeforeLine += lineBaseQuantity;
          }
          continue;
        }

        const remainingAllocations = allocation.allocations.map((row) => ({
          ...row,
        }));
        let allocationIndex = 0;
        for (const item of dto.items) {
          if (
            item.variant_id !== variantId ||
            item.stock_source !== undefined
          ) {
            continue;
          }
          const unit = variantsById
            .get(variantId)!
            .units.find((candidate) => candidate.id === item.unit_id)!;
          let remaining = item.quantity * unit.qtyInBase;
          const lineAllocations: BatchAllocation[] = [];
          while (remaining > 0) {
            const currentAllocation = remainingAllocations[allocationIndex];
            if (!currentAllocation) {
              throw new Error(
                'Stock allocation could not be split by sale line',
              );
            }
            const take = Math.min(currentAllocation.quantity, remaining);
            lineAllocations.push({
              batch: currentAllocation.batch,
              quantity: take,
            });
            currentAllocation.quantity -= take;
            remaining -= take;
            if (currentAllocation.quantity === 0) allocationIndex += 1;
          }
          lineBatches.set(checkoutLineKey(item), lineAllocations);
        }
      }
      if (failures.length > 0) {
        throw rejectCheckout(failures);
      }

      // A price waiting on old stock splits a line in two: what comes out of
      // the older batches at today's price, the rest at the new one. So the
      // packs with the old MRP printed on them go at the old price, exactly.
      const pending = await this.pendingPrices.forVariants(
        manager,
        dto.items.map((i) => i.variant_id),
      );
      const priced: PricedSaleLine[] = [];
      for (const item of dto.items) {
        const lineKey = checkoutLineKey(item);
        const unit = lineUnits.get(lineKey)!;
        const allocations = lineBatches.get(lineKey)!;
        const waiting = pending.get(item.variant_id);
        const newPrice = waiting?.unitPrices.find(
          (p) => p.unit_id === unit.id,
        )?.price;
        const oldBase = waiting
          ? allocations
              .filter((a) => a.batch.id < waiting.afterBatchId)
              .reduce((s, a) => s + a.quantity, 0)
          : 0;
        const oldUnits = waiting
          ? Math.min(item.quantity, Math.floor(oldBase / unit.qtyInBase))
          : item.quantity;
        if (
          waiting === undefined ||
          newPrice === undefined ||
          newPrice === unit.price! ||
          oldUnits === item.quantity
        ) {
          priced.push({
            item,
            unit,
            unitPrice: unit.price!,
            quantity: item.quantity,
            allocations,
            oldPrice: false,
          });
          continue;
        }
        if (oldUnits > 0) {
          priced.push({
            item,
            unit,
            unitPrice: unit.price!,
            quantity: oldUnits,
            allocations: allocations.filter(
              (a) => a.batch.id < waiting.afterBatchId,
            ),
            oldPrice: true,
          });
        }
        priced.push({
          item,
          unit,
          unitPrice: newPrice,
          quantity: item.quantity - oldUnits,
          allocations: allocations.filter(
            (a) => a.batch.id >= waiting.afterBatchId,
          ),
          oldPrice: false,
        });
      }

      const itemDiscountMode = dto.items.some(
        (item) => (item.discount_percent ?? 0) > 0,
      );
      if (itemDiscountMode && dto.discount !== undefined) {
        throw new BadRequestException(
          'Use either product discounts or one whole-sale discount, not both.',
        );
      }
      const lineSubtotalsMinor = priced.map((line) =>
        toWholeTakaMinor(toMinorUnits(line.unitPrice) * line.quantity),
      );
      const subtotalMinor = lineSubtotalsMinor.reduce(
        (total, value) => total + value,
        0,
      );
      const globalDiscountMinorRaw =
        dto.discount === undefined
          ? 0
          : toMinorUnits(
              computeCheckoutTotals(
                lineSubtotalsMinor.map((lineTotal) => ({
                  unitPrice: fromMinorUnits(lineTotal),
                  quantity: 1,
                })),
                dto.discount,
              ).discountAmount,
            );
      const globalDiscountMinor = wholeTakaDiscount(globalDiscountMinorRaw);
      const globalShares = allocateProportionally(
        globalDiscountMinor / 100,
        lineSubtotalsMinor,
      ).map((taka) => taka * 100);
      const floorFailures: CheckoutItemFailureDto[] = [];
      priced.forEach((line, index) => {
        const floor = lineMinimumPrices.get(line.item.variant_id);
        const lineMinor = lineSubtotalsMinor[index];
        const floorMinor =
          floor === null || floor === undefined
            ? 0
            : toMinorUnits(floor * line.unit.qtyInBase) * line.quantity;
        const exactCapacity = Math.max(0, lineMinor - floorMinor);
        const capacity = wholeTakaCapacity(exactCapacity);
        const requestedRate = line.item.discount_percent ?? 0;
        const maxRate = lineMinor <= 0 ? 0 : (exactCapacity * 100) / lineMinor;
        const lineDiscountMinor = itemDiscountMode
          ? Math.min(
              wholeTakaDiscount(
                Math.ceil((lineMinor * requestedRate) / 100),
              ),
              capacity,
            )
          : Math.min(globalShares[index], capacity);
        line.discountMinor = lineDiscountMinor;
        if (
          lineMinor < floorMinor ||
          (itemDiscountMode && requestedRate > maxRate + 0.000001) ||
          lineDiscountMinor > capacity
        ) {
          floorFailures.push({
            variant_id: line.item.variant_id,
            unit_id: line.unit.id,
            reason: 'minimum_price',
            message:
              'The discount would take this item below its minimum selling price.',
            requested_quantity: line.quantity,
          });
        }
      });
      if (floorFailures.length > 0) throw rejectCheckout(floorFailures);
      const discountMinor = Math.min(
        priced.reduce((total, line) => total + (line.discountMinor ?? 0), 0),
        subtotalMinor,
      );
      const totals = {
        lineTotals: lineSubtotalsMinor.map(fromMinorUnits),
        subtotal: fromMinorUnits(subtotalMinor),
        discountAmount: fromMinorUnits(discountMinor),
        totalAmount: fromMinorUnits(subtotalMinor - discountMinor),
      };

      // How the money is settled. Cash may record what was handed over so the
      // receipt can show the change; due books the whole total to the customer.
      const totalMinor = toMinorUnits(totals.totalAmount);
      let amountTendered: number | null = null;
      let changeGiven: number | null = null;
      let customerId: number | null = null;
      let paidMinor = totalMinor;
      let dueMinor = 0;

      if (dto.payment_method === 'cash') {
        if (dto.amount_tendered === undefined) {
          throw new BadRequestException({
            message: 'Cash payment requires the amount handed over.',
            reason: 'cash_tender_required',
          });
        }
        const tenderedMinor = toWholeTakaMinor(
          toMinorUnits(dto.amount_tendered),
        );
        if (tenderedMinor < totalMinor) {
          throw new BadRequestException({
            message: 'The cash handed over is less than the total.',
            reason: 'tendered_short',
          });
        }
        amountTendered = fromMinorUnits(tenderedMinor);
        changeGiven = fromMinorUnits(tenderedMinor - totalMinor);
      }
      if (dto.payment_method === 'due') {
        customerId = await this.resolveCustomer(
          manager,
          dto.customer_id,
          dto.customer,
        );
        paidMinor = 0;
        dueMinor = totalMinor;
      }

      // The sale row first, so stock movements can reference its id.
      const sale = await manager.save(
        manager.create(Sale, {
          invoiceNumber: await this.nextInvoiceNumber(manager),
          subtotal: totals.subtotal,
          discountType: itemDiscountMode ? null : (dto.discount?.type ?? null),
          discountValue: itemDiscountMode
            ? null
            : (dto.discount?.value ?? null),
          discountAmount: totals.discountAmount,
          totalAmount: totals.totalAmount,
          paymentMethod: dto.payment_method,
          customerId,
          customerPhoneSnapshot: dto.customer_phone?.trim() || null,
          amountTendered,
          changeGiven,
          bkashTrxId:
            dto.payment_method === 'bkash'
              ? dto.bkash_trx_id?.trim() || null
              : null,
          bankName,
          paidAmount: fromMinorUnits(paidMinor),
          dueAmount: fromMinorUnits(dueMinor),
          createdById: userId,
        }),
      );
      if (customerId !== null && dueMinor > 0) {
        await adjustCustomerBalance(manager, customerId, dueMinor);
      }

      // Part of the bill settled at the counter. The debt goes on in full
      // first and comes straight back off, which is the same pair of events
      // as paying it off tomorrow: the drawer, the day's takings and the
      // customer's ledger all already know how to read them.
      if (customerId !== null && dto.paid_now !== undefined) {
        const nowMinor = toWholeTakaMinor(toMinorUnits(dto.paid_now));
        if (nowMinor > totalMinor) {
          throw new BadRequestException({
            message:
              'That is more than this bill. Enter the bill amount or less.',
            reason: 'paid_now_over_total',
          });
        }
        if (nowMinor === totalMinor) {
          throw new BadRequestException({
            message:
              'That settles the whole bill — take it as cash or bKash rather than on account.',
            reason: 'paid_now_is_total',
          });
        }
        await applyDuePayment(manager, {
          customerId,
          amount: fromMinorUnits(nowMinor),
          method: dto.paid_now_method ?? 'cash',
          bkashTrxId: dto.paid_now_method === 'bkash' ? dto.bkash_trx_id : null,
          saleId: sale.id,
          userId,
        });
      }

      // Deduct in a stable id order so two concurrent checkouts touching the
      // same variants take row locks in the same sequence and can't deadlock.
      const ordered = [...dto.items].sort(
        (a, b) => a.variant_id - b.variant_id || a.unit_id - b.unit_id,
      );
      const items: SaleItem[] = [];
      for (const item of ordered) {
        const variant = variantsById.get(item.variant_id)!;
        const allocations = lineBatches.get(checkoutLineKey(item))!;

        for (const allocation of allocations) {
          // Zero rows means someone else bought it, it was withdrawn, or it
          // expired between the check above and now. Roll the whole thing
          // back rather than partially selling.
          const ok = await this.stockService.deductAllocation(
            manager,
            allocation,
            { type: 'sale', id: sale.id },
            userId,
          );
          if (!ok) {
            throw rejectCheckout([
              {
                variant_id: item.variant_id,
                unit_id: item.unit_id,
                reason: 'stock_changed',
                message:
                  'This item changed while checking out. Nothing was sold — please retry.',
                requested_quantity: item.quantity,
              },
            ]);
          }
        }

        // One row per priced line (two when a waiting price split it). When
        // a line straddles batches, batch_id is the one it mostly came from;
        // the per-batch split is in stock_movements under this sale's id.
        for (const line of priced) {
          if (checkoutLineKey(line.item) !== checkoutLineKey(item)) continue;
          const source =
            line.allocations.length > 0 ? line.allocations : allocations;
          const primary = [...source].sort(
            (a, b) => b.quantity - a.quantity,
          )[0];
          items.push(
            manager.create(SaleItem, {
              saleId: sale.id,
              productVariantId: variant.id,
              batchId: primary?.batch.id ?? null,
              // Snapshots: a later catalogue edit must not rewrite this invoice.
              brandNameSnapshot: variant.product.brandName,
              dosageFormSnapshot: variant.dosageForm,
              strengthSnapshot: variant.strength,
              unitNameSnapshot: line.oldPrice
                ? `${line.unit.name} (old price)`
                : line.unit.name,
              qtyInBase: line.unit.qtyInBase,
              baseQtyDeducted: item.stock_source
                ? 0
                : line.quantity * line.unit.qtyInBase,
              stockSource: item.stock_source ?? 'tracked',
              sourceStoreName:
                item.stock_source === 'borrowed'
                  ? item.source_store_name?.trim() || null
                  : null,
              unitPrice: line.unitPrice,
              quantity: line.quantity,
              lineTotal: totals.lineTotals[priced.indexOf(line)],
              discountAmount: fromMinorUnits(line.discountMinor ?? 0),
            }),
          );
        }
      }
      await manager.save(items);
      // A parked price change goes live the moment the old batches are gone.
      for (const variantId of new Set(ordered.map((item) => item.variant_id))) {
        await this.pendingPrices.activateIfDue(manager, variantId, userId);
      }
      return sale.id;
    });

    return this.findOne(saleId);
  }

  async findAll(
    query: ListSalesQueryDto,
    onlyCashierId?: number,
  ): Promise<PaginatedDto<Sale>> {
    const qb = this.baseQuery();
    if (onlyCashierId !== undefined) {
      qb.andWhere('sale.createdById = :cashierId', {
        cashierId: onlyCashierId,
      });
    }

    if (query.search !== undefined) {
      // Whoever is at the counter rarely has the invoice number — they have a
      // strip of medicine, a phone number, or only what they paid. People
      // remember the amount long after they have thrown the receipt away, so
      // a bare number matches the total as well as everything else.
      const amount = /^\d{1,7}(\.\d{1,2})?$/.test(query.search.trim())
        ? Number(query.search.trim())
        : null;
      qb.andWhere(
        `(sale.invoiceNumber ILIKE :search
          OR customer.name ILIKE :search
          OR customer.phone ILIKE :search
          OR (CAST(:amount AS numeric) IS NOT NULL AND sale.totalAmount = CAST(:amount AS numeric))
          OR EXISTS (
            SELECT 1 FROM sale_items si
            WHERE si.sale_id = sale.id
              AND (si.brand_name_snapshot || ' ' || COALESCE(si.strength_snapshot, ''))
                  ILIKE :search
          ))`,
        { search: `%${query.search}%`, amount },
      );
    }
    if (query.status !== undefined && query.status !== 'all') {
      qb.andWhere('sale.status = :status', { status: query.status });
    }
    if (query.from !== undefined) {
      qb.andWhere('sale.createdAt >= :from', { from: new Date(query.from) });
    }
    if (query.to !== undefined) {
      // A bare `2026-08-17` means the whole day, so compare against the start
      // of the next day rather than midnight, which would exclude everything.
      if (BARE_DATE.test(query.to)) {
        const dayAfter = new Date(`${query.to}T00:00:00.000Z`);
        dayAfter.setUTCDate(dayAfter.getUTCDate() + 1);
        qb.andWhere('sale.createdAt < :to', { to: dayAfter });
      } else {
        qb.andWhere('sale.createdAt <= :to', { to: new Date(query.to) });
      }
    }

    qb.orderBy('sale.createdAt', 'DESC')
      .addOrderBy('sale.id', 'DESC')
      .skip(query.skip)
      .take(query.limit);

    const [data, total] = await qb.getManyAndCount();
    if (query.with_items === true && data.length > 0) {
      // Loaded separately rather than joined: a join would make `take` count
      // line items instead of sales and quietly shorten the page.
      const items = await this.dataSource.getRepository(SaleItem).find({
        where: { saleId: In(data.map((sale) => sale.id)) },
        order: { id: 'ASC' },
      });
      for (const sale of data) {
        sale.items = items.filter((item) => item.saleId === sale.id);
      }
    }
    return paginate(data, total, query.page, query.limit);
  }

  async findOne(id: number): Promise<Sale> {
    const sale = await this.baseQuery()
      .leftJoinAndSelect('sale.items', 'item')
      .leftJoinAndSelect('sale.returns', 'ret')
      .leftJoinAndSelect('ret.items', 'retItem')
      .leftJoin('sale.voidedBy', 'voider')
      .addSelect(['voider.id', 'voider.email'])
      .where('sale.id = :id', { id })
      .orderBy('item.id', 'ASC')
      .addOrderBy('ret.id', 'ASC')
      .getOne();

    if (!sale) {
      throw new NotFoundException(`Sale ${id} not found`);
    }
    return sale;
  }

  /** An existing customer by id, or a new one from name + phone (reusing a phone match). */
  private async resolveCustomer(
    manager: EntityManager,
    customerId: number | undefined,
    inline: { name: string; phone?: string } | undefined,
  ): Promise<number> {
    if (customerId !== undefined) {
      const found = await manager.findOne(Customer, {
        where: { id: customerId },
      });
      if (!found || !found.isActive) {
        throw new BadRequestException({
          message: 'That customer does not exist.',
          reason: 'customer_not_found',
        });
      }
      if (!found.phone?.trim()) {
        throw new BadRequestException({
          message: 'A phone number is required for a due sale.',
          reason: 'phone_required',
        });
      }
      return found.id;
    }
    const phone = normalisePhone(inline!.phone);
    if (!phone) {
      throw new BadRequestException({
        message: 'A phone number is required for a due sale.',
        reason: 'phone_required',
      });
    }
    if (phone) {
      const existing = await manager.findOne(Customer, { where: { phone } });
      if (existing) return existing.id;
    }
    const created = await manager.save(
      manager.create(Customer, {
        name: inline!.name.trim(),
        phone,
        address: null,
        dueBalance: 0,
      }),
    );
    return created.id;
  }

  /**
   * Atomic per-day counter. The `ON CONFLICT DO UPDATE` takes a row lock, so
   * concurrent checkouts serialise here and each gets a distinct sequence.
   */
  private async nextInvoiceNumber(manager: EntityManager): Promise<string> {
    // Typed binding rather than an `as` cast: query() returns `any`, and an
    // assertion would be stripped as "unnecessary", losing the types silently.
    // An INSERT ... RETURNING resolves to the rows array (an UPDATE would
    // instead resolve to a [rows, rowCount] tuple).
    const rows: InvoiceSequenceRow[] = await manager.query(
      // The shop's own day, not the server's: CURRENT_DATE is UTC here, so a
      // sale rung up at one in the morning took yesterday's invoice date while
      // the day's report counted it today.
      `INSERT INTO invoice_sequences ("day", "last_value")
       VALUES ((now() AT TIME ZONE $1)::date, 1)
       ON CONFLICT ("day") DO UPDATE
         SET "last_value" = invoice_sequences."last_value" + 1
       RETURNING to_char("day", 'YYYYMMDD') AS day_key, "last_value"`,
      [PHARMACY_TIME_ZONE],
    );

    const row = rows[0];
    // `last_value` arrives as a string on some pg type configurations.
    return formatInvoiceNumber(row.day_key, Number(row.last_value));
  }

  /** Joins the processing admin without ever selecting their password hash. */
  private baseQuery() {
    return this.salesRepository
      .createQueryBuilder('sale')
      .leftJoin('sale.createdBy', 'cashier')
      .addSelect([
        'cashier.id',
        'cashier.email',
        'cashier.name',
        'cashier.role',
      ])
      .leftJoinAndSelect('sale.customer', 'customer');
  }
}

function findDuplicateVariants(
  items: { variant_id: number; unit_id: number; quantity: number }[],
): CheckoutItemFailureDto[] {
  const seen = new Set<string>();
  const duplicated = new Map<string, { variant_id: number; unit_id: number }>();
  for (const item of items) {
    const key = checkoutLineKey(item);
    if (seen.has(key)) {
      duplicated.set(key, {
        variant_id: item.variant_id,
        unit_id: item.unit_id,
      });
    }
    seen.add(key);
  }

  return [...duplicated.values()].map(({ variant_id, unit_id }) => ({
    variant_id,
    unit_id,
    reason: 'duplicate_item' as const,
    message:
      'This selling unit appears more than once. Combine it into one line with the total quantity.',
  }));
}

function rejectCheckout(
  errors: CheckoutItemFailureDto[],
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    message:
      'Checkout rejected: no stock was deducted and no sale was recorded.',
    errors,
  });
}
