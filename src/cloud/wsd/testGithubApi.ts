/**
 * Test-only: the few GitHub API calls `wsd` makes (`/user`, the installation's repositories, `/app`, installation
 * tokens, token revocation), plus smart HTTP git through `createFakeGitHttp` for minted tokens. The identity
 * area's `src/cloud/testing/fakeGithub.ts` is the full fake (login, consent page …); this one keeps wsd's tests
 * independent of it. Never imported by product code.
 */
import { createPublicKey, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createFakeGitHttp } from '../testing/fakeGitHttp';

export interface MiniGithubRepo {
  id: number;
  fullName: string;
  push: boolean;
  private?: boolean;
}

export interface MiniGithubOptions {
  appId: number;
  publicKeyPem: string;
  /** User access tokens. */
  users: { token: string; id: number; login: string }[];
  installations: { id: number; repos: MiniGithubRepo[] }[];
  /** Bare repositories `<gitRoot>/<owner>/<repo>.git` served at `/<owner>/<repo>.git/…` (smart HTTP). */
  gitRoot?: string;
}

export interface MiniGithub {
  url: string;
  minted: { token: string; installationId: number; repoIds: number[]; permissions: unknown }[];
  revoked: string[];
  requests: { method: string; path: string; authorization: string }[];
  /** Force the next request whose path matches to answer `status`. */
  failNext(pathRe: RegExp, status: number): void;
  close(): Promise<void>;
}

/** A throw-away RSA key pair for an App in tests. */
export function testAppKeys(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

export async function startMiniGithub(o: MiniGithubOptions): Promise<MiniGithub> {
  const pub = createPublicKey(o.publicKeyPem);
  const minted: MiniGithub['minted'] = [];
  const revoked: string[] = [];
  const requests: MiniGithub['requests'] = [];
  const failures: { re: RegExp; status: number }[] = [];
  const repoById = new Map<number, MiniGithubRepo>();
  for (const i of o.installations) for (const r of i.repos) repoById.set(r.id, r);
  const git = o.gitRoot
    ? createFakeGitHttp({
        root: o.gitRoot,
        tokenRepo: (token) => {
          if (revoked.includes(token)) return null;
          const m = minted.find((t) => t.token === token);
          return m ? (repoById.get(m.repoIds[0])?.fullName ?? null) : null;
        },
      })
    : null;

  const jwtOk = (auth: string): boolean => {
    const m = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(auth);
    if (!m) return false;
    if (!verify('RSA-SHA256', Buffer.from(`${m[1]}.${m[2]}`), pub, Buffer.from(m[3], 'base64url'))) return false;
    const header = JSON.parse(Buffer.from(m[1], 'base64url').toString()) as { alg?: string };
    const p = JSON.parse(Buffer.from(m[2], 'base64url').toString()) as { iat?: number; exp?: number; iss?: string };
    return header.alg === 'RS256' && p.iss === String(o.appId) && typeof p.iat === 'number' && p.exp === p.iat + 600;
  };
  const userOf = (auth: string) => o.users.find((u) => auth === `Bearer ${u.token}`) ?? null;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://github.test');
    const auth = String(req.headers.authorization ?? '');
    if (git && git(req, res)) return;
    requests.push({ method: req.method ?? '', path: url.pathname + url.search, authorization: auth });
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const send = (status: number, body?: unknown) => {
        const text = body === undefined ? '' : JSON.stringify(body);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(text);
      };
      const fi = failures.findIndex((f) => f.re.test(url.pathname));
      if (fi >= 0) return send(failures.splice(fi, 1)[0].status, { message: 'injected' });
      let m: RegExpExecArray | null;
      if (req.method === 'GET' && url.pathname === '/user') {
        const u = userOf(auth);
        return u ? send(200, { id: u.id, login: u.login }) : send(401, { message: 'Bad credentials' });
      }
      if (req.method === 'GET' && (m = /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname))) {
        if (!userOf(auth)) return send(401, { message: 'Bad credentials' });
        const inst = o.installations.find((i) => i.id === Number(m![1]));
        if (!inst) return send(404, { message: 'Not Found' });
        const per = Number(url.searchParams.get('per_page') ?? 30);
        const page = Number(url.searchParams.get('page') ?? 1);
        const slice = inst.repos.slice((page - 1) * per, page * per);
        return send(200, { total_count: inst.repos.length, repositories: slice.map((r) => ({ id: r.id, full_name: r.fullName, private: r.private ?? true, permissions: { push: r.push, pull: true } })) });
      }
      if (req.method === 'GET' && url.pathname === '/app') {
        return jwtOk(auth) ? send(200, { id: o.appId, slug: 'halugraph', name: 'halugraph' }) : send(401, { message: 'A JSON web token could not be decoded' });
      }
      if (req.method === 'POST' && (m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname))) {
        if (!jwtOk(auth)) return send(401, { message: 'A JSON web token could not be decoded' });
        const inst = o.installations.find((i) => i.id === Number(m![1]));
        if (!inst) return send(404, { message: 'Not Found' });
        const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { repository_ids?: number[]; permissions?: unknown };
        const ids = body.repository_ids ?? [];
        if (ids.length !== 1 || !inst.repos.some((r) => r.id === ids[0])) return send(422, { message: 'repository not in installation' });
        const token = `ghs_${randomBytes(18).toString('hex')}`;
        minted.push({ token, installationId: inst.id, repoIds: ids, permissions: body.permissions });
        return send(201, { token, expires_at: '2026-10-01T13:00:00Z', permissions: body.permissions });
      }
      if (req.method === 'DELETE' && url.pathname === '/installation/token') {
        const t = auth.replace(/^Bearer /, '');
        if (!minted.some((x) => x.token === t) || revoked.includes(t)) return send(401, { message: 'Bad credentials' });
        revoked.push(t);
        return send(204);
      }
      send(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    minted,
    revoked,
    requests,
    failNext: (re, status) => failures.push({ re, status }),
    async close() {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
