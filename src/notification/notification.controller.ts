import { BadRequestException, Body, Controller, Get, Headers, Param, ParseIntPipe, Patch, Post, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Public } from '../auth/public.decorator';
import { NotificationService } from './notification.service';
import { PushService } from './push.service';

@Controller('notifications')
export class NotificationController {
  constructor(private readonly notifications: NotificationService, private readonly push: PushService, private readonly jwt: JwtService) {}

  @Get()
  async list(@Headers('authorization') authorization?: string) {
    return this.notifications.listForUser(await this.userId(authorization));
  }

  @Patch(':id/read')
  async markRead(@Param('id', ParseIntPipe) id: number, @Headers('authorization') authorization?: string) {
    return this.notifications.markRead(await this.userId(authorization), id);
  }

  /** Tout marquer comme lu, ou seulement certains types (`{ types: [...] }`) quand on ouvre la page du menu concernée. */
  @Post('read-all')
  async markAllRead(@Headers('authorization') authorization?: string, @Body() body?: { types?: unknown }) {
    const userId = await this.userId(authorization);
    if (body?.types === undefined) return this.notifications.markAllRead(userId);
    if (!Array.isArray(body.types) || body.types.length > 50) throw new BadRequestException('Types de notification invalides.');
    return this.notifications.markAllRead(userId, body.types.filter((type): type is string => typeof type === 'string'));
  }

  /** L'application donne l'adresse d'envoi du téléphone à chaque ouverture, une fois connectée. */
  @Post('appareils')
  async registerDevice(@Headers('authorization') authorization?: string, @Body() body?: { token?: unknown }) {
    return this.push.register(await this.userId(authorization), body?.token);
  }

  /** Déconnexion. Sans session exigée : elle peut avoir expiré, et seul ce téléphone connaît son adresse d'envoi. */
  @Public()
  @Post('appareils/retirer')
  async removeDevice(@Body() body?: { token?: unknown }) {
    return this.push.unregister(body?.token);
  }

  private async userId(authorization?: string): Promise<number> {
    const token = authorization?.replace(/^Bearer\s+/i, '');
    if (!token) throw new UnauthorizedException('Authentification requise.');
    try {
      const payload = await this.jwt.verifyAsync<{ sub?: number }>(token);
      const userId = Number(payload.sub);
      if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('Invalid user');
      return userId;
    } catch {
      throw new UnauthorizedException('Session invalide ou expirée.');
    }
  }
}
