import { clearRoadCache, roadKm } from './distance-route';
import { LivraisonService } from './livraison.service';
import { routeKm } from './tarif-livraison';

const marche = { latitude: 6.1286, longitude: 1.2232 };
const universite = { latitude: 6.1747, longitude: 1.214 };
const answer = (distance: number, gaps = [0, 0]) =>
  ({ ok: true, json: async () => ({ routes: [{ distance }], waypoints: gaps.map((gap) => ({ distance: gap })) }) }) as unknown as Response;

describe('distance par la route', () => {
  let fetchMock: jest.SpyInstance;
  beforeEach(() => {
    clearRoadCache();
    fetchMock = jest.spyOn(global, 'fetch');
  });
  afterEach(() => jest.restoreAllMocks());

  it('utilise la vraie route, de la boutique au client', async () => {
    fetchMock.mockResolvedValue(answer(6300));
    await expect(roadKm([marche], universite)).resolves.toBe(6.3);
    expect(fetchMock.mock.calls[0][0]).toContain('/route/v1/driving/1.2232,6.1286;1.214,6.1747');
  });

  it('ajoute l’écart entre la route et les points réels', async () => {
    fetchMock.mockResolvedValue(answer(6300, [100, 400]));
    await expect(roadKm([marche], universite)).resolves.toBe(6.8);
  });

  it('garde la même distance entre le devis et le paiement', async () => {
    fetchMock.mockResolvedValueOnce(answer(6300)).mockRejectedValue(new Error('coupure'));
    await roadKm([marche], universite);
    await expect(roadKm([marche], universite)).resolves.toBe(6.3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ne répond pas', () => Promise.reject(new Error('coupure'))],
    ['renvoie une erreur', () => Promise.resolve({ ok: false, status: 429 })],
    ['ne trouve aucun trajet', () => Promise.resolve({ ok: true, json: async () => ({ routes: [] }) })],
  ])('revient à l’estimation si le service %s', async (_label, reply) => {
    fetchMock.mockImplementation(reply);
    await expect(roadKm([marche], universite)).resolves.toBe(routeKm([marche], universite));
  });

  it('fixe le prix du devis sur la distance par la route', async () => {
    fetchMock.mockResolvedValue(answer(6300));
    const dataSource = {
      query: async () => [{ id: 1, nom: 'Boutique', address: null, localisation: null, ...marche }],
      getRepository: () => ({ findOne: async () => null }),
    };
    const service = Object.assign(Object.create(LivraisonService.prototype), { dataSource }) as LivraisonService;
    const quote = await service.quote([1], universite, new Date('2026-12-23T12:00:00Z'));
    expect(quote).toMatchObject({ distanceKm: 6.3, fraisService: 500, fraisOrion: 100, total: 600 });
  });
});
