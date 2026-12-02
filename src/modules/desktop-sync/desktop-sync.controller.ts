import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import type { AuthenticatedUser } from '../../common/types/authenticated-user';
import { PairDeviceDto } from './dto/pair-device.dto';
import { SyncCommandsDto } from './dto/sync-commands.dto';
import {
  DesktopDeviceAuthGuard,
  type DesktopDeviceRequest,
} from './desktop-device-auth.guard';
import { DesktopSyncService } from './desktop-sync.service';

@ApiTags('Desktop sync')
@Controller('desktop-sync/v1')
export class DesktopSyncController {
  constructor(private readonly desktopSyncService: DesktopSyncService) {}

  @Post('devices')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Pair a desktop device',
    description:
      'Pairs the device using the authenticated user’s backend role. The returned token is shown only once.',
  })
  pairDevice(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: PairDeviceDto,
  ) {
    return this.desktopSyncService.pairDevice(user.id, user.role, input);
  }

  @Get('devices')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('owner')
  @ApiBearerAuth()
  listDevices(@CurrentUser() user: AuthenticatedUser) {
    return this.desktopSyncService.listDevices(user.id);
  }

  @Delete('devices/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('owner')
  @ApiBearerAuth()
  revokeDevice(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) deviceId: number,
  ) {
    return this.desktopSyncService.revokeDevice(user.id, deviceId);
  }

  @Post('bootstrap')
  @UseGuards(DesktopDeviceAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Download the latest pharmacy catalogue and reference data',
  })
  bootstrap(@Req() request: DesktopDeviceRequest) {
    return this.desktopSyncService.bootstrap(request.desktopDevice);
  }

  @Post('commands')
  @UseGuards(DesktopDeviceAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Apply queued offline desktop commands',
    description:
      'Commands are processed in order and deduplicated by device and command ID. Each result reports whether it was applied or rejected.',
  })
  syncCommands(
    @Req() request: DesktopDeviceRequest,
    @Body() input: SyncCommandsDto,
  ) {
    return this.desktopSyncService.syncCommands(request.desktopDevice, input);
  }
}
