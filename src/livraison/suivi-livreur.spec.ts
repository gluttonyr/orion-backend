import { NotFoundException } from '@nestjs/common';
import { LivraisonService } from './livraison.service';
import { oublierTrajet, trajetRestant } from './suivi-trajet';

const boutique = { latitude: 6.1286, longitude: 1.2232 };
const client = { latitude: 6.1747, longitude: 1.214 };
const route = { ok: true, json: async () => ({ routes: [{ distance: 6300, duration: 600, geometry: { coordinates: [[1.2232, 6.1286], [1.215, 6.17]] } }] }) } as unknown as Response;

describe('suivi du livreur', () => {
  let fetchMock: jest.SpyInstance;
  beforeEach(() => { oublierTrajet(1); fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(route); });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  const build = (delivery: unknown, enCours = 1) => {
    const qb: Record<string, jest.Mock> = { getOne: jest.fn().mockResolvedValue(delivery) };
    for (const name of ['addSelect', 'innerJoin', 'where']) qb[name] = jest.fn(() => qb);
    const query = jest.fn().mockResolvedValue([[{ id: 1, statut: 'en_route', ...client }], 1]);
    const source = { query, getRepository: () => ({ createQueryBuilder: () => qb, count: async () => enCours }) };
    return { service: new LivraisonService(source as any, {} as any, {} as any), qb, query };
  };
  const enRoute = { id: 1, statut: 'en_route', livreurId: 3, ...client, positionLatitude: boutique.latitude, positionLongitude: boutique.longitude, positionAt: new Date(Date.now() - 12_000) };

  it('donne la position, son âge et la durée restante au client de la commande', async () => {
    const { service, qb } = build(enRoute);
    const suivi = await service.customerTracking(2, 1);
    expect(suivi).toMatchObject({ position: boutique, destination: client, arrivee: { distanceKm: 6.3, minutes: 10 } });
    expect(suivi.ageSecondes).toBeGreaterThanOrEqual(12);
    expect(qb.where.mock.calls[0]).toEqual([expect.stringContaining('sale.utilisateurId = :userId'), { id: 1, userId: 2 }]);
    // Tracé déjà connu : on ne le renvoie pas.
    expect((await service.customerTracking(2, 1, String(suivi.trajetVersion))).trajet).toBeNull();
  });

  it('montre la même carte au gestionnaire, mais seulement pour son service', async () => {
    const { service, qb } = build(enRoute);
    expect(await service.managerTracking({ service: { id: 4 } } as any, 1)).toMatchObject({ position: boutique, destination: client, arrivee: { minutes: 10 } });
    expect(qb.where.mock.calls[0]).toEqual([expect.stringContaining('livraison.serviceLivraisonId = :serviceId'), { id: 1, serviceId: 4 }]);
    await expect(build(null).service.managerTracking({ service: { id: 9 } } as any, 1)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuse un autre client', async () => {
    await expect(build(null).service.customerTracking(9, 1)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('ne montre plus rien une fois la commande livrée', async () => {
    expect(await build({ ...enRoute, statut: 'livree' }).service.customerTracking(2, 1)).toMatchObject({ position: null, trajet: null });
  });

  it('n’annonce pas de durée si le livreur a un autre colis', async () => {
    expect(await build(enRoute, 2).service.customerTracking(2, 1)).toMatchObject({ autresCourses: true, arrivee: null });
  });

  it('n’enregistre la position que sur les colis en main du livreur', async () => {
    const { service, query } = build(null);
    expect(await service.savePosition({ livreur: { id: 3 } } as any, boutique)).toMatchObject({ suivies: [1], livraisonId: 1 });
    expect(query.mock.calls[0][1]).toEqual([boutique.latitude, boutique.longitude, 3, ['recuperee', 'en_route']]);
  });

  it('garde la position de l’application quand une page web est aussi ouverte', async () => {
    const { service, query } = build(null);
    const ctx = { livreur: { id: 3 } } as any;
    expect(await service.savePosition(ctx, client, null, true)).toMatchObject({ autreAppareil: false });
    await service.savePosition(ctx, boutique);
    expect(await service.savePosition(ctx, client, null, true)).toMatchObject({ autreAppareil: true });
    expect(query).toHaveBeenCalledTimes(2);
    jest.useFakeTimers({ now: Date.now() + 31_000 });
    expect(await service.savePosition(ctx, client, null, true)).toMatchObject({ autreAppareil: false });
  });

  it('ne recalcule le trajet que si le livreur a avancé, au plus toutes les 30 s', async () => {
    jest.useFakeTimers();
    const plusLoin = { latitude: 6.14, longitude: 1.22 };
    await trajetRestant(1, boutique, client);
    await trajetRestant(1, plusLoin, client);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(31_000);
    await trajetRestant(1, boutique, client);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await trajetRestant(1, plusLoin, client);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('continue sans trajet si le service d’itinéraire est coupé', async () => {
    fetchMock.mockRejectedValue(new Error('coupure'));
    expect(await build(enRoute).service.customerTracking(2, 1)).toMatchObject({ position: boutique, arrivee: null });
  });
});
