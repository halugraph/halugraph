/**
 * Test-only: the harness with `assistants:` on, a clock the test moves, and a fake assistant that walks the whole sign-in with plain
 * requests (the server's side as an assistant's servers do it, the browser's side with the user's session). Never imported by
 * production code.
 */
import { createHash, randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../server/testSpawn';
import type { AssistantsConfig, CloudConfig, ProjectRecord, RateBucket } from '../contracts';
import { makeFakeBuilds, startCloudHarness, type CloudHarness, type CloudHarnessOptions, type HarnessResponse, type HarnessSession } from '../testing/harness';
import type { AssistantService } from './service';

export const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
export const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect';
export const ALICE_PASSWORD = 'alice-password-1';
export const BOB_PASSWORD = 'bob-password-12';

export interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
  token_type: string;
}

export async function startAssistantsKit(o: { auth?: 'github' | 'password'; assistants?: AssistantsConfig | null; config?: Partial<CloudConfig>; harness?: Pick<CloudHarnessOptions, 'workspaceEnv' | 'idleIntervalMs'> } = {}) {
  const auth = o.auth ?? 'password';
  const builds = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg assistants ü-'));
  let skew = 0;
  const clock = { now: () => Date.now() + skew };
  const logs: string[] = [];
  const assistants = o.assistants === undefined ? { clients: ['claude' as const, 'chatgpt' as const], extra: [] } : o.assistants;
  const h = (await startCloudHarness({
    auth,
    users: [
      { id: 11, login: 'alice', password: ALICE_PASSWORD },
      { id: 12, login: 'bob', password: BOB_PASSWORD },
    ],
    admins: ['alice'],
    clock,
    log: (l) => logs.push(l),
    ...(await makeFakeBuilds(builds)),
    config: { ...(assistants ? { assistants } : {}), ...o.config },
    ...o.harness,
  })) as CloudHarness<never>;
  const address = `${h.url}/_/mcp`;
  let ipN = 0;
  /** A network of its own per request, unless a test asks for one. */
  const freshIp = () => `198.51.${1 + Math.floor(++ipN / 250)}.${1 + (ipN % 250)}`;

  const service = () => h.gateway.deps.assistants as AssistantService;
  const pkce = () => {
    const verifier = randomBytes(32).toString('base64url');
    return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
  };
  const authorizeQuery = (challenge: string, over: Record<string, string | null> = {}) => {
    const q = new URLSearchParams();
    const all: Record<string, string | null> = { response_type: 'code', client_id: 'claude', redirect_uri: CLAUDE, code_challenge: challenge, code_challenge_method: 'S256', resource: address, state: 'st4te', ...over };
    for (const [k, v] of Object.entries(all)) if (v !== null) q.append(k, v);
    return q.toString();
  };
  const authorize = (query: string, x: { cookie?: string; ip?: string; headers?: Record<string, string> } = {}) =>
    h.request({ path: `/_/oauth/authorize?${query}`, ...(x.cookie ? { cookie: x.cookie } : {}), headers: { 'x-halugraph-client-ip': x.ip ?? freshIp(), ...x.headers } });
  const form = (p: string, fields: Record<string, string> | string, x: { ip?: string; headers?: Record<string, string> } = {}) =>
    h.request({
      method: 'POST',
      path: p,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-halugraph-client-ip': x.ip ?? freshIp(), ...x.headers },
      body: typeof fields === 'string' ? fields : new URLSearchParams(fields).toString(),
    });
  const json = (p: string, body: unknown, x: { ip?: string; headers?: Record<string, string> } = {}) =>
    h.request({ method: 'POST', path: p, headers: { 'content-type': 'application/json', 'x-halugraph-client-ip': x.ip ?? freshIp(), ...x.headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

  /** Authorize in the browser of `s` → the request's id and the browser with its new cookie. */
  async function begin(s: HarnessSession, over: Record<string, string | null> = {}) {
    const { verifier, challenge } = pkce();
    const r = await authorize(authorizeQuery(challenge, over), { cookie: s.cookie });
    const id = new URL(r.headers.location ?? '', h.url).searchParams.get('request');
    if (r.status !== 302 || !id) throw new Error(`authorize answered ${r.status} ${r.headers.location ?? ''} ${r.text}`);
    const cookie = `${s.cookie}; ${(r.headers['set-cookie'] ?? [])[0].split(';')[0]}`;
    const call = (method: string, p: string, body?: unknown, cookies = cookie) =>
      h.request({ method, path: `/_/api/assistants/requests/${id}${p}`, cookie: cookies, headers: { origin: h.url, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'user-agent': 'Browser/1.0' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const client = over.client_id ?? 'claude';
    const redirect = over.redirect_uri ?? CLAUDE;
    return {
      id,
      verifier,
      cookie,
      view: (cookies?: string) => call('GET', '', undefined, cookies),
      approve: (body: unknown = { scopes: ['projects:read', 'projects:work'] }, cookies?: string) => call('POST', '/approve', body, cookies),
      refuse: () => call('POST', '/refuse', {}),
      exchange: (code: string, x: Record<string, string> = {}) => form('/_/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client, redirect_uri: redirect, resource: address, ...x }),
    };
  }
  const codeOf = (r: HarnessResponse): string => {
    if (r.status !== 200) throw new Error(`approve answered ${r.status} ${r.text}`);
    return new URL(r.json().redirect).searchParams.get('code') ?? '';
  };
  /** The whole sign-in → the tokens and the connection's id. */
  async function connect(s: HarnessSession, x: { over?: Record<string, string | null>; scopes?: string[] } = {}): Promise<Tokens & { id: string }> {
    const known = new Set(service().store.all().map((c) => c.id));
    const b = await begin(s, x.over);
    const r = await b.exchange(codeOf(await b.approve({ scopes: x.scopes ?? ['projects:read', 'projects:work'] })));
    if (r.status !== 200) throw new Error(`token answered ${r.status} ${r.text}`);
    const id = service().store.all().find((c) => !known.has(c.id))!.id;
    return { ...(r.json() as Tokens), id };
  }
  const refresh = (token: string, x: Record<string, string> = {}, ip?: string) => form('/_/oauth/token', { grant_type: 'refresh_token', refresh_token: token, client_id: 'claude', ...x }, ip === undefined ? {} : { ip });
  /** One call as an assistant of the 2025 generation sends it. */
  const mcp = (token: string | null, message: unknown = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ws_projects', arguments: {} } }, x: { ip?: string; headers?: Record<string, string> } = {}) =>
    json('/_/mcp', message, { ...x, headers: { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...x.headers } });

  /**
   * Send a POST's headers and the first byte of its body → once the gateway knows who is asking (it counted the request in `counted`).
   * `finish` sends the rest.
   */
  async function holdBody(p: string, headers: Record<string, string>, message: unknown, counted: RateBucket): Promise<{ finish(): Promise<{ status: number; text: string }> }> {
    const { rate } = h.gateway.deps;
    const take = rate.take;
    const body = Buffer.from(JSON.stringify(message));
    let known!: () => void;
    const arrived = new Promise<void>((r) => (known = r));
    rate.take = (bucket, key, cost) => {
      if (bucket === counted) known();
      return take.call(rate, bucket, key, cost);
    };
    let req!: http.ClientRequest;
    const answer = new Promise<{ status: number; text: string }>((resolve, reject) => {
      req = http.request({ host: '127.0.0.1', port: h.port, method: 'POST', path: p, headers: { host: h.host, 'content-type': 'application/json', 'content-length': body.length, ...headers } }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (d: string) => (text += d)).on('end', () => resolve({ status: res.statusCode!, text })).on('error', reject);
      });
      req.on('error', reject);
      req.write(body.subarray(0, 1));
    });
    await Promise.race([arrived, answer]);
    rate.take = take;
    return {
      finish() {
        req.end(body.subarray(1));
        return answer;
      },
    };
  }

  /** Hold every read of a profile made from now on, until `release`. */
  function holdProfiles() {
    const users = h.gateway.deps.users;
    const real = users.get;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const state = { waiting: 0 };
    let skip = 0;
    users.get = async (id) => {
      if (skip > 0) skip--;
      else {
        state.waiting++;
        await gate;
      }
      return real.call(users, id);
    };
    return {
      /** Let the next `n` reads through. */
      after: (n: number) => void (skip = n),
      state,
      release: () => {
        users.get = real;
        release();
      },
    };
  }

  const audit = async (event?: string) => (await h.gateway.deps.audit.read(undefined, 500)).entries.filter((e) => (event === undefined ? e.event.startsWith('assistant-') : e.event === event)).reverse();

  return {
    h,
    logs,
    address,
    freshIp,
    service,
    pkce,
    authorizeQuery,
    authorize,
    form,
    json,
    begin,
    codeOf,
    connect,
    refresh,
    mcp,
    holdBody,
    holdProfiles,
    audit,
    advance: (ms: number) => void (skew += ms),
    now: () => clock.now(),
    /** Give a user projects without starting anything. */
    async projects(login: string, slugs: string[]) {
      const user = (await h.gateway.deps.users.byLogin(login))!;
      await h.gateway.deps.users.update(user.id, (p) => {
        const projects: Record<string, ProjectRecord> = {};
        for (const [i, slug] of slugs.entries()) {
          const id = createHash('sha256').update(`${login}/${slug}`).digest('hex').slice(0, 12);
          projects[id] = { id, slug, previewId: createHash('sha256').update(slug + login).digest('hex').replace(/[^a-f2-7]/g, 'a').slice(0, 16), createdAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString() };
        }
        return { ...p, projects };
      });
      return user;
    },
    folder: () => path.join(h.dataDir, 'gateway', 'assistants'),
    async close() {
      await h.close();
      await removeTree(builds);
    },
  };
}
export type AssistantsKit = Awaited<ReturnType<typeof startAssistantsKit>>;
