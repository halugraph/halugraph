/**
 * `wsd`'s GitHub App calls (spec §13.8 step 4, §13.9 doctor). Only `wsd` holds the App's private key.
 *
 *  - `verifyUserCanPush`: with the session's user token, `GET /user` must be the user, and the repository must be
 *    listed for that installation (`GET /user/installations/<id>/repositories`) with `permissions.push` — so a
 *    compromised gateway cannot push for someone without a live session.
 *  - `installationToken`: `POST /app/installations/<id>/access_tokens` limited to the one repository and
 *    `contents: write`, authenticated with an RS256 JWT (iat 60 s in the past, exp 9 min ahead).
 *  - `revoke`: `DELETE /installation/token` right after the job.
 *
 * Tokens are never logged; error messages name the call and the status only.
 */
import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import type { Clock } from '../contracts';

export type PushPermission =
  | { ok: true; fullName: string; private: boolean }
  | { ok: false; code: 'auth-required' | 'auth-failed' | 'repo-missing' | 'failed'; message: string };

export interface GithubApp {
  /** A fresh App JWT (for `GET /app` in doctor). */
  jwt(): string;
  /** `GET /app` with the JWT → the App's id and slug. */
  appInfo(): Promise<{ id: number; slug: string; name?: string }>;
  verifyUserCanPush(userToken: string, userId: number, installationId: number, repoId: number): Promise<PushPermission>;
  /** One repository, `contents: <access>` (default write): a pull or an import only reads. */
  installationToken(installationId: number, repoId: number, access?: 'read' | 'write'): Promise<{ token: string; expiresAt: string }>;
  revoke(token: string): Promise<void>;
}

export class GithubAppError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GithubAppError';
  }
}

/** Characters a GitHub token can have; anything else never reaches a header. */
export const TOKEN_RE = /^[A-Za-z0-9_.-]{1,1024}$/;

const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');

/** An RS256 JWT for the App: `iat` = now − 60 s, `exp` = now + 9 min, `iss` = the App id. */
export function appJwt(appId: number, key: KeyObject, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: String(appId) }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(key).toString('base64url')}`;
}

export interface GithubAppOptions {
  appId: number;
  privateKeyPem: string;
  /** e.g. https://api.github.com (no trailing slash needed). */
  apiUrl: string;
  clock: Clock;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const MAX_REPO_PAGES = 30;

export function createGithubApp(o: GithubAppOptions): GithubApp {
  if (!Number.isSafeInteger(o.appId) || o.appId <= 0) throw new Error('github app: app_id must be a positive integer');
  let key: KeyObject;
  try {
    key = createPrivateKey(o.privateKeyPem);
  } catch {
    throw new Error('github app: the private key is not a PEM key');
  }
  if (key.asymmetricKeyType !== 'rsa') throw new Error('github app: the private key is not an RSA key');
  const api = o.apiUrl.replace(/\/+$/, '');
  const doFetch = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? 20_000;

  async function call(method: string, p: string, auth: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await doFetch(`${api}${p}`, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'halugraph-wsd',
          authorization: auth,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new GithubAppError(0, `GitHub ${method} ${p.replace(/\?.*$/, '')} failed: ${(e as Error).name}`);
    }
    const text = await res.text();
    let json: unknown = null;
    if (text !== '') {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: res.status, json };
  }

  const bearer = (token: string) => {
    if (!TOKEN_RE.test(token)) throw new GithubAppError(400, 'the token has characters a GitHub token never has');
    return `Bearer ${token}`;
  };
  const jwt = () => appJwt(o.appId, key, o.clock.now());

  return {
    jwt,

    async appInfo() {
      const r = await call('GET', '/app', `Bearer ${jwt()}`);
      const j = r.json as { id?: unknown; slug?: unknown; name?: unknown } | null;
      if (r.status !== 200 || typeof j?.id !== 'number' || typeof j.slug !== 'string') throw new GithubAppError(r.status, `GitHub GET /app answered ${r.status}`);
      return { id: j.id, slug: j.slug, ...(typeof j.name === 'string' ? { name: j.name } : {}) };
    },

    async verifyUserCanPush(userToken, userId, installationId, repoId) {
      for (const n of [userId, installationId, repoId]) {
        if (!Number.isSafeInteger(n) || n <= 0) return { ok: false, code: 'failed', message: 'invalid id' };
      }
      if (!TOKEN_RE.test(userToken)) return { ok: false, code: 'auth-required', message: 'no usable GitHub authorization' };
      try {
        const me = await call('GET', '/user', bearer(userToken));
        if (me.status === 401) return { ok: false, code: 'auth-required', message: 'the GitHub authorization expired' };
        if (me.status !== 200) return { ok: false, code: 'failed', message: `GitHub GET /user answered ${me.status}` };
        const id = (me.json as { id?: unknown } | null)?.id;
        if (id !== userId) return { ok: false, code: 'auth-failed', message: 'the GitHub authorization belongs to another account' };
        for (let page = 1; page <= MAX_REPO_PAGES; page++) {
          const r = await call('GET', `/user/installations/${installationId}/repositories?per_page=100&page=${page}`, bearer(userToken));
          if (r.status === 401) return { ok: false, code: 'auth-required', message: 'the GitHub authorization expired' };
          if (r.status === 403 || r.status === 404) return { ok: false, code: 'repo-missing', message: 'the halugraph app is no longer installed for this repository' };
          if (r.status !== 200) return { ok: false, code: 'failed', message: `GitHub answered ${r.status} for the installation's repositories` };
          const repos = (r.json as { repositories?: unknown } | null)?.repositories;
          if (!Array.isArray(repos)) return { ok: false, code: 'failed', message: "GitHub sent no repository list" };
          for (const repo of repos as { id?: unknown; full_name?: unknown; private?: unknown; permissions?: { push?: unknown } }[]) {
            if (repo?.id !== repoId) continue;
            if (repo.permissions?.push !== true) return { ok: false, code: 'repo-missing', message: 'you can no longer push to this repository' };
            if (typeof repo.full_name !== 'string' || !isValidRepoFullName(repo.full_name)) return { ok: false, code: 'failed', message: 'GitHub sent an invalid repository name' };
            return { ok: true, fullName: repo.full_name, private: repo.private === true };
          }
          if (repos.length < 100) break;
        }
        return { ok: false, code: 'repo-missing', message: 'the repository is not part of this installation' };
      } catch (e) {
        return { ok: false, code: 'failed', message: e instanceof GithubAppError ? e.message : 'GitHub could not be reached' };
      }
    },

    async installationToken(installationId, repoId, access = 'write') {
      if (!Number.isSafeInteger(installationId) || installationId <= 0 || !Number.isSafeInteger(repoId) || repoId <= 0) throw new GithubAppError(400, 'invalid id');
      if (access !== 'read' && access !== 'write') throw new GithubAppError(400, 'invalid access');
      const r = await call('POST', `/app/installations/${installationId}/access_tokens`, `Bearer ${jwt()}`, {
        repository_ids: [repoId],
        permissions: { contents: access },
      });
      const j = r.json as { token?: unknown; expires_at?: unknown } | null;
      if (r.status === 404 || r.status === 403 || r.status === 422) throw new GithubAppError(r.status, 'the halugraph app is no longer installed for this repository');
      if (r.status !== 201 || typeof j?.token !== 'string' || !TOKEN_RE.test(j.token)) throw new GithubAppError(r.status, `GitHub answered ${r.status} for an installation token`);
      return { token: j.token, expiresAt: typeof j.expires_at === 'string' ? j.expires_at : '' };
    },

    async revoke(token) {
      const r = await call('DELETE', '/installation/token', bearer(token));
      if (r.status !== 204 && r.status !== 401) throw new GithubAppError(r.status, `GitHub answered ${r.status} when revoking the token`);
    },
  };
}

/** "owner/repo" as GitHub allows it (`.github` yes; `.`, `..` and a `.git` suffix no). */
export function isValidRepoFullName(name: string): boolean {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(name);
  if (!m) return false;
  const repo = m[2];
  if (repo === '.' || repo === '..' || /\.git$/i.test(repo)) return false;
  return true;
}
