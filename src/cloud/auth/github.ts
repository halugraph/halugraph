/**
 * The GitHub calls the gateway makes for a user (spec §13.3, §13.8): the OAuth authorize URL (PKCE `S256`,
 * `allow_signup=false`, `redirect_uri` = `<public_url>/_/auth/callback`, a constant — never from a request header),
 * the code exchange (client secret + `code_verifier`), `GET /user`, and the repositories of the user's
 * installations of the app with `permissions.push` (for push targets), each with its `default_branch` as
 * `defaultBranch` (left out when it is not a valid branch name, `isValidBranchName`).
 *
 * Every call has a timeout (10 s), never follows a redirect, reads at most 1 MiB, and checks what comes back
 * (ids, logins, token characters). Errors are `GithubError` with a `kind` (`network`, `timeout`, `http`,
 * `oauth`, `invalid`) and the HTTP status; their messages never contain a token, the client secret, the code or the
 * verifier.
 */
import type { GithubReposResponse } from '../../shared/cloudApi';
import { isValidBranchName, normalizeLogin } from '../../shared/cloudNames';
import type { CloudConfig, GatewaySecrets, GithubIdentity, GithubUserApi } from '../contracts';

export const TOKEN_RE = /^[A-Za-z0-9_.-]{1,1024}$/;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_PAGES = 30;
const PER_PAGE = 100;

export type GithubErrorKind = 'network' | 'timeout' | 'http' | 'oauth' | 'invalid';

export class GithubError extends Error {
  constructor(
    readonly kind: GithubErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GithubError';
  }
}

/** The App's callback URL: a constant derived from `public_url`. */
export function callbackUrl(config: Pick<CloudConfig, 'publicUrl'>): string {
  return `${config.publicUrl.replace(/\/+$/, '')}/_/auth/callback`;
}

export interface GithubUserApiOptions {
  config: CloudConfig;
  secrets: Pick<GatewaySecrets, 'githubClientSecret'>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new GithubError('invalid', 'GitHub sent more than 1 MiB');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createGithubUserApi(o: GithubUserApiOptions): GithubUserApi {
  const doFetch = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? 10_000;
  const web = o.config.github.webUrl.replace(/\/+$/, '');
  const api = o.config.github.apiUrl.replace(/\/+$/, '');

  async function call(what: string, url: string, init: RequestInit): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await doFetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const name = (e as Error)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') throw new GithubError('timeout', `GitHub did not answer ${what} within ${Math.round(timeoutMs / 1000)} s`);
      throw new GithubError('network', `GitHub could not be reached for ${what}`);
    }
    const text = await readCapped(res);
    let json: unknown;
    try {
      json = text === '' ? null : JSON.parse(text);
    } catch {
      if (res.status !== 200) throw new GithubError('http', `GitHub answered ${res.status} to ${what}`, res.status);
      throw new GithubError('invalid', `GitHub sent an answer to ${what} that is not JSON`, res.status);
    }
    return { status: res.status, json };
  }

  function authHeaders(token: string): Record<string, string> {
    if (!TOKEN_RE.test(token)) throw new GithubError('invalid', 'the GitHub token has characters a token never has');
    return {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'halugraph-gateway',
      authorization: `Bearer ${token}`,
    };
  }

  async function get(what: string, path: string, token: string): Promise<unknown> {
    const headers = authHeaders(token);
    const r = await call(what, `${api}${path}`, { method: 'GET', headers });
    if (r.status === 401) throw new GithubError('http', 'the GitHub authorization expired or was revoked', 401);
    if (r.status !== 200) throw new GithubError('http', `GitHub answered ${r.status} to ${what}`, r.status);
    return r.json;
  }

  return {
    authorizeUrl({ state, codeChallenge, redirectUri }) {
      const u = new URL(`${web}/login/oauth/authorize`);
      u.searchParams.set('client_id', o.config.github.clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('state', state);
      u.searchParams.set('code_challenge', codeChallenge);
      u.searchParams.set('code_challenge_method', 'S256');
      u.searchParams.set('allow_signup', 'false');
      return u.href;
    },

    async exchangeCode({ code, codeVerifier, redirectUri }) {
      // auth: password has no GitHub App and no client secret (spec §13.3): nothing is sent
      const secret = o.secrets.githubClientSecret;
      if (!secret) throw new GithubError('oauth', 'GitHub sign-in is not configured here (no client secret; auth: password)');
      const body = new URLSearchParams({
        client_id: o.config.github.clientId,
        client_secret: secret,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      });
      const r = await call('the sign-in code exchange', `${web}/login/oauth/access_token`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'halugraph-gateway' },
        body: body.toString(),
      });
      if (r.status !== 200) throw new GithubError('http', `GitHub answered ${r.status} to the sign-in code exchange`, r.status);
      const j = r.json as { access_token?: unknown; expires_in?: unknown; error?: unknown } | null;
      if (j && typeof j.error === 'string') {
        const code = /^[a-z_]{1,64}$/.test(j.error) ? j.error : 'unknown_error';
        throw new GithubError('oauth', `GitHub refused the sign-in code (${code})`);
      }
      if (!j || typeof j.access_token !== 'string' || !TOKEN_RE.test(j.access_token)) throw new GithubError('invalid', 'GitHub sent no usable access token');
      const exp = typeof j.expires_in === 'number' && Number.isFinite(j.expires_in) && j.expires_in > 0 ? Math.floor(j.expires_in) : null;
      return { accessToken: j.access_token, expiresInSec: exp };
    },

    async user(token): Promise<GithubIdentity> {
      const j = (await get('GET /user', '/user', token)) as { id?: unknown; login?: unknown; name?: unknown; avatar_url?: unknown } | null;
      if (!j || typeof j.id !== 'number' || !Number.isSafeInteger(j.id) || j.id < 1) throw new GithubError('invalid', 'GitHub sent no valid user id');
      if (typeof j.login !== 'string' || normalizeLogin(j.login) === null) throw new GithubError('invalid', 'GitHub sent no valid login');
      const out: GithubIdentity = { id: j.id, login: j.login };
      if (typeof j.name === 'string' && j.name !== '') out.name = j.name.slice(0, 256);
      if (typeof j.avatar_url === 'string' && /^https?:\/\//.test(j.avatar_url) && j.avatar_url.length <= 512) out.avatarUrl = j.avatar_url;
      return out;
    },

    async pushableRepos(token) {
      authHeaders(token);
      const out: GithubReposResponse['repos'] = [];
      const installations: number[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const j = (await get('GET /user/installations', `/user/installations?per_page=${PER_PAGE}&page=${page}`, token)) as { installations?: unknown } | null;
        if (!j || !Array.isArray(j.installations)) throw new GithubError('invalid', 'GitHub sent no installation list');
        for (const i of j.installations as { id?: unknown; app_id?: unknown }[]) {
          if (!i || typeof i.id !== 'number' || !Number.isSafeInteger(i.id) || i.id < 1) continue;
          if (i.app_id !== undefined && i.app_id !== o.config.github.appId) continue;
          installations.push(i.id);
        }
        if (j.installations.length < PER_PAGE) break;
      }
      for (const installationId of installations) {
        for (let page = 1; page <= MAX_PAGES; page++) {
          const j = (await get(
            "GET an installation's repositories",
            `/user/installations/${installationId}/repositories?per_page=${PER_PAGE}&page=${page}`,
            token,
          )) as { repositories?: unknown } | null;
          if (!j || !Array.isArray(j.repositories)) throw new GithubError('invalid', 'GitHub sent no repository list');
          for (const r of j.repositories as {
            id?: unknown;
            name?: unknown;
            owner?: { login?: unknown };
            private?: unknown;
            html_url?: unknown;
            default_branch?: unknown;
            permissions?: { push?: unknown };
          }[]) {
            if (!r || r.permissions?.push !== true) continue;
            if (typeof r.id !== 'number' || !Number.isSafeInteger(r.id) || r.id < 1) continue;
            if (typeof r.name !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(r.name) || r.name === '.' || r.name === '..') continue;
            const owner = r.owner?.login;
            if (typeof owner !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) continue;
            const htmlUrl = typeof r.html_url === 'string' && /^https?:\/\//.test(r.html_url) ? r.html_url : `${web}/${owner}/${r.name}`;
            const repo: GithubReposResponse['repos'][number] = { id: r.id, installationId, owner, repo: r.name, private: r.private === true, htmlUrl };
            // the branch an import or a new target starts from; a name halugraph would never push or pull is left out
            if (typeof r.default_branch === 'string' && isValidBranchName(r.default_branch)) repo.defaultBranch = r.default_branch;
            out.push(repo);
          }
          if (j.repositories.length < PER_PAGE) break;
        }
      }
      return out;
    },
  };
}
