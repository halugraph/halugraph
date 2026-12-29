/**
 * The JSON API of the consent page and of the account's list of assistants (spec §13.19 API): the user's own session, the normal request
 * checks. `auth/routes.ts` calls it with its context, so the password check shares the sign-in's limits; without `assistants:` in
 * cloud.yaml there are no routes, and every path answers the 404 of an unknown one.
 *
 * **Approving needs a fresh sign-in.** A session older than 10 minutes gives the current password (`auth: password`) or signs in with
 * GitHub once more, so a browser left open for a moment cannot be turned into 90 days of access.
 *
 * A request that is unknown, used, over, begun in another browser or looked at by another account is one and the same refusal: 404
 * `assistant-request-gone`.
 *
 * Diagnostic codes (spec Appendix A.5): `assistant-request-gone`, `assistant-sign-in-again`, `assistant-limit`, `assistant-file-left`, `cloud-password-wrong`.
 */
import type { ApproveAssistantRequest, AssistantRedirectResponse, AssistantScope, CloudAssistant, CloudAssistantRequest, CloudAssistantsResponse } from '../../shared/cloudApi';
import type { AuthContext } from '../auth/authContext';
import { assistantCookieName, readCookie } from '../auth/cookies';
import { checkCurrentPassword } from '../auth/currentPassword';
import { PASSWORD_MAX_BYTES } from '../auth/passwords';
import type { GatewayRoute, RouteContext, SessionRecord, UserProfile } from '../contracts';
import { HttpError, sendJson } from '../gateway/respond';
import { siteBrand } from '../siteBrand';
import { redirectBack } from './oauth';
import type { AssistantRequest } from './pending';
import { isScope, validScopes } from './scopes';
import { MAX_CONNECTIONS, type AssistantService } from './service';
import type { Connection } from './store';

export const FRESH_MS = 10 * 60_000;

const gone = () => new HttpError(404, 'This request has ended', 'Start again in your assistant.', 'assistant-request-gone');
const signedOut = () => new HttpError(401, 'signed out', 'Sign in again.');

export function assistantRoutes(ctx: AuthContext): GatewayRoute[] {
  const { deps } = ctx;
  if (!deps.assistants?.enabled) return [];
  const service = deps.assistants as AssistantService;
  const { store, pending, clients } = service;
  const { config, clock } = deps;
  const issuer = config.publicUrl.replace(/\/+$/, '');
  const cookieName = assistantCookieName(config);
  const { say } = siteBrand(config);
  const freshBy = config.auth === 'password' ? 'password' : 'github';

  const who = (c: RouteContext): { user: UserProfile; session: SessionRecord } => {
    if (!c.session || !c.user || c.session.userId !== c.user.id) throw signedOut();
    return { user: c.user, session: c.session };
  };
  const stillThere = async (s: SessionRecord): Promise<boolean> =>
    deps.sessions.peek ? (await deps.sessions.peek(s.publicId)) !== null : (await deps.sessions.list(s.userId)).some((x) => x.publicId === s.publicId);
  const isFresh = (s: SessionRecord) => clock.now() - s.createdAt <= FRESH_MS;

  /** The request and its row, for this browser and account only. */
  const requestOf = (c: RouteContext, user: UserProfile) => {
    const r = pending.request(c.params.id ?? '', readCookie(c.req, cookieName), user.id);
    const client = r && clients.byId(r.client);
    if (!r || !client) throw gone();
    return { r, client };
  };
  const answerTo = (c: RouteContext, r: AssistantRequest, params: Record<string, string>) => {
    const body: AssistantRedirectResponse = { redirect: redirectBack(r.redirect, issuer, r.state, params) };
    sendJson(c.res, 200, body, ctx.noStore);
  };

  const shown = (x: Connection): CloudAssistant => ({
    id: x.id,
    client: x.client,
    name: x.name,
    scopes: validScopes(x),
    connectedAt: new Date(x.createdAt).toISOString(),
    lastUsedAt: x.lastUsedAt === null ? null : new Date(x.lastUsedAt).toISOString(),
    ...(x.browser === undefined ? {} : { browser: x.browser }),
    expiresAt: new Date(x.current.refreshUntil).toISOString(),
    approvedBy: x.sessionId,
  });
  const sendList = (c: RouteContext, user: UserProfile) => {
    const assistants = store
      .ofUser(user.id)
      .filter((x) => !store.ended(x))
      .map(shown);
    const body: CloudAssistantsResponse = { address: service.address, assistants, max: MAX_CONNECTIONS, clients: clients.rows.map((r) => r.id) };
    sendJson(c.res, 200, body);
  };

  /** `{scopes, current?}`: scopes that were asked for, `projects:read` among them. */
  function readApproval(body: unknown, r: AssistantRequest): ApproveAssistantRequest {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'scopes is needed');
    const { scopes, current, ...rest } = body as Record<string, unknown>;
    if (Object.keys(rest).length > 0) throw new HttpError(400, 'only scopes and current are known here');
    if (!Array.isArray(scopes) || !scopes.every(isScope) || !scopes.includes('projects:read')) throw new HttpError(400, 'scopes must be a list with projects:read');
    if (scopes.some((s) => !r.scopes.includes(s))) throw new HttpError(400, 'scopes must not have more than was asked for');
    if (current !== undefined && (typeof current !== 'string' || Buffer.byteLength(current, 'utf8') > PASSWORD_MAX_BYTES)) throw new HttpError(400, 'current must be a password');
    return { scopes: r.scopes.filter((s: AssistantScope) => scopes.includes(s)), ...(current === undefined ? {} : { current }) };
  }

  const refused = (c: RouteContext, user: UserProfile, client: string, reason: string) =>
    ctx.audit(c, { event: 'assistant-refused', actor: { id: user.id, login: user.login }, target: client, result: 'refused', reason });

  /** The sign-in is new enough, or the password proves the user once more. */
  async function proveFresh(c: RouteContext, user: UserProfile, session: SessionRecord, client: string, current: string | undefined): Promise<void> {
    if (isFresh(session)) return;
    if (freshBy !== 'password' || current === undefined)
      throw new HttpError(403, 'Your sign-in is older than 10 minutes', freshBy === 'password' ? 'Enter your password.' : 'Sign in with GitHub once more.', 'assistant-sign-in-again', ctx.noStore);
    const login = user.login.toLowerCase();
    const stored = deps.acl.lastValid()?.acl.users.find((u) => u.login !== undefined && u.login.toLowerCase() === login)?.password;
    if (stored === undefined) throw new HttpError(403, 'your access was removed', undefined, 'access-removed');
    await checkCurrentPassword(ctx, c, user, stored, current, () => refused(c, user, client, 'cloud-password-wrong'));
  }

  const route = (method: GatewayRoute['method'], path: string, handle: GatewayRoute['handle']): GatewayRoute => ({ method, path, scope: 'gateway', auth: 'user', handle });
  return [
    route('GET', '/api/assistants', async (c) => sendList(c, who(c).user)),

    route('GET', '/api/assistants/requests/:id', async (c) => {
      const { user, session } = who(c);
      const { r, client } = requestOf(c, user);
      const body: CloudAssistantRequest = {
        id: r.id,
        client: client.id,
        name: client.name,
        returnHost: new URL(r.redirect).host,
        login: user.login,
        scopes: r.scopes,
        expiresAt: new Date(r.expiresAt).toISOString(),
        fresh: isFresh(session),
        freshBy,
        ...(client.local ? { local: true as const } : {}),
        ...(service.count(user.id) >= MAX_CONNECTIONS ? { full: true as const } : {}),
      };
      sendJson(c.res, 200, body, ctx.noStore);
    }),

    route('POST', '/api/assistants/requests/:id/approve', async (c) => {
      const { user, session } = who(c);
      const { r, client } = requestOf(c, user);
      const { scopes, current } = readApproval(c.body, r);
      if (service.count(user.id) >= MAX_CONNECTIONS) throw new HttpError(409, `At most ${MAX_CONNECTIONS} assistants can be connected`, 'Disconnect one in your account, then press Connect again.', 'assistant-limit');
      // both as they are before the password is checked: a change of either meanwhile makes the code worthless
      const access = service.accessNumber(user.id);
      const password = service.passwordOf(user);
      await proveFresh(c, user, session, client.id, current);
      // the gateway read the session before the body, which may take minutes to come: one that ended meanwhile approves nothing. What ends a
      // session ends it first and raises the access number then, so the number read above belongs to a session that is still there
      if (!(await stillThere(session))) throw signedOut();
      if (service.accessNumber(user.id) !== access || !pending.takeRequest(r.id)) throw gone();
      const code = pending.addCode({
        userId: user.id,
        client: r.client,
        redirect: r.redirect,
        challenge: r.challenge,
        scopes,
        resource: r.resource,
        sessionId: session.publicId,
        browser: c.req.headers['user-agent'],
        password,
        access,
      });
      answerTo(c, r, { code });
    }),

    route('POST', '/api/assistants/requests/:id/refuse', async (c) => {
      const { user } = who(c);
      const { r, client } = requestOf(c, user);
      if (!(await refused(c, user, client.id, 'the user said no'))) throw new HttpError(503, say('halugraph cannot record this action right now — try again later'), undefined, 'audit-failed');
      if (!pending.takeRequest(r.id)) throw gone();
      answerTo(c, r, { error: 'access_denied' });
    }),

    route('DELETE', '/api/assistants/:id', async (c) => {
      const { user } = who(c);
      const mine = store.ofUser(user.id).find((x) => x.id === c.params.id);
      if (!mine) throw new HttpError(404, 'no such assistant');
      const ended = await service.endConnection(mine.id, 'disconnected by the user', { actor: { id: user.id, login: user.login }, ip: c.clientIp, requestId: c.requestId });
      if (ended?.fileLeft)
        throw new HttpError(500, 'The assistant is disconnected, but that could not be saved', say('It may be connected again after halugraph restarts. Tell the person who runs this site.'), 'assistant-file-left');
      sendList(c, user);
    }),
  ];
}
