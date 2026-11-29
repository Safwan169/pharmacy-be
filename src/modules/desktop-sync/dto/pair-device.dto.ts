import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

export class PairDeviceDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  device_uuid!: string;

  @ApiProperty({ example: 'Pharmacy Counter' })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name!: string;
}
