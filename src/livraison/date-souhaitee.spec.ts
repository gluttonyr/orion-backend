import { dateSouhaitee, jourLisible } from './date-souhaitee';

describe('jour de livraison souhaité', () => {
  const now = new Date('2026-12-29T22:30:00Z');

  it('va d’aujourd’hui à cinq jours, en passant le mois et l’année', () => {
    expect(dateSouhaitee(0, now)).toBe('2026-12-29');
    expect(dateSouhaitee(5, now)).toBe('2027-01-03');
    expect(jourLisible('2027-01-03')).toBe('dimanche 3 janvier');
  });

  it.each([undefined, null, '', '2', -1, 6, 1.5, true])('refuse %p : le choix est obligatoire', (value) => {
    expect(() => dateSouhaitee(value, now)).toThrow('Choisissez pour quand');
  });
});
