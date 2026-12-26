import { UtilisateurService } from './utilisateur.service';
import { UserRole } from './utilisateur.model';
import { creerJeton, jetonValide, lireJeton } from './activation';

describe('activation du compte gestionnaire', () => {
  const avant = process.env.JWT_SECRET;
  beforeAll(() => { process.env.JWT_SECRET = 'x'.repeat(40); });
  afterAll(() => { if (avant === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = avant; });
  const compte = { id: 7, password: 'hash-de-depart' };

  it('accepte le bon lien, et refuse un lien expiré, modifié ou déjà utilisé', () => {
    const jeton = creerJeton(compte);
    const lu = lireJeton(jeton)!;
    expect(jetonValide(lu, compte)).toBe(true);
    expect(jetonValide(lu, compte, Date.now() + 8 * 24 * 3600 * 1000)).toBe(false);
    expect(jetonValide({ ...lu, expire: lu.expire + 1 }, compte)).toBe(false);
    expect(jetonValide({ ...lu, id: 8 }, { ...compte, id: 8 })).toBe(false);
    expect(jetonValide(lu, { ...compte, password: 'choisi-par-la-personne' })).toBe(false);
    for (const faux of [undefined, '', 'abc', '7.1.x', {}]) expect(lireJeton(faux)).toBeNull();
  });

  const service = (user: Record<string, unknown>) => {
    const repo = { findOne: jest.fn(async () => user), save: jest.fn(async (value) => value) };
    return { repo, service: new UtilisateurService(repo as any, {} as any, {} as any) };
  };

  it('enregistre le mot de passe choisi une seule fois', async () => {
    const user = { ...compte, email: 'g@orion.test', role: UserRole.GESTIONNAIRE_LIVRAISON, doitChangerMotDePasse: true };
    const jeton = creerJeton(user);
    const { service: users } = service(user);
    await expect(users.activer(jeton, 'court')).rejects.toThrow('8 caractères');
    await expect(users.activer(jeton, 'MotChoisi1')).resolves.toEqual({ email: 'g@orion.test' });
    expect(user.doitChangerMotDePasse).toBe(false);
    await expect(users.activer(jeton, 'AutreMot2')).rejects.toThrow('plus valable');
  });

  it('ne touche jamais un compte déjà actif', async () => {
    const user = { ...compte, email: 'a@orion.test', role: UserRole.ADMIN, doitChangerMotDePasse: false };
    const { service: users, repo } = service(user);
    await expect(users.activer(creerJeton(user), 'MotChoisi1')).rejects.toThrow('plus valable');
    expect(repo.save).not.toHaveBeenCalled();
  });
});
