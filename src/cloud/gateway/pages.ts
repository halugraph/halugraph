/**
 * The gateway's own server-rendered pages (spec §13.2, §13.4, §13.6, §13.7): landing, "Starting your workspace…",
 * busy, full, 404, preview asleep, too many running projects, errors. No script at all (`PLAIN_PAGE_CSP`), no external
 * resources, dark and light; every interpolated text is HTML-escaped. A page that waits refreshes itself with
 * `<meta http-equiv="refresh">` (no script needed).
 */
import type { ServerResponse } from 'node:http';
import { escapeHtml } from '../../server/html';
import type { WorkspaceUnavailable } from '../contracts';
import { plainPageHeaders } from './csp';

export interface Page {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface PageContext {
  publicUrl: string;
  /** How this deployment signs in (spec §13.3); absent = `github`. Password mode never mentions GitHub. */
  auth?: 'github' | 'password';
}

function template(title: string, body: string, refreshSec?: number): string {
  const refresh = refreshSec === undefined ? '' : `<meta http-equiv="refresh" content="${Math.max(1, Math.round(refreshSec))}">`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${refresh}
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark light; --bg: #1e1e1e; --fg: #ddd; --strong: #fff; --muted: #999; --link: #4daafc; --btn: #3794ff; --btnfg: #fff; }
  @media (prefers-color-scheme: light) { :root { --bg: #fafafa; --fg: #333; --strong: #111; --muted: #666; --link: #0066b8; --btn: #0066b8; } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 15px/1.5 system-ui, sans-serif; background: var(--bg); color: var(--fg); }
  main { max-width: 34rem; width: 100%; box-sizing: border-box; padding: 2rem 1rem; overflow-wrap: anywhere; }
  h1 { font-size: 1.3rem; margin: 0 0 .5rem; color: var(--strong); }
  a { color: var(--link); }
  a.button { display: inline-block; margin: .75rem 0; padding: .5rem 1rem; border-radius: 6px; background: var(--btn); color: var(--btnfg); text-decoration: none; font-weight: 600; }
  .muted { color: var(--muted); font-size: .9rem; }
  ul { padding-left: 1.2rem; }
</style></head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>
`;
}

function page(ctx: PageContext, status: number, title: string, body: string, extra: { refreshSec?: number; headers?: Record<string, string> } = {}): Page {
  return {
    status,
    headers: { ...plainPageHeaders(ctx), 'content-type': 'text/html; charset=utf-8', ...(extra.headers ?? {}) },
    body: template(title, body, extra.refreshSec),
  };
}

export function sendPage(res: ServerResponse, p: Page, headOnly = false): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(p.status, { ...p.headers, 'content-length': String(Buffer.byteLength(p.body)) });
  res.end(headOnly ? undefined : p.body);
}

/** `/` for a signed-out visitor ("Sign in with GitHub", or "Sign in" with `auth: password`). */
export function landingPage(ctx: PageContext): Page {
  return page(
    ctx,
    200,
    'halugraph',
    `<p>Patch nodes, let an AI agent be the compiler — in your own workspace in the cloud.</p>
<p><a class="button" href="/_/auth/login?return=%2F">${ctx.auth === 'password' ? 'Sign in' : 'Sign in with GitHub'}</a></p>
<p class="muted">For invited users only. Your projects live in an isolated workspace; the host's operator (root) can technically
read every workspace's data, including the agents' credentials. halugraph keeps no backups — Push is your backup.</p>`,
  );
}

/** "Starting your workspace…" — 200, refreshes every 2 s (spec §13.4). */
export function startingPage(ctx: PageContext): Page {
  return page(ctx, 200, 'Starting your workspace…', '<p>This takes a few seconds. The page reloads by itself.</p>', { refreshSec: 2 });
}

/** The page for a workspace that cannot be used right now (spec §13.4, §13.5). */
export function workspaceUnavailablePage(ctx: PageContext, err: WorkspaceUnavailable, dashboardUrl: string): Page {
  const message = `<p>${escapeHtml(err.message)}</p>`;
  const dash = `<p><a href="${escapeHtml(dashboardUrl)}">Your dashboard</a></p>`;
  switch (err.reason) {
    case 'starting':
      return startingPage(ctx);
    case 'busy': {
      const retry = err.retryAfterSec ?? 15;
      return page(ctx, 503, 'halugraph is busy', `${message}<p>The page tries again every ${retry} seconds.</p>`, { refreshSec: retry, headers: { 'retry-after': String(retry) } });
    }
    case 'full':
      return page(ctx, 507, 'Your workspace is full', `${message}${dash}`);
    case 'store-full':
      return page(ctx, 507, 'halugraph is full', `${message}<p>The administrator has been told.</p>`);
    case 'volume-check-failed':
      return page(ctx, 503, 'Your workspace needs a check by the administrator', `${message}<p>Your data is kept; the administrator has been told.</p>`);
    case 'too-many-projects':
      return tooManyProjectsPage(ctx, err.running ?? [], dashboardUrl, err.message);
    case 'running-elsewhere':
      return page(ctx, 409, 'This project is running from a terminal', `${message}${dash}`);
    default: {
      const retry = err.retryAfterSec;
      return page(ctx, 503, 'Your workspace could not start', `${message}${dash}`, retry ? { refreshSec: retry, headers: { 'retry-after': String(retry) } } : {});
    }
  }
}

/** Too many running projects (spec §13.4): lists them; the dashboard has the Stop buttons. 409. */
export function tooManyProjectsPage(ctx: PageContext, running: readonly string[], dashboardUrl: string, message?: string): Page {
  const items = running.map((slug) => `<li><code>${escapeHtml(slug)}</code></li>`).join('');
  return page(
    ctx,
    409,
    'Too many projects are running',
    `<p>${escapeHtml(message ?? 'Stop one of your running projects to open this one.')}</p>${items ? `<ul>${items}</ul>` : ''}
<p><a class="button" href="${escapeHtml(dashboardUrl)}">Stop one in your dashboard</a></p>`,
  );
}

/** The same 404 page for every path (names do not leak, spec §13.2). */
export function notFoundPage(ctx: PageContext): Page {
  return page(ctx, 404, 'Not found', '<p>There is nothing here.</p><p><a href="/">halugraph</a></p>');
}

/** A preview host's 404 (unknown preview id): no link to the main site, nothing about the owner. */
export function previewNotFoundPage(ctx: PageContext): Page {
  return page(ctx, 404, 'Not found', '<p>There is no such preview.</p>');
}

/** Spec §13.7: a preview never starts anything. */
export function asleepPage(ctx: PageContext): Page {
  return page(ctx, 503, 'This preview is asleep', '<p>Open the project in halugraph to wake it.</p>', { headers: { 'retry-after': '60' } });
}

export function errorPage(ctx: PageContext, status: number, title: string, message: string, headers: Record<string, string> = {}): Page {
  return page(ctx, status, title, `<p>${escapeHtml(message)}</p>`, { headers });
}

/** The ACL no longer lets this account in (an invalid ACL never reaches here: existing sessions keep the last valid one). */
export function accessRemovedPage(ctx: PageContext): Page {
  const who = ctx.auth === 'password' ? 'This account' : 'This GitHub account';
  return page(ctx, 403, 'Your access was removed', `<p>${who} is no longer invited to this halugraph. Ask the administrator.</p>`);
}
