import { Logger } from '@nestjs/common';
import { routeKm, routeOrder, type Point } from './tarif-livraison';

/** Service de calcul d'itinéraire (OSRM, données OpenStreetMap), le même que celui du trajet affiché sur la carte. */
export const DEFAULT_ROUTING_URL = 'https://router.project-osrm.org';
const TIMEOUT_MS = 4000;
/** Le devis et le paiement doivent donner le même prix : la distance trouvée est réutilisée entre les deux. */
const ROAD_TTL_MS = 24 * 3600_000;
/** Une estimation est gardée moins longtemps, pour revenir vite à la vraie distance. */
const ESTIMATE_TTL_MS = 30 * 60_000;
const MAX_CACHED = 5000;

const logger = new Logger('DistanceRoute');
const cache = new Map<string, { km: number; expires: number }>();

type OsrmAnswer = { routes?: Array<{ distance?: unknown }>; waypoints?: Array<{ distance?: unknown }> };

async function fetchRoadKm(stops: Point[]): Promise<number> {
  const base = (process.env.ROUTING_URL || DEFAULT_ROUTING_URL).replace(/\/$/, '');
  const path = stops.map((stop) => `${stop.longitude},${stop.latitude}`).join(';');
  const response = await fetch(`${base}/route/v1/driving/${path}?overview=false`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`réponse ${response.status}`);
  const data = (await response.json()) as OsrmAnswer;
  const road = data.routes?.[0]?.distance;
  if (typeof road !== 'number' || !Number.isFinite(road)) throw new Error('aucun trajet trouvé');
  // Le trajet commence et finit sur la route la plus proche : on ajoute l'écart jusqu'aux points réels (aller-retour aux étapes).
  const gaps = (data.waypoints ?? []).reduce((sum, waypoint, index, all) => {
    const gap = Number(waypoint.distance ?? 0) || 0;
    return sum + gap * (index === 0 || index === all.length - 1 ? 1 : 2);
  }, 0);
  return Math.max(0.1, Math.round((road + gaps) / 100) / 10);
}

/**
 * Distance par la route, de boutique en boutique jusque chez le client, au dixième de km.
 * Si le service d'itinéraire ne répond pas, on revient à l'estimation (ligne droite + 30 %) pour ne pas bloquer la commande.
 */
export async function roadKm(shops: Point[], customer: Point): Promise<number> {
  if (!shops.length) return 0;
  const stops: Point[] = [...routeOrder(shops, customer), customer];
  const key = stops.map((stop) => `${stop.latitude},${stop.longitude}`).join(';');
  const known = cache.get(key);
  if (known && known.expires > Date.now()) return known.km;

  let km: number;
  let ttl = ROAD_TTL_MS;
  try {
    km = await fetchRoadKm(stops);
  } catch (error) {
    km = routeKm(shops, customer);
    ttl = ESTIMATE_TTL_MS;
    logger.warn(`Itinéraire indisponible, distance estimée : ${error instanceof Error ? error.message : String(error)}`);
  }
  cache.delete(key);
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value as string);
  cache.set(key, { km, expires: Date.now() + ttl });
  return km;
}

/** Pour les tests. */
export const clearRoadCache = () => cache.clear();
