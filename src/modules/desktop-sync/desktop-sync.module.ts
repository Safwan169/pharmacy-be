import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DesktopDeviceAuthGuard } from './desktop-device-auth.guard';
import { DesktopSyncController } from './desktop-sync.controller';
import { DesktopSyncService } from './desktop-sync.service';
import { DesktopSyncDevice } from './entities/desktop-sync-device.entity';

@Module({
  imports: [TypeOrmModule.forFeature([DesktopSyncDevice])],
  controllers: [DesktopSyncController],
  providers: [DesktopSyncService, DesktopDeviceAuthGuard],
})
export class DesktopSyncModule {}
