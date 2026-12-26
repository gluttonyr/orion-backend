import { ArgumentsHost, Catch, ExceptionFilter, PayloadTooLargeException } from '@nestjs/common';
import type { Response } from 'express';

/** Remplace « File too large » par une phrase compréhensible. */
@Catch(PayloadTooLargeException)
export class TooLargeFilter implements ExceptionFilter {
  catch(_exception: PayloadTooLargeException, host: ArgumentsHost) {
    host.switchToHttp().getResponse<Response>().status(413).json({ statusCode: 413, message: 'Ce fichier est trop lourd. Choisissez-en un plus léger.', error: 'Payload Too Large' });
  }
}
