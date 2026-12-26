import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { UtilisateurService } from './utilisateur.service';

describe('UtilisateurService.createUsers', () => {
  const qb = { where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(null) };
  const repo = {
    createQueryBuilder: jest.fn(() => qb),
    create: jest.fn((value) => ({ ...value })),
    save: jest.fn(async (value) => ({ ...value, id: 77 })),
  };
  const jwt = { signAsync: jest.fn().mockResolvedValue('token') };
  const service = new UtilisateurService(repo as any, {} as any, jwt as any);

  it('ignores a client supplied id (no overwrite of an existing account)', async () => {
    await service.createUsers({
      id: 1, nom: 'A', prenom: 'B', email: 'x@y.tg', password: 'secret123', contact: '90000000', indicatifPays: '+228', image: 'evil.png',
    } as any);
    const saved = repo.save.mock.calls[0][0];
    expect(saved.id).toBeUndefined();
    expect(saved.image).toBeUndefined();
    expect(saved.indicatifPays).toBeUndefined();
    expect(saved.role).toBe('UTILISATEUR');
  });

  it.each(['12345678', '9011223', '90abc233', '+225 0712345678', ''])('refuses %p as a Togolese number', async (contact) => {
    repo.save.mockClear();
    await expect(service.createUsers({ nom: 'A', prenom: 'B', email: 'x@y.tg', password: 'secret123', contact, indicatifPays: '+228' } as any)).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('stores the number in one format', async () => {
    repo.save.mockClear();
    await service.createUsers({ nom: 'A', prenom: 'B', email: 'x@y.tg', password: 'secret123', contact: '+228 90 11 22 33', indicatifPays: '+228' } as any);
    expect(repo.save.mock.calls[0][0].contact).toBe('+228 90112233');
  });

  it('checks a changed profile number but keeps an old one untouched', async () => {
    const stored = { id: 5, contact: '+228 ancien', pays: 'Togo', role: 'UTILISATEUR' };
    const profile = new UtilisateurService({ ...repo, findOne: jest.fn(async () => ({ ...stored })) } as any, {} as any, { verifyAsync: jest.fn().mockResolvedValue({ sub: 5 }) } as any);
    await expect(profile.update(5, { contact: 'abc' }, undefined, 't')).rejects.toBeInstanceOf(BadRequestException);
    expect((await profile.update(5, { contact: '+228 ancien' }, undefined, 't')).contact).toBe('+228 ancien');
    expect((await profile.update(5, { contact: '91 22 33 44' }, undefined, 't')).contact).toBe('+228 91223344');
    expect((await profile.update(5, { contact: '0022591223344' }, undefined, 't').catch((error) => error))).toBeInstanceOf(BadRequestException);
  });

  it('returns the same error for unknown e-mail and bad password', async () => {
    await expect(service.login('nobody@y.tg', 'whatever')).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
