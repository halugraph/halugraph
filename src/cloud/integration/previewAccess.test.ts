/**
 * Preview access through the real gateway (spec §13.7 Preview access, §13.11): the `process` backend with a real
 * workspace and project server, the fake GitHub (or password sign-in), in three setups — previews on another site
 * (`hlgpv.localhost`), on the public host's own site (`previewSameSite`, like ornio), and ornio's password setup. The
 * owner's hand-off and completion, everyone else's refusals, the ways access ends, and that nothing leaks: no token,
 * state hash or cookie in the gateway's output or audit log, and no Cookie or token ever reaching the workspace.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { hashPassword } from '../auth/passwords';
import { requestRevocation } from '../auth/revoke';
import type { WsdApi, WorkspaceEndpoint } from '../contracts';
import {
  createProject,
  descendantProcesses,
  eventually,
  makeFakeBuilds,
  HARNESS_PASSWORD_N,
  openProject,
  rawRequest,
  startCloudHarness,
  type CloudHarness,
  type HarnessResponse,
  type HarnessSession,
} from '../testing/harness';
import type { FakeGithub } from '../testing/fakeGithub';

const skip = process.platform === 'win32';
const ALICE = { id: 3001, login: 'alice', password: 'alice-password' };
const BOB = { id: 3002, login: 'bob', password: 'bob-password' };
const CAROL = { id: 3003, login: 'carol', password: 'carol-password' };
const BUILD = '20261002-130000';

/** A transparent TCP relay in front of the workspace that records every byte the gateway sends it. */
async function startRecordingRelay(): Promise<{ port: number; target: { host: string; port: number } | null; seen(): string; close(): Promise<void> }> {
  const chunks: Buffer[] = [];
  const sockets = new Set<net.Socket>();
  const relay = {
    port: 0,
    target: null as { host: string; port: number } | null,
    seen: () => Buffer.concat(chunks).toString('latin1'),
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
  const server = net.createServer({ allowHalfOpen: true }, (down) => {
    sockets.add(down);
    const t = relay.target;
    if (!t) return down.destroy();
    const up = net.connect({ host: t.host, port: t.port, allowHalfOpen: true });
    sockets.add(up);
    const kill = () => {
      down.destroy();
      up.destroy();
    };
    down.on('error', kill);
    up.on('error', kill);
    down.on('close', () => (sockets.delete(down), up.destroy()));
    up.on('close', () => (sockets.delete(up), down.destroy()));
    down.on('data', (c: Buffer) => {
      chunks.push(Buffer.from(c));
      up.write(c);
    });
    up.pipe(down);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  relay.port = (server.address() as net.AddressInfo).port;
  return relay;
}

function cookieFrom(r: HarnessResponse, names: string[]): string | null {
  const v = r.headers['set-cookie'];
  for (const line of v === undefined ? [] : Array.isArray(v) ? v : [v]) {
    const nv = line.split(';')[0];
    const eq = nv.indexOf('=');
    if (names.includes(nv.slice(0, eq)) && nv.slice(eq + 1) !== '') return nv;
  }
  return null;
}

const SETUPS: readonly { name: string; o: { auth: 'github' | 'password'; previewSameSite: boolean } }[] = [
  { name: 'previews on another site (hlgpv.localhost), GitHub sign-in', o: { auth: 'github', previewSameSite: false } },
  { name: 'previews on the public host\'s own site (like ornio), GitHub sign-in', o: { auth: 'github', previewSameSite: true } },
  { name: 'ornio\'s setup: previews on the same site, password sign-in', o: { auth: 'password', previewSameSite: true } },
];

for (const setup of SETUPS) {
  describe.skipIf(skip)(`preview access through the gateway — ${setup.name} — cloud mode is Linux-only (spec §13)`, () => {
    let h: CloudHarness<FakeGithub | null>;
    let tmp: string;
    let alice: HarnessSession;
    let bob: HarnessSession;
    let previewId: string;
    let relay: Awaited<ReturnType<typeof startRecordingRelay>>;
    const journal: string[] = [];
    const secrets: string[] = [];
    const savedHome = process.env.HALUGRAPH_HOME;
    const password = setup.o.auth === 'password';
    const DOC = { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    const SUB = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' };
    const frameSite = () => (setup.o.previewSameSite ? 'same-site' : 'cross-site');
    const FRAME = () => ({ 'sec-fetch-site': frameSite(), 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' });
    /** A request to a preview host with the access cookie `cookie`. */
    const onPreview = (id: string, p: string, headers: Record<string, string>, cookie?: string) => h.request({ path: p, host: h.previewHost(id), headers, ...(cookie ? { cookie } : {}) });
    const remember = (...values: (string | null | undefined)[]) => {
      for (const v of values) if (v) secrets.push(v.includes('=') ? v.slice(v.indexOf('=') + 1) : v);
    };
    const meOf = async (s: HarnessSession) => (await s.get('/_/api/me')).json() as { user: { id: number }; projects: { slug: string; previewBaseUrl: string }[] };
    /** A project record with this preview id in `s`'s profile (no workspace: its preview is asleep, 503). */
    const seedPreview = async (s: HarnessSession, id: string, slug: string) => {
      const me = await meOf(s);
      const projectId = createHash('sha256').update(id).digest('hex').slice(0, 12);
      await h.gateway.deps.users.update(me.user.id, (p) => ({ ...p, projects: { ...p.projects, [projectId]: { id: projectId, slug, previewId: id, createdAt: '2026-10-02T00:00:00.000Z' } } }));
    };

    beforeAll(async () => {
      tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg preview ü-'));
      process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
      relay = await startRecordingRelay();
      const viaRelay = (e: WorkspaceEndpoint): WorkspaceEndpoint => {
        relay.target = { host: e.host, port: e.port };
        return { ...e, host: '127.0.0.1', port: relay.port };
      };
      h = await startCloudHarness({
        users: [ALICE, BOB, CAROL],
        admins: ['alice'],
        ...(await makeFakeBuilds(tmp)),
        ...setup.o,
        log: (l) => journal.push(l),
        wrapWsd: (wsd: WsdApi): WsdApi => ({
          ...wsd,
          ensureWorkspace: async (r, signal) => viaRelay(await wsd.ensureWorkspace(r, signal)),
          status: async () => (await wsd.status()).map((row) => ({ ...row, endpoint: viaRelay(row.endpoint) })),
          close: () => wsd.close(),
        }),
      });
      alice = await h.signIn('alice');
      bob = await h.signIn('bob');
      await createProject(alice, 'synth');
      await openProject(alice, 'synth');
      const project = (await meOf(alice)).projects.find((p) => p.slug === 'synth')!;
      previewId = new URL(project.previewBaseUrl).hostname.split('.')[0];
      expect(project.previewBaseUrl).toBe(`${h.previewOrigin(previewId)}/preview/`);
      // alice's id: the GitHub one, or 2^50 + n with auth: password
      const build = path.join(h.dataDir, 'homes', String((await meOf(alice)).user.id), 'projects', 'synth', 'agents', 'compiles', 'build', BUILD);
      await fsp.mkdir(path.join(build, 'assets'), { recursive: true });
      await fsp.writeFile(path.join(build, 'index.html'), '<!doctype html><h1>the build of alice</h1><script type="module" crossorigin src="./assets/a.js"></script>\n');
      await fsp.writeFile(path.join(build, 'assets', 'a.js'), 'document.title = "ran";\n');
    }, 240_000);

    afterAll(async () => {
      await h?.close();
      await relay?.close();
      if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
      else process.env.HALUGRAPH_HOME = savedHome;
      await fsp.rm(tmp, { recursive: true, force: true });
      expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args))).toEqual([]);
    }, 60_000);

    it('the owner\'s hand-off, top level and in the Preview frame → the access cookie → the build (its page and module script); every hop no-referrer and private', async () => {
      for (const dest of ['document', 'iframe'] as const) {
        const a = await h.previewAccess(alice, previewId, `/preview/${BUILD}/`, { dest });
        remember(a.cookie, a.doneMarker, ...a.hops.map((x) => String(x.headers.location ?? '')));
        expect(a.location).toBe(`/preview/${BUILD}/`);
        for (const hop of a.hops) expect([hop.headers['referrer-policy'], hop.headers['cache-control']]).toEqual(['no-referrer', 'private, no-store']);
        const page = await onPreview(previewId, a.location, dest === 'document' ? DOC : FRAME(), a.cookie);
        expect(page.status, page.text).toBe(200);
        expect(page.text).toContain('<h1>the build of alice</h1>');
        expect([page.headers['cache-control'], page.headers['cross-origin-resource-policy']]).toEqual(['private, no-store', 'same-origin']);
        expect(page.headers['content-security-policy']).toContain(`frame-ancestors ${h.url}`);
        const js = await onPreview(previewId, `/preview/${BUILD}/assets/a.js`, { ...SUB, 'sec-fetch-mode': 'cors', origin: h.previewOrigin(previewId) }, a.cookie);
        expect([js.status, js.text]).toEqual([200, 'document.title = "ran";\n']);
        // without the cookie: a navigation starts a hand-off, the script is refused
        expect((await onPreview(previewId, `/preview/${BUILD}/`, DOC)).status).toBe(302);
        expect((await onPreview(previewId, `/preview/${BUILD}/assets/a.js`, SUB)).status).toBe(401);
      }
    }, 120_000);

    it('the completion: the frame\'s start, POST /_/api/preview-handoff by the UI page, the callback with the frame\'s state → the build', async () => {
      const s = await h.previewStart(previewId, `/preview/${BUILD}/`, { dest: 'iframe' });
      const params = Object.fromEntries(new URL(s.handoffUrl).searchParams);
      const done = await alice.post('/_/api/preview-handoff', params);
      expect(done.status, done.text).toBe(200);
      expect(done.headers['cache-control']).toBe('no-store');
      const url = new URL((done.json() as { url: string }).url);
      expect([url.origin, url.pathname]).toEqual([h.previewOrigin(previewId), '/_/preview-auth']);
      remember(s.stateCookie, url.searchParams.get('t'), params.h);
      const cb = await onPreview(previewId, url.pathname + url.search, FRAME(), s.stateCookie);
      expect(cb.status).toBe(302);
      const cookie = cookieFrom(cb, ['hlg_preview'])!;
      remember(cookie);
      expect(cb.headers.location).toBe(`/preview/${BUILD}/`);
      expect((await onPreview(previewId, `/preview/${BUILD}/`, FRAME(), cookie)).status).toBe(200);
      // the completion is the user's own: bob gets 404, signed out 401
      expect((await bob.post('/_/api/preview-handoff', params)).status).toBe(404);
      expect((await h.request({ method: 'POST', path: '/_/api/preview-handoff', headers: { origin: h.url, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }, body: JSON.stringify(params) })).status).toBe(401);
    }, 60_000);

    it('everyone else: bob → the hand-off\'s 404; alice, an admin, for bob\'s preview → the same 404', async () => {
      await seedPreview(bob, 'bobspreview23456', 'drums');
      await expect(h.previewAccess(bob, previewId)).rejects.toThrow(/hand-off .* answered 404/);
      await expect(h.previewAccess(alice, 'bobspreview23456')).rejects.toThrow(/hand-off .* answered 404/);
      await expect(h.previewAccess(alice, 'zzzzzzzzzzzzzzzz')).rejects.toThrow(/hand-off .* answered 404/);
      // and bob's own works (his project is not running: asleep, never the build of anyone)
      const b = await h.previewAccess(bob, 'bobspreview23456');
      expect((await onPreview('bobspreview23456', '/preview/latest/', DOC, b.cookie)).status).toBe(503);
      // a cookie never opens another preview
      expect((await onPreview(previewId, `/preview/${BUILD}/assets/a.js`, SUB, b.cookie)).status).toBe(401);
    }, 60_000);

    it('signed out: the hand-off sends the browser to sign in, which comes back to the hand-off, the callback, the build', async () => {
      const s = await h.previewStart(previewId, `/preview/${BUILD}/`);
      const handoff = new URL(s.handoffUrl);
      const first = await h.request({ path: handoff.pathname + handoff.search, headers: DOC });
      expect(first.status).toBe(302);
      const login = new URL(String(first.headers.location), h.url);
      expect(login.pathname).toBe('/_/auth/login');
      expect(login.searchParams.get('return')).toBe(handoff.pathname + handoff.search);
      let session: string;
      let back: string;
      if (password) {
        const toSignin = await h.request({ path: login.pathname + login.search, headers: DOC });
        const signin = new URL(String(toSignin.headers.location), h.url);
        expect(signin.pathname).toBe('/_/signin');
        expect((await h.request({ path: signin.pathname + signin.search, headers: { ...DOC, 'sec-fetch-site': 'same-origin' } })).status).toBe(200);
        const done = await h.tryPassword('alice', ALICE.password, { return: signin.searchParams.get('return')!, ip: '198.18.200.1' });
        expect(done.status).toBe(200);
        session = cookieFrom(done, ['hlg_session'])!;
        back = (done.json() as { redirect: string }).redirect;
      } else {
        const start = await h.request({ path: login.pathname + login.search, headers: DOC });
        const loginCookie = cookieFrom(start, ['hlg_login'])!;
        const authorize = new URL(String(start.headers.location));
        authorize.searchParams.set('login', 'alice');
        const gh = await rawRequest(Number(authorize.port), authorize.host, { path: authorize.pathname + authorize.search });
        const callback = new URL(String(gh.headers.location));
        const done = await h.request({ path: callback.pathname + callback.search, cookie: loginCookie, headers: { ...DOC, 'sec-fetch-site': 'cross-site' } });
        expect(done.status).toBe(302);
        session = cookieFrom(done, ['hlg_session'])!;
        back = String(done.headers.location);
      }
      expect(back).toBe(handoff.pathname + handoff.search);
      const again = await h.request({ path: back, cookie: session, headers: DOC });
      expect(again.status).toBe(302);
      const cb = new URL(String(again.headers.location));
      const c = await onPreview(previewId, cb.pathname + cb.search, DOC, s.stateCookie);
      const cookie = cookieFrom(c, ['hlg_preview'])!;
      remember(cookie, s.stateCookie, cb.searchParams.get('t'));
      expect((await onPreview(previewId, String(c.headers.location), DOC, cookie)).text).toContain('the build of alice');
    }, 60_000);

    it('a token minted for alice\'s state, presented with bob\'s state cookie, is refused — and burned for alice too', async () => {
      const mine = await h.previewStart(previewId);
      const theirs = await h.previewStart(previewId);
      const handoff = new URL(mine.handoffUrl);
      const minted = await h.request({ path: handoff.pathname + handoff.search, cookie: alice.cookie, headers: DOC });
      const cb = new URL(String(minted.headers.location));
      remember(cb.searchParams.get('t'), mine.stateCookie, theirs.stateCookie);
      const stolen = await onPreview(previewId, cb.pathname + cb.search, DOC, theirs.stateCookie);
      expect([stolen.status, stolen.headers.location]).toEqual([302, '/_/preview-denied?r=%2Fpreview%2Flatest%2F']);
      expect(cookieFrom(stolen, ['hlg_preview'])).toBeNull();
      const late = await onPreview(previewId, cb.pathname + cb.search, DOC, mine.stateCookie);
      expect(late.headers.location).toBe('/_/preview-denied?r=%2Fpreview%2Flatest%2F');
      const denied = await onPreview(previewId, String(late.headers.location), DOC);
      expect([denied.status, denied.text.includes('This preview could not be opened')]).toEqual([403, true]);
    }, 60_000);

    it('the preview-handoff bucket: hand-offs and completions share 30 a minute per session (burst 30), then 429', async () => {
      const s = await h.signIn('alice');
      const st = await h.previewStart(previewId);
      const handoff = new URL(st.handoffUrl);
      const params = Object.fromEntries(handoff.searchParams);
      // alternate the two until the bucket says no: separate buckets would allow 60; it refills 1 every 2 s meanwhile
      const t0 = performance.now();
      let ok = 0;
      let refused: HarnessResponse | null = null;
      for (let i = 0; i < 70 && !refused; i++) {
        const r = i % 2 === 0 ? await h.request({ path: handoff.pathname + handoff.search, cookie: s.cookie, headers: DOC }) : await s.post('/_/api/preview-handoff', params);
        if (r.status === 429) refused = r;
        else {
          expect(r.status, `round ${i}`).toBe(i % 2 === 0 ? 302 : 200);
          ok++;
        }
      }
      const seconds = (performance.now() - t0) / 1000;
      expect(ok).toBeGreaterThanOrEqual(30);
      expect(ok).toBeLessThanOrEqual(30 + Math.ceil(seconds / 2) + 1);
      expect(refused!.headers['retry-after']).toMatch(/^\d+$/);
      // another session of the same user has its own bucket
      expect((await h.request({ path: handoff.pathname + handoff.search, cookie: alice.cookie, headers: DOC })).status).toBe(302);
    }, 60_000);

    it('access ends with the session: logout, Sign out everywhere from another session, an admin\'s End sessions', async () => {
      const valid = async (cookie: string) => (await onPreview(previewId, `/preview/${BUILD}/assets/a.js`, SUB, cookie)).status;
      const ended = async (cookie: string) => [(await onPreview(previewId, `/preview/${BUILD}/`, DOC, cookie)).status, await valid(cookie)];
      // logout
      const one = await h.signIn('alice');
      const a = await h.previewAccess(one, previewId);
      expect(await valid(a.cookie)).toBe(200);
      expect((await one.post('/_/api/logout', {})).status).toBeLessThan(300);
      expect(await ended(a.cookie)).toEqual([302, 401]);
      // Sign out everywhere, from another session (it ends every session of alice's, this test's main one too)
      const two = await h.signIn('alice');
      const three = await h.signIn('alice');
      const b = await h.previewAccess(two, previewId);
      expect(await valid(b.cookie)).toBe(200);
      expect((await three.post('/_/api/sessions/end-all', {})).status).toBe(200);
      expect(await ended(b.cookie)).toEqual([302, 401]);
      alice = await h.signIn('alice');
      // an admin's End sessions (alice ends bob's)
      await seedPreview(bob, 'bobspreview23456', 'drums');
      const bobs = await h.previewAccess(bob, 'bobspreview23456');
      expect((await onPreview('bobspreview23456', '/preview/latest/', DOC, bobs.cookie)).status).toBe(503);
      expect((await alice.post(`/_/api/admin/users/${(await meOf(bob)).user.id}/end-sessions`, {})).status).toBe(200);
      expect((await onPreview('bobspreview23456', '/preview/latest/', DOC, bobs.cookie)).status).toBe(302);
      expect((await onPreview('bobspreview23456', '/preview/latest/a.js', SUB, bobs.cookie)).status).toBe(401);
      bob = await h.signIn('bob');
    }, 90_000);

    if (password) {
      it('a password changed in the ACL ends access within 15 s', async () => {
        const carol = await h.signIn('carol');
        await seedPreview(carol, 'carolspreview234', 'tune');
        const c = await h.previewAccess(carol, 'carolspreview234');
        expect((await onPreview('carolspreview234', '/preview/latest/a.js', SUB, c.cookie)).status).toBe(503);
        // only carol's entry changes (a new hash for alice or bob would end their sessions too)
        const acl = await fsp.readFile(h.aclPath, 'utf8');
        const hash = await hashPassword('carol-new-password', { n: HARNESS_PASSWORD_N });
        const changed = acl.replace(/(  - login: carol\n    password: )\S+/, (_m, entry: string) => entry + hash);
        expect(changed).not.toBe(acl);
        const t0 = performance.now();
        await h.writeAcl(changed);
        await eventually(async () => ((await onPreview('carolspreview234', '/preview/latest/a.js', SUB, c.cookie)).status === 401 ? true : undefined), 25_000, 200);
        expect(performance.now() - t0).toBeLessThan(16_000);
      }, 60_000);
    } else {
      it('`halugraph-cloud users revoke` ends access within 5 s (the marker\'s sweep)', async () => {
        const carol = await h.signIn('carol');
        await seedPreview(carol, 'carolspreview234', 'tune');
        const c = await h.previewAccess(carol, 'carolspreview234');
        expect((await onPreview('carolspreview234', '/preview/latest/a.js', SUB, c.cookie)).status).toBe(503);
        const t0 = performance.now();
        await requestRevocation(h.dataDir, { id: CAROL.id, login: 'carol', kind: 'revoke' }, { now: () => Date.now() });
        await eventually(async () => ((await onPreview('carolspreview234', '/preview/latest/a.js', SUB, c.cookie)).status === 401 ? true : undefined), 15_000, 100);
        expect(performance.now() - t0).toBeLessThan(6_000);
      }, 60_000);
    }

    it('rotation: the old host\'s cookie is refused and its hand-off answers 404; the new address works for the owner', async () => {
      const a = await h.previewAccess(alice, previewId, `/preview/${BUILD}/`);
      expect((await onPreview(previewId, `/preview/${BUILD}/`, DOC, a.cookie)).status).toBe(200);
      const rotated = await alice.post('/_/api/projects/synth/preview/rotate', {});
      expect(rotated.status).toBe(200);
      const next = new URL((rotated.json() as { project: { previewBaseUrl: string } }).project.previewBaseUrl).hostname.split('.')[0];
      expect(next).not.toBe(previewId);
      const old = previewId;
      previewId = next;
      expect((await onPreview(old, `/preview/${BUILD}/assets/a.js`, SUB, a.cookie)).status).toBe(401);
      const start = await onPreview(old, `/preview/${BUILD}/`, DOC, a.cookie);
      expect(start.status).toBe(302);
      expect(String(start.headers['set-cookie'])).toMatch(/hlg_preview=; Path=\/; Max-Age=0/);
      await expect(h.previewAccess(alice, old)).rejects.toThrow(/hand-off .* answered 404/);
      const b = await h.previewAccess(alice, next, `/preview/${BUILD}/`);
      remember(b.cookie, a.cookie);
      // the project server restarts with the new address: asleep for a moment, then the build
      await eventually(async () => ((await onPreview(next, `/preview/${BUILD}/`, DOC, b.cookie)).status === 200 ? true : undefined), 60_000, 250);
    }, 120_000);

    it('nothing leaks: no token, state hash or cookie in the gateway\'s journal or audit log; the workspace never saw a Cookie or a token', async () => {
      expect(secrets.length).toBeGreaterThan(10);
      const auditDir = path.join(h.dataDir, 'gateway', 'audit');
      // the audit writer may be finishing a line of the rotation above: a temporary file can be renamed away between the
      // listing and the read (its content is then in the file it replaced, which is listed too)
      const readIfThere = (f: string) => {
        try {
          return fs.readFileSync(path.join(auditDir, f), 'latin1');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
          throw e;
        }
      };
      const audit = fs.existsSync(auditDir) ? (await fsp.readdir(auditDir)).map(readIfThere).join('\n') : '';
      expect(audit.length).toBeGreaterThan(0);
      const logs = journal.join('\n');
      for (const v of secrets) {
        // a token or a signed cookie: its payload and MAC parts; a hand-off URL: its query values
        const parts = v.includes('://') ? [...new URL(v, h.url).searchParams.values()].filter((x) => x.length > 20) : v.split('.').filter((x) => x.length > 20);
        for (const part of parts) {
          expect(audit.includes(part), `audit log holds ${part.slice(0, 12)}…`).toBe(false);
          expect(logs.includes(part), `journal holds ${part.slice(0, 12)}…`).toBe(false);
        }
      }
      const upstream = relay.seen();
      expect(upstream).toMatch(/GET \/pv\/synth\/preview\//); // the relay did see the previews
      expect(upstream).not.toMatch(/\r\ncookie:/i);
      expect(upstream).not.toMatch(/preview-auth|[?&]t=1\./);
      expect(upstream).not.toMatch(/hlg_preview|hlg_session/);
    });
  });
}
