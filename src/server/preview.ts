/**
 * The preview listener's app (spec §5.3 / §5.4): generated apps are served from their OWN origin — a
 * second TCP listener of the same server (server.ts) — so a build, and every npm package it bundles,
 * cannot call the halugraph API (the API refuses its Origin, and there is no API, UI or WebSocket here).
 *
 *   GET /preview/<id>/…      static files of agents/compiles/build/<id>/ (directories → index.html,
 *                            /preview/<id> → /preview/<id>/, dotfiles hidden, no-cache, traversal-safe)
 *   GET /preview/latest/…    build/<id>/ of the compile that succeeded last (CompileManager.latestBuild),
 *                            read directly — never the build/latest copy while it is being swapped; the
 *                            build/latest folder only when no such record (or its folder) exists
 *   GET / and /preview/      a small HTML index of the builds
 *   anything else            404 page; methods other than GET / HEAD → 405
 *
 * Every request passes the same Host / Origin checks as the API (DNS-rebinding guard), against this listener's own
 * port; *(M7)* in hosted mode `security.allowOrigins` adds the project's public preview origin (server.ts). The served build
 * id is exposed in the `X-Halugraph-Build` header (`latest` when the build/latest folder was used).
 *
 * *(M7, spec §13.7)* Symlinks (a repository can commit them; git checks them out anywhere): a build folder is
 * served only when it is reached from the project root without a link (`isLinkFreeFolder`), and a file only when
 * its real path is inside the build folder's (`isCanonicalRequest`, every platform; a folder's index.html too) —
 * anything else is the 404 page.
 */
import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type Request, type RequestHandler, type Response } from 'express';
import type { CompileRecord } from '../shared/types';
import type { CompileManager } from './compiles';
import { escapeHtml, htmlPage, sayHtml } from './html';
import { BUILDS_DIR, LATEST_BUILD } from './paths';
import { checkRequest, type SecurityOptions } from './security';
import { isCanonicalRequest, isLinkFreeFolder } from './staticGuard';
import { compareCompileIds, isCompileId } from './timestamp';
import { say } from './siteWords';

/** Response header naming the build that was served (`<compile id>` or `latest`). */
export const PREVIEW_BUILD_HEADER = 'x-halugraph-build';

export interface PreviewContext {
  /** Absolute project root. */
  root: string;
  compiles: Pick<CompileManager, 'latestBuild' | 'list'>;
  /** Host / Origin rules of this listener (its own port). */
  security?: Partial<SecurityOptions>;
  /** Project name for the index page. */
  projectName?: () => string;
  /** The halugraph UI (a plain link on the index page). */
  uiUrl?: () => string;
}

function isDir(p: string): boolean {
  return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** The folder to serve for `id` and the build it holds, or null. */
function resolveBuild(ctx: PreviewContext, id: string): { dir: string; build: string } | null {
  const builds = path.join(ctx.root, ...BUILDS_DIR.split('/'));
  if (id === LATEST_BUILD) {
    const latest = ctx.compiles.latestBuild();
    if (latest && isDir(path.join(builds, latest.id))) return { dir: path.join(builds, latest.id), build: latest.id };
    const copy = path.join(builds, LATEST_BUILD);
    return isDir(copy) ? { dir: copy, build: LATEST_BUILD } : null;
  }
  if (!isCompileId(id)) return null;
  const dir = path.join(builds, id);
  return isDir(dir) ? { dir, build: id } : null;
}

/** Links out of a 404 page: the build's start page (when it exists), all builds, halugraph. */
function pageLinks(ctx: PreviewContext, build: string | null): string {
  const links: string[] = [];
  if (build) links.push(`<a href="/preview/${escapeHtml(build)}/">Start page of this build</a>`);
  else links.push('<a href="/preview/latest/">The latest build</a>');
  links.push('<a href="/">All builds</a>');
  const ui = ctx.uiUrl?.();
  if (ui) links.push(sayHtml`<a href="${escapeHtml(ui)}">Open halugraph</a>`);
  return `<p>${links.join(' · ')}</p>`;
}

/** 404 page: nothing built yet, an unknown build, or a file that is not part of the build. */
function notFound(ctx: PreviewContext, res: Response, id: string, what: string): void {
  let title: string;
  let body: string;
  if (what !== 'build') {
    title = 'Not part of this build';
    body = `<p><code>${escapeHtml(what)}</code> is not part of build <code>${escapeHtml(id)}</code>.</p>${pageLinks(ctx, id)}`;
  } else if (id === LATEST_BUILD) {
    title = 'Nothing built yet';
    const ui = ctx.uiUrl?.();
    body = `<p>Press <b>Compile</b> (F5) in ${ui ? sayHtml`<a href="${escapeHtml(ui)}">halugraph</a>` : sayHtml('halugraph')}; once your agent finishes the build it appears here.</p>`;
  } else {
    title = 'Preview not found';
    body = `<p>There is no build <code>${escapeHtml(id)}</code>. Compile again, or open another build.</p>${pageLinks(ctx, null)}`;
  }
  res.status(404).setHeader('Cache-Control', 'no-cache');
  res.type('html').send(htmlPage(title, body));
}

function buildHandler(ctx: PreviewContext): RequestHandler {
  return (req, res) => {
    const id = String(req.params.id);
    const found = resolveBuild(ctx, id);
    if (!found) return notFound(ctx, res, id, 'build');
    const serve = express.static(found.dir, {
      index: ['index.html'],
      dotfiles: 'ignore',
      redirect: true, // /preview/<id> → /preview/<id>/ (builds use relative asset URLs)
      fallthrough: true,
      setHeaders: (r) => {
        r.setHeader('Cache-Control', 'no-cache');
        r.setHeader(PREVIEW_BUILD_HEADER, found.build);
      },
    });
    // one name per file (Windows 8.3 short names, streams …): an alias of a hidden file is not served; (M7) on
    // every platform the build folder is reached from the project root without a link, and no link leads a file
    // out of it (a repository can commit symlinks — spec §13.7)
    const allowed = async (): Promise<boolean> => (await isLinkFreeFolder(ctx.root, found.dir)) && (await isCanonicalRequest(found.dir, req.path));
    void allowed()
      .catch(() => false)
      .then((ok) => (ok ? serve(req, res, () => notFound(ctx, res, id, req.path)) : notFound(ctx, res, id, req.path)));
  };
}

function formatTime(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function indexPage(ctx: PreviewContext): string {
  const name = ctx.projectName?.() ?? path.basename(ctx.root);
  const ui = ctx.uiUrl?.();
  const intro = sayHtml`<p class="muted">Builds of <b>${escapeHtml(name)}</b>, compiled by your agent. This origin only serves previews — it cannot reach the halugraph API.${
    ui ? sayHtml` <a href="${escapeHtml(ui)}">Open halugraph</a>` : ''
  }</p>`;
  const builds = path.join(ctx.root, ...BUILDS_DIR.split('/'));
  const built: CompileRecord[] = ctx.compiles
    .list()
    .filter((r) => r.state === 'succeeded' && isDir(path.join(builds, r.id)))
    .sort((a, b) => compareCompileIds(b.id, a.id));
  const latest = resolveBuild(ctx, LATEST_BUILD);
  if (!latest && !built.length) {
    return htmlPage(`Previews — ${name}`, sayHtml`${intro}<p>Nothing has been built yet. Press <b>Compile</b> (F5) in halugraph; once your agent finishes the build it appears here.</p>`, { wide: true });
  }
  const latestRecord = latest && latest.build !== LATEST_BUILD ? built.find((r) => r.id === latest.build) : undefined;
  const latestLine = latest
    ? `<p><a href="/preview/latest/">Latest build</a> <span class="muted">${latestRecord ? `(${escapeHtml(latestRecord.id)} · ${escapeHtml(latestRecord.graph)})` : ''}</span></p>`
    : '';
  const rows = built
    .map(
      (r) =>
        `<tr><td class="nowrap"><a href="/preview/${escapeHtml(r.id)}/">${escapeHtml(r.id)}</a></td><td>${escapeHtml(r.graph)}</td><td class="muted nowrap wide-only">${escapeHtml(formatTime(r.finishedAt))}</td><td>${escapeHtml(r.summary ?? '')}</td></tr>`,
    )
    .join('\n');
  const table = built.length
    ? `<div class="table"><table><thead><tr><th>Build</th><th>Graph</th><th class="wide-only">Finished</th><th>Summary</th></tr></thead><tbody>\n${rows}\n</tbody></table></div>`
    : '';
  return htmlPage(`Previews — ${name}`, `${intro}${latestLine}${table}`, { wide: true });
}

/** Build the Express app of the preview listener. */
export function createPreviewApp(ctx: PreviewContext): Express {
  const security: SecurityOptions = {
    host: ctx.security?.host ?? '127.0.0.1',
    port: ctx.security?.port ?? (() => null),
    allowOrigins: ctx.security?.allowOrigins ?? [],
  };
  const app = express();
  app.disable('x-powered-by');
  app.use((req: Request, res: Response, next) => {
    const rejection = checkRequest(req, security);
    if (rejection) {
      res.status(rejection.status).json({ error: rejection.error, hint: rejection.hint });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).setHeader('Allow', 'GET, HEAD');
      res.json({ error: `${req.method} is not supported here`, hint: say('This origin only serves previews (GET). The halugraph API is on the main port.') });
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  const index: RequestHandler = (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(indexPage(ctx));
  };
  app.get('/', index);
  app.get('/preview', index);
  app.use('/preview/:id', buildHandler(ctx));
  app.use((_req, res) => {
    res.status(404).setHeader('Cache-Control', 'no-cache');
    res.type('html').send(htmlPage('Not found', '<p>This origin only serves previews: <a href="/preview/latest/">the latest build</a> or <a href="/">the list of builds</a>.</p>'));
  });
  return app;
}
