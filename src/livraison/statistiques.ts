import type { LivraisonStatut } from './livraison.model';

export type StatPeriod = 'semaine' | 'mois' | 'annee';
export type StatDelivery = {
  statut: LivraisonStatut; frais: number; distanceKm: number | null; livreurId: number | null;
  createdAt: Date; updatedAt: Date; priseEnChargeAt: Date | null; attribueeAt: Date | null; recupereeAt: Date | null; livreeAt: Date | null;
};
type Bucket = { periode: string; recues: number; abouties: number; livrees: number; taux: number | null; frais: number };

/** Début de la période et de celle d'avant, de même longueur, pour comparer. */
export function periodBounds(period: StatPeriod, now = new Date()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (period === 'semaine') start.setDate(start.getDate() - 6);
  if (period === 'mois') start.setDate(start.getDate() - 29);
  if (period === 'annee') start.setMonth(start.getMonth() - 11, 1);
  const previousStart = new Date(start);
  if (period === 'semaine') previousStart.setDate(previousStart.getDate() - 7);
  if (period === 'mois') previousStart.setDate(previousStart.getDate() - 30);
  if (period === 'annee') previousStart.setMonth(previousStart.getMonth() - 12);
  return { start, previousStart };
}

const two = (value: number) => String(value).padStart(2, '0');
const takenAt = (item: StatDelivery) => item.priseEnChargeAt ?? item.createdAt;
const doneAt = (item: StatDelivery) => item.livreeAt ?? item.updatedAt;
/** Part des livraisons prises en charge qui sont arrivées chez le client ; null quand il n'y en a eu aucune. */
const rate = (done: number, taken: number) => (taken ? Math.round((done / taken) * 100) : null);
const average = (values: number[]) => (values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null);
const minutes = (from: Date | null, to: Date | null) => {
  const value = from && to ? (to.getTime() - from.getTime()) / 60000 : -1;
  return value >= 0 ? [value] : [];
};

/**
 * Deux façons de compter, à ne pas mélanger : le taux suit les livraisons PRISES EN CHARGE ce jour-là,
 * les revenus et les livraisons terminées sont comptés le jour de la REMISE au client.
 */
function summarize(deliveries: StatDelivery[], from: Date, to: Date) {
  const within = (date: Date) => date >= from && date < to;
  const taken = deliveries.filter((item) => within(takenAt(item)));
  const done = deliveries.filter((item) => item.statut === 'livree' && within(doneAt(item)));
  const frais = done.reduce((sum, item) => sum + item.frais, 0);
  return {
    taken, done,
    totaux: {
      recues: taken.length,
      livrees: done.length,
      enCours: taken.filter((item) => ['attribuee', 'recuperee', 'en_route'].includes(item.statut)).length,
      annulees: taken.filter((item) => item.statut === 'annulee').length,
      taux: rate(taken.filter((item) => item.statut === 'livree').length, taken.length),
      frais,
      fraisMoyen: done.length ? Math.round(frais / done.length) : null,
      distanceKm: Math.round(done.reduce((sum, item) => sum + (item.distanceKm ?? 0), 0) * 10) / 10,
      dureeMoyenneMinutes: average(done.flatMap((item) => minutes(takenAt(item), doneAt(item)))),
      attenteMoyenneMinutes: average(done.flatMap((item) => minutes(item.attribueeAt, item.recupereeAt))),
      trajetMoyenMinutes: average(done.flatMap((item) => minutes(item.recupereeAt, doneAt(item)))),
    },
  };
}

export function computeStatistics(deliveries: StatDelivery[], period: StatPeriod, now = new Date()) {
  const { start, previousStart } = periodBounds(period, now);
  const end = new Date(now.getTime() + 1);
  const current = summarize(deliveries, start, end);
  const previous = summarize(deliveries, previousStart, start).totaux;

  const key = (date: Date) => `${date.getFullYear()}-${two(date.getMonth() + 1)}${period === 'annee' ? '' : `-${two(date.getDate())}`}`;
  const buckets = new Map<string, Bucket>();
  for (const cursor = new Date(start); cursor <= now;) {
    buckets.set(key(cursor), { periode: key(cursor), recues: 0, abouties: 0, livrees: 0, taux: null, frais: 0 });
    if (period === 'annee') cursor.setMonth(cursor.getMonth() + 1); else cursor.setDate(cursor.getDate() + 1);
  }
  const perCourier = new Map<number, StatDelivery[]>();
  for (const item of current.taken) {
    const bucket = buckets.get(key(takenAt(item)))!;
    bucket.recues += 1;
    if (item.statut === 'livree') bucket.abouties += 1;
  }
  for (const item of current.done) {
    const bucket = buckets.get(key(doneAt(item)))!;
    bucket.livrees += 1;
    bucket.frais += item.frais;
  }
  for (const bucket of buckets.values()) bucket.taux = rate(bucket.abouties, bucket.recues);

  for (const item of new Set([...current.taken, ...current.done])) {
    if (item.livreurId) perCourier.set(item.livreurId, [...(perCourier.get(item.livreurId) ?? []), item]);
  }
  const livreurs = [...perCourier].map(([id, items]) => {
    const { recues, livrees, enCours, taux, frais, dureeMoyenneMinutes } = summarize(items, start, end).totaux;
    return { id, recues, livrees, enCours, taux, frais, dureeMoyenneMinutes };
  }).sort((a, b) => b.livrees - a.livrees || b.frais - a.frais);

  return {
    periode: period,
    depuis: start.toISOString(),
    totaux: current.totaux,
    precedent: { recues: previous.recues, livrees: previous.livrees, taux: previous.taux, frais: previous.frais },
    serie: [...buckets.values()],
    livreurs,
  };
}
