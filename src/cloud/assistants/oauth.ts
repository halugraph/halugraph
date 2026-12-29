/**
 * The sign-in of an assistant (spec §13.19 The flow), OAuth 2.1 with PKCE as the MCP specification asks for it: the metadata, register,
 * authorize, token and revoke.
 *
 * **Never a redirect to an address we do not know.** Authorize looks at the client id and the return address first; when either is wrong
 * the answer is our own page. Every other mistake goes back to the known address, always with `iss` and `state`.
 *
 * **`resource` is required, exactly once, and must be our own address**, at authorize and with the code. A hostile MCP server can name
 * this site as its sign-in server: the user would see our real consent page, and an assistant that leaves `resource` out would hand our
 * token to that server.
 *
 * Registration stores nothing: an address of the table gives the row's fixed client id, every other one is refused. A matching one has no limit:
 * a number for the whole site would let one stranger lock everybody else out.
 */
import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { assistantCookieName, cookieAttrs, readCookie, serializeCookie } from '../auth/cookies';
import type { AssistantEndedBy } from '../contracts';
import { answerJson, BodyError, fieldsOf, OAUTH_BODY_MAX_BYTES, readBody } from './http';
import { REQUEST_TTL_MS, type AssistantCode, type UsedCode } from './pending';
import { OFFLINE_ACCESS, requestedScopes, SCOPES } from './scopes';
import { MAX_CONNECTIONS, RESOURCE_METADATA_PATH, type AssistantHttp, type AssistantService } from './service';
import { newConnectionId, type Tokens } from './store';

export const AUTHORIZE_PATH = '/_/oauth/authorize';
export const TOKEN_PATH = '/_/oauth/token';
export const REGISTER_PATH = '/_/oauth/register';
export const REVOKE_PATH = '/_/oauth/revoke';
export const CONNECT_PATH = '/_/connect';
export const STATE_MAX_CHARS = 4096;
const S256_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

/** The gateway's own pages, in the site's look. */
export interface OauthPages {
  error(status: number, title: string, message: string, headers?: Record<string, string>): void;
}

/** An answer to the assistant that carries `iss`, and `state` as it came. */
export function redirectBack(redirect: string, issuer: string, state: string | null, params: Record<string, string>): string {
  const u = new URL(redirect);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (state !== null) u.searchParams.set('state', state);
  u.searchParams.set('iss', issuer);
  return u.href;
}

/** An address with its scheme and host in lower case: they may be sent in any case, the rest may not. */
const plainHost = (url: string): string => url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, (origin) => origin.toLowerCase());

class OauthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}
const invalidGrant = () => new OauthError('invalid_grant', 'this code or token cannot be used (any more)');
const unavailable = () => new OauthError('temporarily_unavailable', 'try again in a moment', 503, { 'retry-after': '30' });

export function createOauth(s: AssistantService) {
  const { deps, clients, store, pending } = s;
  const { config, clock, log, rate } = deps;
  const issuer = config.publicUrl.replace(/\/+$/, '');
  const cookieName = assistantCookieName(config);

  const isOurs = (resource: string | undefined): boolean => resource !== undefined && plainHost(resource) === plainHost(s.address);

  const resourceMetadata = { resource: s.address, authorization_servers: [issuer], scopes_supported: SCOPES, bearer_methods_supported: ['header'] };
  const serverMetadata = {
    issuer,
    authorization_endpoint: `${issuer}${AUTHORIZE_PATH}`,
    token_endpoint: `${issuer}${TOKEN_PATH}`,
    registration_endpoint: `${issuer}${REGISTER_PATH}`,
    revocation_endpoint: `${issuer}${REVOKE_PATH}`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...SCOPES, OFFLINE_ACCESS],
    authorization_response_iss_parameter_supported: true,
  };

  function authorize({ req, res, query, ip, pages }: AssistantHttp): void {
    const dest = req.headers['sec-fetch-dest'];
    if (dest !== undefined && dest !== 'document') return pages.error(403, 'Not allowed', 'This address opens only as a page of its own.');
    const wait = rate.take('assistant-authorize', ip);
    if (!wait.ok) return pages.error(429, 'Too many attempts', `Try again in ${Math.max(1, Math.ceil(wait.retryAfterSec / 60))} minute(s).`, { 'retry-after': String(wait.retryAfterSec) });
    const { fields, repeated } = fieldsOf(new URLSearchParams(query));
    const client = repeated.has('client_id') ? null : clients.byId(fields.get('client_id') ?? '');
    const redirect = repeated.has('redirect_uri') ? undefined : fields.get('redirect_uri');
    if (!client || redirect === undefined || !client.accepts(redirect)) return pages.error(400, 'This assistant is not known here', 'Nothing was connected. Start again in your assistant, with the address from your account.');

    const sent = fields.get('state');
    const state = sent === undefined || repeated.has('state') || sent.length > STATE_MAX_CHARS ? null : sent;
    const back = (params: Record<string, string>, headers: Record<string, string> = {}) => {
      res.writeHead(302, { location: redirectBack(redirect, issuer, state, params), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'content-length': '0', ...headers });
      res.end();
    };
    const refuse = (error: string, error_description: string) => back({ error, error_description });
    if (repeated.has('resource') || !isOurs(fields.get('resource'))) return refuse('invalid_target', `resource must be given once and be ${s.address}`);
    if (repeated.size > 0) return refuse('invalid_request', 'a parameter is given twice');
    if (sent !== undefined && state === null) return refuse('invalid_request', `state is longer than ${STATE_MAX_CHARS} characters`);
    if (fields.get('response_type') !== 'code') return refuse('unsupported_response_type', 'response_type must be code');
    if ((fields.get('response_mode') ?? 'query') !== 'query') return refuse('invalid_request', 'response_mode must be query');
    const challenge = fields.get('code_challenge') ?? '';
    if (fields.get('code_challenge_method') !== 'S256' || !S256_RE.test(challenge)) return refuse('invalid_request', 'a code_challenge with the method S256 is needed');
    const scopes = requestedScopes(fields.get('scope'));
    if (scopes === null) return refuse('invalid_scope', `known scopes: ${SCOPES.join(' ')}`);

    const { id, browser } = pending.addRequest({ client: client.id, redirect, challenge, scopes, resource: s.address, state }, ip, readCookie(req, cookieName));
    res.writeHead(302, {
      location: `${CONNECT_PATH}?request=${id}`,
      'set-cookie': serializeCookie(cookieName, browser, cookieAttrs(config, REQUEST_TTL_MS / 1000)),
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-length': '0',
    });
    res.end();
  }

  /** A stranger's try: counted for its network only (a token somebody was given never waits behind these). */
  const countUnknown = (ip: string) => {
    const r = rate.take('assistant-unknown', ip);
    if (!r.ok) throw new OauthError('temporarily_unavailable', 'too many requests', 429, { 'retry-after': String(r.retryAfterSec) });
  };

  const tokenAnswer = (res: ServerResponse, tokens: Tokens, scopes: readonly string[]) =>
    answerJson(res, 200, { access_token: tokens.access, token_type: 'Bearer', expires_in: tokens.expiresInSec, refresh_token: tokens.refresh, scope: scopes.join(' ') });

  async function form(c: AssistantHttp): Promise<Map<string, string>> {
    const { fields, repeated } = fieldsOf(new URLSearchParams(await readBody(c.req, 'application/x-www-form-urlencoded', OAUTH_BODY_MAX_BYTES)));
    if (repeated.has('resource')) throw new OauthError('invalid_target', 'resource is given twice');
    if (repeated.size > 0) throw new OauthError('invalid_request', 'a parameter is given twice');
    return fields;
  }

  /** The user's own place in the line of new connections, so two codes at once never make a sixth. */
  const making = new Map<number, number>();

  async function connect(c: AssistantHttp, code: AssistantCode, used: UsedCode, name: string): Promise<{ tokens: Tokens; scopes: readonly string[] }> {
    const { userId } = code;
    const may = await s.mayUse(userId, code.password);
    if ('problem' in may) throw may.problem.reason === null ? unavailable() : invalidGrant();
    const worthless = () => used.replayed || s.accessNumber(userId) !== code.access;
    if (worthless()) throw invalidGrant();
    const others = making.get(userId) ?? 0;
    if (s.count(userId) + others >= MAX_CONNECTIONS) throw new OauthError('invalid_grant', `at most ${MAX_CONNECTIONS} assistants can be connected; disconnect one first`);
    making.set(userId, others + 1);
    try {
      const id = newConnectionId();
      const by: AssistantEndedBy = { actor: { id: userId, login: may.user.login }, ip: c.ip, requestId: c.requestId };
      try {
        await deps.audit.write({ event: 'assistant-connected', ...by, target: `connection ${id} ${code.client} of user ${userId}`, result: 'ok', reason: `${code.scopes.join(' ')}, approved by session ${code.sessionId}` });
      } catch (e) {
        log(`assistants: the audit log could not be written (assistant-connected): ${(e as Error).message}`);
        throw unavailable();
      }
      const made = await store
        .create({ id, userId, client: code.client, name, scopes: code.scopes, sessionId: code.sessionId, password: code.password, ...(code.browser === undefined ? {} : { browser: code.browser }) })
        .catch((e: unknown) => {
          log(`assistants: a connection could not be written: ${(e as Error).message}`);
          throw unavailable();
        });
      used.connection = id;
      // access may have ended, or the code come back, while the file was written; the password is compared once more too
      const still = await s.mayUse(userId, code.password);
      if (worthless() || 'problem' in still || !store.alive(id)) {
        await s.endConnection(id, used.replayed ? 'theft: the code came back' : 'access ended while it was connected', { ...by, actor: null });
        throw invalidGrant();
      }
      return { tokens: made.tokens, scopes: made.connection.scopes };
    } finally {
      const n = (making.get(userId) ?? 1) - 1;
      if (n <= 0) making.delete(userId);
      else making.set(userId, n);
    }
  }

  async function exchange(c: AssistantHttp, f: Map<string, string>): Promise<void> {
    const taken = pending.takeCode(f.get('code') ?? '');
    if (!taken) {
      countUnknown(c.ip);
      throw invalidGrant();
    }
    const { code, used } = taken;
    if (used.replayed) {
      if (used.connection !== null) await s.endConnection(used.connection, 'theft: the code came back', { actor: null, ip: c.ip, requestId: c.requestId });
      throw invalidGrant();
    }
    if (!code) throw invalidGrant();
    if (!isOurs(f.get('resource'))) throw new OauthError('invalid_target', `resource must be ${s.address}`);
    const verifier = f.get('code_verifier') ?? '';
    const right = VERIFIER_RE.test(verifier) && createHash('sha256').update(verifier).digest('base64url') === code.challenge;
    const client = clients.byId(code.client);
    if (!right || !client || f.get('client_id') !== code.client || f.get('redirect_uri') !== code.redirect) throw invalidGrant();
    const { tokens, scopes } = await connect(c, code, used, client.name);
    tokenAnswer(c.res, tokens, scopes);
  }

  async function refresh(c: AssistantHttp, f: Map<string, string>): Promise<void> {
    const token = f.get('refresh_token') ?? '';
    const found = store.find(token);
    if (!found) {
      countUnknown(c.ip);
      throw invalidGrant();
    }
    const { connection, kind } = found;
    const { id } = connection;
    const by: AssistantEndedBy = { actor: null, ip: c.ip, requestId: c.requestId };
    const theft = async () => {
      await s.endConnection(id, 'theft: a used token came back', by);
      return invalidGrant();
    };
    if (kind === 'stolen') throw await theft();
    if (kind !== 'refresh' && kind !== 'previous') throw invalidGrant();
    if (store.ended(connection)) {
      await s.endConnection(id, 'expired');
      throw invalidGrant();
    }
    const wait = rate.take('assistant-refresh', id);
    if (!wait.ok) throw new OauthError('temporarily_unavailable', 'too many requests', 429, { 'retry-after': String(wait.retryAfterSec) });
    const clientId = f.get('client_id');
    if ((clientId !== undefined && clientId !== connection.client) || !clients.byId(connection.client)) throw invalidGrant();
    const resource = f.get('resource');
    if (resource !== undefined && !isOurs(resource)) throw new OauthError('invalid_target', `resource must be ${s.address}`);
    const scope = f.get('scope');
    const asked = scope === undefined ? [] : requestedScopes(scope);
    if (asked === null || (scope !== undefined && scope.split(' ').some((x) => x !== '' && x !== OFFLINE_ACCESS && !(connection.scopes as string[]).includes(x))))
      throw new OauthError('invalid_scope', 'more was asked for than the user agreed to');
    const may = await s.mayUse(connection.userId, connection.password);
    if ('problem' in may) {
      if (may.problem.reason === null) throw unavailable();
      await s.endConnection(id, may.problem.reason, by);
      throw invalidGrant();
    }
    const next = await store.refresh(id, token).catch((e: unknown) => {
      log(`assistants: the tokens of ${id} could not be written: ${(e as Error).message}`);
      throw unavailable();
    });
    if (next === 'stolen') throw await theft();
    if (next === 'full') {
      await s.endConnection(id, 'too many refreshes', by);
      throw invalidGrant();
    }
    const still = next === 'gone' ? null : await s.mayUse(connection.userId, connection.password);
    if (next === 'gone' || !still || 'problem' in still || !store.alive(id)) throw invalidGrant();
    tokenAnswer(c.res, next.tokens, next.connection.scopes);
  }

  async function token(c: AssistantHttp): Promise<void> {
    const f = await form(c);
    const grant = f.get('grant_type');
    if (grant === 'authorization_code') return exchange(c, f);
    if (grant === 'refresh_token') return refresh(c, f);
    throw new OauthError(grant === undefined ? 'invalid_request' : 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  }

  /** RFC 7009: any token of a connection ends it; an unknown one is an ok too. */
  async function revoke(c: AssistantHttp): Promise<void> {
    const f = await form(c);
    const given = f.get('token');
    if (given === undefined) throw new OauthError('invalid_request', 'token is needed');
    const found = store.find(given);
    if (!found) countUnknown(c.ip);
    else {
      const clientId = f.get('client_id');
      if (clientId !== undefined && clientId !== found.connection.client) throw new OauthError('invalid_client', 'this token belongs to another client');
      await s.endConnection(found.connection.id, found.kind === 'stolen' ? 'theft: a used token came back' : 'disconnected by the assistant', { actor: null, ip: c.ip, requestId: c.requestId });
    }
    answerJson(c.res, 200, {});
  }

  /** RFC 7591, storing nothing. */
  async function register(c: AssistantHttp): Promise<void> {
    let body: unknown = null;
    try {
      body = JSON.parse(await readBody(c.req, 'application/json', OAUTH_BODY_MAX_BYTES));
    } catch (e) {
      if (e instanceof BodyError) throw e;
    }
    const uris = body && typeof body === 'object' ? (body as { redirect_uris?: unknown }).redirect_uris : undefined;
    const known = (Array.isArray(uris) ? uris : []).filter((u) => typeof u === 'string').map((u) => ({ u, row: clients.byRedirect(u) }));
    const rows = new Set(known.flatMap((k) => (k.row ? [k.row] : [])));
    const [row] = rows;
    if (rows.size !== 1) {
      const limit = rate.take('assistant-register', c.ip);
      if (!limit.ok) throw new OauthError('temporarily_unavailable', 'too many requests', 429, { 'retry-after': String(limit.retryAfterSec) });
      throw new OauthError('invalid_redirect_uri', 'redirect_uris must have the address of one assistant known here');
    }
    answerJson(c.res, 201, {
      client_id: row.id,
      client_name: row.name,
      redirect_uris: known.filter((k) => k.row === row).map((k) => k.u),
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: SCOPES.join(' '),
    });
  }

  const posts: Record<string, (c: AssistantHttp) => Promise<void>> = { [TOKEN_PATH]: token, [REVOKE_PATH]: revoke, [REGISTER_PATH]: register };
  const documents: Record<string, unknown> = {
    [RESOURCE_METADATA_PATH]: resourceMetadata,
    '/.well-known/oauth-protected-resource': resourceMetadata,
    '/.well-known/oauth-authorization-server': serverMetadata,
  };

  return {
    async handle(c: AssistantHttp): Promise<boolean> {
      const { req, res, path } = c;
      const isGet = req.method === 'GET' || req.method === 'HEAD';
      const only = (allow: string) => answerJson(res, 405, { error: 'not supported here' }, { allow });
      if (Object.hasOwn(documents, path)) {
        if (isGet) answerJson(res, 200, documents[path]);
        else only('GET, HEAD');
        return true;
      }
      if (path === AUTHORIZE_PATH) {
        if (req.method === 'GET') authorize(c);
        else only('GET');
        return true;
      }
      if (!Object.hasOwn(posts, path)) return false;
      if (req.method !== 'POST') return only('POST'), true;
      const origin = req.headers.origin;
      if (!clients.originAllowed(origin)) return answerJson(res, 403, { error: 'this origin may not call this address' }), true;
      try {
        await posts[path](c);
      } catch (e) {
        if (e instanceof BodyError) answerJson(res, e.status, { error: 'invalid_request', error_description: e.message }, e.closes ? { connection: 'close' } : {});
        else if (e instanceof OauthError) answerJson(res, e.status, { error: e.code, error_description: e.message }, e.headers);
        else throw e;
      }
      return true;
    },
  };
}
