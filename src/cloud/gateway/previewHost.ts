/**
 * Preview hosts `<preview-id>.<preview_domain>` (spec §13.7): one origin per project, a capability URL.
 *
 *   - GET / HEAD only (else 405); at most 600 requests per minute per client IP (`rate` bucket `preview`);
 *   - an unknown id → the preview 404 page; a stopped workspace or project server → 503 "this preview is asleep"
 *     with `Retry-After: 60` — **a preview request never starts anything** (`peekProject`), and it is not activity;
 *   - proxied to the supervisor's `/pv/<slug><path>` with the request allowlist (no terminal token) and the workspace
 *     key, without an `Origin` that is the page's own (`isOwnPreviewOrigin`: its module scripts, styles and fonts
 *     load whatever preview URL the project server was started with; any other Origin goes on and is refused); the answer keeps the build's own headers except Set-Cookie and Service-Worker-Allowed, plus
 *     `Referrer-Policy: no-referrer`, `X-Robots-Tag`, `frame-ancestors <public_url>`, `Cache-Control: no-store`;
 *   - no API, cookie, login or WebSocket here (upgrades are refused by the server).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WORKSPACE_KEY_HEADER } from '../../shared/cloudApi';
import type { CloudConfig, RateLimiter, UserStore, WorkspaceManager } from '../contracts';
import { asleepPage, errorPage, previewNotFoundPage, sendPage } from './pages';
import { forwardRequestHeaders, isOwnPreviewOrigin, previewResponseHeaders, proxyPathProblem } from './policy';
import { proxyHttp, type ProxyLimits, type UpstreamPool } from './proxy';

export interface PreviewHostOptions {
  config: CloudConfig;
  users: Pick<UserStore, 'byPreviewId'>;
  workspaces: Pick<WorkspaceManager, 'peekProject'>;
  rate: RateLimiter;
  pool: UpstreamPool;
  /** The Host header the supervisor gets (the public host). */
  upstreamHost: string;
  limits?: Partial<ProxyLimits>;
  log?: (line: string) => void;
}

export async function handlePreviewRequest(req: IncomingMessage, res: ServerResponse, previewId: string, ip: string, o: PreviewHostOptions): Promise<void> {
  const ctx = { publicUrl: o.config.publicUrl };
  const head = req.method === 'HEAD';
  const limited = o.rate.take('preview', ip);
  if (!limited.ok) {
    sendPage(res, errorPage(ctx, 429, 'Too many requests', 'Slow down a little.', { 'retry-after': String(limited.retryAfterSec) }), head);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendPage(res, errorPage(ctx, 405, 'Not allowed', 'A preview only answers GET and HEAD.', { allow: 'GET, HEAD' }));
    return;
  }
  const raw = req.url ?? '';
  const q = raw.indexOf('?');
  const path = q < 0 ? raw : raw.slice(0, q);
  const query = q < 0 ? '' : raw.slice(q);
  if (proxyPathProblem(path) !== null || /[^\x21-\x7e]/.test(query)) {
    sendPage(res, previewNotFoundPage(ctx), head);
    return;
  }
  const found = await o.users.byPreviewId(previewId);
  if (!found) {
    sendPage(res, previewNotFoundPage(ctx), head);
    return;
  }
  const target = o.workspaces.peekProject(found.user.id, found.project.slug);
  if (!target) {
    sendPage(res, asleepPage(ctx), head);
    return;
  }
  const forwarded = forwardRequestHeaders(req.headers, { upgrade: false, preview: true });
  if (isOwnPreviewOrigin(forwarded.origin, req.headers.host, o.config.publicUrl)) delete forwarded.origin;
  await proxyHttp({
    req,
    res,
    host: target.host,
    port: target.port,
    path: `${target.previewPathPrefix}${path}${query}`,
    headers: { ...forwarded, host: o.upstreamHost, [WORKSPACE_KEY_HEADER]: target.key },
    agent: o.pool.agentFor(found.user.id),
    limits: o.limits,
    judge: (up) => {
      const status = up.statusCode ?? 502;
      if (status < 200 || status > 599) return { ok: false, reason: `status ${status}` };
      return { ok: true, status, headers: previewResponseHeaders(up.headers, o.config.publicUrl) };
    },
    fail: (status, error) => sendPage(res, errorPage(ctx, status, status === 504 ? 'The preview did not answer' : 'The preview is not available', error), head),
    log: o.log,
  });
}
