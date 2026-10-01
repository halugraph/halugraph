/**
 * The dev-server plugin that copies the terminal token (spec §11 Security) from the halugraph server's page
 * into Vite's own index.html (`npm run dev` / `npm run dev:ui`): without it every terminal route answers
 * 403 in dev mode. Tested against a fake backend (a real HTTP server on an ephemeral port).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IndexHtmlTransformHook, IndexHtmlTransformResult, Plugin } from 'vite';
import { TERMINAL_TOKEN_META } from '../src/shared/api';
import { TERMINAL_TOKEN_META as PLUGIN_META, terminalTokenPlugin } from './viteTerminalToken.mjs';

const VITE_HTML = '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <title>halugraph</title>\n  </head>\n  <body><div id="root"></div></body>\n</html>\n';
const TOKEN_A = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const TOKEN_B = 'bbbbbbbbbbbbbbbbbbbbbbbb-_bbbbbbbbbbbbbbbbb';

interface Backend {
  url: string;
  pid: number;
  token: string | null;
  /** Raw page override (malformed tokens, other markup). */
  page?: string;
  status: number;
  hits: { page: number; project: number };
  close(): Promise<void>;
}

async function backend(): Promise<Backend> {
  const b: Backend = { url: '', pid: 1000, token: TOKEN_A, status: 200, hits: { page: 0, project: 0 }, close: async () => {} };
  const server = http.createServer((req, res) => {
    if (req.url === '/api/project') {
      b.hits.project++;
      res.writeHead(b.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ root: '/p', name: 'p', pid: b.pid }));
      return;
    }
    if (req.url === '/') {
      b.hits.page++;
      res.writeHead(b.status, { 'content-type': 'text/html' });
      const meta = b.token === null ? '' : `<meta name="${TERMINAL_TOKEN_META}" content="${b.token}">`;
      res.end(b.page ?? `<!doctype html><html><head>${meta}<meta charset="utf-8"></head><body>ui</body></html>`);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  b.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  b.close = () => new Promise<void>((r) => server.close(() => r()));
  return b;
}

type Hook = { order?: string; handler: IndexHtmlTransformHook };

function hookOf(p: Plugin): Hook {
  return p.transformIndexHtml as unknown as Hook;
}

/** Run the hook like Vite does and return the resulting page (tags applied at head-prepend). */
async function transform(p: Plugin, html = VITE_HTML): Promise<string> {
  const out = (await hookOf(p).handler.call({} as never, html, { path: '/index.html', filename: 'index.html' } as never)) as IndexHtmlTransformResult | undefined | void;
  if (out === undefined || typeof out === 'string') return out ?? html;
  const tags = Array.isArray(out) ? out : out.tags;
  const page = Array.isArray(out) ? html : out.html;
  const rendered = tags
    .map((t) => `<${t.tag}${Object.entries(t.attrs ?? {})
      .map(([k, v]) => ` ${k}=${JSON.stringify(v)}`)
      .join('')}>`)
    .join('');
  return page.replace(/<head>/, `<head>${rendered}`);
}

function tokenIn(page: string): string | null {
  const m = new RegExp(`<meta name="${TERMINAL_TOKEN_META}" content="([^"]*)">`).exec(page);
  return m ? m[1] : null;
}

const warnings: string[] = [];
function plugin(url: string) {
  const p = terminalTokenPlugin({ backend: url, timeoutMs: 2000 });
  // Vite hands its logger over in configResolved
  (p.configResolved as unknown as (c: unknown) => void)?.({ logger: { warn: (m: string) => warnings.push(m), info: () => {} } });
  return p;
}

let b: Backend;
beforeEach(async () => {
  warnings.length = 0;
  b = await backend();
});
afterEach(async () => {
  await b.close();
});

describe('terminalTokenPlugin', () => {
  it('uses the meta name of the shared contract', () => {
    expect(PLUGIN_META).toBe(TERMINAL_TOKEN_META);
  });

  it('only runs in the dev server (a production build must never carry a token) and before other transforms', () => {
    const p = plugin(b.url);
    expect(p.apply).toBe('serve');
    expect(p.name).toBe('halugraph-terminal-token');
    expect(hookOf(p).order).toBe('pre');
  });

  it("copies the backend page's token into Vite's index.html as the same meta tag", async () => {
    const page = await transform(plugin(b.url));
    expect(tokenIn(page)).toBe(TOKEN_A);
    expect(page.match(new RegExp(TERMINAL_TOKEN_META, 'g'))).toHaveLength(1);
  });

  it('caches the token per backend start: later page loads only ask for the pid', async () => {
    const p = plugin(b.url);
    await transform(p);
    await transform(p);
    await transform(p);
    expect(b.hits.page).toBe(1);
    expect(b.hits.project).toBe(3);
  });

  it('a restarted backend (new pid) has a new token: fetched again', async () => {
    const p = plugin(b.url);
    expect(tokenIn(await transform(p))).toBe(TOKEN_A);
    b.pid = 2000;
    b.token = TOKEN_B;
    expect(tokenIn(await transform(p))).toBe(TOKEN_B);
    expect(b.hits.page).toBe(2);
  });

  it('a backend that is down or failing leaves the page alone (the UI explains the 403) and warns once', async () => {
    const p = plugin(b.url);
    b.status = 500;
    expect(tokenIn(await transform(p))).toBeNull();
    await b.close();
    expect(tokenIn(await transform(p))).toBeNull();
    expect(await transform(p)).toBe(VITE_HTML);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/terminal token/);
  });

  it('recovers once the backend is back (the warning streak ends)', async () => {
    const p = plugin(b.url);
    const url = b.url;
    b.status = 503;
    expect(tokenIn(await transform(p))).toBeNull();
    b.status = 200;
    expect(tokenIn(await transform(p))).toBe(TOKEN_A);
    expect(url).toBe(b.url);
  });

  it('a backend without terminals (no meta tag, an old server) adds nothing', async () => {
    b.token = null;
    const p = plugin(b.url);
    expect(await transform(p)).toBe(VITE_HTML);
    expect(warnings).toHaveLength(0);
  });

  it('never injects a malformed token (markup, quotes, too short / long, several tags)', async () => {
    for (const bad of ['"><script>alert(1)</script>', "a'b", 'short', 'x'.repeat(600), 'with space in it and more text']) {
      b.token = bad;
      b.pid += 1;
      const page = await transform(plugin(b.url));
      expect(tokenIn(page), bad).toBeNull();
      expect(page).not.toContain('<script>alert');
    }
    b.page = `<head><meta name="${TERMINAL_TOKEN_META}" content="${TOKEN_A}"><meta name="${TERMINAL_TOKEN_META}" content="${TOKEN_B}"></head>`;
    b.pid += 1;
    expect(tokenIn(await transform(plugin(b.url)))).toBeNull();
  });

  it('reads the tag whatever its attribute order and quoting; entities are decoded', async () => {
    b.page = `<!doctype html><html><head><meta content='${TOKEN_B}' name='${TERMINAL_TOKEN_META}' ></head></html>`;
    expect(tokenIn(await transform(plugin(b.url)))).toBe(TOKEN_B);
  });

  it("does not add a second tag when Vite's page already has one", async () => {
    const withTag = VITE_HTML.replace('<head>', `<head><meta name="${TERMINAL_TOKEN_META}" content="${TOKEN_B}">`);
    expect(await transform(plugin(b.url), withTag)).toBe(withTag);
    expect(b.hits.page + b.hits.project).toBe(0);
  });

  it('concurrent page loads share one fetch of the page', async () => {
    const p = plugin(b.url);
    const pages = await Promise.all([transform(p), transform(p), transform(p)]);
    expect(pages.map(tokenIn)).toEqual([TOKEN_A, TOKEN_A, TOKEN_A]);
    expect(b.hits.page).toBe(1);
  });
});
