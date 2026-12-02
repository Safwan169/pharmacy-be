import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';
import { MOVEMENT_TYPES } from '../entities/stock-movement.entity';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export class ReceiptSellPriceDto {
  @ApiProperty({ example: 'strip', description: 'Unit name; created for this medicine if new.' })
  @IsString()
  @MaxLength(30)
  unit_name!: string;

  @ApiProperty({ example: 10, description: 'Base units in one of these.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  qty_in_base!: number;

  @ApiProperty({ example: 2.5, description: 'New selling price for that unit.' })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99_999_999.99)
  price!: number;
}

export class ReceiptLineDto {
  @ApiProperty({ example: 123 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  variant_id!: number;

  @ApiPropertyOptional({
    example: 12,
    description:
      'variant_units.id the delivery is counted in (e.g. box). Omit to count in the base unit.',
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  unit_id?: number;

  @ApiProperty({ example: 5, minimum: 1, description: 'In that unit.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  quantity!: number;

  @ApiPropertyOptional({
    example: 950,
    description:
      'Cost per unit bought, before VAT. Omit when it is genuinely not known — ' +
      'stock already on the shelf when the shop started here. The batch is then ' +
      'stored without a cost, and the profit and stock-value reports say how ' +
      'much they could not cost instead of counting it as free.',
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99_999_999.99)
  @IsOptional()
  unit_cost?: number;

  @ApiPropertyOptional({ example: 'B2409A', maxLength: 50 })
  @IsString()
  @MaxLength(50)
  @IsOptional()
  batch_no?: string;

  @ApiPropertyOptional({ example: '2027-03-31', description: 'YYYY-MM-DD. Must not be in the past.' })
  @Matches(DATE_ONLY, { message: 'expiry_date must be YYYY-MM-DD' })
  @IsDateString()
  @IsOptional()
  expiry_date?: string;

  @ApiPropertyOptional({
    type: ReceiptSellPriceDto,
    isArray: true,
    description: 'Selling prices to set with this delivery. Units not listed keep their price.',
  })
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ReceiptSellPriceDto)
  @IsOptional()
  sell_prices?: ReceiptSellPriceDto[];

  @ApiPropertyOptional({
    example: 1.5,
    description:
      'MRP printed on the packs in this delivery, per base unit. Sent when the ' +
      'company has revised it, so later deliveries are checked against the new one.',
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99_999_999.99)
  @IsOptional()
  new_mrp?: number;

  @ApiPropertyOptional({ example: 7.5, nullable: true, minimum: 0, description: 'Lowest allowed selling price per base unit. Send null to remove the limit.' })
  @ValidateIf((_, value) => value !== null)
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99_999_999.99)
  @IsOptional()
  minimum_price?: number | null;

  @ApiPropertyOptional({
    enum: ['now', 'after_old_stock'],
    default: 'now',
    description:
      '"now" changes the price immediately; "after_old_stock" waits until the ' +
      'stock that was there before this delivery has sold out.',
  })
  @IsIn(['now', 'after_old_stock'])
  @IsOptional()
  price_when?: 'now' | 'after_old_stock';
}

export class CreateReceiptDto {
  @ApiPropertyOptional({
    enum: ['supplier', 'borrow', 'uncounted_old'],
    default: 'supplier',
  })
  @IsIn(['supplier', 'borrow', 'uncounted_old'])
  @IsOptional()
  source_type?: 'supplier' | 'borrow' | 'uncounted_old';

  @ApiPropertyOptional({
    example: 'Corner Pharmacy',
    maxLength: 100,
    description: 'Required only when source_type is borrow.',
  })
  @IsString()
  @MaxLength(100)
  @IsOptional()
  source_name?: string;

  @ApiPropertyOptional({
    example: '+8801712345678',
    maxLength: 20,
    description: 'Optional contact number for the store that lent the stock.',
  })
  @IsString()
  @MaxLength(20)
  @IsOptional()
  source_phone?: string;

  @ApiPropertyOptional({ example: 2 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  supplier_id?: number;

  @ApiPropertyOptional({ example: 'SQ-88213', maxLength: 50 })
  @IsString()
  @MaxLength(50)
  @IsOptional()
  supplier_invoice_no?: string;

  @ApiPropertyOptional({ example: '2026-09-17', description: 'Defaults to today.' })
  @Matches(DATE_ONLY, { message: 'received_at must be YYYY-MM-DD' })
  @IsDateString()
  @IsOptional()
  received_at?: string;

  @ApiPropertyOptional({ maxLength: 255 })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  note?: string;

  @ApiPropertyOptional({
    example: 5000,
    minimum: 0,
    description:
      'Paid to the supplier at the delivery. Omit to record the delivery as ' +
      'fully paid; send 0 to put the whole amount on the supplier\'s account.',
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @IsOptional()
  paid_amount?: number;

  @ApiPropertyOptional({ enum: ['cash', 'bkash'], default: 'cash' })
  @IsIn(['cash', 'bkash'])
  @IsOptional()
  paid_method?: 'cash' | 'bkash';

  @ApiPropertyOptional({
    default: true,
    description:
      "True when the cash came out of the shop's drawer, false when it came " +
      'from a bank account or the owner\'s pocket. Only affects the daily cash count.',
  })
  @IsBoolean()
  @IsOptional()
  paid_from_drawer?: boolean;

  @ApiProperty({ type: ReceiptLineDto, isArray: true, minItems: 1 })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ReceiptLineDto)
  items!: ReceiptLineDto[];
}

export class ListReceiptsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: 'Receipt number or supplier invoice number.' })
  @IsString()
  @MaxLength(50)
  @IsOptional()
  search?: string;

  @ApiPropertyOptional({ example: 2 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  supplier_id?: number;

  @ApiPropertyOptional({ example: '2026-09-01' })
  @Matches(DATE_ONLY)
  @IsOptional()
  from?: string;

  @ApiPropertyOptional({ example: '2026-09-30' })
  @Matches(DATE_ONLY)
  @IsOptional()
  to?: string;
}

export class ListMovementsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ example: 123 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  variant_id?: number;

  @ApiPropertyOptional({ enum: MOVEMENT_TYPES })
  @IsIn(MOVEMENT_TYPES)
  @IsOptional()
  type?: (typeof MOVEMENT_TYPES)[number];

  @ApiPropertyOptional({ example: '2026-09-01' })
  @Matches(DATE_ONLY)
  @IsOptional()
  from?: string;

  @ApiPropertyOptional({ example: '2026-09-30' })
  @Matches(DATE_ONLY)
  @IsOptional()
  to?: string;
}

/** One rejected receipt line. */
export class ReceiptLineFailureDto {
  @ApiProperty({ example: 0, description: 'Index in the submitted items array.' })
  index!: number;

  @ApiProperty({ example: 123 })
  variant_id!: number;

  @ApiProperty({
    enum: ['not_found', 'inactive', 'unit_not_found', 'expired_batch'],
  })
  reason!: 'not_found' | 'inactive' | 'unit_not_found' | 'expired_batch';

  @ApiProperty()
  message!: string;
}
