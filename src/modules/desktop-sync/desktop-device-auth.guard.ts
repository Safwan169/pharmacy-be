import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { Repository } from 'typeorm';
import { DesktopSyncDevice } from './entities/desktop-sync-device.entity';

export interface DesktopDeviceRequest extends Request {
  desktopDevice: DesktopSyncDevice;
}

@Injectable()
export class DesktopDeviceAuthGuard implements CanActivate {
  constructor(
    @InjectRepository(DesktopSyncDevice)
    private readonly devices: Repository<DesktopSyncDevice>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<DesktopDeviceRequest>();
    const authorization = request.header('authorization');
    const token = authorization?.match(/^Bearer (dsk_[a-f0-9]{64})$/i)?.[1];
    if (!token) throw new UnauthorizedException('Invalid desktop device token');

    const tokenHash = createHash('sha256').update(token).digest('hex');
    const device = await this.devices.findOne({
      where: { tokenHash, isActive: true },
      relations: { user: true },
    });
    if (!device)
      throw new UnauthorizedException('Invalid desktop device token');
    if (!device.user.isActive) {
      device.isActive = false;
      await this.devices.save(device);
      throw new UnauthorizedException('The paired user account is inactive');
    }

    const expected = Buffer.from(device.tokenHash, 'hex');
    const actual = Buffer.from(tokenHash, 'hex');
    if (
      expected.length !== actual.length ||
      !timingSafeEqual(expected, actual)
    ) {
      throw new UnauthorizedException('Invalid desktop device token');
    }

    device.lastSeenAt = new Date();
    await this.devices.save(device);
    request.desktopDevice = device;
    return true;
  }
}
