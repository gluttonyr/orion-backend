import * as bcrypt from 'bcrypt';
import { LivraisonService } from './livraison.service';
import { UserRole } from '../utilisateur/utilisateur.model';

describe('mot de passe du gestionnaire, changé par l’administration', () => {
  const setup = (found: unknown) => {
    const repo = { findOne: jest.fn(async () => found), update: jest.fn(async () => undefined) };
    return { repo, service: new LivraisonService({ getRepository: () => repo } as any, {} as any, {} as any) };
  };

  it('enregistre le nouveau mot de passe, haché', async () => {
    const { service, repo } = setup({ id: 8 });
    await expect(service.setManagerPassword(8, 'NouveauMot1')).resolves.toEqual({ ok: true });
    const [id, values] = repo.update.mock.calls[0] as unknown as [number, { password: string }];
    expect(id).toBe(8);
    expect(await bcrypt.compare('NouveauMot1', values.password)).toBe(true);
  });

  it('refuse un mot de passe trop court et tout autre compte qu’un gestionnaire', async () => {
    const short = setup({ id: 8 });
    await expect(short.service.setManagerPassword(8, 'court')).rejects.toThrow('8 caractères');
    expect(short.repo.update).not.toHaveBeenCalled();
    const other = setup(null);
    await expect(other.service.setManagerPassword(1, 'NouveauMot1')).rejects.toThrow('introuvable');
    expect(other.repo.findOne).toHaveBeenCalledWith({ where: { id: 1, role: UserRole.GESTIONNAIRE_LIVRAISON } });
  });
});
