import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { NotificationModule } from '../notification/notification.module';
import { MailService } from '../mail/mail.service';
import { AdminGuard } from '../admin/admin.guard';
import { ServiceLivraison } from './service-livraison.model';
import { Livreur } from './livreur.model';
import { Livraison } from './livraison.model';
import { LivraisonService } from './livraison.service';
import { LivraisonController } from './livraison.controller';

@Module({
  imports: [TypeOrmModule.forFeature([ServiceLivraison, Livreur, Livraison]), NotificationModule],
  providers: [LivraisonService, MailService, AdminGuard],
  controllers: [LivraisonController],
  exports: [LivraisonService],
})
export class LivraisonModule {}
