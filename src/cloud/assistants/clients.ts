/**
 * Which assistants may connect (spec §13.19 Which assistants): a fixed table, plus the rows an operator adds with `assistants.extra` in
 * cloud.yaml. The return address is the only thing that proves who gets access, so it is ours to list and never the caller's to choose:
 * it is compared as a string, character by character, never as a parsed address.
 *
 * `local` (a program on the user's own computer, any port) is for the development site and the tests; `assistantsProblem` refuses it
 * without `insecure_dev`.
 */
import { ASSISTANT_CLIENT_IDS, type AssistantClientId, type AssistantsConfig } from '../contracts';

export interface ClientRow {
  /** The client id we give out: fixed, never expiring, the same for every installation. */
  id: string;
  /** What the user reads. */
  name: string;
  accepts(redirect: string): boolean;
  /** The `Origin` its web pages may send; null: none. */
  origin: string | null;
  local: boolean;
}

/** The documented return addresses. */
export const CLIENT_REDIRECTS: Readonly<Record<Exclude<AssistantClientId, 'local'>, { name: string; redirect: string }>> = {
  // https://claude.com/docs/connectors/building/authentication
  claude: { name: 'Claude', redirect: 'https://claude.ai/api/mcp/auth_callback' },
  // https://developers.openai.com/plugins/build/auth
  chatgpt: { name: 'ChatGPT', redirect: 'https://chatgpt.com/connector_platform_oauth_redirect' },
  perplexity: { name: 'Perplexity', redirect: 'https://www.perplexity.ai/rest/connections/oauth_callback' },
};
const LOCAL_NAME = 'A program on this computer';
const LOCAL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4})\/callback$/;

export const EXTRA_MAX = 10;
const EXTRA_NAME_RE = /^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]{0,38}[\p{L}\p{N}])?$/u;
const REDIRECT_MAX_CHARS = 500;

/** `extra-<name>` in lower-case ASCII; '' when nothing of the name is left. */
export function extraId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? '' : `extra-${slug}`;
}

/** Why an operator's return address cannot be used, or null. */
export function extraRedirectProblem(redirect: unknown, publicUrl: string): string | null {
  if (typeof redirect !== 'string' || redirect.length > REDIRECT_MAX_CHARS) return `must be an https address of at most ${REDIRECT_MAX_CHARS} characters`;
  let u: URL;
  try {
    u = new URL(redirect);
  } catch {
    return 'must be an https address';
  }
  if (u.protocol !== 'https:') return 'must start with https://';
  if (u.username || u.password || u.search || u.hash || /[?#]/.test(redirect)) return 'must not have a user name, a query or a fragment';
  if (u.href !== redirect) return `must be written exactly as ${u.href}`;
  if (u.host === new URL(publicUrl).host) return 'must not be an address of this site';
  return null;
}

/** Why `a` is no usable `assistants:` configuration, or null. The messages name cloud.yaml's keys. */
export function assistantsProblem(a: unknown, site: { publicUrl: string; insecureDev: boolean }): string | null {
  if (!a || typeof a !== 'object') return '"assistants" must be a mapping with clients and extra';
  const { clients, extra } = a as Partial<AssistantsConfig>;
  if (!Array.isArray(clients) || !Array.isArray(extra)) return '"assistants" must have the lists clients and extra';
  if (clients.length + extra.length === 0) return '"assistants" names no assistant; remove the key to turn assistants off';
  const names = new Set<string>();
  const ids = new Set<string>();
  const redirects = new Set<string>();
  for (const [i, c] of clients.entries()) {
    if (!(ASSISTANT_CLIENT_IDS as readonly unknown[]).includes(c)) return `"assistants.clients[${i}]" ${JSON.stringify(c)} is not known here (${ASSISTANT_CLIENT_IDS.filter((x) => x !== 'local').join(', ')})`;
    if (ids.has(c)) return `"assistants.clients" lists ${c} twice`;
    if (c === 'local' && !site.insecureDev) return '"assistants.clients": local is for development only (insecure_dev)';
    ids.add(c);
  }
  // an operator's row never takes a name or an address of our table, whether that row is on or not
  for (const r of Object.values(CLIENT_REDIRECTS)) {
    names.add(r.name.toLowerCase());
    redirects.add(r.redirect);
  }
  if (extra.length > EXTRA_MAX) return `"assistants.extra" must have at most ${EXTRA_MAX} entries`;
  for (const [i, e] of extra.entries()) {
    const at = `"assistants.extra[${i}]`;
    if (!e || typeof e !== 'object' || typeof e.name !== 'string' || !EXTRA_NAME_RE.test(e.name)) return `${at}.name" must be 1 to 40 letters, digits, spaces, dots, hyphens or underscores`;
    const id = extraId(e.name);
    if (id === '') return `${at}.name" needs a letter from a to z or a digit`;
    if (names.has(e.name.toLowerCase()) || ids.has(id)) return `${at}.name" ${e.name} is taken`;
    const problem = extraRedirectProblem(e.redirect, site.publicUrl);
    if (problem) return `${at}.redirect" ${problem}`;
    if (redirects.has(e.redirect)) return `${at}.redirect" is listed already`;
    names.add(e.name.toLowerCase());
    ids.add(id);
    redirects.add(e.redirect);
  }
  return null;
}

function fixedRow(id: string, name: string, redirect: string): ClientRow {
  return { id, name, accepts: (r) => r === redirect, origin: new URL(redirect).origin, local: false };
}

function localAccepts(redirect: string): boolean {
  const m = LOCAL_RE.exec(redirect);
  return m !== null && Number(m[1]) <= 65535;
}

export interface ClientTable {
  rows: readonly ClientRow[];
  byId(id: string): ClientRow | null;
  /** The row that accepts `redirect`, or null. */
  byRedirect(redirect: string): ClientRow | null;
  /** Whether a request may carry this `Origin`: none, or that of a row. `null` (a sandboxed page) is an origin and is refused. */
  originAllowed(origin: string | undefined): boolean;
}

export function clientTable(config: AssistantsConfig): ClientTable {
  const rows: ClientRow[] = config.clients.map((id) =>
    id === 'local' ? { id, name: LOCAL_NAME, accepts: localAccepts, origin: null, local: true } : fixedRow(id, CLIENT_REDIRECTS[id].name, CLIENT_REDIRECTS[id].redirect),
  );
  for (const e of config.extra) rows.push(fixedRow(extraId(e.name), e.name, e.redirect));
  const origins = new Set(rows.map((r) => r.origin).filter((o) => o !== null));
  return {
    rows,
    byId: (id) => rows.find((r) => r.id === id) ?? null,
    byRedirect: (redirect) => rows.find((r) => r.accepts(redirect)) ?? null,
    originAllowed: (origin) => origin === undefined || origins.has(origin),
  };
}
