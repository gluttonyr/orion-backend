import { BadRequestException } from '@nestjs/common';

/** Le client peut attendre sa commande 5 jours au plus : 0 = aujourd'hui, 5 = dans cinq jours. */
export const DELAI_MAX_JOURS = 5;

/** Jour au plus tard (AAAA-MM-JJ) à partir du délai choisi. L'heure du Togo est l'heure UTC. */
export function dateSouhaitee(delai: unknown, now = new Date()): string {
  if (typeof delai !== 'number' || !Number.isInteger(delai) || delai < 0 || delai > DELAI_MAX_JOURS) {
    throw new BadRequestException(`Choisissez pour quand vous voulez recevoir votre commande : aujourd’hui, ou dans ${DELAI_MAX_JOURS} jours au plus tard.`);
  }
  return new Date(now.getTime() + delai * 86_400_000).toISOString().slice(0, 10);
}

/** « samedi 26 décembre », pour les messages. */
export const jourLisible = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
