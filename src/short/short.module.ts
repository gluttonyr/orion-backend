import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MulterModule } from '@nestjs/platform-express';
import { Short } from './short.model';
import { ShortComment, ShortLike } from './short-social.model';
import { Utilisateur } from '../utilisateur/utilisateur.model';
import { Produit } from '../produit/produit.model';
import { ShortController } from './short.controller';
import { safeStorage } from '../upload/safe-storage';
import { ShortService } from './short.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([Short, ShortLike, ShortComment, Utilisateur, Produit]),
    // Video uploads need a separate limit from the 5 MB image upload module.
    MulterModule.register({
      storage: safeStorage({ folder: 'shorts', videoFields: ['video'] }),
      limits: { fileSize: 150 * 1024 * 1024, files: 2 },
    }),
  ],
  controllers: [ShortController],
  providers: [ShortService],
})
export class ShortModule {}
