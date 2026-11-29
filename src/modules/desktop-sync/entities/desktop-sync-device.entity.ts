import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { User } from '../../auth/entities/user.entity';

@Entity({ name: 'desktop_sync_devices' })
@Unique('uq_desktop_sync_devices_uuid', ['deviceUuid'])
@Unique('uq_desktop_sync_devices_token_hash', ['tokenHash'])
@Check('chk_desktop_sync_devices_role', `"role" IN ('owner', 'cashier')`)
@Index('idx_desktop_sync_devices_user', ['userId'])
@Index('idx_desktop_sync_devices_active', ['isActive'])
export class DesktopSyncDevice {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ name: 'device_uuid', type: 'varchar', length: 36 })
  deviceUuid!: string;

  @Column({ type: 'varchar', length: 100 })
  name!: string;

  @Column({ name: 'token_hash', type: 'varchar', length: 64 })
  tokenHash!: string;

  @Column({ name: 'user_id', type: 'integer' })
  userId!: number;

  @ManyToOne(() => User, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'user_id',
    foreignKeyConstraintName: 'fk_desktop_sync_devices_user',
  })
  user!: User;

  @Column({ type: 'varchar', length: 20, default: 'cashier' })
  role!: 'owner' | 'cashier';

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive!: boolean;

  @Column({ name: 'last_seen_at', type: 'timestamptz', nullable: true })
  lastSeenAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
