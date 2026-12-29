/**
 * *(assistants, spec §13.19)* Without `assistants:` in cloud.yaml the gateway answers byte for byte as it did before the
 * feature existed: the SHA-256 of every answer below (status, headers, body), of the audit lines, of the folder's file
 * names and of the parsed configuration stands in offBaseline.json, taken from the code before its first line was
 * written. A failure here means a deployment that never asked for the feature changed: fix the code, not the file.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseCloudConfig } from '../config';
import { makeFakeBuilds, startCloudHarness, type HarnessResponse, type HarnessSession } from '../testing/harness';

const FILE = path.join(__dirname, 'offBaseline.json');
const linux = process.platform === 'linux';
const got: Record<string, string> = {};
const texts: Record<string, string> = {};

const PATHS = [
  '/_/mcp',
  '/_/mcp/',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/_/mcp',
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/_/oauth/register',
  '/_/oauth/authorize?client_id=claude&state=secret',
  '/_/oauth/token',
  '/_/oauth/revoke',
  '/_/connect',
  '/_/connect?request=abc',
  '/_/api/assistants',
  '/_/api/assistants/requests/abc',
  '/_/api/assistants/requests/abc/approve',
  '/_/api/assistants/abc',
];

const YAML = `public_url: https://halugraph.test
preview_domain: preview.test
data_dir: /srv/halugraph
acl: /etc/halugraph/acl.yaml
backend: docker
auth: password
`;

async function record(auth: 'github' | 'password'): Promise<void> {
  const builds = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg off ü-'));
  const h = await startCloudHarness({
    auth,
    users: [
      { id: 11, login: 'alice', password: 'alice-password-1' },
      { id: 12, login: 'bob', password: 'bob-password-12' },
    ],
    admins: ['alice'],
    ...(await makeFakeBuilds(builds)),
  });
  let n = 0;
  const ip = () => `198.51.${100 + Math.floor(++n / 250)}.${n % 250}`;
  /** Ports, versions, times and random ids are not part of an answer's identity. */
  const clean = (s: string) =>
    s
      .replaceAll(String(h.port), '<port>')
      .replaceAll(h.config.version, '<version>')
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
      .replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<port>')
      .replace(/sha256 [0-9a-f]{64}/g, 'sha256 <sha>')
      .replace(/(\\?")id\1:\1[A-Za-z0-9_-]{22}\1/g, '$1id$1:$1<id>$1');
  const note = (name: string, v: unknown) => {
    const key = `${auth} ${name}`;
    if (key in got) throw new Error(`twice: ${key}`);
    texts[key] = clean(typeof v === 'string' ? v : JSON.stringify(v));
    got[key] = createHash('sha256').update(texts[key]).digest('hex');
  };
  const answer = (r: HarnessResponse) => {
    const { date: _date, 'set-cookie': cookies, ...headers } = r.headers;
    // (the length of a body that names a port or a version follows them: checked here, not compared)
    if (r.body.length > 0) {
      expect(headers['content-length']).toBe(String(r.body.length));
      delete headers['content-length'];
    }
    return { status: r.status, headers, cookies: (cookies ?? []).map((c) => c.replace(/=[^;]*/, '=<value>')), body: r.text };
  };
  try {
    const alice = await h.signIn('alice');
    const bob = await h.signIn('bob');
    for (const p of PATHS)
      for (const method of ['GET', 'HEAD', 'POST', 'DELETE', 'OPTIONS'])
        for (const [who, s] of [['nobody', null], ['bob', bob]] as [string, HarnessSession | null][])
          for (const [kind, headers, body] of [
            ['plain', {}, undefined],
            ['ours', { origin: h.url, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, '{}'],
            ['assistant', { origin: 'https://claude.ai', 'content-type': 'application/json', authorization: 'Bearer hga_x' }, '{"jsonrpc":"2.0","id":1,"method":"initialize"}'],
            ['form', { 'content-type': 'application/x-www-form-urlencoded' }, 'grant_type=authorization_code&code=x'],
          ] as [string, Record<string, string>, string | undefined][]) {
            const withBody = method === 'POST' || method === 'DELETE';
            const r = await h.request({ method, path: p, ...(s ? { cookie: s.cookie } : {}), headers: { ...headers, 'x-halugraph-client-ip': ip() }, ...(withBody && body !== undefined ? { body } : {}) });
            note(`${method} ${p} ${who} ${kind}`, answer(r));
          }
    // the account's and the administrator's answers the feature adds to
    note('me', answer(await bob.get('/_/api/me')));
    note('sessions', answer(await bob.get('/_/api/sessions')));
    note('overview users', (await alice.get('/_/api/admin/overview')).json().users);
    const second = await h.signIn('bob');
    const id = (await bob.get('/_/api/sessions')).json().sessions.find((s: { current: boolean }) => !s.current).id as string;
    note('end one', answer(await bob.del(`/_/api/sessions/${id}`)));
    note('ended', answer(await second.get('/_/api/me')));
    note('sign out', answer(await (await h.signIn('bob')).post('/_/api/logout')));
    note('sign out everywhere', answer(await bob.post('/_/api/sessions/end-all')));
    const third = await h.signIn('bob');
    const bobId = (await third.get('/_/api/me')).json().user.id as number;
    note('admin ends sessions', answer(await alice.post(`/_/api/admin/users/${bobId}/end-sessions`)));
    note('after it', answer(await third.get('/_/api/me')));
    note('password page', answer(await alice.post('/_/api/account/password', { current: 'x', next: 'y' })));
    note(
      'audit',
      // (each kind of line once: how many refusals a minute holds depends on the clock)
      [...new Set(((await alice.get('/_/api/admin/audit?limit=200')).json().entries as { event: string; result: string; reason?: string }[]).map((e) => [e.event, e.result, e.reason].join(' ')))].sort(),
    );
    const list = await fsp.readdir(path.join(h.dataDir, 'gateway')).catch(() => []);
    note('files', list.sort());
  } finally {
    await h.close();
    await fsp.rm(builds, { recursive: true, force: true });
  }
}

describe.skipIf(!linux)('(assistants) without assistants: not a byte changes [cloud mode is Linux-only (spec §13)]', () => {
  afterAll(async () => {
    const dump = process.env.HALUGRAPH_TEST_BASELINE_DUMP;
    if (dump) await fsp.writeFile(dump, JSON.stringify(texts, null, 1));
  });
  it('every digest is the one taken before the feature existed', async () => {
    const parsed = parseCloudConfig(YAML, { version: '1.0.0' });
    got.config = createHash('sha256').update((texts.config = JSON.stringify(parsed))).digest('hex');
    await record('github');
    await record('password');
    expect(Object.keys(got).length).toBeGreaterThan(500);
    expect(got).toEqual(JSON.parse(fs.readFileSync(FILE, 'utf8')));
  }, 180_000);
});
