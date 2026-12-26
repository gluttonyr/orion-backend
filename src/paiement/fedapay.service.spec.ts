import { UnauthorizedException } from '@nestjs/common';
import { Webhook } from 'fedapay';
import { FedaPayRefusedError, FedaPayService } from './fedapay.service';

const secret = 'wh_test_secret';

function createWebhookService(): FedaPayService {
  return new FedaPayService(
    { get: jest.fn().mockReturnValue(secret) } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
}

function signedPayload(event: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify(event));
  const signature = Webhook.generateTestHeaderString({ payload: payload.toString('utf8'), secret });
  return { payload, signature };
}

describe('FedaPayService.initPayment', () => {
  const pay = (buyerId: number) => {
    const service = createWebhookService() as any;
    service.config.get = (key: string) => ({ APP_BASE_URL: 'https://orion.test', FEDAPAY_SECRET_KEY: 'x', FEDAPAY_ENVIRONMENT: 'sandbox' })[key];
    service.utilisateurService = { findOne: async () => ({ id: buyerId, prenom: 'A', nom: 'B', email: 'a@b.tg' }) };
    service.produitService = { findPublishedOne: async () => ({ id: 1, nom: 'Pagne', proprietaireId: 9, stock: 0 }) };
    return service.initPayment({ produitIds: [1], quantites: [1] }, buyerId);
  };

  it('refuse à un commerçant son propre produit, mais pas celui d’un autre', async () => {
    await expect(pay(9)).rejects.toThrow('votre propre produit');
    await expect(pay(3)).rejects.toThrow('stock est insuffisant'); // la règle du propriétaire est passée
  });
});

describe('FedaPayService.handleWebhook', () => {
  it('processes a signed transaction event using its provider ID', async () => {
    const service = createWebhookService();
    const confirm = jest.spyOn(service as any, 'confirmPaymentByProviderId').mockResolvedValue({ status: 'SUCCESS' });
    const signed = signedPayload({ name: 'transaction.approved', object: { id: 12345 } });

    await expect(service.handleWebhook(signed.payload, signed.signature)).resolves.toEqual({ received: true });
    expect(confirm).toHaveBeenCalledWith('12345');
  });

  it('ignores transaction.created until a payment result is available', async () => {
    const service = createWebhookService();
    const confirm = jest.spyOn(service as any, 'confirmPaymentByProviderId');
    const signed = signedPayload({ name: 'transaction.created', object: { id: 12345 } });

    await expect(service.handleWebhook(signed.payload, signed.signature)).resolves.toEqual({ received: true, processed: false });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('rejects events with an invalid signature', async () => {
    const service = createWebhookService();
    const payload = Buffer.from(JSON.stringify({ name: 'transaction.approved', object: { id: 12345 } }));

    await expect(service.handleWebhook(payload, 't=1,v1=invalid')).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('FedaPayService.check', () => {
  it.each([
    ['expanded currency relation', { iso: 'XOF' }],
    ['currency as ISO string', 'XOF'],
  ])('accepts XOF returned as %s', async (_label, currency) => {
    const transaction = {
      id: 7,
      reference: 'ORION-REF-7',
      methode: 'FedaPay',
      providerTransactionId: 'provider-123',
      amount: 4500,
      status: 'PENDING',
      stockReserved: true,
      venteId: 21,
      vente: { id: 21 },
    };
    const transactionService = { findByReference: jest.fn().mockResolvedValue(transaction) };
    const service = new FedaPayService(
      { get: jest.fn().mockReturnValue(secret) } as any,
      {} as any,
      {} as any,
      transactionService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const request = jest.spyOn(service as any, 'request').mockResolvedValue({
      id: 'provider-123',
      amount: 4500,
      currency,
      status: 'pending',
    });

    await expect(service.check('ORION-REF-7')).resolves.toBe(transaction);
    expect(request).toHaveBeenCalledWith('/transactions/provider-123?include=currency');
  });
});

describe('FedaPayService stock on payment confirmation', () => {
  function setup(stockReserved: boolean, initialStock = 10, provider = 'approved') {
    const state = { stock: initialStock };
    const notifyAdmins = jest.fn();
    const row: any = {
      id: 7, methode: 'FedaPay', providerTransactionId: 'p1', amount: 4500, status: 'PENDING', stockReserved, purpose: 'ORDER', venteId: 21,
      vente: { id: 21, produits: [{ id: 1, nom: 'Pagne' }], quantites: [2], prix_unitaires: [2250], fraisOrion: 0 },
    };
    const manager: any = {
      update: async (entity: { name: string }, where: any, values: object) => {
        if (entity.name === 'Produit') Object.assign(state, values);
        if (entity.name !== 'Transaction') return { affected: 1 };
        if (where.status && where.status !== row.status) return { affected: 0 };
        if (where.stockReserved !== undefined && where.stockReserved !== row.stockReserved) return { affected: 0 };
        Object.assign(row, values);
        return { affected: 1 };
      },
      findOne: async (entity: { name: string }) => entity.name === 'Vente' ? row.vente : ({ ...row }),
      createQueryBuilder: () => {
        let change = 0;
        const qb: any = {
          update: () => qb, where: () => qb, setLock: () => qb, getOne: async () => row.vente,
          set: (values: { stock: () => string }) => { change = Number(values.stock().replace('stock', '').replace(/\s/g, '')); return qb; },
          execute: async () => { if (state.stock + change < 0) return { affected: 0 }; state.stock += change; return { affected: 1 }; },
        };
        return qb;
      },
    };
    const find = async () => ({ ...row });
    const service = new FedaPayService(
      { get: jest.fn().mockReturnValue(secret) } as any,
      {} as any,
      {} as any,
      { findByReference: find, findByProviderTransactionId: find } as any,
      {} as any,
      {} as any,
      {} as any,
      { notifyOrderPaid: jest.fn(), notifyAdmins } as any,
      { transaction: (work: (m: unknown) => unknown) => work(manager), getRepository: () => ({ find: async () => row.status === 'PENDING' && row.stockReserved ? [{ ...row }] : [] }) } as any,
      { creditCommission: jest.fn() } as any,
      { onOrderPaid: jest.fn() } as any,
    );
    jest.spyOn(service as any, 'createSellerRemises').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'request').mockResolvedValue({ id: 'p1', amount: 4500, currency: 'XOF', status: provider });
    return { service, state, row, notifyAdmins };
  }

  it.each([
    ['already reserved at checkout', true, 10],
    ['not reserved yet', false, 8],
  ])('counts the stock once however many times a payment is confirmed (%s)', async (_label, stockReserved, expected) => {
    const { service, state } = setup(stockReserved);
    const signed = signedPayload({ name: 'transaction.approved', object: { id: 'p1' } });
    await service.handleWebhook(signed.payload, signed.signature);
    await service.check('R');
    await service.check('R');
    expect(state.stock).toBe(expected);
  });

  it('rend une seule fois le stock d’un paiement abandonné, qui peut encore être payé ensuite', async () => {
    const { service, state, row, notifyAdmins } = setup(true, 8, 'pending');
    expect(await service.releaseAbandonedStock()).toBe(1);
    expect(await service.releaseAbandonedStock()).toBe(0);
    expect(state.stock).toBe(10);
    expect(row.status).toBe('PENDING');
    (service as any).request.mockResolvedValue({ id: 'p1', amount: 4500, currency: 'XOF', status: 'approved' });
    await service.check('R');
    expect(state.stock).toBe(8);
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  it('confirme au lieu de libérer si FedaPay dit que c’est payé', async () => {
    const { service, state, row } = setup(true, 8, 'approved');
    expect(await service.releaseAbandonedStock()).toBe(0);
    expect([state.stock, row.status]).toEqual([8, 'SUCCESS']);
  });

  it('ne libère rien quand FedaPay est injoignable', async () => {
    const { service, state } = setup(true, 8);
    (service as any).request.mockRejectedValue(new Error('coupure'));
    expect(await service.releaseAbandonedStock()).toBe(0);
    expect(state.stock).toBe(8);
  });

  it('accepte un paiement tardif sans stock et prévient l’administration', async () => {
    const { service, state, row, notifyAdmins } = setup(false, 1);
    await service.check('R');
    expect([state.stock, row.status]).toEqual([0, 'SUCCESS']);
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
  });
});

describe('FedaPayService.startPayout', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([[422, true], [500, false]])('HTTP %i is a certain refusal: %s', async (status, refused) => {
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status, json: async () => ({ message: 'Erreur' }) } as any);
    const service = createWebhookService();
    (service as any).config.get = (key: string) => (key === 'FEDAPAY_ENVIRONMENT' ? 'sandbox' : secret);
    const error = await service.startPayout('99').catch((reason) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof FedaPayRefusedError).toBe(refused);
  });
});
