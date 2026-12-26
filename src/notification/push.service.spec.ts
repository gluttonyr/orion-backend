import { BadRequestException } from '@nestjs/common';
import { NotificationService } from './notification.service';
import { PushService } from './push.service';

const A = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const B = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]';
const content = { id: 7, type: 'delivery_picked_up', title: 'Colis récupéré', message: 'Suivez-le.' };
const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) }) as unknown as Response;

describe('notifications sur téléphone', () => {
  let fetchMock: jest.SpyInstance;
  beforeEach(() => { jest.useFakeTimers(); fetchMock = jest.spyOn(global, 'fetch'); });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  const build = (tokens: string[]) => {
    const devices = { find: jest.fn().mockResolvedValue(tokens.map((token) => ({ token }))), delete: jest.fn(), upsert: jest.fn() };
    return { devices, service: new PushService(devices as any) };
  };

  it('sonne sur tous les téléphones du compte et oublie ceux désinstallés', async () => {
    fetchMock.mockResolvedValue(reply([{ status: 'ok', id: 'r1' }, { status: 'error', details: { error: 'DeviceNotRegistered' } }]));
    const { service, devices } = build([A, B]);
    await service.send(2, content);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toHaveLength(2);
    expect(body[0]).toMatchObject({ to: A, title: 'Colis récupéré', sound: 'default', data: { id: 7, type: 'delivery_picked_up', userId: 2 } });
    expect(devices.delete.mock.calls[0][0].token.value).toEqual([B]);
  });

  it('relit les accusés 15 minutes après', async () => {
    fetchMock.mockResolvedValueOnce(reply([{ status: 'ok', id: 'r1' }])).mockResolvedValueOnce(reply({ r1: { status: 'error', details: { error: 'DeviceNotRegistered' } } }));
    const { service, devices } = build([A]);
    await service.send(2, content);
    expect(devices.delete).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(15 * 60_000);
    expect(devices.delete.mock.calls[0][0].token.value).toEqual([A]);
  });

  it('n’échoue pas si le service d’envoi est coupé, et n’appelle personne sans téléphone', async () => {
    fetchMock.mockRejectedValue(new Error('coupure'));
    await expect(build([A]).service.send(2, content)).resolves.toBeUndefined();
    await build([]).service.send(2, content);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuse un identifiant de téléphone inventé', async () => {
    await expect(build([]).service.register(2, 'n’importe quoi')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('ne fait pas sonner deux fois pour le même événement', async () => {
    const qb: Record<string, jest.Mock> = { execute: jest.fn().mockResolvedValueOnce({ raw: [{ id: 7 }] }).mockResolvedValueOnce({ raw: [] }) };
    for (const name of ['insert', 'into', 'values', 'orIgnore', 'returning']) qb[name] = jest.fn(() => qb);
    const push = { send: jest.fn() };
    const service = new NotificationService({ createQueryBuilder: () => qb } as any, push as any);
    await service.notifyDeliveryEvent(2, 'cle', 'delivery_picked_up', 'Colis récupéré', 'Suivez-le.', 1);
    await service.notifyDeliveryEvent(2, 'cle', 'delivery_picked_up', 'Colis récupéré', 'Suivez-le.', 1);
    expect(push.send).toHaveBeenCalledTimes(1);
  });
});
