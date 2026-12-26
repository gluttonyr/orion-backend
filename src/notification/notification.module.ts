import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppareilMobile } from './appareil-mobile.model';
import { Notification } from './notification.model';
import { PushService } from './push.service';
import { NotificationService } from './notification.service';
import { NotificationController } from './notification.controller';

@Module({
  imports: [TypeOrmModule.forFeature([Notification, AppareilMobile])],
  providers: [NotificationService, PushService],
  controllers: [NotificationController],
  exports: [NotificationService],
})
export class NotificationModule {}
