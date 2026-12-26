import { LoginLimiter } from './login-limiter';

describe('LoginLimiter', () => {
  afterEach(() => jest.useRealTimers());
  const fail = (limiter: LoginLimiter, times: number, email = 'a@orion.test', ip = '1.1.1.1') => { for (let i = 0; i < times; i++) limiter.attempt(email, ip); };

  it('bloque après 5 erreurs, même en changeant la casse, puis libère après 15 minutes', () => {
    jest.useFakeTimers();
    const limiter = new LoginLimiter();
    fail(limiter, 5);
    expect(() => limiter.attempt(' A@Orion.test ', '1.1.1.1')).toThrow('Trop d’essais');
    expect(() => limiter.attempt('b@orion.test', '1.1.1.1')).not.toThrow();
    jest.advanceTimersByTime(15 * 60_000 + 1);
    expect(() => limiter.attempt('a@orion.test', '1.1.1.1')).not.toThrow();
  });

  it('une connexion réussie ou un mot de passe réinitialisé remet le compteur à zéro', () => {
    const limiter = new LoginLimiter();
    fail(limiter, 4); limiter.success('a@orion.test', '1.1.1.1');
    fail(limiter, 5); limiter.forget('a@orion.test');
    expect(() => limiter.attempt('a@orion.test', '1.1.1.1')).not.toThrow();
  });

  it('bloque un compte visé depuis beaucoup de connexions', () => {
    const limiter = new LoginLimiter();
    for (let i = 0; i < 30; i++) limiter.attempt('a@orion.test', `2.2.2.${i}`);
    expect(() => limiter.attempt('a@orion.test', '3.3.3.3')).toThrow('Trop d’essais');
  });
});
