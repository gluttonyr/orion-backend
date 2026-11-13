import { BadGatewayException, BadRequestException, ConflictException } from '@nestjs/common';
import { RetraitService } from './retrait.service';
import { FedaPayService } from './fedapay.service';

function setup(options: { libere?: number; reserved?: Array<{ statut: string; total: string }>; pending?: number; payout?: () => Promise<{ id: string; status: string }> } = {}) {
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
      : entity.name === 'VenteRemise' ? query({ total: String(options.libere ?? 10_000) }) : query(options.reserved ?? [], true),
    count: async () => options.pending ?? 0,
    create: (_entity: unknown, value: object) => ({ id: 1, ...value }),
    save: async (_entity: unknown, value: object) => { saved.push({ ...value }); return value; },
  };
  const repo = { save: jest.fn(async (value) => { saved.push({ ...value }); return value; }) };
  const dataSource: any = { transaction: (work: (m: unknown) => unknown) => work(manager), manager, getRepository: () => repo };
  const fedapay = { createAndStartPayout: jest.fn(options.payout ?? (async () => ({ id: '777', status: 'started' }))) };
  const config = { get: () => 'TG' };
  const notifications = { notifyWithdrawal: jest.fn() };
  const service = new RetraitService(dataSource, fedapay as any, config as any, notifications as any);
  return { service, fedapay, saved, notifications };
}

describe('RetraitService', () => {
  it('launches a FedaPay payout for a valid request and keeps it pending', async () => {
    const { service, fedapay } = setup();
    const retrait = await service.request(9, { montant: 2_000, mode: 'togocel', telephone: '+228 90 11 22 33' });
    expect(fedapay.createAndStartPayout).toHaveBeenCalledWith(expect.objectContaining({ amount: 2_000, mode: 'togocel', phone: '90112233', country: 'tg' }));
    expect(retrait).toMatchObject({ statut: 'en_cours', fedapayPayoutId: '777', montant: 2_000 });
  });

  it('refuses more than the withdrawable balance (released minus pending/sent withdrawals)', async () => {
    const { service, fedapay } = setup({ libere: 5_000, reserved: [{ statut: 'envoye', total: '4000' }] });
    await expect(service.request(9, { montant: 2_000, mode: 'togocel', telephone: '90112233' })).rejects.toThrow('Solde insuffisant');
    expect(fedapay.createAndStartPayout).not.toHaveBeenCalled();
  });

  it('allows only one pending withdrawal at a time', async () => {
    const { service } = setup({ pending: 1 });
    await expect(service.request(9, { montant: 1_000, mode: 'togocel', telephone: '90112233' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('marks the withdrawal as failed (amount released) when FedaPay refuses', async () => {
    const { service, saved } = setup({ payout: async () => { throw new BadGatewayException('Payouts non activés'); } });
    await expect(service.request(9, { montant: 1_000, mode: 'moov_tg', telephone: '90112233' })).rejects.toThrow('Payouts non activés');
    expect(saved.at(-1)).toMatchObject({ statut: 'echoue', erreur: 'Payouts non activés' });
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
