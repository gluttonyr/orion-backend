import { BadGatewayException, BadRequestException, ConflictException } from '@nestjs/common';
import { RetraitService } from './retrait.service';
import { FedaPayRefusedError, FedaPayService } from './fedapay.service';

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

function setup(options: { libere?: number; remises?: Array<{ montant: string; liberation: string }>; reserved?: Array<{ statut: string; total: string }>; pending?: number; create?: () => Promise<{ id: string; status: string }>; start?: () => Promise<string>; finishedByWebhook?: boolean } = {}) {
  const saved: any[] = [];
  const query = (result: unknown, many = false) => {
    const qb: any = {
      select: () => qb, addSelect: () => qb, where: () => qb, groupBy: () => qb, setLock: () => qb,
      getRawOne: async () => result, getRawMany: async () => (many ? result : []), getOne: async () => result,
    };
    return qb;
  };
  const manager: any = {
    createQueryBuilder: (entity: { name: string }) => entity.name === 'Utilisateur'
      ? query({ id: 9, nom: 'Kadanga', prenom: 'Réginald', email: 'r@orion.tg' })
      : entity.name === 'VenteRemise' ? query(options.remises ?? [{ montant: String(options.libere ?? 10_000), liberation: daysAgo(2) }], true) : query(options.reserved ?? [], true),
    count: async () => options.pending ?? 0,
    create: (_entity: unknown, value: object) => ({ id: 1, ...value }),
    save: async (_entity: unknown, value: object) => { saved.push({ ...value }); return value; },
  };
  const repo = {
    update: jest.fn(async (where: { statut?: string }, value: object) => {
      if (options.finishedByWebhook && where.statut) return { affected: 0 };
      saved.push({ ...value });
      return { affected: 1 };
    }),
    findOne: jest.fn(async () => ({ id: 1, statut: 'envoye' })),
  };
  const dataSource: any = { transaction: (work: (m: unknown) => unknown) => work(manager), manager, getRepository: () => repo };
  const fedapay = {
    createPayout: jest.fn(options.create ?? (async () => ({ id: '777', status: 'pending' }))),
    startPayout: jest.fn(options.start ?? (async () => 'started')),
  };
  const config = { get: () => 'TG' };
  const notifications = { notifyWithdrawal: jest.fn(), notifyAdmins: jest.fn() };
  const service = new RetraitService(dataSource, fedapay as any, config as any, notifications as any);
  return { service, fedapay, saved, notifications };
}

describe('RetraitService', () => {
  it('launches a FedaPay payout for a valid request and keeps it pending', async () => {
    const { service, fedapay } = setup();
    const retrait = await service.request(9, { montant: 2_000, mode: 'togocel', telephone: '+228 90 11 22 33' });
    expect(fedapay.createPayout).toHaveBeenCalledWith(expect.objectContaining({ amount: 2_000, mode: 'togocel', phone: '90112233', country: 'tg' }));
    expect(retrait).toMatchObject({ statut: 'en_cours', fedapayPayoutId: '777', montant: 2_000 });
  });

  it('refuses more than the withdrawable balance (released minus pending/sent withdrawals)', async () => {
    const { service, fedapay } = setup({ libere: 5_000, reserved: [{ statut: 'envoye', total: '4000' }] });
    await expect(service.request(9, { montant: 2_000, mode: 'togocel', telephone: '90112233' })).rejects.toThrow('Solde insuffisant');
    expect(fedapay.createPayout).not.toHaveBeenCalled();
  });

  it('waits 24 h after a release before the amount can be withdrawn', async () => {
    // 5 000 libérés hier + 5 500 libérés il y a une heure : seuls 5 000 sont retirables.
    const remises = [{ montant: '5000', liberation: daysAgo(1.5) }, { montant: '5500', liberation: daysAgo(1 / 24) }];
    const { service, fedapay } = setup({ remises });
    const soldes = await service.soldes(9);
    expect(soldes).toMatchObject({ libere: 10_500, enAttenteDelai: 5_500, disponible: 5_000 });
    expect(soldes.prochaineDisponibilite).not.toBeNull();
    await expect(service.request(9, { montant: 6_000, mode: 'togocel', telephone: '90112233' })).rejects.toThrow(/maximum 5.000 FCFA pour le moment. 5.500 FCFA libérés récemment/);
    await expect(service.request(9, { montant: 5_000, mode: 'togocel', telephone: '90112233' })).resolves.toMatchObject({ montant: 5_000 });
    expect(fedapay.createPayout).toHaveBeenCalledTimes(1);
  });

  it('allows only one pending withdrawal at a time', async () => {
    const { service } = setup({ pending: 1 });
    await expect(service.request(9, { montant: 1_000, mode: 'togocel', telephone: '90112233' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('marks the withdrawal as failed (amount released) when FedaPay refuses', async () => {
    const { service, saved } = setup({ create: async () => { throw new BadGatewayException('Payouts non activés'); } });
    await expect(service.request(9, { montant: 1_000, mode: 'moov_tg', telephone: '90112233' })).rejects.toThrow('Payouts non activés');
    expect(saved.at(-1)).toMatchObject({ statut: 'echoue', erreur: 'Payouts non activés' });
  });

  it('marks the withdrawal as failed when FedaPay clearly refuses to send it', async () => {
    const { service, saved } = setup({ start: async () => { throw new FedaPayRefusedError('Solde FedaPay insuffisant'); } });
    await expect(service.request(9, { montant: 1_000, mode: 'togocel', telephone: '90112233' })).rejects.toThrow('Solde FedaPay insuffisant');
    expect(saved.at(-1)).toMatchObject({ statut: 'echoue' });
  });

  it('keeps the amount reserved and the payout ID when the answer to the sending is lost', async () => {
    const { service, saved, notifications } = setup({ start: async () => { throw new BadGatewayException('FedaPay est momentanément inaccessible'); } });
    await expect(service.request(9, { montant: 1_000, mode: 'togocel', telephone: '90112233' }))
      .resolves.toMatchObject({ statut: 'en_cours', fedapayPayoutId: '777' });
    expect(saved).toContainEqual({ fedapayPayoutId: '777', fedapayStatut: 'pending' });
    expect(saved.some((row) => row.statut === 'echoue')).toBe(false);
    expect(notifications.notifyAdmins).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a withdrawal already finished by a webhook', async () => {
    const { service, notifications } = setup({ finishedByWebhook: true });
    await expect(service.request(9, { montant: 1_000, mode: 'togocel', telephone: '90112233' })).resolves.toMatchObject({ statut: 'envoye' });
    expect(notifications.notifyWithdrawal).not.toHaveBeenCalled();
  });

  it('validates amount, operator and phone number', async () => {
    const { service } = setup();
    await expect(service.request(9, { montant: 100, mode: 'togocel', telephone: '90112233' })).rejects.toThrow('minimum');
    await expect(service.request(9, { montant: 1_000, mode: 'mtn_open', telephone: '90112233' })).rejects.toThrow('opérateur');
    await expect(service.request(9, { montant: 1_000, mode: 'togocel', telephone: '1234' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('maps FedaPay payout statuses', () => {
    expect(FedaPayService.payoutStatusToRetrait('sent')).toBe('envoye');
    expect(FedaPayService.payoutStatusToRetrait('failed')).toBe('echoue');
    expect(FedaPayService.payoutStatusToRetrait('started')).toBe('en_cours');
  });
});
