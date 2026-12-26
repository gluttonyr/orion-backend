import { HttpException, HttpStatus } from '@nestjs/common';

const WINDOW_MS = 15 * 60_000;
/** Même compte, même connexion Internet. */
const PER_ACCOUNT_AND_IP = 5;
/** Même compte depuis plusieurs connexions. */
const PER_ACCOUNT = 30;
/** Plusieurs comptes depuis une connexion : large, car beaucoup de téléphones partagent la même adresse IP. */
const PER_IP = 100;
const MAX_KEYS = 50_000;

/** Freine les essais de mots de passe. Gardé en mémoire : remis à zéro au redémarrage du serveur. */
export class LoginLimiter {
  private readonly entries = new Map<string, { count: number; resetAt: number }>();

  /** À appeler AVANT de vérifier le mot de passe : des essais simultanés sont ainsi tous comptés. */
  attempt(rawEmail: unknown, ip = '') {
    const now = Date.now();
    const limits = this.keys(rawEmail, ip);
    const blocked = limits.map(([key, max]) => ({ entry: this.entries.get(key), max }))
      .filter(({ entry, max }) => entry && entry.resetAt > now && entry.count >= max);
    if (blocked.length) {
      const minutes = Math.max(1, Math.ceil((Math.max(...blocked.map(({ entry }) => entry!.resetAt)) - now) / 60_000));
      throw new HttpException(`Trop d’essais de connexion. Réessayez dans ${minutes} minute${minutes > 1 ? 's' : ''}, ou utilisez « Mot de passe oublié ».`, HttpStatus.TOO_MANY_REQUESTS);
    }
    if (this.entries.size > MAX_KEYS) for (const [key, entry] of this.entries) if (entry.resetAt <= now) this.entries.delete(key);
    for (const [key] of limits) {
      const entry = this.entries.get(key);
      if (entry && entry.resetAt > now) entry.count += 1;
      else this.entries.set(key, { count: 1, resetAt: now + WINDOW_MS });
    }
  }

  /** Bon mot de passe : l'essai n'était pas une erreur. */
  success(rawEmail: unknown, ip = '') {
    const [pair, account, address] = this.keys(rawEmail, ip);
    this.entries.delete(pair[0]);
    this.entries.delete(account[0]);
    const entry = this.entries.get(address[0]);
    if (entry) entry.count = Math.max(0, entry.count - 1);
  }

  /** Mot de passe réinitialisé par e-mail : le compte repart à zéro. */
  forget(rawEmail: unknown) {
    const account = `compte:${this.email(rawEmail)}`;
    for (const key of this.entries.keys()) if (key === account || key.startsWith(`${account}|`)) this.entries.delete(key);
  }

  private email(raw: unknown) { return typeof raw === 'string' ? raw.trim().toLowerCase().slice(0, 200) : ''; }

  private keys(rawEmail: unknown, ip: string): Array<[string, number]> {
    const account = `compte:${this.email(rawEmail)}`;
    return [[`${account}|${ip}`, PER_ACCOUNT_AND_IP], [account, PER_ACCOUNT], [`ip:${ip}`, PER_IP]];
  }
}

export const loginLimiter = new LoginLimiter();
