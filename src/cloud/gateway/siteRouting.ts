/**
 * Published sites: the pure rules of a request on a user's host (spec §13.13 Routing on a user's host, Serving,
 * Headers). No I/O; `siteHost.ts` applies them.
 *
 * * `parseSiteTarget` (Serving, step 4): the raw target starts with `/`, holds only bytes 0x21–0x7E (else 400, as
 *   `proxyPathProblem`), at most `MAX_SITE_TARGET_CHARS` characters and `MAX_SITE_TARGET_SEGMENTS` segments. The query
 *   is kept apart (never used for the lookup). Each segment is percent-decoded with a fatal UTF-8 decoder (a malformed
 *   escape or invalid UTF-8 → 400) and taken in NFC; a segment that holds `/`, `\`, NUL or another control character
 *   after decoding, that is `.` or `..` or starts with `.` (also `%2e…`: no dot segment is ever served, `/.well-known/`
 *   included), or an empty segment other than the last → 400.
 * * `routeSitePath`: a first segment equal to one of the user's **served** slugs (exact; slugs are lower case) goes
 *   to that project (`/<slug>` without the slash → 301 to `/<slug>/`, the query kept); any other path to the default
 *   project, looked up as a whole; without a default `/` is the index and every other path a 404. The slug test comes
 *   first, so the default never hides a published project (shadowing, `shadowedNames`).
 * * `servedSites`: which of a user's sites are served — those whose project still exists (an orphan is not), each
 *   under its project's *current* slug; the default only when its site is served.
 * * `lookupSiteFile` (step 6): a path ending in `/` (or empty) → its `index.html`; a file → the file; a folder holding
 *   `index.html`, without the slash → `folder-redirect` (301 to the request path + `/`); anything else → a miss.
 * * `parseRange`, `ifRangeAllows`, `siteConditional`: one byte range (`bytes=a-b`, `a-`, `-n`; several or malformed →
 *   the whole file; unsatisfiable → 416); `If-Range` keeps the range only for the strong ETag itself; `If-Match` that
 *   does not strongly match (and is not `*`) → 412, checked first; `If-None-Match` (a list or `*`, weak comparison) →
 *   304. `If-Modified-Since` is ignored: there is no `Last-Modified`.
 * * `siteStateOf`: whether a site is served, or the first reason it is not (the admin page, `sites list`): its project
 *   is gone (an orphan), the ACL denies the owner (`access`), the login cannot be a host (`login`), a block, or
 *   `publishing.access` with the entry's `publish` key (`not-allowed`); `off` while publishing is off, `unknown` when
 *   the ACL could not be read.
 * * *(featured, spec §13.16)* `featuredPinState`: whether a pin is shown, or the first of the rules 1–5 of "Which pins
 *   are shown" that fails (rule 6, `over-limit`, counts the shown pins: the view's). The view, the pin routes and
 *   `sites pin` / `sites featured` share it; a pin or an approval needs `shown` or `changed` (rules 1–4 pass).
 * * `siteContentType`: `mime-types`' `contentType(extname)` — the lookup the preview's `express.static` (`send`) makes,
 *   so a build gets the same types published as in the preview (text types with `; charset=utf-8`); unknown →
 *   `application/octet-stream`.
 */
import path from 'node:path';
import { contentType } from 'mime-types';
import { publishLoginProblem } from '../../shared/cloudNames';
import type { FeaturedState } from '../../shared/cloudApi';
import type { AclDecision, FeaturedPin, ProjectRecord, PublishConfig, SiteRecord, UserSites } from '../contracts';
import { mayPublish } from '../publishAccess';

/** The longest request target a site host answers (path and query, in characters). */
export const MAX_SITE_TARGET_CHARS = 4096;
/** The most segments of a site request path (a trailing slash is not one). */
export const MAX_SITE_TARGET_SEGMENTS = 64;
/** A site's index file (the `index.html` of a folder). */
export const SITE_INDEX_NAME = 'index.html';
/** The routed project's own 404 page (its root only). */
export const SITE_404_NAME = '404.html';

export type SiteTarget =
  | {
      ok: true;
      /** Decoded (NFC) segments, without the trailing empty one. */
      segments: string[];
      /** The path ends in `/` (also for `/` itself). */
      trailingSlash: boolean;
      /** The raw path as received (ASCII; for a redirect's `Location`). */
      path: string;
      /** The raw query with its `?`, or "". */
      query: string;
    }
  | { ok: false; problem: string };

const UTF8 = new TextDecoder('utf-8', { fatal: true });
const HEX = /^[0-9A-Fa-f]{2}$/;
const BAD_DECODED = /[/\\\p{Cc}]/u;

/** One percent-encoded segment → its text, or null (a malformed escape, invalid UTF-8). */
function decodeSegment(raw: string): string | null {
  if (!raw.includes('%')) return raw;
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c !== 0x25) {
      bytes.push(c);
      continue;
    }
    const hex = raw.slice(i + 1, i + 3);
    if (!HEX.test(hex)) return null;
    bytes.push(parseInt(hex, 16));
    i += 2;
  }
  try {
    return UTF8.decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/** Check and decode a site request's target (see the module header). */
export function parseSiteTarget(raw: string): SiteTarget {
  const bad = (problem: string): SiteTarget => ({ ok: false, problem });
  if (typeof raw !== 'string' || !raw.startsWith('/')) return bad('the path must start with /');
  if (/[^\x21-\x7e]/.test(raw)) return bad('control, space or non-ASCII character in the request');
  if (raw.length > MAX_SITE_TARGET_CHARS) return bad('the request is too long');
  const q = raw.indexOf('?');
  const rawPath = q < 0 ? raw : raw.slice(0, q);
  const query = q < 0 ? '' : raw.slice(q);
  const parts = rawPath.slice(1).split('/');
  const trailingSlash = parts[parts.length - 1] === '';
  if (trailingSlash) parts.pop();
  if (parts.length > MAX_SITE_TARGET_SEGMENTS) return bad('too many path segments');
  const segments: string[] = [];
  for (const part of parts) {
    if (part === '') return bad('empty path segment');
    const decoded = decodeSegment(part);
    if (decoded === null) return bad('a malformed escape or invalid UTF-8 in the path');
    if (BAD_DECODED.test(decoded)) return bad('a slash, backslash or control character in a path segment');
    if (decoded.startsWith('.')) return bad('dot segment in the path');
    segments.push(decoded.normalize('NFC'));
  }
  return { ok: true, segments, trailingSlash, path: rawPath, query };
}

export type SiteRoute =
  | { kind: 'project'; slug: string; rest: string[]; trailingSlash: boolean }
  | { kind: 'default'; rest: string[]; trailingSlash: boolean }
  | { kind: 'redirect'; location: string }
  | { kind: 'index' }
  | { kind: 'not-found' };

/** Route a checked target on a user's host (see the module header). `slugs`: the user's served slugs. */
export function routeSitePath(t: { segments: readonly string[]; trailingSlash: boolean; query?: string }, user: { slugs: ReadonlySet<string>; defaultSlug: string | null }): SiteRoute {
  const first = t.segments[0];
  if (first !== undefined && user.slugs.has(first)) {
    if (t.segments.length === 1 && !t.trailingSlash) return { kind: 'redirect', location: `/${first}/${t.query ?? ''}` };
    return { kind: 'project', slug: first, rest: t.segments.slice(1), trailingSlash: t.trailingSlash };
  }
  if (user.defaultSlug !== null) return { kind: 'default', rest: [...t.segments], trailingSlash: t.trailingSlash };
  return t.segments.length === 0 ? { kind: 'index' } : { kind: 'not-found' };
}

/** A served site: the record and its project's current slug. */
export interface ServedSite extends SiteRecord {
  /** The project's current slug (the site's path). */
  currentSlug: string;
}

/**
 * Which of a user's sites are served (their project still exists; orphans are not), keyed by the project's current
 * slug; the default only when it is one of them. Whether the user may publish at all is checked apart (`mayPublish`).
 */
export function servedSites(
  profile: { projects: Readonly<Record<string, ProjectRecord>> },
  sites: Pick<UserSites, 'sites' | 'defaultProjectId'>,
): { bySlug: Map<string, ServedSite>; defaultSite: ServedSite | null; defaultSlug: string | null; orphans: SiteRecord[] } {
  const bySlug = new Map<string, ServedSite>();
  const orphans: SiteRecord[] = [];
  let defaultSite: ServedSite | null = null;
  for (const s of sites.sites) {
    const project = Object.prototype.hasOwnProperty.call(profile.projects, s.projectId) ? profile.projects[s.projectId] : undefined;
    if (!project || project.id !== s.projectId) {
      orphans.push(s);
      continue;
    }
    const served: ServedSite = { ...s, currentSlug: project.slug };
    bySlug.set(project.slug, served);
    if (s.projectId === sites.defaultProjectId) defaultSite = served;
  }
  return { bySlug, defaultSite, defaultSlug: defaultSite?.currentSlug ?? null, orphans };
}

/** The default's top-level names hidden at `/` by a published slug (its own included), sorted. */
export function shadowedNames(defaultTopNames: readonly string[], slugs: Iterable<string>): string[] {
  const set = new Set(slugs);
  return [...new Set(defaultTopNames.filter((n) => set.has(n)))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** `path`: the snapshot path found (NFC; its extension gives the Content-Type). */
export type SiteLookup = { kind: 'file'; index: number; path: string } | { kind: 'folder-redirect' } | { kind: 'miss' };

/** Look a routed path up in a snapshot (see the module header). */
export function lookupSiteFile(m: { lookup(path: string): number; isFolder(path: string): boolean }, rest: readonly string[], trailingSlash: boolean): SiteLookup {
  const p = rest.join('/');
  if (rest.length === 0 || trailingSlash) {
    const found = p === '' ? SITE_INDEX_NAME : `${p}/${SITE_INDEX_NAME}`;
    const i = m.lookup(found);
    return i >= 0 ? { kind: 'file', index: i, path: found } : { kind: 'miss' };
  }
  const i = m.lookup(p);
  if (i >= 0) return { kind: 'file', index: i, path: p };
  if (m.isFolder(p) && m.lookup(`${p}/${SITE_INDEX_NAME}`) >= 0) return { kind: 'folder-redirect' };
  return { kind: 'miss' };
}

export type SiteRange = { kind: 'none' } | { kind: 'range'; start: number; end: number } | { kind: 'unsatisfiable' };

const RANGE_RE = /^bytes=(\d*)-(\d*)$/i;

/** One byte range of a `size`-byte file (see the module header). */
export function parseRange(header: string | undefined, size: number): SiteRange {
  if (typeof header !== 'string') return { kind: 'none' };
  const m = RANGE_RE.exec(header.trim());
  if (!m) return { kind: 'none' };
  const [a, b] = [m[1], m[2]];
  if (a === '' && b === '') return { kind: 'none' };
  if ((a !== '' && a.length > 15) || (b !== '' && b.length > 15)) return { kind: 'none' };
  if (a === '') {
    const n = Number(b);
    if (n === 0 || size === 0) return { kind: 'unsatisfiable' };
    return { kind: 'range', start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  if (b !== '' && Number(b) < start) return { kind: 'none' };
  if (start >= size) return { kind: 'unsatisfiable' };
  return { kind: 'range', start, end: b === '' ? size - 1 : Math.min(Number(b), size - 1) };
}

/** `If-Range`: absent, or exactly the strong ETag → the range applies; anything else (a date, a weak tag) → 200. */
export function ifRangeAllows(header: string | undefined, etag: string): boolean {
  return header === undefined || header.trim() === etag;
}

function tagsOf(header: string): string[] {
  return header
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '');
}

/** The conditional headers against a file's strong ETag (see the module header). */
export function siteConditional(h: { ifMatch?: string; ifNoneMatch?: string }, etag: string): 'ok' | 'not-modified' | 'precondition-failed' {
  if (h.ifMatch !== undefined) {
    const tags = tagsOf(h.ifMatch);
    if (!(tags.includes('*') || tags.includes(etag))) return 'precondition-failed';
  }
  if (h.ifNoneMatch !== undefined) {
    const weak = (t: string) => (t.startsWith('W/') ? t.slice(2) : t);
    const tags = tagsOf(h.ifNoneMatch);
    if (tags.includes('*') || tags.some((t) => weak(t) === etag)) return 'not-modified';
  }
  return 'ok';
}

/** The Content-Type of a snapshot file, as the preview's `express.static` sends it (see the module header). */
export function siteContentType(filePath: string): string {
  return contentType(path.posix.extname(filePath)) || 'application/octet-stream';
}

export type SiteState = 'served' | 'project-gone' | 'access' | 'login' | 'blocked' | 'not-allowed' | 'off' | 'unknown';

/** Whether a site is served, or the first reason it is not (see the module header). */
export function siteStateOf(o: {
  publish: PublishConfig | null | undefined;
  /** The owner's ACL decision; null when the ACL could not be read. */
  decision: AclDecision | null;
  profile: { login: string; projects: Readonly<Record<string, ProjectRecord>> } | null;
  blocked: boolean;
  projectId: string;
}): SiteState {
  const project = o.profile && Object.prototype.hasOwnProperty.call(o.profile.projects, o.projectId) ? o.profile.projects[o.projectId] : undefined;
  if (!o.profile || !project || project.id !== o.projectId) return 'project-gone';
  if (!o.publish) return 'off';
  if (o.decision === null) return 'unknown';
  if (!o.decision.allowed) return 'access';
  if (publishLoginProblem(o.profile.login, o.publish.domain) !== null) return 'login';
  if (o.blocked) return 'blocked';
  return mayPublish({ publish: o.publish }, o.decision, false) ? 'served' : 'not-allowed';
}

/**
 * *(featured)* A pin's state by spec §13.16's rules 1–5: `unknown` when the owner's profile could not be read
 * (`profile` undefined); `siteStateOf`'s reason (its `off` read as `unknown`); `not-published` without a live site of
 * the project; `opted-out`; `changed` when the live build is not the approved one; else `shown`.
 */
export function featuredPinState(o: {
  /** null / undefined: publishing is off (`siteStateOf`'s `off`) → `unknown`. */
  publish: PublishConfig | null | undefined;
  /** The owner's ACL decision; null when the ACL could not be read. */
  decision: AclDecision | null;
  /** The owner's profile; null: none (`project-gone`); undefined: it could not be read (`unknown`). */
  profile: { login: string; projects: Readonly<Record<string, ProjectRecord>>; noFeature?: boolean } | null | undefined;
  blocked: boolean;
  pin: Pick<FeaturedPin, 'projectId' | 'version'>;
  /** The live site of the pin's project, or null. */
  site: Pick<SiteRecord, 'version'> | null;
}): 'shown' | Exclude<FeaturedState, 'over-limit'> {
  if (o.profile === undefined) return 'unknown';
  const s = siteStateOf({ publish: o.publish, decision: o.decision, profile: o.profile, blocked: o.blocked, projectId: o.pin.projectId });
  if (s === 'off') return 'unknown';
  if (s !== 'served') return s;
  if (!o.site) return 'not-published';
  if (o.profile?.noFeature === true) return 'opted-out';
  if (o.site.version !== o.pin.version) return 'changed';
  return 'shown';
}
