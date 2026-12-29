/** Tokens, and when access ends, through the real gateway (spec §13.19 Scopes and tokens, When access ends, Request checks, Limits; §13.11). */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestRevocation } from '../auth/revoke';
import { hashPassword } from '../auth/passwords';
import { signupFile } from '../auth/signupStore';
import { seedAccount } from '../auth/testSignup';
import { signupConfig } from '../config';
import { HARNESS_PASSWORD_N, type HarnessSession } from '../testing/harness';
import { AT_ONCE } from './service';
import { BOB_PASSWORD, startAssistantsKit, type AssistantsKit } from './testAssistants';

const HOUR = 3_600_000;
/** Change acl.yaml and have it read; everybody else's lines stay as they are (a new hash is a new password). */
async function editAcl(k: AssistantsKit, fn: (yaml: string) => string): Promise<void> {
  const before = await fsp.readFile(k.h.aclPath, 'utf8');
  const after = fn(before);
  if (after === before) throw new Error('nothing changed');
  await k.h.writeAcl(after);
  await k.h.gateway.deps.acl.reload();
}
const until = async (fn: () => Promise<boolean> | boolean) => {
  for (let i = 0; i < 400; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('it did not happen');
};
const linux = process.platform === 'linux'; // cloud mode is Linux-only (spec §13)

describe.skipIf(!linux)('assistants: tokens', () => {
  let k: AssistantsKit;
  let bob: HarnessSession;
  beforeAll(async () => {
    k = await startAssistantsKit();
  }, 60_000);
  afterAll(() => k?.close());
  beforeEach(async () => {
    bob = await k.h.signIn('bob');
  });
  afterEach(async () => {
    for (const c of k.service().store.all()) await k.service().endConnection(c.id, 'test');
    k.advance(20 * 60_000); // the sign-in limits start again
  });
  const alive = async (token: string) => (await k.mcp(token)).status;

  it('keeps hashes only, in one private file per connection', async () => {
    const t = await k.connect(bob);
    const file = path.join(k.folder(), `${t.id}.json`);
    const text = await fsp.readFile(file, 'utf8');
    expect(text).not.toContain(t.access_token.slice(4));
    expect(text).not.toContain(t.refresh_token.slice(4));
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fsp.stat(k.folder())).mode & 0o777).toBe(0o700);
  });

  it('expires after an hour; the refresh gives a new pair and always names the scope', async () => {
    const t = await k.connect(bob, { scopes: ['projects:read'] });
    k.advance(HOUR);
    const r = await k.mcp(t.access_token);
    expect([r.status, r.headers['www-authenticate']]).toEqual([401, `Bearer error="invalid_token", resource_metadata="${k.h.url}/.well-known/oauth-protected-resource/_/mcp", scope="projects:read projects:work"`]);
    const n = await k.refresh(t.refresh_token);
    expect([n.status, n.json().scope]).toEqual([200, 'projects:read']);
    expect(await alive(n.json().access_token)).toBe(200);
    expect(await alive(t.access_token)).toBe(401);
    expect(k.service().store.all()).toHaveLength(1);
  });

  it('a refresh: another client or resource is refused without harm, the client id may be missing', async () => {
    const t = await k.connect(bob);
    expect((await k.refresh(t.refresh_token, { client_id: 'chatgpt' })).json().error).toBe('invalid_grant');
    expect((await k.refresh(t.refresh_token, { resource: 'https://evil.example/mcp' })).json().error).toBe('invalid_target');
    expect((await k.refresh(t.refresh_token, { scope: 'admin' })).json().error).toBe('invalid_scope');
    expect((await k.refresh(t.access_token)).json().error).toBe('invalid_grant');
    expect((await k.form('/_/oauth/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token, resource: k.address })).status).toBe(200);
  });

  it('a used refresh token ends the connection', async () => {
    const t = await k.connect(bob);
    const n = (await k.refresh(t.refresh_token)).json();
    expect(await alive(n.access_token)).toBe(200); // the answer arrived
    expect((await k.refresh(t.refresh_token)).json().error).toBe('invalid_grant');
    expect(await alive(n.access_token)).toBe(401);
    expect((await k.audit('assistant-ended')).at(-1)?.reason).toBe('theft: a used token came back');
  });

  it('a lost answer: the previous refresh token works once more within 60 s, not later and not twice', async () => {
    const t = await k.connect(bob);
    await k.refresh(t.refresh_token); // the answer never arrived
    k.advance(59_000);
    const again = await k.refresh(t.refresh_token);
    expect(again.status).toBe(200);
    expect(await alive(again.json().access_token)).toBe(200);
    expect((await k.refresh(t.refresh_token)).status).toBe(400);
    expect(await alive(again.json().access_token)).toBe(401);

    const late = await k.connect(bob);
    await k.refresh(late.refresh_token);
    k.advance(60_000);
    expect((await k.refresh(late.refresh_token)).status).toBe(400);

    const thrice = await k.connect(bob);
    await k.refresh(thrice.refresh_token);
    await k.refresh(thrice.refresh_token);
    expect((await k.refresh(thrice.refresh_token)).status).toBe(400);
    expect(k.service().store.all()).toEqual([]);
  });

  it.each(['access', 'refresh'] as const)('thief and real assistant, in both orders: the void %s token ends it', async (which) => {
    const use = async (p: { access_token: string; refresh_token: string }) => (which === 'access' ? await alive(p.access_token) : (await k.refresh(p.refresh_token)).status);
    for (const order of ['the thief came second', 'the thief came first']) {
      const t = await k.connect(bob);
      const first = (await k.refresh(t.refresh_token)).json();
      const second = (await k.refresh(t.refresh_token)).json();
      const [real, thief] = order === 'the thief came second' ? [first, second] : [second, first];
      if (order === 'the thief came second') {
        // the thief even uses its pair before the real assistant wakes up
        expect(await alive(thief.access_token)).toBe(200);
        expect(await use(real)).toBeGreaterThanOrEqual(400);
      } else {
        expect(await alive(real.access_token)).toBe(200);
        expect(await use(thief)).toBeGreaterThanOrEqual(400);
      }
      expect([await alive(real.access_token), await alive(thief.access_token)], order).toEqual([401, 401]);
    }
  });

  it('two refreshes at once run one after the other; using both answers ends the connection', async () => {
    const t = await k.connect(bob);
    const [a, b] = await Promise.all([k.refresh(t.refresh_token), k.refresh(t.refresh_token)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const status = [await alive(a.json().access_token), await alive(b.json().access_token)];
    expect(status).toContain(401);
    expect(k.service().store.all()).toEqual([]);
  });

  it('ends 30 days after the last refresh, and 90 days after connecting in any case', async () => {
    const t = await k.connect(bob);
    k.advance(30 * 24 * HOUR);
    expect((await k.refresh(t.refresh_token)).json().error).toBe('invalid_grant');
    bob = await k.h.signIn('bob');
    let { refresh_token } = await k.connect(bob);
    for (let day = 0; day < 75; day += 25) {
      k.advance(25 * 24 * HOUR);
      refresh_token = (await k.refresh(refresh_token)).json().refresh_token;
    }
    expect(refresh_token).toBeDefined();
    k.advance(15 * 24 * HOUR);
    expect((await k.refresh(refresh_token)).json().error).toBe('invalid_grant');
    expect((await k.audit('assistant-ended')).filter((e) => e.reason === 'expired').length).toBe(2);
  });

  it('revoke ends it with either token; an unknown one is an ok', async () => {
    const t = await k.connect(bob);
    expect((await k.form('/_/oauth/revoke', { token: `hgr_${'x'.repeat(43)}` })).status).toBe(200);
    expect((await k.form('/_/oauth/revoke', { token: t.refresh_token, client_id: 'chatgpt' })).json().error).toBe('invalid_client');
    expect(await alive(t.access_token)).toBe(200);
    expect((await k.form('/_/oauth/revoke', { token: t.refresh_token, token_type_hint: 'refresh_token' })).status).toBe(200);
    expect(await alive(t.access_token)).toBe(401);
    expect((await k.form('/_/oauth/revoke', {})).json().error).toBe('invalid_request');
  });

  it('a token opens nothing but /_/mcp, and a cookie never opens /_/mcp', async () => {
    const t = await k.connect(bob);
    await k.projects('bob', ['garden']);
    const headers = { authorization: `Bearer ${t.access_token}` };
    for (const p of ['/_/api/me', '/_/api/sessions', '/bob/garden/api/project', '/_/api/assistants']) expect((await k.h.request({ path: p, headers })).status, p).toBe(401);
    expect((await k.h.request({ path: '/bob/garden/', headers })).headers.location).toContain('/_/auth/login');
    for (const name of ['hlg_session', 'hlg_assistant']) expect((await k.h.request({ path: '/_/api/me', cookie: `${name}=${t.access_token}` })).status).toBe(401);
    const ws = await k.h.request({ path: '/bob/garden/ws', headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGVzdHRlc3R0ZXN0dGVzdA==', 'sec-websocket-version': '13', origin: k.h.url } });
    expect(ws.status).toBe(401);
    const r = await k.h.request({ method: 'POST', path: '/_/mcp', cookie: bob.cookie, headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
    expect(r.status).toBe(401);
    for (const [scheme, v] of [['Basic', t.access_token], ['Bearer', bob.cookie.split('=')[1]], ['Bearer', '']]) expect((await k.mcp(null, undefined, { headers: { authorization: `${scheme} ${v}` } })).status).toBe(401);
    // nor in the address or the body
    expect((await k.json(`/_/mcp?access_token=${t.access_token}`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
  });

  it('shows the projects of its own user only, also under equal names, and starts no workspace', async () => {
    const alice = await k.h.signIn('alice');
    await k.projects('alice', ['garden', 'alices-secret']);
    await k.projects('bob', ['garden']);
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ws_projects', arguments: {} } };
    const [a, b] = [await k.mcp((await k.connect(alice)).access_token, list), await k.mcp((await k.connect(bob)).access_token, list)];
    expect(a.text).toContain('alices-secret');
    expect(b.text).toContain('garden');
    expect(b.text).not.toContain('alices-secret');
    expect(await k.audit('workspace-started')).toEqual([]);
  });

  it('writes when it was last used at most every 5 minutes', async () => {
    const t = await k.connect(bob);
    const file = path.join(k.folder(), `${t.id}.json`);
    const used = async () => (await k.mcp(t.access_token), (JSON.parse(await fsp.readFile(file, 'utf8')) as { lastUsedAt: number | null }).lastUsedAt);
    const first = await used();
    expect(first).not.toBeNull();
    k.advance(4 * 60_000);
    expect(await used()).toBe(first);
    k.advance(2 * 60_000);
    expect(await used()).toBeGreaterThan(first!);
  });

  it('strangers use up only their own budget: a valid token and a refresh go through, an expired one gets its 401', async () => {
    const t = await k.connect(bob);
    const old = await k.connect(bob);
    const ip = '203.0.113.77';
    const stranger = (i: number) => k.mcp(`hga_${String(i).padStart(43, 'x')}`, undefined, { ip });
    let last = 0;
    for (let i = 0; i < 310 && last !== 429; i++) last = (await stranger(i)).status;
    expect(last).toBe(429);
    const code = await k.form('/_/oauth/token', { grant_type: 'authorization_code', code: 'y'.repeat(43) }, { ip });
    expect([code.status, code.headers['retry-after'] !== undefined]).toEqual([429, true]);
    expect((await k.refresh(`hgr_${'z'.repeat(43)}`, {}, ip)).status).toBe(429);
    expect((await k.mcp(t.access_token, undefined, { ip })).status).toBe(200);
    expect((await k.refresh(t.refresh_token, {}, ip)).status).toBe(200);
    k.service().store.get(old.id)!.current.accessUntil = 0;
    expect((await k.mcp(old.access_token, undefined, { ip })).status).toBe(401);
    // and somebody else's network is untouched
    expect((await k.mcp(`hga_${'w'.repeat(43)}`)).status).toBe(401);
  });

  it('60 calls a minute per connection; 429 says when to come back', async () => {
    const t = await k.connect(bob);
    const all = await Promise.all(Array.from({ length: 3 }, () => alive(t.access_token)));
    expect(all).toEqual([200, 200, 200]);
    let last = await k.mcp(t.access_token);
    for (let i = 0; i < 70 && last.status === 200; i++) last = await k.mcp(t.access_token);
    expect([last.status, Number(last.headers['retry-after']) > 0]).toEqual([429, true]);
  });

  it('30 refreshes in 10 minutes; a used token still ends the connection behind them', async () => {
    const t = await k.connect(bob);
    let last = t.refresh_token;
    for (let i = 0; i < 30; i++) {
      const r = await k.refresh(last);
      expect(r.status, `refresh ${i}`).toBe(200);
      last = r.json().refresh_token;
    }
    const over = await k.refresh(last);
    expect([over.status, Number(over.headers['retry-after']) > 0]).toEqual([429, true]);
    // the refused one was not used up
    k.advance(10 * 60_000);
    const later = await k.refresh(last);
    expect(later.status).toBe(200);
    expect((await k.refresh(t.refresh_token)).json().error).toBe('invalid_grant');
    expect(await alive(later.json().access_token)).toBe(401);
  });

  it('a token that becomes void during its own call counts as theft, and nothing of the answer goes out', async () => {
    await k.projects('bob', ['secret-garden']);
    for (const reads of [0, 2]) {
      // held at the first look at the user, and at the last one
      const t = await k.connect(bob);
      const first = (await k.refresh(t.refresh_token)).json();
      if (reads > 0) k.service().store.used = async () => {}; // (only so that the pair can still become void)
      const hold = k.holdProfiles();
      hold.after(reads);
      const call = k.mcp(first.access_token);
      await until(() => hold.state.waiting === 1);
      hold.after(9);
      expect((await k.refresh(t.refresh_token)).status).toBe(200);
      hold.release();
      const r = await call;
      expect([r.status, r.text.includes('secret-garden')], `${reads} reads`).toEqual([401, false]);
      expect(k.service().store.get(t.id)).toBeNull();
      expect((await k.audit('assistant-ended')).at(-1)?.reason).toBe('theft: a used token came back');
    }
  });

  it('a body that does not come takes no place on the site, only the user’s own', async () => {
    const t = await k.connect(bob);
    const alice = await k.connect(await k.h.signIn('alice'));
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const places = AT_ONCE as { site: number };
    const before = places.site;
    places.site = 4;
    try {
      const headers = { authorization: `Bearer ${t.access_token}`, 'mcp-protocol-version': '2025-11-25' };
      const held = [];
      for (let i = 0; i < 4; i++) held.push(await k.holdBody('/_/mcp', headers, list, 'assistant-user'));
      expect((await k.mcp(t.access_token, list)).status).toBe(429);
      expect((await k.mcp(alice.access_token, list)).status).toBe(200);
      expect((await Promise.all(held.map((x) => x.finish()))).map((r) => r.status)).toEqual([200, 200, 200, 200]);
      // the work itself is counted
      places.site = 0;
      expect((await k.mcp(alice.access_token, list)).status).toBe(429);
    } finally {
      places.site = before;
      await k.service().endConnection(alice.id, 'test');
    }
  });

  it('at most 4 calls of a connection at once', async () => {
    const t = await k.connect(bob);
    const hold = k.holdProfiles();
    const calls: ReturnType<AssistantsKit['mcp']>[] = [];
    for (let i = 1; i <= 4; i++) {
      // the first read of a call says who is asking; the held one comes while the call runs
      hold.after(1);
      calls.push(k.mcp(t.access_token));
      await until(() => hold.state.waiting === i);
    }
    hold.after(1);
    const fifth = await k.mcp(t.access_token);
    expect([fifth.status, fifth.headers['retry-after']]).toEqual([429, '1']);
    hold.release();
    expect((await Promise.all(calls)).map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect((await k.mcp(t.access_token)).status).toBe(200);
  });

  it('connections live on over a restart; damaged files open nothing and stop nothing', async () => {
    const t = await k.connect(bob);
    const gone = await k.connect(bob);
    await fsp.writeFile(path.join(k.folder(), `${gone.id}.json`), '{"schema":1');
    await fsp.writeFile(path.join(k.folder(), `${'a'.repeat(16)}.json`), JSON.stringify({ ...k.service().store.get(t.id), userId: 'x' }));
    await fsp.writeFile(path.join(k.folder(), `${'b'.repeat(16)}.json`), await fsp.readFile(path.join(k.folder(), `${t.id}.json`)));
    await k.h.restartGateway();
    expect([await alive(t.access_token), await alive(gone.access_token)]).toEqual([200, 401]);
    expect(k.service().store.all()).toHaveLength(1);
    expect(k.logs.filter((l) => l.includes('cannot be used; that assistant')).length).toBe(3);
    for (const id of [gone.id, 'a'.repeat(16), 'b'.repeat(16)]) await fsp.rm(path.join(k.folder(), `${id}.json`));
    bob = await k.h.signIn('bob');
  });

  it('writes nothing of a token, a code, a state or a body into the log or the audit log', async () => {
    const marker = 'MARKERxyz123';
    const b = await k.begin(bob, { state: marker });
    const code = k.codeOf(await b.approve());
    const t = (await b.exchange(code)).json();
    await k.mcp(t.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ws_projects', arguments: { search: marker } } });
    await k.mcp(t.access_token, { jsonrpc: '2.0', id: marker, method: marker });
    await b.exchange(code);
    await k.authorize(k.authorizeQuery('x', { state: marker, redirect_uri: `https://evil.example/${marker}` }));
    await k.h.request({ method: 'POST', path: `/_/oauth/authorize?state=${marker}`, headers: { origin: 'https://evil.example' } });
    const audit = JSON.stringify(await k.audit());
    expect(audit).toContain('assistant-connected');
    for (const text of [audit, k.logs.join('\n')]) for (const secret of [marker, code, t.access_token, t.refresh_token, b.verifier]) expect(text).not.toContain(secret);
  });
});

/** Each event of "When access ends": what to do, and whether it raises the access number. */
const EVENTS: [string, (k: AssistantsKit, bob: HarnessSession) => Promise<unknown>, string][] = [
  ['sign out everywhere', (_k, bob) => bob.post('/_/api/sessions/end-all'), 'end-all: signed out everywhere'],
  [
    'an administrator ends the sessions',
    async (k) => {
      const alice = await k.h.signIn('alice');
      const id = (await k.h.gateway.deps.users.byLogin('bob'))!.id;
      expect((await alice.post(`/_/api/admin/users/${id}/end-sessions`)).status).toBe(200);
    },
    'admin',
  ],
  [
    'the session that approved is ended from the list',
    async (k, bob) => {
      const other = await k.h.signIn('bob');
      const id = (await bob.get('/_/api/sessions')).json().sessions.find((s: { current: boolean }) => s.current).id as string;
      expect((await other.del(`/_/api/sessions/${id}`)).status).toBe(200);
    },
    'session-ended',
  ],
  [
    'the user is taken off the list',
    async (k) => {
      await editAcl(k, (y) => y.slice(0, y.indexOf('  - login: bob')));
    },
    'access-removed',
  ],
  [
    'users revoke',
    async (k) => {
      const user = (await k.h.gateway.deps.users.byLogin('bob'))!;
      await requestRevocation(k.h.dataDir, { id: user.id, login: user.login, kind: 'revoke' }, { now: k.now });
      // (the sweep runs every 5 s: a changed list makes it run now)
      await editAcl(k, (y) => y.replace('login: alice', 'login: alice\n    quota_gb: 9'));
      await until(() => k.service().store.ofUser(user.id).length === 0 && k.service().pending.size().codes === 0);
    },
    'access-removed',
  ],
  [
    'the password changes',
    async (k) => {
      const fresh = await hashPassword('a-new-password-1', { n: HARNESS_PASSWORD_N });
      await editAcl(k, (y) => y.replace(/(login: bob\n    password: )\S+/, (_all, head: string) => head + fresh));
    },
    'password-changed',
  ],
];

describe.skipIf(!linux)('assistants: when access ends', () => {
  it.each(EVENTS)('%s: at once, also for a call under way, a refresh and a code not yet exchanged', async (_name, end, reason) => {
    const k = await startAssistantsKit();
    try {
      const bob = await k.h.signIn('bob');
      const t = await k.connect(bob);
      const alice = await k.connect(await k.h.signIn('alice'));
      const b = await k.begin(bob);
      const code = k.codeOf(await b.approve());
      await end(k, bob);
      const after = await k.mcp(t.access_token);
      expect(after.status).toBe(401);
      expect(after.text).not.toContain('content');
      expect((await k.refresh(t.refresh_token)).json().error).toBe('invalid_grant');
      expect((await b.exchange(code)).json().error).toBe('invalid_grant');
      await until(async () => (await fsp.readdir(k.folder())).join() === `${alice.id}.json`);
      const lines = (await k.audit('assistant-ended')).filter((e) => e.target?.includes(t.id));
      expect(lines.map((e) => e.reason)).toEqual([reason]);
      expect((await k.mcp(alice.access_token)).status).toBe(200); // somebody else's stays
    } finally {
      await k.close();
    }
  }, 60_000);

  it.each(EVENTS)('%s during a call: nothing of the answer goes out', async (_name, end) => {
    const k = await startAssistantsKit();
    try {
      const bob = await k.h.signIn('bob');
      await k.projects('bob', ['secret-garden']);
      const t = await k.connect(bob);
      const real = k.service().deps.workspaces.status;
      let started!: () => void;
      const running = new Promise<void>((r) => (started = r));
      const users = k.h.gateway.deps.users;
      const get = users.get;
      // the tool has read everything; the last look at the profile waits until the event is over
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let toolRan = false;
      k.service().deps.workspaces.status = (id) => {
        toolRan = true;
        return real.call(k.service().deps.workspaces, id);
      };
      users.get = async (id) => {
        if (toolRan) {
          toolRan = false;
          k.service().deps.workspaces.status = real;
          users.get = get;
          started();
          await gate;
        }
        return get.call(users, id);
      };
      const call = k.mcp(t.access_token);
      await running;
      await end(k, bob);
      release();
      const r = await call;
      expect(r.status).toBe(401);
      expect(r.text).not.toContain('secret-garden');
    } finally {
      await k.close();
    }
  }, 60_000);

  const SIGN_OUT: (typeof EVENTS)[number] = ['the user signs out', (_k, bob) => bob.post('/_/api/logout'), ''];
  it.each([...EVENTS, SIGN_OUT])('%s while the body of an approval is still coming: it approves nothing', async (_name, end) => {
    const k = await startAssistantsKit();
    try {
      const bob = await k.h.signIn('bob');
      const b = await k.begin(bob); // (nobody looked at it: the request belongs to no user yet)
      const held = await k.holdBody(`/_/api/assistants/requests/${b.id}/approve`, { cookie: b.cookie, origin: k.h.url }, { scopes: ['projects:read'] }, 'api');
      await end(k, bob);
      await until(async () => (await bob.get('/_/api/me')).status === 401);
      const r = await held.finish();
      expect([r.status, r.text.includes('redirect')]).toEqual([401, false]);
      expect(k.service().pending.size().codes).toBe(0);
    } finally {
      await k.close();
    }
  }, 60_000);

  it('an old session that approves after the password changed and before that session is ended keeps nothing', async () => {
    const k = await startAssistantsKit();
    try {
      const bob = await k.h.signIn('bob');
      const { sessions } = k.h.gateway.deps;
      const list = sessions.list;
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let waiting = false;
      sessions.list = async (id) => {
        waiting = true;
        await gate;
        return list.call(sessions, id);
      };
      const fresh = await hashPassword('a-new-password-1', { n: HARNESS_PASSWORD_N });
      await editAcl(k, (y) => y.replace(/(login: bob\n    password: )\S+/, (_all, head: string) => head + fresh));
      await until(() => waiting);
      const t = await k.connect(bob);
      sessions.list = list;
      release();
      await until(async () => (await bob.get('/_/api/me')).status === 401);
      await until(async () => (await k.mcp(t.access_token)).status === 401);
      expect((await k.audit('assistant-ended')).map((e) => e.reason)).toEqual(['password-changed']);
    } finally {
      await k.close();
    }
  }, 60_000);

  it('a damaged accounts file or profile: 503 over the real sweeps, and the connection lives on after the repair', async () => {
    const k = await startAssistantsKit({ config: { signup: signupConfig() } });
    try {
      const password = 'a long password';
      await seedAccount(k.h.dataDir, 'carol', password);
      await k.h.gateway.deps.acl.reload();
      const t = await k.connect(await k.h.signIn('carol', password));
      const user = (await k.h.gateway.deps.users.byLogin('carol'))!;
      /** Damage a file, let two sweeps pass (every 5 s), repair it. */
      const damage = async (file: string, restart: boolean) => {
        const good = await fsp.readFile(file);
        await fsp.writeFile(file, '{broken');
        if (restart) await k.h.restartGateway();
        const swept = k.service().sweep;
        let sweeps = 0;
        k.service().sweep = async () => (await swept(), void sweeps++);
        expect((await k.mcp(t.access_token)).status, file).toBe(503);
        for (let i = 0; i < 1500 && sweeps < 2; i++) await new Promise((r) => setTimeout(r, 10));
        expect(sweeps).toBeGreaterThanOrEqual(2);
        expect((await k.mcp(t.access_token)).status, file).toBe(503);
        k.service().sweep = swept;
        await fsp.writeFile(file, good);
        if (restart) await k.h.restartGateway();
        expect((await k.mcp(t.access_token)).status, file).toBe(200);
      };
      await damage(signupFile(k.h.dataDir), true);
      await damage(path.join(k.h.dataDir, 'users', String(user.id), 'profile.json'), false);
      expect(await k.audit('assistant-ended')).toEqual([]);
    } finally {
      await k.close();
    }
  }, 90_000);

  it('Disconnect says so when the connection could come back after a restart', async () => {
    const k = await startAssistantsKit();
    const [u0, o0] = [fsp.unlink, fsp.open];
    const unlink = vi.spyOn(fsp, 'unlink');
    const open = vi.spyOn(fsp, 'open');
    try {
      const bob = await k.h.signIn('bob');
      const [t, u] = [await k.connect(bob), await k.connect(bob)];
      const denied = (p: unknown) => String(p).startsWith(k.folder());
      const fail = () => Promise.reject(Object.assign(new Error('EACCES: test'), { code: 'EACCES' }));
      unlink.mockImplementation((p) => (denied(p) ? fail() : u0(p)));
      open.mockImplementation((p, ...rest) => (denied(p) ? fail() : o0(p, ...rest)));
      const r = await bob.del(`/_/api/assistants/${t.id}`);
      expect([r.status, r.json().code]).toEqual([500, 'assistant-file-left']);
      expect((await k.mcp(t.access_token)).status).toBe(401);
      expect((await bob.get('/_/api/assistants')).json().assistants).toHaveLength(1);
      // the file can be written, though not removed: marked, so nothing comes back
      open.mockImplementation((p, ...rest) => o0(p, ...rest));
      expect((await bob.del(`/_/api/assistants/${u.id}`)).status).toBe(200);
      await k.service().sweep();
      await k.h.restartGateway();
      expect([(await k.mcp(t.access_token)).status, (await k.mcp(u.access_token)).status]).toEqual([401, 401]);
      expect(k.service().store.all()).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await k.close();
    }
  }, 60_000);

  it('a normal sign-out, a new sign-in and a session that expires end nothing', async () => {
    const k = await startAssistantsKit();
    try {
      const bob = await k.h.signIn('bob');
      const t = await k.connect(bob);
      await bob.post('/_/api/logout');
      expect((await k.mcp(t.access_token)).status).toBe(200);
      const again = await k.h.signIn('bob');
      await k.h.request({ method: 'POST', path: '/_/auth/password', cookie: again.cookie, headers: { origin: k.h.url, 'content-type': 'application/json' }, body: JSON.stringify({ login: 'bob', password: BOB_PASSWORD }) });
      k.advance(20 * 24 * HOUR);
      expect((await k.refresh(t.refresh_token)).status).toBe(200);
    } finally {
      await k.close();
    }
  }, 60_000);

  it('with the feature off again the addresses are gone, and everything that ends access still does', async () => {
    const k = await startAssistantsKit();
    try {
      const bob = await k.h.signIn('bob');
      const t = await k.connect(bob);
      const kept = { ...k.h.config.assistants! };
      delete k.h.config.assistants;
      await k.h.restartGateway();
      const off = await k.h.request({ path: '/_/mcp', headers: { authorization: `Bearer ${t.access_token}` } });
      const unknown = await k.h.request({ path: '/_/nothing' });
      expect([off.status, off.text]).toEqual([404, unknown.text]);
      expect((await k.refresh(t.refresh_token)).status).not.toBe(200);
      expect((await bob.get('/_/api/assistants')).status).toBe(404);
      expect(k.service().store.all()).toHaveLength(1);
      expect((await bob.post('/_/api/sessions/end-all')).status).toBe(200);
      expect(await fsp.readdir(k.folder())).toEqual([]);
      k.h.config.assistants = kept;
      await k.h.restartGateway();
      expect((await k.mcp(t.access_token)).status).toBe(401);
    } finally {
      await k.close();
    }
  }, 60_000);

  it('while the list of users cannot be read nobody is let in, and nothing ends', async () => {
    const k = await startAssistantsKit();
    try {
      const t = await k.connect(await k.h.signIn('bob'));
      const { acl, users } = k.h.gateway.deps;
      const [decide, lastValid, get] = [acl.decide, acl.lastValid, users.get];
      acl.lastValid = () => null;
      acl.decide = () => ({ allowed: false, code: 'cloud-acl-invalid', reason: 'x' });
      const r = await k.mcp(t.access_token);
      expect([r.status, r.headers['retry-after']]).toEqual([503, '30']);
      expect((await k.refresh(t.refresh_token)).status).toBe(503);
      await k.service().sweep();
      Object.assign(acl, { decide, lastValid });
      users.get = () => Promise.reject(new Error('disk'));
      expect((await k.mcp(t.access_token)).status).toBe(503);
      users.get = get;
      expect((await k.mcp(t.access_token)).status).toBe(200);
    } finally {
      await k.close();
    }
  }, 60_000);

  it('an audit log that cannot be written refuses a connection, but never stops the end of one', async () => {
    const k = await startAssistantsKit();
    try {
      const bob = await k.h.signIn('bob');
      const t = await k.connect(bob);
      const [b, r] = [await k.begin(bob), await k.begin(bob)];
      const code = k.codeOf(await b.approve());
      const write = k.h.gateway.deps.audit.write;
      k.h.gateway.deps.audit.write = () => Promise.reject(new Error('disk full'));
      expect((await b.exchange(code)).status).toBe(503);
      expect((await r.refuse()).status).toBe(503);
      expect((await bob.del(`/_/api/assistants/${t.id}`)).status).toBe(200);
      k.h.gateway.deps.audit.write = write;
      expect((await k.mcp(t.access_token)).status).toBe(401);
      expect(k.service().store.all()).toEqual([]);
    } finally {
      await k.close();
    }
  }, 60_000);
});

describe.skipIf(!linux)('assistants: request checks', () => {
  let k: AssistantsKit;
  let token = '';
  beforeAll(async () => {
    k = await startAssistantsKit();
    token = (await k.connect(await k.h.signIn('bob'))).access_token;
  }, 60_000);
  afterAll(() => k?.close());
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

  it('Origin: none or an assistant’s own; every other one, null too, is refused before the token is looked at', async () => {
    for (const [origin, status] of [['https://claude.ai', 200], ['https://chatgpt.com', 200], ['null', 403], [k.h.url, 403], ['https://evil.example', 403], ['https://claude.ai.evil.example', 403], ['http://claude.ai', 403], ['', 403]] as const) {
      const r = await k.mcp(token, list, { headers: { origin } });
      expect([r.status, r.headers['access-control-allow-origin'], r.headers['cache-control']], origin).toEqual([status, undefined, 'no-store']);
      for (const p of ['/_/oauth/token', '/_/oauth/revoke']) expect((await k.form(p, { grant_type: 'x', token: 'x' }, { headers: { origin } })).status === 403, `${p} ${origin}`).toBe(status === 403);
      expect((await k.json('/_/oauth/register', {}, { headers: { origin } })).status === 403).toBe(status === 403);
    }
  });

  it('methods, content types and sizes', async () => {
    const headers = { authorization: `Bearer ${token}` };
    for (const method of ['GET', 'DELETE', 'PUT']) expect([(await k.h.request({ method, path: '/_/mcp', headers })).status, (await k.h.request({ method, path: '/_/mcp' })).status]).toEqual([405, 401]);
    const options = await k.h.request({ method: 'OPTIONS', path: '/_/mcp', headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST' } });
    expect([options.status, options.headers.allow, options.headers['access-control-allow-origin']]).toEqual([405, 'POST', undefined]);
    expect((await k.mcp(token, list, { headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await k.mcp(token, list, { headers: { 'content-type': 'application/json; charset=utf-8' } })).status).toBe(200);
    expect((await k.mcp(token, { ...list, params: { x: 'y'.repeat(64 * 1024) } })).status).toBe(413);
    const bad = await k.mcp(token, '{');
    expect([bad.status, bad.json().error.code, 'id' in bad.json()]).toEqual([400, -32700, false]);
    const odd = await k.mcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: { toString: 1, valueOf: 1 } } });
    expect([odd.status, odd.json().error?.code]).toEqual([200, -32602]);
    for (const p of ['/_/oauth/token', '/_/oauth/revoke']) {
      expect((await k.json(p, {})).status).toBe(415);
      expect((await k.form(p, `a=${'x'.repeat(17 * 1024)}`)).status).toBe(413);
      expect((await k.form(p, 'token=a&token=b&grant_type=x')).json().error).toBe('invalid_request');
      expect((await k.h.request({ path: p })).status).toBe(405);
    }
    expect((await k.form('/_/oauth/register', 'a=b')).status).toBe(415);
    expect((await k.form('/_/oauth/token', { grant_type: 'password' })).json().error).toBe('unsupported_grant_type');
    expect((await k.form('/_/oauth/token', `grant_type=authorization_code&code=x&resource=a&resource=b`)).json().error).toBe('invalid_target');
  });

  it('a body without a length is cut at the limit too', async () => {
    const http = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: k.h.port, method: 'POST', path: '/_/mcp', headers: { host: k.h.host, authorization: `Bearer ${token}`, 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
        req.destroy();
      });
      req.on('error', (e) => ((e as NodeJS.ErrnoException).code === 'ECONNRESET' ? undefined : reject(e)));
      for (let i = 0; i < 5; i++) req.write(' '.repeat(16 * 1024));
    });
    expect(status).toBe(413);
  });

  it('a page of another site cannot frame or embed authorize; other spellings of our addresses are unknown', async () => {
    const { challenge } = k.pkce();
    for (const dest of ['iframe', 'image', 'empty']) expect((await k.authorize(k.authorizeQuery(challenge), { headers: { 'sec-fetch-dest': dest } })).status).toBe(403);
    const nav = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    expect((await k.authorize(k.authorizeQuery(challenge), { headers: nav })).status).toBe(302);
    for (const p of ['/_/MCP', '/_/mcp/', '/_/%6dcp', '/.well-known/oauth-authorization-server/_/mcp']) expect((await k.h.request({ path: p, headers: { authorization: `Bearer ${token}` } })).status, p).toBe(404);
  });

  it('authorize and strange registrations are limited per network, matching registrations are not', async () => {
    const ip = '203.0.113.90';
    const { challenge } = k.pkce();
    const last = async (fn: () => Promise<{ status: number }>, n: number) => {
      let s = 0;
      for (let i = 0; i < n && s !== 429; i++) s = (await fn()).status;
      return s;
    };
    expect(await last(() => k.authorize(k.authorizeQuery(challenge), { ip }), 62)).toBe(429);
    expect(await last(() => k.json('/_/oauth/register', { redirect_uris: ['https://evil.example/'] }, { ip }), 62)).toBe(429);
    expect(await last(() => k.json('/_/oauth/register', { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }, { ip }), 62)).toBe(201);
    // it stores nothing, so nobody can use up a number that others need
    const { rate } = k.h.gateway.deps;
    const take = rate.take;
    const buckets: string[] = [];
    rate.take = (bucket, key, cost) => (buckets.push(bucket), take.call(rate, bucket, key, cost));
    expect((await k.json('/_/oauth/register', { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] })).status).toBe(201);
    rate.take = take;
    expect(buckets.filter((b) => b.startsWith('assistant-'))).toEqual([]);
  });
});
