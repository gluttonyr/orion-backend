import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AppareilMobile } from './appareil-mobile.model';

const EXPO = 'https://exp.host/--/api/v2/push';
/** Limite d'Expo par envoi. */
const MAX_PER_CALL = 100;
/** Expo demande d'attendre ce délai avant de lire si Google ou Apple ont accepté l'envoi. */
const RECEIPT_DELAY_MS = 15 * 60_000;
const TIMEOUT_MS = 10_000;
const TOKEN = /^Expo(nent)?PushToken\[[\w-]{10,100}\]$/;

type Answer = { status: 'ok' | 'error'; id?: string; message?: string; details?: { error?: string } };
export type PushContent = { id: number; type: string; title: string; message: string };

/** Fait sonner les téléphones, même application fermée, en passant par le service d'envoi d'Expo. */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);

  constructor(@InjectRepository(AppareilMobile) private readonly devices: Repository<AppareilMobile>) {}

  /** Un téléphone n'appartient qu'à un compte : le dernier connecté remplace le précédent. */
  async register(userId: number, token: unknown) {
    await this.devices.upsert({ token: this.check(token), userId, updatedAt: new Date() }, ['token']);
    return { ok: true };
  }

  async unregister(token: unknown) {
    await this.devices.delete({ token: this.check(token) });
    return { ok: true };
  }

  /** N'échoue jamais : la notification reste de toute façon visible dans l'application. */
  async send(userId: number, content: PushContent) {
    try {
      const devices = await this.devices.find({ where: { userId } });
      for (let start = 0; start < devices.length; start += MAX_PER_CALL) {
        const tokens = devices.slice(start, start + MAX_PER_CALL).map((device) => device.token);
        const answers = await this.call<Answer[]>('send', tokens.map((to) => ({
          to, title: content.title, body: content.message, sound: 'default', priority: 'high', channelId: 'default',
          data: { id: content.id, type: content.type, userId },
        })));
        await this.forgetLost(tokens.map((token, index) => [token, answers[index]]));
        const sent = new Map(answers.flatMap((answer, index) => answer.id ? [[answer.id, tokens[index]] as const] : []));
        if (sent.size) setTimeout(() => void this.checkReceipts(sent), RECEIPT_DELAY_MS).unref();
      }
    } catch (error) {
      this.logger.warn(`Notification ${content.id} non envoyée au téléphone : ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** L'accusé dit si Google ou Apple ont pris l'envoi ; c'est là qu'apparaissent les applications désinstallées. */
  async checkReceipts(sent: Map<string, string>) {
    try {
      const receipts = await this.call<Record<string, Answer>>('getReceipts', { ids: [...sent.keys()] });
      await this.forgetLost([...sent].map(([id, token]) => [token, receipts[id]]));
    } catch (error) {
      this.logger.warn(`Accusés d'envoi illisibles : ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async forgetLost(results: Array<[string, Answer | undefined]>) {
    const lost: string[] = [];
    for (const [token, answer] of results) {
      if (answer?.status !== 'error') continue;
      if (answer.details?.error === 'DeviceNotRegistered') lost.push(token);
      else this.logger.warn(`Envoi refusé : ${answer.details?.error ?? answer.message ?? 'raison inconnue'}`);
    }
    if (lost.length) await this.devices.delete({ token: In(lost) });
  }

  private async call<T>(path: string, body: unknown): Promise<T> {
    const access = process.env.EXPO_ACCESS_TOKEN;
    const response = await fetch(`${EXPO}/${path}`, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(access ? { Authorization: `Bearer ${access}` } : {}) },
    });
    const answer = (await response.json().catch(() => null)) as { data?: T; errors?: Array<{ code?: string; message?: string }> } | null;
    if (!response.ok || !answer?.data) throw new Error(answer?.errors?.[0]?.message ?? `réponse ${response.status}`);
    return answer.data;
  }

  private check(token: unknown): string {
    if (typeof token !== 'string' || !TOKEN.test(token)) throw new BadRequestException('Identifiant de téléphone invalide.');
    return token;
  }
}
