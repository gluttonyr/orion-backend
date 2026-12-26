import { LivraisonService } from './livraison.service';

function setup(statut: string) {
  const row: any = { id: 1, livreurId: 5, venteId: 3, statut, recupereeAt: null, enRouteAt: null };
  const repo = { findOne: async () => ({ ...row }), update: async (_where: unknown, changes: object) => { Object.assign(row, changes); return { affected: 1 }; } };
  const customer = jest.fn(); const managers = jest.fn();
  const service = Object.assign(Object.create(LivraisonService.prototype), {
    dataSource: { getRepository: () => repo }, notifyCustomer: customer, notifyManagers: managers,
    describe: async () => [{ commande: { reference: 'REF-1' } }],
  }) as LivraisonService;
  const ctx = { livreur: { id: 5 }, service: { id: 1 }, user: { prenom: 'Yao', nom: 'L' } } as any;
  return { row, customer, managers, advance: (next: unknown) => service.advance(ctx, 1, next) };
}

describe('Étapes déclarées par le livreur', () => {
  it('récupérer le colis lance la livraison en un geste, avec un seul message à chacun', async () => {
    const { row, customer, managers, advance } = setup('attribuee');
    await advance('en_route');
    expect(row).toMatchObject({ statut: 'en_route', recupereeAt: expect.any(Date), enRouteAt: expect.any(Date) });
    expect(customer).toHaveBeenCalledTimes(1);
    expect(managers).toHaveBeenCalledTimes(1);
  });

  it('garde le colis en main quand une autre livraison est en cours, puis part livrer', async () => {
    const { row, managers, advance } = setup('attribuee');
    await advance('recuperee');
    expect(row).toMatchObject({ statut: 'recuperee', enRouteAt: null });
    const picked = row.recupereeAt;
    await advance('en_route');
    expect(row).toMatchObject({ statut: 'en_route', recupereeAt: picked });
    expect(managers).toHaveBeenCalledTimes(1);
  });

  it('refuse de sauter la remise ou de revenir en arrière', async () => {
    await expect(setup('attribuee').advance('livree')).rejects.toThrow('pas possible');
    await expect(setup('en_route').advance('recuperee')).rejects.toThrow('pas possible');
  });
});
