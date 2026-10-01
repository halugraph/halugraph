/**
 * Vite dev-server plugin (vite.config.ts; `npm run dev`, `npm run dev:ui`): the terminal token (spec §11
 * Security) for Vite's own index.html.
 *
 * The vibegraph server embeds a per-launch token as `<meta name="vibegraph-terminal-token">` in the page it
 * serves and requires it on every terminal route. In dev mode the browser loads Vite's index.html instead,
 * which has no token — every terminal request answered 403. This plugin copies the tag from the backend's
 * page (`GET <backend>/`; the server adds it to its "UI not built" page too) into Vite's page:
 *
 *  - cached per backend start: every page load asks `GET /api/project` for the server's `pid`, and the page
 *    is fetched again only when the pid changed (a restarted server has a new token);
 *  - only a well-formed token (base64url, 16–512 characters, exactly one tag) is copied — never markup;
 *  - a backend that is down or fails leaves the page alone (the UI then explains the 403) and logs one
 *    warning per failure streak;
 *  - `apply: 'serve'`: a production build never carries a token (the server injects it at request time).
 */
//
// Plain ESM (types in viteTerminalToken.d.mts) so that vite.config.ts imports it with its extension and
// nothing TypeScript-only: Vite's native config loader handles it too.

/** = TERMINAL_TOKEN_META of src/shared/api.ts (viteTerminalToken.test.ts checks they agree). */
export const TERMINAL_TOKEN_META = 'vibegraph-terminal-token';

const TOKEN_RE = /^[A-Za-z0-9_-]{16,512}$/;

/** @type {Record<string, string>} */
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" };

/** @param {string} s */
function decodeEntities(s) {
  return s.replace(/&(amp|lt|gt|quot|#39|apos);/g, (_, e) => ENTITIES[e]);
}

/**
 * The `content` of every `<meta name="vibegraph-terminal-token">` in a page.
 * @param {string} html
 * @returns {string[]}
 */
export function tokenTags(html) {
  /** @type {string[]} */
  const out = [];
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    /** @type {Record<string, string>} */
    const attrs = {};
    for (const m of tag.matchAll(/([^\s=<>/"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/g)) {
      attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
    }
    if (attrs.name === TERMINAL_TOKEN_META) out.push(attrs.content ?? '');
  }
  return out;
}

/**
 * The token of a backend page: exactly one well-formed tag, else null.
 * @param {string} html
 * @returns {string | null}
 */
export function tokenFromPage(html) {
  const tags = tokenTags(html);
  return tags.length === 1 && TOKEN_RE.test(tags[0]) ? tags[0] : null;
}

/**
 * @param {{ backend: string, timeoutMs?: number }} opts
 * @returns {import('vite').Plugin}
 */
export function terminalTokenPlugin(opts) {
  const backend = opts.backend.replace(/\/+$/, '');
  const timeoutMs = opts.timeoutMs ?? 3000;
  /** @type {{ warn(msg: string): void }} */
  let logger = { warn: (m) => console.warn(m) };
  /** @type {{ pid: number, token: Promise<string | null> } | null} */
  let cache = null;
  let failing = false;

  /** @param {string} path */
  const get = async (path) => {
    const res = await fetch(`${backend}${path}`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res;
  };

  /** @returns {Promise<string | null>} */
  const currentToken = async () => {
    const project = await (await get('/api/project')).json();
    const pid = project && typeof project.pid === 'number' ? project.pid : Number.NaN;
    if (!cache || cache.pid !== pid) {
      const token = get('/').then(async (res) => tokenFromPage(await res.text()));
      const entry = { pid, token };
      cache = entry;
      token.catch(() => {
        if (cache === entry) cache = null; // try again on the next page load
      });
    }
    return cache.token;
  };

  return {
    name: 'vibegraph-terminal-token',
    apply: 'serve',
    configResolved(config) {
      logger = config.logger;
    },
    transformIndexHtml: {
      order: 'pre',
      async handler(html) {
        if (tokenTags(html).length > 0) return html;
        let token;
        try {
          token = await currentToken();
          failing = false;
        } catch (e) {
          if (!failing) {
            logger.warn(`vibegraph: could not read the terminal token from ${backend} (${e instanceof Error ? e.message : String(e)}) — terminals answer 403 until the page is reloaded with the server running`);
          }
          failing = true;
          return html;
        }
        if (!token) return html;
        return { html, tags: [{ tag: 'meta', attrs: { name: TERMINAL_TOKEN_META, content: token }, injectTo: 'head-prepend' }] };
      },
    },
  };
}
