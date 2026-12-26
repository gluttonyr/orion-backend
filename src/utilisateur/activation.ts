import { createHmac, timingSafeEqual } from 'crypto';

/** Durée de vie du lien donné à un nouveau gestionnaire. */
export const ACTIVATION_JOURS = 7;

type Compte = { id: number; password: string };

/**
 * Le mot de passe actuel (haché) entre dans la signature : dès que la personne a choisi le sien, le lien ne vaut plus rien.
 * Rien n'est donc à enregistrer en base.
 */
function signer(compte: Compte, expire: number) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET est requis pour signer un lien d’activation.');
  return createHmac('sha256', secret).update(`activation|${compte.id}|${expire}|${compte.password}`).digest('base64url');
}

export function creerJeton(compte: Compte, maintenant = Date.now()): string {
  const expire = maintenant + ACTIVATION_JOURS * 24 * 3600 * 1000;
  return `${compte.id}.${expire}.${signer(compte, expire)}`;
}

/** Compte désigné par le jeton, à vérifier ensuite avec `jetonValide` ; null si le format est mauvais. */
export function lireJeton(jeton: unknown): { id: number; expire: number; signature: string } | null {
  const parts = typeof jeton === 'string' && jeton.length < 200 ? /^(\d{1,9})\.(\d{13})\.([\w-]{43})$/.exec(jeton) : null;
  return parts ? { id: Number(parts[1]), expire: Number(parts[2]), signature: parts[3] } : null;
}

export function jetonValide(lu: { id: number; expire: number; signature: string }, compte: Compte, maintenant = Date.now()): boolean {
  if (lu.expire < maintenant || lu.id !== compte.id) return false;
  const attendue = Buffer.from(signer(compte, lu.expire));
  const recue = Buffer.from(lu.signature);
  return attendue.length === recue.length && timingSafeEqual(attendue, recue);
}
