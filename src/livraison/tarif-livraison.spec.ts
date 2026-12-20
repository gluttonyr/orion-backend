import { GRILLE_PAR_DEFAUT, isNight, pointFromMapsLink, priceFor, routeKm, validateGrille } from './tarif-livraison';

// Lomé : Grand marché et Université de Lomé (environ 5,5 km à vol d'oiseau).
const marche = { latitude: 6.1286, longitude: 1.2232 };
const universite = { latitude: 6.1747, longitude: 1.2140 };

describe('tarif de livraison', () => {
  it('estime la distance par la route', () => {
    const km = routeKm([marche], universite);
    expect(km).toBeGreaterThan(6);
    expect(km).toBeLessThan(7.5);
  });

  it('passe par toutes les boutiques avant le client, en commençant par la plus éloignée', () => {
    // Client au marché : le livreur va d'abord à l'université, puis repasse par la boutique du marché.
    expect(routeKm([marche, universite], marche)).toBe(routeKm([universite], marche));
    const baguida = { latitude: 6.1600, longitude: 1.3300 };
    expect(routeKm([marche, universite], baguida)).toBeGreaterThan(routeKm([marche], baguida) + 3);
  });

  it('applique la tranche, la nuit et la part Orion', () => {
    expect(priceFor(GRILLE_PAR_DEFAUT, 2, false)).toEqual({ fraisService: 500, fraisOrion: 100, total: 600 });
    expect(priceFor(GRILLE_PAR_DEFAUT, 4.2, true)).toEqual({ fraisService: 1000, fraisOrion: 150, total: 1150 });
    // 12,3 km de jour : 1200 + 3 km entamés × 100
    expect(priceFor(GRILLE_PAR_DEFAUT, 12.3, false).fraisService).toBe(1500);
    expect(() => priceFor(GRILLE_PAR_DEFAUT, 41, false)).toThrow('40 km');
  });

  it('reconnaît la nuit à Lomé, à cheval sur minuit', () => {
    expect(isNight(GRILLE_PAR_DEFAUT, new Date('2026-12-20T20:59:00Z'))).toBe(false);
    expect(isNight(GRILLE_PAR_DEFAUT, new Date('2026-12-20T21:00:00Z'))).toBe(true);
    expect(isNight(GRILLE_PAR_DEFAUT, new Date('2026-12-21T05:59:00Z'))).toBe(true);
    expect(isNight(GRILLE_PAR_DEFAUT, new Date('2026-12-21T06:00:00Z'))).toBe(false);
  });

  it('lit les coordonnées des liens Google Maps', () => {
    expect(pointFromMapsLink('https://www.google.com/maps/search/?api=1&query=6.1286,1.2232')).toEqual(marche);
    expect(pointFromMapsLink('https://www.google.com/maps/place/X/@6.1286,1.2232,17z')).toEqual(marche);
    expect(pointFromMapsLink('https://maps.app.goo.gl/abc')).toBeNull();
  });

  it('refuse une part Orion au-dessus de 200 F et des tranches en désordre', () => {
    const base = { ...GRILLE_PAR_DEFAUT } as unknown as Record<string, unknown>;
    expect(() => validateGrille({ ...base, fraisOrionNuit: 250 })).toThrow('200');
    expect(() => validateGrille({ ...base, tranches: [{ jusquaKm: 5, jour: 1, nuit: 1 }, { jusquaKm: 3, jour: 1, nuit: 1 }] })).toThrow('croissante');
    expect(validateGrille(base).provisoire).toBe(false);
  });
});
