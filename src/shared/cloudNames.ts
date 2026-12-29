/**
 * Cloud mode names and paths (M7, spec §13.2, §13.7, §13.8, §13.13) — pure rules shared by the gateway, the
 * supervisor, the dashboard and the UI. No Node or DOM dependencies.
 *
 * *(agent compiles, spec §13.5)* `diskRefusal`: the 507 of a full volume or of the host low on disk, worded once for
 * the gateway (`gateway/usage.ts` `usageGate`) and the hosted project server's gate of the agent's compile requests
 * (`workspace/projectServer.ts` `agentCompileGate`).
 */
import { WINDOWS_RESERVED_NAMES } from './names';

/** First path segment of every gateway-owned URL (`/_/…`); a GitHub login is never `_`. */
export const CLOUD_RESERVED_SEGMENT = '_';

/** A project slug: lower-case letters, digits and inner hyphens, 1…40 characters (spec §13.2). */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** A lower-case GitHub login, optionally with the `_<shortcode>` suffix of managed accounts. */
export const LOGIN_RE = /^[a-z0-9][a-z0-9-]{0,38}(?:_[a-z0-9]{1,30})?$/;

/** A preview id: 16 characters of lower-case RFC 4648 base32 (80 bits; spec §13.7). */
export const PREVIEW_ID_RE = /^[a-z2-7]{16}$/;

/** Longest branch name halugraph pushes (spec §13.8). */
export const MAX_BRANCH_LENGTH = 200;

export function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug) && !WINDOWS_RESERVED_NAMES.includes(slug);
}

/** Why a slug is not acceptable, or null — for form messages. */
export function slugProblem(slug: string): string | null {
  if (slug === '') return 'a project name is required';
  if (slug.length > 40) return 'at most 40 characters';
  if (!SLUG_RE.test(slug)) return 'use lower-case letters, digits and hyphens (not at the start or end)';
  if (WINDOWS_RESERVED_NAMES.includes(slug)) return `"${slug}" is a reserved device name on Windows`;
  return null;
}

/** A login as it appears in URLs (lower case), or null when it cannot be a GitHub login. */
export function normalizeLogin(login: string): string | null {
  const lower = login.toLowerCase();
  return LOGIN_RE.test(lower) ? lower : null;
}

export function isValidLogin(login: string): boolean {
  return normalizeLogin(login) !== null;
}

export function isValidPreviewId(id: string): boolean {
  return PREVIEW_ID_RE.test(id);
}

/**
 * The preview id of a request's Host header for `previewDomain`, or null. Case-insensitive; a port and a trailing
 * dot are ignored. Only one label in front of the preview domain is accepted.
 */
export function previewHostId(host: string, previewDomain: string): string | null {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[')) return null;
  const colon = h.lastIndexOf(':');
  if (colon >= 0) {
    if (!/^\d{1,5}$/.test(h.slice(colon + 1))) return null;
    h = h.slice(0, colon);
  }
  if (h.endsWith('.')) h = h.slice(0, -1);
  const domain = previewDomain.trim().toLowerCase().replace(/\.$/, '');
  if (domain === '' || !h.endsWith(`.${domain}`)) return null;
  const label = h.slice(0, h.length - domain.length - 1);
  return isValidPreviewId(label) ? label : null;
}

/**
 * Logins that never get a host on the publish domain (spec §13.13 Logins): infrastructure and brand-like names, `www`
 * (it redirects) and `doctor` (the doctor's probe host). Sorted, unique. Besides these, any login that contains
 * `halugraph`, or has `hlg` as one of its hyphen-separated parts, is reserved too (`publishLoginProblem`).
 */
export const RESERVED_PUBLISH_LOGINS: readonly string[] = Object.freeze([
  'account', 'accounts', 'admin', 'administrator', 'api', 'app', 'assets', 'auth', 'autoconfig', 'autodiscover', 'billing', 'blog',
  'cdn', 'dashboard', 'dev', 'dns', 'docs', 'doctor', 'email', 'ftp', 'github', 'help', 'id', 'imap', 'isatap', 'localhost', 'login',
  'mail', 'mta-sts', 'mx', 'ns', 'ns1', 'ns2', 'ns3', 'ns4', 'oauth', 'origin', 'pop', 'pop3', 'portal', 'preview', 'publish', 'root',
  'secure', 'security', 'sftp', 'sign-in', 'signin', 'smtp', 'ssh', 'sso', 'static', 'status', 'support', 'test', 'verify', 'webmail',
  'wpad', 'www',
]);

const RESERVED_PUBLISH_SET: ReadonlySet<string> = new Set(RESERVED_PUBLISH_LOGINS);

/** A domain as configured, in the form hosts are compared with: lower case, no surrounding space, no trailing dot. */
function bareDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.$/, '');
}

/**
 * Why `login` cannot publish on `publishDomain` — the whole UI sentence of spec §13.13 ("You can't publish: your login
 * “<login>” can't be a web address on <publish_domain> — <why>.") — or null when its lower-case form is a DNS label
 * that is not reserved. The checks, in order: “_” (managed accounts `name_short`, a parked `_unbound-<id>`), any other
 * character a host name cannot hold, a leading or trailing hyphen, hyphens in the third and fourth places (`xn--…`),
 * more than 63 characters, a reserved name (`RESERVED_PUBLISH_LOGINS`, `halugraph` anywhere, `hlg` as a hyphen part).
 * The same function serves the UI, the API, `HostedInfo.publishUrl` and serving. The login in the sentence is cut to 64
 * characters, and anything but `[a-z0-9_-]` in it is shown as `?` (it never carries a control or bidi character).
 */
export function publishLoginProblem(login: string, publishDomain: string): string | null {
  const l = String(login).toLowerCase();
  const domain = bareDomain(String(publishDomain));
  const shown = [...l.slice(0, 64)].map((c) => (/^[a-z0-9_-]$/.test(c) ? c : '?')).join('');
  const why = (reason: string) => `You can't publish: your login “${shown}” can't be a web address on ${domain} — ${reason}.`;
  if (l === '') return why('it is empty');
  if (l.includes('_')) return why('it contains “_”, which a web address cannot hold');
  if (!/^[a-z0-9-]+$/.test(l)) return why('it contains characters a web address cannot hold');
  if (l.startsWith('-')) return why('it starts with a hyphen');
  if (l.endsWith('-')) return why('it ends with a hyphen');
  if (l.slice(2, 4) === '--') return why('it has hyphens in the third and fourth places, which web addresses reserve');
  if (l.length > 63) return why('it is longer than 63 characters');
  if (RESERVED_PUBLISH_SET.has(l) || l.includes('halugraph') || l.split('-').includes('hlg')) return why(`“${shown}” is reserved on ${domain}`);
  return null;
}

/** What a request's Host header is on the publish domain (spec §13.13 Host names). */
export type PublishHost = { kind: 'apex' } | { kind: 'www' } | { kind: 'user'; label: string; trailingDot: boolean };

/**
 * The publish-domain meaning of a Host header, or null when it is not on `publishDomain` (another host, two labels
 * deep, an IP literal, a malformed port). Modelled on `previewHostId`: letter case and a port are ignored. A trailing
 * dot is reported for user hosts (`trailingDot`: another origin to a browser, so serving answers 301 to the canonical
 * host). `label` is one host-name label of `[a-z0-9_-]`, 1…63 characters; whether that login may publish is
 * `publishLoginProblem`'s question, not this one's.
 */
export function publishHostOf(host: string, publishDomain: string): PublishHost | null {
  let h = String(host).trim().toLowerCase();
  if (h.startsWith('[')) return null;
  const colon = h.lastIndexOf(':');
  if (colon >= 0) {
    if (!/^\d{1,5}$/.test(h.slice(colon + 1))) return null;
    h = h.slice(0, colon);
  }
  const trailingDot = h.endsWith('.');
  if (trailingDot) h = h.slice(0, -1);
  const domain = bareDomain(String(publishDomain));
  if (domain === '' || h === '') return null;
  if (h === domain) return { kind: 'apex' };
  if (h === `www.${domain}`) return { kind: 'www' };
  if (!h.endsWith(`.${domain}`)) return null;
  const label = h.slice(0, h.length - domain.length - 1);
  if (!/^[a-z0-9_-]{1,63}$/.test(label)) return null;
  return { kind: 'user', label, trailingDot };
}

/**
 * The origin of `login`'s published sites, `<scheme>//<login>.<publishDomain>[:port]` (spec §13.13): the scheme of
 * `publicUrl`, and the preview origins' port rule (`preview_port`; null or 0 = none).
 */
export function siteOriginOf(publicUrl: string, publishDomain: string, port: number | null, login: string): string {
  const scheme = /^https:/i.test(publicUrl.trim()) ? 'https:' : 'http:';
  return `${scheme}//${login.toLowerCase()}.${bareDomain(publishDomain)}${port ? `:${port}` : ''}`;
}

/**
 * Whether `name` is a branch halugraph will push or pull: `git check-ref-format --branch` rules, plus at most
 * 200 characters and no `+`, `:` or leading `-` (a refspec or an option must never be built from it).
 */
export function isValidBranchName(name: string): boolean {
  if (name === '' || name.length > MAX_BRANCH_LENGTH) return false;
  if (name === '@' || name === 'HEAD') return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false;
  for (const ch of name) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 || c === 0x7f) return false;
    if (' ~^:?*[\\+'.includes(ch)) return false;
  }
  for (const part of name.split('/')) {
    if (part.startsWith('.') || part.endsWith('.lock')) return false;
  }
  return true;
}

/** The branch of "Push as a new branch": `halugraph/<yyyymmdd-hhmm>` in UTC. */
export function newBranchName(at: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `halugraph/${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}-${p(at.getUTCHours())}${p(at.getUTCMinutes())}`;
}

/** What a request path means to the gateway (spec §13.2). */
export type CloudPath =
  | { kind: 'root' }
  /** `/_` or `/_/…`; `rest` is the raw remainder after `/_` ("" or starting with "/"). */
  | { kind: 'gateway'; rest: string }
  | { kind: 'dashboard'; login: string }
  /** `rest` is the raw remainder after `/<login>/<slug>`, starting with "/". */
  | { kind: 'project'; login: string; slug: string; rest: string }
  /** 301 to `location` (lower-case login, trailing slash); the caller appends the query. */
  | { kind: 'redirect'; location: string }
  | { kind: 'not-found' }
  | { kind: 'bad-request'; reason: string };

const BAD_SEGMENT_RE = /%2f|%5c|%00|\\/i;

function isDotSegment(raw: string): boolean {
  const s = raw.replace(/%2e/gi, '.');
  return s === '.' || s === '..';
}

/**
 * Parse the raw (still percent-encoded) path of a request, without its query. The first two segments are
 * checked strictly: an encoded slash or backslash, a backslash, an encoded NUL, a dot segment (also `%2e`) or an
 * empty segment (`//`) → bad request. Deeper segments are passed on raw; the project server checks them.
 */
export function parseCloudPath(rawPath: string): CloudPath {
  if (!rawPath.startsWith('/')) return { kind: 'bad-request', reason: 'the path must start with /' };
  if (rawPath === '/') return { kind: 'root' };
  const segs = rawPath.slice(1).split('/');
  const head = segs.slice(0, 2);
  for (let i = 0; i < head.length; i++) {
    const seg = head[i];
    const last = i === segs.length - 1;
    if (seg === '' && !last) return { kind: 'bad-request', reason: 'empty path segment' };
    if (BAD_SEGMENT_RE.test(seg)) return { kind: 'bad-request', reason: 'encoded slash, backslash or NUL in the path' };
    if (isDotSegment(seg)) return { kind: 'bad-request', reason: 'dot segment in the path' };
  }
  const first = segs[0];
  if (first === CLOUD_RESERVED_SEGMENT) return { kind: 'gateway', rest: rawPath.slice(2) };
  if (first.includes('%')) return { kind: 'not-found' };
  const login = normalizeLogin(first);
  if (login === null) return { kind: 'not-found' };
  if (segs.length === 1) return { kind: 'redirect', location: `/${login}/` };
  if (login !== first) return { kind: 'redirect', location: `/${login}/${segs.slice(1).join('/')}` };
  const slug = segs[1];
  if (slug === '' && segs.length === 2) return { kind: 'dashboard', login };
  if (!isValidSlug(slug)) {
    const lower = slug.toLowerCase();
    if (lower !== slug && isValidSlug(lower)) return { kind: 'redirect', location: `/${login}/${[lower, ...segs.slice(2)].join('/')}` };
    return { kind: 'not-found' };
  }
  if (segs.length === 2) return { kind: 'redirect', location: `/${login}/${slug}/` };
  return { kind: 'project', login, slug, rest: '/' + segs.slice(2).join('/') };
}

/** Why cloud mode cannot run on `platform` (Node's `process.platform`), or null (spec §13). */
export function cloudPlatformProblem(platform: string): string | null {
  if (platform === 'linux' || platform === 'darwin') return null;
  return 'halugraph-cloud: cloud mode runs on Linux only (spec §13)';
}

/** Usage level for a ratio 0…1 (spec §13.5). */
export function usageLevel(ratio: number): 'ok' | 'warn' | 'critical' | 'full' {
  if (!(ratio < 0.98)) return 'full';
  if (ratio >= 0.95) return 'critical';
  if (ratio >= 0.8) return 'warn';
  return 'ok';
}

/** Bytes as GiB with at most one decimal ("49.2", "50") — the numbers of the full text (spec §13.5). */
export function formatGb(bytes: number): string {
  const gb = Math.round((bytes / 1024 ** 3) * 10) / 10;
  return String(gb);
}

/** The hint of a full workspace (spec §13.5). */
export const WORKSPACE_FULL_HINT = 'Delete old compiles (Compiles panel) or projects (dashboard), or empty the trash.';
/** The error and hint while the host is low on disk (sparse images, spec §13.5). */
export const HOST_LOW_ERROR = 'halugraph.com is low on disk space';
export const HOST_LOW_HINT = 'The administrator has been told. Saving still works; uploads, compiles and new projects wait until there is room.';

/**
 * *(agent compiles, spec §13.5)* The 507 for uploads, compiles, new projects and pulls from a disk state, or null when
 * allowed: the host low on disk first (for everyone), then a `full` volume (`your workspace is full (N of M GB)`).
 * *(brands)* `say` puts the site's name in (`sayAs`). Byte-equal on both sides: the gateway's `usageGate` and the hosted project server's agent-compile gate use it.
 */
export function diskRefusal(s: { level: ReturnType<typeof usageLevel>; usedBytes: number; quotaBytes: number; hostLow: boolean }, say: (text: string) => string = (t) => t): { status: 507; error: string; hint: string } | null {
  if (s.hostLow) return { status: 507, error: say(HOST_LOW_ERROR), hint: HOST_LOW_HINT };
  if (s.level === 'full') return { status: 507, error: `your workspace is full (${formatGb(s.usedBytes)} of ${formatGb(s.quotaBytes)} GB)`, hint: WORKSPACE_FULL_HINT };
  return null;
}
