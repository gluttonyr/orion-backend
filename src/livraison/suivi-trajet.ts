import { DEFAULT_ROUTING_URL } from './distance-route';
import { haversineKm, type Point } from './tarif-livraison';

/** Trajet restant du livreur jusqu'au client. Les points sont au format [longitude, latitude]. */
export type TrajetRestant = { version: number; distanceKm: number; minutes: number; points: [number, number][] };

/** Le trajet n'est recalculé que si le livreur a vraiment avancé, et jamais plus d'une fois par 30 s et par livraison. */
const REFRESH_MS = 30_000;
const MIN_MOVE_KM = 0.05;
const TIMEOUT_MS = 4000;
const MAX_CACHED = 1000;

type Entry = { at: number; from: Point; trajet: Promise<TrajetRestant | null> };
const cache = new Map<number, Entry>();

type OsrmAnswer = { routes?: Array<{ distance: number; duration: number; geometry: { coordinates: [number, number][] } }> };

async function fetchTrajet(from: Point, to: Point, version: number): Promise<TrajetRestant | null> {
  try {
    const base = (process.env.ROUTING_URL || DEFAULT_ROUTING_URL).replace(/\/$/, '');
    const path = [from, to].map((point) => `${point.longitude},${point.latitude}`).join(';');
    const response = await fetch(`${base}/route/v1/driving/${path}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return null;
    const route = ((await response.json()) as OsrmAnswer).routes?.[0];
    if (!route || !Number.isFinite(route.distance) || !Number.isFinite(route.duration)) return null;
    return {
      version,
      distanceKm: Math.round(route.distance / 100) / 10,
      minutes: Math.max(1, Math.round(route.duration / 60)),
      points: [...route.geometry.coordinates, [to.longitude, to.latitude]],
    };
  } catch {
    return null; // Sans trajet, la carte montre quand même le livreur.
  }
}

export async function trajetRestant(livraisonId: number, from: Point, to: Point): Promise<TrajetRestant | null> {
  const known = cache.get(livraisonId);
  if (known) {
    const recent = Date.now() - known.at < REFRESH_MS;
    const still = haversineKm(known.from, from) < MIN_MOVE_KM;
    if (recent || (still && (await known.trajet))) return known.trajet;
  }
  const at = Date.now();
  const trajet = fetchTrajet(from, to, at);
  cache.delete(livraisonId);
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value as number);
  cache.set(livraisonId, { at, from, trajet });
  return trajet;
}

export const oublierTrajet = (livraisonId: number) => cache.delete(livraisonId);
