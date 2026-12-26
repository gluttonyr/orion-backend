import { computeStatistics, type StatDelivery } from './statistiques';

const now = new Date(2026, 11, 24, 18, 0);
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);
const item = (values: Partial<StatDelivery>): StatDelivery => ({
  statut: 'attribuee', frais: 1000, distanceKm: 3, livreurId: 1, createdAt: at(24, 9), updatedAt: at(24, 9),
  priseEnChargeAt: null, attribueeAt: null, recupereeAt: null, livreeAt: null, ...values,
});

describe('Statistiques de livraison', () => {
  const stats = computeStatistics([
    item({ statut: 'livree', priseEnChargeAt: at(24, 10), attribueeAt: at(24, 10), recupereeAt: at(24, 10, 20), livreeAt: at(24, 11) }),
    item({ priseEnChargeAt: at(24, 12), livreurId: 2 }),
    // Prise le 23, remise le 24 : le taux va au 23, le revenu au 24.
    item({ statut: 'livree', frais: 700, priseEnChargeAt: at(23, 20), livreeAt: at(24, 8) }),
    // Prise avant la période, remise pendant : le revenu compte quand même.
    item({ statut: 'livree', frais: 500, priseEnChargeAt: at(17, 20), livreeAt: at(18, 8) }),
    // Période précédente seulement.
    item({ statut: 'livree', frais: 300, priseEnChargeAt: at(15, 10), livreeAt: at(15, 11) }),
  ], 'semaine', now);
  const day = (key: string) => stats.serie.find((row) => row.periode === key)!;

  it('compte le taux le jour de la prise en charge et le revenu le jour de la remise', () => {
    expect(stats.serie).toHaveLength(7);
    expect(day('2026-12-24')).toMatchObject({ recues: 2, abouties: 1, taux: 50, livrees: 2, frais: 1700 });
    expect(day('2026-12-23')).toMatchObject({ recues: 1, taux: 100, livrees: 0, frais: 0 });
    expect(day('2026-12-20').taux).toBeNull();
  });

  it('donne des totaux égaux à la somme des jours, et la période d’avant', () => {
    expect(stats.totaux).toMatchObject({ recues: 3, livrees: 3, enCours: 1, taux: 67, frais: 2200, attenteMoyenneMinutes: 20, trajetMoyenMinutes: 40 });
    expect(stats.serie.reduce((sum, row) => sum + row.frais, 0)).toBe(2200);
    expect(stats.precedent).toMatchObject({ recues: 2, livrees: 1, taux: 100, frais: 300 });
  });

  it('détaille chaque livreur', () => {
    expect(stats.livreurs).toEqual([
      expect.objectContaining({ id: 1, recues: 2, livrees: 3, frais: 2200 }),
      expect.objectContaining({ id: 2, recues: 1, livrees: 0, enCours: 1, taux: 0, dureeMoyenneMinutes: null }),
    ]);
  });

  it('couvre 30 jours et 12 mois', () => {
    expect(computeStatistics([], 'mois', now).serie).toHaveLength(30);
    expect(computeStatistics([], 'annee', now).serie).toHaveLength(12);
  });
});
