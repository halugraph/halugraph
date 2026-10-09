/**
 * Gateway in process with `auth: password` (spec §13.3 Password sign-in, §13.8 password mode, §13.11): no GitHub at
 * all — no fake GitHub, no App, no client secret. Sign-in over HTTP the way the dashboard's sign-in screen does it;
 * every failure (a wrong password, an unknown login, an entry without a hash) is the same 401 "Wrong login or
 * password"; the 11th failure for a login is a 429; ACL edits and removals work as with GitHub; a project's Push runs
 * inside the workspace with its own git, to a bare repository in a temp folder; GitHub-only routes answer 409
 * `not-available`; there is no GitHub callback.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudHarness } from '../testing/harness';
import { createProject, descendantProcesses, eventually, finishedOperation, makeFakeBuilds, openProject, passwordAclYaml, startCloudHarness } from '../testing/harness';

const skip = process.platform === 'win32';
const ALICE = { id: 1, login: 'alice', password: 'alice pässword ✨' };
const BOB = { id: 2, login: 'bob', password: 'bob-password-1' };
const CAROL = { id: 3, login: 'carol' }; // an entry without a hash: never signs in
const DAVE = { id: 4, login: 'dave', password: 'dave-password-1' };
const PASSWORD_ID_BASE = 2 ** 50;
const navigate = { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };

describe.skipIf(skip)('password sign-in (auth: password) — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness<null>;
  let tmp: string;
  const savedHome = process.env.HALUGRAPH_HOME;
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, env: h.gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg password ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    h = await startCloudHarness({ auth: 'password', users: [ALICE, BOB, CAROL, DAVE], admins: ['alice'], ...(await makeFakeBuilds(tmp)) });
  }, 60_000);

  afterAll(async () => {
    await h?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args))).toEqual([]);
  }, 60_000);

  it('runs without any GitHub: no fake GitHub, the inert github: block, no client secret', () => {
    expect(h.github).toBeNull();
    expect(h.config.auth).toBe('password');
    expect(new URL(h.config.github.apiUrl).hostname).toMatch(/\.invalid$/);
    expect(h.gateway.deps.secrets.githubClientSecret).toBeUndefined();
  });

  it('the landing page says "Sign in"; /_/auth/login sends the browser to the sign-in screen with the return path', async () => {
    const landing = await h.request({ path: '/', headers: navigate });
    expect(landing.status).toBe(200);
    expect(landing.text).toContain('>Sign in</a>');
    expect(landing.text).not.toMatch(/GitHub/);
    const start = await h.request({ path: '/_/auth/login?return=%2Falice%2Fsynth%2F', headers: navigate });
    expect(start.status).toBe(302);
    expect(start.headers.location).toBe('/_/signin?return=%2Falice%2Fsynth%2F');
    // a return path that is not one of this site's is not passed on
    for (const bad of ['https://evil.example/', '//evil.example/', '/\\evil.example']) {
      const r = await h.request({ path: `/_/auth/login?return=${encodeURIComponent(bad)}`, headers: navigate });
      expect(r.status, bad).toBe(302);
      expect(new URL(String(r.headers.location), h.url).searchParams.get('return') ?? '/', bad).toBe('/');
    }
    const screen = await h.request({ path: '/_/signin?return=%2Falice%2F', headers: navigate });
    expect(screen.status).toBe(200);
    expect(screen.headers['content-security-policy']).toContain(`${h.url}/_/dash/`);
    expect(screen.text).toContain('halugraph dashboard');
  });

  it('signs in with a password over HTTP: a new session, the return path, /_/api/me with an id of the password range', async () => {
    const alice = await h.signIn('alice');
    expect(alice.cookie).toMatch(/^hlg_session=[A-Za-z0-9_-]{43}$/);
    expect(alice.redirect).toBe('/alice/');
    const me = await alice.get('/_/api/me');
    expect(me.status).toBe(200);
    const body = me.json();
    expect(body).toMatchObject({ auth: 'password', user: { login: 'alice', role: 'admin' }, githubAuthorized: false, githubInstallUrl: '' });
    expect(body.user.id).toBeGreaterThan(PASSWORD_ID_BASE);
    expect(Number.isSafeInteger(body.user.id)).toBe(true);
    // signed in, / stays the landing page (spec §13.14); its Sign in and the sign-in page go to the account (spec §13.3)
    const root = await alice.request({ path: '/', headers: navigate });
    expect([root.status, root.headers.location]).toEqual([200, undefined]);
    expect(root.text).toContain('href="/_/auth/login?return=%2F"');
    for (const method of ['GET', 'HEAD']) {
      for (const [p, location] of [
        ['/_/auth/login?return=%2F', '/alice/'],
        ['/_/auth/login', '/alice/'],
        ['/_/auth/login?return=%2Falice%2Fsynth%2F', '/alice/synth/'],
        ['/_/signin', '/alice/'],
        ['/_/signin?return=%2F_%2Fadmin%2F', '/_/admin/'],
        ['/_/signin?return=%2F%2Fevil.example%2F', '/alice/'],
      ]) {
        const r = await alice.request({ method, path: p, headers: navigate });
        expect([method, p, r.status, r.headers.location]).toEqual([method, p, 302, location]);
        expect(r.headers['cache-control'], p).toBe('no-store');
        expect(r.headers['referrer-policy'], p).toBe('no-referrer');
        expect(r.headers['x-content-type-options'], p).toBe('nosniff');
      }
    }
    expect((await alice.request({ path: '/_/admin/', headers: navigate })).status).toBe(200);
    // the same login gets the same profile at its next sign-in (bound to the login)
    expect((await (await h.signIn('alice')).get('/_/api/me')).json().user.id).toBe(body.user.id);
    // an explicit return path comes back as the redirect
    const r = await h.tryPassword('alice', ALICE.password, { return: '/alice/synth/', ip: '192.0.2.50' });
    expect(r.status).toBe(200);
    expect(r.json()).toEqual({ redirect: '/alice/synth/' });
  });

  it('a wrong password, an unknown login and an entry without a hash all get the same 401 "Wrong login or password", no session', async () => {
    const answers = [
      await h.tryPassword('alice', 'not her password', { ip: '192.0.2.10' }),
      await h.tryPassword('mallory', 'any password 1', { ip: '192.0.2.11' }),
      await h.tryPassword('carol', 'any password 1', { ip: '192.0.2.12' }),
      await h.tryPassword('ALICE', 'not her password', { ip: '192.0.2.13' }),
    ];
    for (const a of answers) {
      expect(a.status).toBe(401);
      expect(a.headers['set-cookie']).toBeUndefined();
      expect(a.headers['content-type']).toMatch(/^application\/json/);
      expect(a.json().error).toBe('Wrong login or password');
    }
    expect(new Set(answers.map((a) => a.text)).size).toBe(1);
    // audited as refused with cloud-password-wrong — never with the password
    const audit = await h.gateway.deps.audit.read(undefined, 200);
    expect(audit.entries.some((e) => e.event === 'login-refused' && (e.reason ?? '').startsWith('cloud-password-wrong'))).toBe(true);
    expect(JSON.stringify(audit)).not.toMatch(/not her password|any password 1|scrypt\$/);
  });

  it('the 11th failed attempt for a login within 10 minutes is a 429 — then even the right password waits', async () => {
    const statuses: number[] = [];
    // from different addresses: the limit is the login's own (the per-address limits are not what is tested here)
    for (let i = 0; i < 10; i++) statuses.push((await h.tryPassword('dave', `wrong password ${i}`, { ip: `192.0.2.${100 + i}` })).status);
    expect(statuses).toEqual(Array(10).fill(401));
    const eleventh = await h.tryPassword('dave', 'wrong password x', { ip: '192.0.2.120' });
    expect(eleventh.status).toBe(429);
    expect(Number(eleventh.headers['retry-after'])).toBeGreaterThan(0);
    const right = await h.tryPassword('dave', DAVE.password, { ip: '192.0.2.121' });
    expect(right.status).toBe(429);
    expect(right.headers['set-cookie']).toBeUndefined();
    // another login is not affected
    expect((await h.tryPassword('bob', BOB.password, { ip: '192.0.2.122' })).status).toBe(200);
  });

  it('POST /_/auth/password needs the exact Origin and JSON (no other site can post it)', async () => {
    const body = JSON.stringify({ login: 'bob', password: BOB.password });
    const evil = await h.request({ method: 'POST', path: '/_/auth/password', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body });
    expect(evil.status).toBe(403);
    const form = await h.request({ method: 'POST', path: '/_/auth/password', headers: { origin: h.url, 'content-type': 'application/x-www-form-urlencoded' }, body: 'login=bob&password=x' });
    expect(form.status).toBe(415);
    const cross = await h.request({ method: 'POST', path: '/_/auth/password', headers: { origin: h.url, 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body });
    expect(cross.status).toBe(403);
    for (const r of [evil, form, cross]) expect(r.headers['set-cookie']).toBeUndefined();
  });

  it('applies a password change in the ACL at the next sign-in, without a restart', async () => {
    await h.writeAcl(await passwordAclYaml([ALICE, { ...BOB, password: 'bob-new-password' }, CAROL, DAVE], ['alice']));
    expect((await h.tryPassword('bob', BOB.password, { ip: '192.0.2.130' })).status).toBe(401);
    expect((await h.tryPassword('bob', 'bob-new-password', { ip: '192.0.2.131' })).status).toBe(200);
    await h.writeAcl(await passwordAclYaml([ALICE, BOB, CAROL, DAVE], ['alice']));
  });

  it('GitHub-only routes answer 409 not-available; there is no GitHub callback', async () => {
    const alice = await h.signIn('alice');
    for (const r of [
      await alice.get('/_/api/github/repos'),
      await alice.put('/_/api/projects/anything/target', { repoId: 1 }),
      await alice.post('/_/api/projects', { slug: 'from-github', fromRepoId: 1 }),
    ]) {
      expect(r.status).toBe(409);
      expect(r.json()).toMatchObject({ error: 'GitHub is not connected on this server', code: 'not-available' });
    }
    for (const p of ['/_/auth/callback', '/_/auth/callback?code=abc&state=def']) {
      const r = await h.request({ path: p, headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
      expect(r.status, p).toBe(404);
    }
  });

  it('Push runs in the workspace with its own git: a remote the user names (a bare repository here), then push (spec §13.8)', async () => {
    const alice = await h.signIn('alice');
    await createProject(alice, 'synth');
    await openProject(alice, 'synth');
    const me = (await alice.get('/_/api/me')).json();
    const projectDir = path.join(h.dataDir, 'homes', String(me.user.id), 'projects', 'synth');
    expect(fs.existsSync(path.join(projectDir, '.hlg'))).toBe(true);
    const bare = path.join(tmp, 'remote repos ü', 'synth.git');
    await fsp.mkdir(path.dirname(bare), { recursive: true });
    git(path.dirname(bare), ['init', '--bare', '-q', '--initial-branch=main', bare]);

    // the project server's own answers, through the gateway (no GitHub block)
    const info = await alice.get('/alice/synth/api/git/remote');
    expect(info.status, info.text).toBe(200);
    expect(info.json()).toMatchObject({ branch: 'main', remote: null });
    expect(info.json().github).toBeUndefined();
    const none = await alice.post('/alice/synth/api/git/push', {});
    expect(none.status, none.text).toBe(409);
    expect(none.json().code, none.text).toBe('no-remote');
    const added = await alice.post('/alice/synth/api/git/remote', { url: bare });
    expect(added.status, added.text).toBe(200);
    expect(added.json()).toMatchObject({ remote: 'origin', branch: 'main' });

    const started = await alice.post('/alice/synth/api/git/push', {});
    expect(started.status, started.text).toBe(202);
    const op = await finishedOperation(alice, `/alice/synth/api/git/operations/${started.json().id}`);
    const head = git(projectDir, ['rev-parse', 'HEAD']);
    expect(op).toMatchObject({ kind: 'push', state: 'done', result: { pushed: true, branch: 'main', to: head } });
    expect(git(path.dirname(bare), ['--git-dir', bare, 'rev-parse', 'refs/heads/main'])).toBe(head);
    const after = (await alice.get('/alice/synth/api/git/remote')).json();
    expect(after).toMatchObject({ remote: 'origin', upstream: 'origin/main', ahead: 0 });
    // nothing of it went through a gateway job: no wsd job, no target on the project record
    const profile = await h.gateway.deps.users.get(me.user.id);
    expect(Object.values(profile!.projects).every((p) => p.target === undefined)).toBe(true);
  }, 240_000);

  it('a user removed from the ACL is signed out (as with GitHub), and cannot sign in again', async () => {
    const bob = await h.signIn('bob');
    expect((await bob.get('/_/api/me')).status).toBe(200);
    await h.writeAcl(await passwordAclYaml([ALICE, CAROL, DAVE], ['alice']));
    await eventually(async () => ((await bob.get('/_/api/me')).status === 401 ? true : undefined), 20_000, 200);
    const again = await h.tryPassword('bob', BOB.password, { ip: '192.0.2.140' });
    expect(again.status).toBe(401);
    expect(again.json().error).toBe('Wrong login or password');
    await h.writeAcl(await passwordAclYaml([ALICE, BOB, CAROL, DAVE], ['alice']));
  }, 60_000);
});

