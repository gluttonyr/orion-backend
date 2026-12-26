import { BadRequestException } from '@nestjs/common';

/** Prix d'une tranche de distance : jour et nuit, en XOF, payés au service de livraison. */
export type TrancheTarif = { jusquaKm: number; jour: number; nuit: number };

/**
 * Grille du service de livraison (ce que le service perçoit) et part Orion ajoutée sur chaque livraison.
 * Réglée par l'administration Orion ; la grille par défaut est provisoire.
 */
export type GrilleLivraison = {
  tranches: TrancheTarif[];
  /** Prix de chaque km entamé au-delà de la dernière tranche. */
  parKmAuDela: { jour: number; nuit: number };
  /** Au-delà, la livraison est refusée (proposer le retrait). */
  distanceMaxKm: number;
  /** Heures de nuit, heure de Lomé (UTC+0) : de debut à fin, en passant par minuit. */
  nuitDebut: number;
  nuitFin: number;
  fraisOrionJour: number;
  fraisOrionNuit: number;
  /** true tant que la vraie grille des services n'a pas été saisie. */
  provisoire: boolean;
};

/** Grille « Livraison du colis » de Miabé Livreur (Lomé, catalogue 2026), en km entiers. */
export const GRILLE_PAR_DEFAUT: GrilleLivraison = {
  tranches: [
    { jusquaKm: 6, jour: 500, nuit: 700 },
    { jusquaKm: 11, jour: 1000, nuit: 1200 },
    { jusquaKm: 12, jour: 1200, nuit: 1400 },
    { jusquaKm: 16, jour: 1500, nuit: 1700 },
    { jusquaKm: 21, jour: 2000, nuit: 2200 },
    { jusquaKm: 22, jour: 2200, nuit: 2200 },
    { jusquaKm: 25, jour: 2500, nuit: 2700 },
    { jusquaKm: 30, jour: 3000, nuit: 3200 },
  ],
  parKmAuDela: { jour: 100, nuit: 100 },
  distanceMaxKm: 30,
  nuitDebut: 21,
  nuitFin: 6,
  fraisOrionJour: 100,
  fraisOrionNuit: 150,
  // Pas de frais de récupération du colis en plus (décision du 2026-12-20) : la grille est complète.
  provisoire: false,
};

/** Les routes de Lomé allongent le trajet d'environ 30 % par rapport à la ligne droite. */
const ROAD_FACTOR = 1.3;
/** La part Orion ne dépasse jamais ce montant (décision du 2026-12-20). */
export const FRAIS_ORION_MAX = 200;

export type Point = { latitude: number; longitude: number };

export function readPoint(latitude: unknown, longitude: unknown): Point | null {
  if ((latitude === undefined || latitude === null || latitude === '') && (longitude === undefined || longitude === null || longitude === '')) return null;
  const lat = Number(latitude); const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
    throw new BadRequestException('Le point choisi sur la carte est invalide.');
  }
  return { latitude: Math.round(lat * 1e6) / 1e6, longitude: Math.round(lng * 1e6) / 1e6 };
}

/** Coordonnées contenues dans un lien Google Maps (« q=6.13,1.22 », « @6.13,1.22,17z », « !3d6.13!4d1.22 »). */
export function pointFromMapsLink(value: string | null | undefined): Point | null {
  if (!value) return null;
  let text = value;
  try { text = decodeURIComponent(value); } catch { /* lien brut */ }
  const match = text.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/)
    ?? text.match(/[?&](?:q|query|ll|destination)=(-?\d+(?:\.\d+)?)[, ]+(-?\d+(?:\.\d+)?)/)
    ?? text.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/)
    ?? text.match(/^\s*(-?\d+(?:\.\d+)?)[, ]+(-?\d+(?:\.\d+)?)\s*$/);
  if (!match) return null;
  try { return readPoint(match[1], match[2]); } catch { return null; }
}

export function mapsLink(point: Point) {
  return `https://www.google.com/maps/search/?api=1&query=${point.latitude},${point.longitude}`;
}

export function haversineKm(a: Point, b: Point) {
  const rad = (deg: number) => deg * Math.PI / 180;
  const dLat = rad(b.latitude - a.latitude); const dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** Ordre de passage du livreur : la boutique la plus éloignée du client d'abord, puis à chaque fois la plus proche de lui. */
export function routeOrder<T extends Point>(shops: T[], customer: Point): T[] {
  const left = [...shops].sort((a, b) => haversineKm(b, customer) - haversineKm(a, customer));
  const ordered = left.splice(0, 1);
  while (left.length) {
    const current = ordered[ordered.length - 1];
    left.sort((a, b) => haversineKm(current, a) - haversineKm(current, b));
    ordered.push(left.shift()!);
  }
  return ordered;
}

/** Trajet du livreur, de boutique en boutique jusque chez le client. Distance estimée par la route, au dixième de km. */
export function routeKm(shops: Point[], customer: Point) {
  if (!shops.length) return 0;
  const stops = [...routeOrder(shops, customer), customer];
  let total = 0;
  for (let index = 1; index < stops.length; index++) total += haversineKm(stops[index - 1], stops[index]);
  return Math.max(0.1, Math.round(total * ROAD_FACTOR * 10) / 10);
}

export function isNight(grille: GrilleLivraison, at: Date) {
  const hour = at.getUTCHours(); // Lomé = UTC+0, pas d'heure d'été
  return grille.nuitDebut > grille.nuitFin
    ? hour >= grille.nuitDebut || hour < grille.nuitFin
    : hour >= grille.nuitDebut && hour < grille.nuitFin;
}

/** Les grilles sont en km entiers : la distance est arrondie au km le plus proche (6,4 km → 6 km). */
export function priceFor(grille: GrilleLivraison, distanceKm: number, night: boolean) {
  const km = Math.round(distanceKm);
  if (km > grille.distanceMaxKm) {
    throw new BadRequestException(`La livraison est limitée à ${grille.distanceMaxKm} km. Choisissez le retrait en boutique.`);
  }
  const slot = night ? 'nuit' : 'jour';
  const tranche = grille.tranches.find((row) => km <= row.jusquaKm);
  const fraisService = tranche
    ? tranche[slot]
    : grille.tranches[grille.tranches.length - 1][slot] + Math.ceil(km - grille.tranches[grille.tranches.length - 1].jusquaKm) * grille.parKmAuDela[slot];
  const fraisOrion = Math.min(FRAIS_ORION_MAX, night ? grille.fraisOrionNuit : grille.fraisOrionJour);
  return { fraisService, fraisOrion, total: fraisService + fraisOrion };
}

const wholeAmount = (value: unknown, label: string, max = 100_000) => {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > max) throw new BadRequestException(`${label} doit être un montant entier entre 0 et ${max.toLocaleString('fr-FR')} F.`);
  return amount;
};
const hourOf = (value: unknown, label: string) => {
  const hour = Number(value);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new BadRequestException(`${label} doit être une heure entre 0 et 23.`);
  return hour;
};

/** Valide une grille envoyée par l'administration. */
export function validateGrille(input: Record<string, unknown>): GrilleLivraison {
  if (!Array.isArray(input.tranches) || input.tranches.length === 0 || input.tranches.length > 20) {
    throw new BadRequestException('La grille doit avoir entre 1 et 20 tranches.');
  }
  const tranches = input.tranches.map((raw, index) => {
    const row = (raw ?? {}) as Record<string, unknown>;
    const km = Number(row.jusquaKm);
    if (!Number.isFinite(km) || km <= 0 || km > 200) throw new BadRequestException(`Tranche ${index + 1} : la distance doit être comprise entre 0 et 200 km.`);
    return { jusquaKm: Math.round(km * 10) / 10, jour: wholeAmount(row.jour, `Tranche ${index + 1} (jour)`), nuit: wholeAmount(row.nuit, `Tranche ${index + 1} (nuit)`) };
  });
  tranches.forEach((row, index) => {
    if (index > 0 && row.jusquaKm <= tranches[index - 1].jusquaKm) throw new BadRequestException('Les tranches doivent aller en distance croissante.');
  });
  const beyond = (input.parKmAuDela ?? {}) as Record<string, unknown>;
  const distanceMaxKm = Number(input.distanceMaxKm);
  if (!Number.isFinite(distanceMaxKm) || distanceMaxKm <= 0 || distanceMaxKm > 500) throw new BadRequestException('La distance maximale doit être comprise entre 1 et 500 km.');
  return {
    tranches,
    parKmAuDela: { jour: wholeAmount(beyond.jour, 'Le prix par km au-delà (jour)'), nuit: wholeAmount(beyond.nuit, 'Le prix par km au-delà (nuit)') },
    distanceMaxKm,
    nuitDebut: hourOf(input.nuitDebut, 'Le début de la nuit'),
    nuitFin: hourOf(input.nuitFin, 'La fin de la nuit'),
    fraisOrionJour: wholeAmount(input.fraisOrionJour, 'La part Orion (jour)', FRAIS_ORION_MAX),
    fraisOrionNuit: wholeAmount(input.fraisOrionNuit, 'La part Orion (nuit)', FRAIS_ORION_MAX),
    provisoire: false,
  };
}
