import { LivraisonService } from './livraison.service';
import { Livreur } from './livreur.model';

function setup(row: { statut: string; serviceLivraisonId: number | null; livreurId: number | null }) {
  const couriers = [{ id: 5, serviceLivraisonId: 1, statut: 'actif' }, { id: 6, serviceLivraisonId: 1, statut: 'suspendu' }, { id: 7, serviceLivraisonId: 2, statut: 'actif' }];
  let values: any; let params: any;
  const query: any = {
    update: () => query, set: (next: any) => { values = next; return query; }, where: (_sql: string, next: any) => { params = next; return query; },
    execute: async () => {
      if (row.statut !== params.statut || (row.serviceLivraisonId !== null && row.serviceLivraisonId !== params.serviceId)) return { affected: 0 };
      Object.assign(row, values); return { affected: 1 };
    },
  };
  const dataSource = { getRepository: (entity: unknown) => entity === Livreur
    ? { findOne: async ({ where }: any) => couriers.find((item) => item.id === where.id && item.serviceLivraisonId === where.serviceLivraisonId) ?? null }
    : { createQueryBuilder: () => query, exists: async () => true } };
  const announce = jest.fn(async () => ({ id: 1 }));
  const service = Object.assign(Object.create(LivraisonService.prototype), { dataSource, announceAssignment: announce }) as LivraisonService;
  return { row, announce, claim: (livreurId?: unknown, serviceId = 1) => service.claim({ service: { id: serviceId }, user: { id: 9 } } as any, 1, livreurId) };
}
const fresh = () => ({ statut: 'a_attribuer', serviceLivraisonId: null, livreurId: null });

describe('Prise en charge d’une livraison', () => {
  it('refuse sans livreur valable, et la commande reste visible par tous', async () => {
    const { row, claim, announce } = setup(fresh());
    await expect(claim()).rejects.toThrow('Choisissez le livreur');
    await expect(claim(6)).rejects.toThrow('suspendu');
    await expect(claim(7)).rejects.toThrow('ne fait pas partie');
    expect(row).toEqual(fresh());
    expect(announce).not.toHaveBeenCalled();
  });

  it('prend la commande et la confie au livreur en une fois, pour un seul service', async () => {
    const { row, claim, announce } = setup(fresh());
    await claim(5);
    expect(row).toMatchObject({ statut: 'attribuee', serviceLivraisonId: 1, livreurId: 5 });
    await expect(claim(7, 2)).rejects.toThrow('déjà été prise en charge');
    expect(announce).toHaveBeenCalledTimes(1);
  });

  it('permet de finir une ancienne prise en charge restée sans livreur, mais pas celle d’un autre service', async () => {
    const mine = setup({ ...fresh(), serviceLivraisonId: 1 });
    await mine.claim(5);
    expect(mine.row.livreurId).toBe(5);
    await expect(setup({ ...fresh(), serviceLivraisonId: 2 }).claim(5)).rejects.toThrow('déjà été prise en charge');
  });
});
