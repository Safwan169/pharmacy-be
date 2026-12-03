import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CustomersModule } from '../customers/customers.module';
import { ProductVariantsModule } from '../product-variants/product-variants.module';
import { SalesModule } from '../sales/sales.module';
import { StockModule } from '../stock/stock.module';
import { Supplier } from '../suppliers/entities/supplier.entity';
import { SuppliersModule } from '../suppliers/suppliers.module';
import { DesktopDeviceAuthGuard } from './desktop-device-auth.guard';
import { DesktopSyncController } from './desktop-sync.controller';
import { DesktopSyncService } from './desktop-sync.service';
import { DesktopSyncDevice } from './entities/desktop-sync-device.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([DesktopSyncDevice, Supplier]),
    CustomersModule,
    ProductVariantsModule,
    SalesModule,
    StockModule,
    SuppliersModule,
  ],
  controllers: [DesktopSyncController],
  providers: [DesktopSyncService, DesktopDeviceAuthGuard],
})
export class DesktopSyncModule {}
