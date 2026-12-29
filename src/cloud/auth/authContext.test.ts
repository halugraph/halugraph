/** The seams of the sign-up and the password change (spec §13.3 Sign-up with a CD-Key), and what they share with the sign-in. */
import { signupConfig } from '../config';
import type { GatewayDeps, RouteContext } from '../contracts';
import { accountRoutes } from './accountRoutes';
import { createAuthContext } from './authContext';
import { createPasswordChecker } from './passwords';
import { createAuthRoutes } from './routes';
import { signupRoutes } from './signupRoutes';
import { startAuthGateway, type AuthGateway } from './testAuthGateway';

// cloud mode is Linux-only (spec §13)
describe.skipIf(process.platform === 'win32')('the context of the identity routes', () => {
  let gw: AuthGateway;
  afterEach(() => gw?.close());
  const start = async (signup: boolean) => {
    gw = await startAuthGateway({ aclText: 'version: 1\nusers: []\n', config: { auth: 'password', signup: signup ? signupConfig() : null } });
    return gw.deps;
  };
  const paths = (deps: GatewayDeps) => createAuthRoutes()(deps).map((r) => `${r.method} ${r.path}`).sort();

  it('the sign-up and the password change exist only with signup:', async () => {
    const deps = await start(true);
    const ctx = createAuthContext(deps);
    const without = paths({ ...deps, config: { ...deps.config, signup: null } });
    expect(without).not.toContain('POST /auth/signup');
    const own = [...signupRoutes(ctx), ...accountRoutes(ctx)].map((r) => `${r.method} ${r.path}`);
    expect(own).toContain('POST /auth/signup');
    expect(paths(deps)).toEqual([...without, ...own].sort());
    expect((await gw.send('POST', '/_/auth/signup', { body: {} })).status).toBe(400);
  });

  it('uses the checker it is given, writes the accounts of this data folder, and starts an audited session', async () => {
    const deps = await start(true);
    const checker = createPasswordChecker();
    const ctx = createAuthContext(deps, { passwordChecker: checker });
    expect(ctx.checker).toBe(checker);
    expect(ctx.signupStore.dataDir).toBe(gw.dataDir);
    const bob = await deps.users.upsertPasswordLogin!('bob');
    if (!bob.ok) throw new Error('setup');
    expect(await ctx.everyProfile()).toMatchObject([{ login: 'bob' }]);
    const c = { req: { headers: {} }, clientIp: '203.0.113.1', requestId: 'r', session: null, user: null } as unknown as RouteContext;
    const s = await ctx.startSession(c, bob.profile, 'test');
    if (s === null || s === 'stale') throw new Error('no session');
    expect(ctx.sessionSetCookie(s.cookieValue)).toMatch(/HttpOnly/i);
    expect((await gw.auditEvents()).map((e) => e.event)).toContain('login-succeeded');
    expect(await ctx.startSession(c, bob.profile, 'test', () => true)).toBe('stale');
  });
});
