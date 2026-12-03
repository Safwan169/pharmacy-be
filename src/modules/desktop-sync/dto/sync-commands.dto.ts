import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  Min,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export const DESKTOP_COMMAND_TYPES = [
  'variant.create',
  'customer.create',
  'supplier.create',
  'supplier.deactivate',
  'customer.due_payment',
  'sale.checkout',
  'sale.return',
  'sale.void',
  'stock.receipt',
] as const;

export class DesktopCommandDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  command_id!: string;

  @ApiProperty({ enum: DESKTOP_COMMAND_TYPES })
  @IsIn(DESKTOP_COMMAND_TYPES)
  command_type!: (typeof DESKTOP_COMMAND_TYPES)[number];

  @ApiProperty({ example: 1 })
  @IsInt()
  @Min(1)
  command_version!: number;

  @ApiProperty({ type: Object })
  @IsObject()
  payload!: Record<string, unknown>;

  @ApiProperty({ required: false, format: 'uuid' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  related_entity_uuid?: string;
}

export class SyncCommandsDto {
  @ApiProperty({ type: DesktopCommandDto, isArray: true, maxItems: 50 })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => DesktopCommandDto)
  commands!: DesktopCommandDto[];
}
