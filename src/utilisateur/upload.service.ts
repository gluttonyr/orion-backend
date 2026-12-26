import { Injectable } from '@nestjs/common';

@Injectable()
export class UploadService {
  /** La photo a déjà été vérifiée et rangée dans « profile » par safeStorage. */
  saveProfileImage(file: Express.Multer.File): string {
    return `profile/${file.filename}`;
  }
}
