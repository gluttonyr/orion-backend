import { Module } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { APP_FILTER } from '@nestjs/core';
import { UploadService } from './upload.service';
import { UploadController } from './upload.controller';
import { imageUpload } from './safe-storage';
import { TooLargeFilter } from './too-large.filter';

@Module({
  imports: [
    MulterModule.register(imageUpload()),
  ],
  controllers: [UploadController],
  providers: [UploadService, { provide: APP_FILTER, useClass: TooLargeFilter }],
  exports: [MulterModule, UploadService],
})
export class UploadModule {}
