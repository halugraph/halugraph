/**
 * CompileManager — the server side of the compile pipeline (spec §5.6).
 *
 * A compile is a folder `agents/compiles/<id>/` holding `input/` (a snapshot of `.hlg`, `graphs/`,
 * `nodes/` taken at request time, plus `assets/` with the attachment files the compiled graph and the
 * graphs it calls reference — same relative paths, so `<paths.input>/<attachment file>` works; spec §12)
 * and `compile.json` (the CompileRecord). The agent builds into
 * `agents/compiles/build/<id>/`; on success the server replaces `build/latest/` with a copy.
 *
 * *(maps, spec §3.2)* Maps (`kind: map`: ideas, questions, decisions) are left out of the snapshot's `graphs/`, so they
 * never reach a compile; a request to compile one is a 400, whoever asks.
 *
 * State machine (409 for anything not listed; unknown ids → 404):
 *   queued  --start / progress-->  running
 *   queued | running  --done-->  succeeded | failed      (succeeded requires build/<id>/index.html → else 400)
 *   queued | running  --cancel-->  cancelled             (done on cancelled → no-op, returns the record)
 *   succeeded | failed  --done with the same status-->  no-op (idempotent retries)
 *   failed "interrupted (server restarted)"  behaves like running (an agent may finish it after a restart)
 *
 * While `done(succeeded)` copies the build into `build/latest` the compile is "finishing": a cancel
 * then returns false (too late — the agent already delivered), and another `done` waits for the copy
 * and is then judged against the final state (same status → no-op, other status → 409).
 *
 * `latestBuild()` names the compile whose build is in `build/latest` (the last one that succeeded), so
 * `/preview/latest/` can serve `build/<id>/` directly and never sees the folder swap.
 *
 * Seeded compile folders (spec §5.6): `request()` picks `previous` = the succeeded compile of the same
 * graph that finished last, else `latestBuild()` ("latest" always means *finished last*, like
 * `/preview/latest/`). When `agents/compiles/<previous>/app/` exists, the compile is **preparing**
 * (`preparingFrom` on the record): that app is copied into the new `app/` in the background (seedCopy.ts)
 * and `ready` settles once the copy ended — only then may the caller queue the agent's event. `ready`
 * settles in request order, so events stay in request order. While preparing, start / progress / done →
 * 409; cancel aborts the copy, removes the partial `app/` and settles `ready` as withdrawn; a failed copy
 * removes the partial `app/` and the compile goes on unseeded (`seedError`). `close()` (server shutdown)
 * aborts running copies without touching anything else: the record stays `queued` + `preparingFrom` and
 * the next `load()` marks it failed "interrupted (server restarted)" and removes its partial `app/`.
 *
 * Diagnostic code (source `server`, reported by http.ts into the Problems panel and the compile event):
 *   seed-copy-failed  warning  the previous compile's app could not be copied into the new compile's app/
 *                              (the partial copy was removed; the agent builds from the template); *(M7)* a
 *                              full disk / quota reads "the disk is full (…)"
 *   external-load     warning  *(plugins)* a succeeded build loads a script, stylesheet, font or CSS import from
 *                              another site (spec §5 compile/done; compile.md §8: no CDN): `done(succeeded)` scans
 *                              `build/<id>/index.html` and its `.css` files (`scanBuildForExternalLoads`; never
 *                              JavaScript) once, on the transition; `takeBuildWarnings(id)` hands the warnings over
 *                              once (http.ts `createAgentOps.compileDone` adds them to Problems: `compileId`, `file` =
 *                              the build file, `line`, the address in the message; at most 20 + one that counts the
 *                              rest). Never fails the compile; cleared with the compile's diagnostics / its delete
 *
 * *(agent compiles, spec §5.6 step 3 and “Compiles the agent requests”)* Steps 1–3 of `request()` run under the store's
 * save lock (`store.withSaveLock`): the graph is resolved (blank → `.hlg` main), checked (exists; with `requireApp`
 * — the agent's requests — a graph that parses must have an App node, else 400 naming the graphs that have one), the id
 * allocated, `.hlg` / `graphs/` / `nodes/` copied, and the closure's attachment names read from the copy and **held**
 * (`store.holdAssets`, so the clean-up keeps them). The attachments are copied after the lock; the hold ends when the
 * copy ends, also when it fails. `request(…, {by: 'agent', reason, message})` records `requestedBy: 'agent'`,
 * `requestReason`, `requestMessage`; `load()` drops a malformed one (`requestedBy` other than `agent`, a reason / message
 * that is not a one-line string of 1–200 / 1–120 characters; without `requestedBy` the reason and the message too) and
 * keeps the record. `cancel(id, {summary, onCancelled})` stores the summary and calls `onCancelled` synchronously with
 * the state change, before its first await (http.ts withdraws the queued event there).
 *
 * *(tracked prompts, spec §6.7)* `forgetRequestMessage(line)` takes a deleted message's `requestMessage` out of every
 * record (null: every one), also of a request still in flight and of a compile whose deletion then fails.
 *
 * `remove(id)` deletes a finished compile (its folder and its build) — 409 for queued / running /
 * finishing compiles, the latest build, a compile being copied as a seed or chosen as `previous` by a
 * request in flight (claimed), and the `previous` of a queued / running compile; emits `'removed'` (id).
 * While it runs, start / progress / done of that compile → 409 and it is never chosen as `previous`.
 *
 * Every mutation persists compile.json (latest state wins, writes are chained per compile) and emits
 * `'change'` with a copy of the record. Returned records are copies.
 */
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isAssetPath } from '../shared/attachments';
import { ASSETS_DIR, type CompilePaths, type CompileRecord, type CompileState, type Diagnostic, type DiagnosticInput, type ProjectContext } from '../shared/types';
import { hasAppNode } from '../shared/graphQuery';
import { isMap } from '../shared/maps';
import { parseGraphYaml } from '../shared/yaml';
import { getOwn } from '../shared/util';
import { sayTail } from '../shared/siteNames';
import { validateProject } from '../shared/validate';
import { Mutex, atomicWrite, copyDir, isTempFile, renameRetrying, rmrf } from './fsutil';
import { copySeed, type SeedCopyOptions } from './seedCopy';
import type { Git } from './git';
import { BUILDS_DIR, COMPILES_DIR, GRAPHS_DIR, LATEST_BUILD, NODES_DIR, StoreError, HLG_FILE, assertEntityName, entityFile, isDiskFullError } from './paths';
import { ProjectStore, diagnosticsForGraph, graphClosure } from './store';
import { compareCompileIds, compileId, isCompileId } from './timestamp';
import { say } from './siteWords';

export const INTERRUPTED_SUMMARY = 'interrupted (server restarted)';
/** Diagnostic code of a failed seed copy (see the module header). */
export const SEED_COPY_FAILED = 'seed-copy-failed';
/** *(plugins)* Diagnostic code of a load from another site in a succeeded build (see the module header). */
export const EXTERNAL_LOAD = 'external-load';
const RECORD_FILE = 'compile.json';
/** Prefix of a deleted compile's folders while they are being removed (cleaned up by load()). */
/** *(maps)* The line that makes a file a map, also where the YAML around it is damaged. */
const MAP_LINE = /^\uFEFF?(["']?)kind\1\s*:\s*["']?map\b/im;
const TRASH_PREFIX = '.deleted-';
/** Abort reasons of a seed copy. */
const CANCELLED = 'cancelled';
const SHUTDOWN = 'shutdown';
const STATES: readonly CompileState[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled'];
/** *(agent compiles)* `requestReason` is at most this many characters (spec §5.6 “Reason”). */
export const MAX_REQUEST_REASON = 200;
/** *(agent compiles)* `requestMessage` is at most this many characters (spec §5.6). */
export const MAX_REQUEST_MESSAGE = 120;

/** *(agent compiles)* Options of `request()`. */
export interface CompileRequestOptions {
  /** `agent`: the agent's compile request (spec §5.6) — recorded as `requestedBy`. */
  by?: 'agent';
  /** The agent's one-line reason (already normalized, at most `MAX_REQUEST_REASON` characters). */
  reason?: string;
  /** The first line of the artist's message (at most `MAX_REQUEST_MESSAGE` characters). */
  message?: string;
  /** *(tracked prompts)* Asked when the record is made: false → without the message. */
  mayQuote?(): boolean;
  /** Refuse (400) a graph that parses and has no App node (the agent's requests). */
  requireApp?: boolean;
}

/** *(agent compiles)* Options of `cancel()`. */
export interface CompileCancelOptions {
  /** Stored as the record's `summary` (e.g. `replaced by compile <id>`). */
  summary?: string;
  /** Called synchronously with the state change, before the first await (the caller withdraws the queued event). */
  onCancelled?: () => void;
}

export interface CompileRequestResult {
  record: CompileRecord;
  /** Project-relative paths the agent works with. */
  paths: CompilePaths;
  /** Validator + yaml diagnostics of the snapshot, narrowed to the compiled graph (see diagnosticsForGraph). */
  diagnostics: Diagnostic[];
  /** Attachments of the compiled graph and the graphs it calls, by role (spec §12; files in `input/assets/`). */
  attachments: { reference: number; embed: number };
  /** The succeeded compile this one builds on (same graph first, see the module header). */
  previous?: string;
  /** Compile whose `app/` is being copied into this compile's `app/` (the record's `preparingFrom`). */
  seed?: string;
  /** True when `ready` waits for a copy (this compile's or an earlier compile's) — false: it settles at once. */
  preparing: boolean;
  /** Settles when the agent's event may be queued (never rejects). */
  ready: Promise<CompilePreparation>;
}

/** How the preparation of a compile ended. */
export interface CompilePreparation {
  /**
   * `ready`: queue the compile event now. `withdrawn`: queue nothing — the compile was cancelled while it
   * was prepared (`reason: 'cancelled'`) or the server is shutting down (`reason: 'shutdown'`).
   */
  outcome: 'ready' | 'withdrawn';
  reason?: 'cancelled' | 'shutdown';
  /** The record at that moment. */
  record: CompileRecord;
  /** Set when the app was pre-seeded from that compile. */
  seededFrom?: string;
  /** Why the seed copy failed (the partial app/ was removed; the compile goes on unseeded). */
  seedError?: string;
}

interface Preparation {
  from: string;
  abort: AbortController;
  /** Settles when the copy ended and its result (or cleanup) is on disk and in the record. */
  done: Promise<void>;
}

export interface CompileManagerOptions {
  /** Clock for requestedAt (unless request() is given `now`), startedAt and finishedAt (default: new Date()). */
  clock?: () => Date;
  /** Options passed to every seed copy (tests: `beforeEntry` to hold or slow a copy, `concurrency`). */
  seedCopy?: Omit<SeedCopyOptions, 'signal'>;
}

/** Project-relative folders and files of compile `id` (spec §8). */
export function compilePaths(id: string): CompilePaths {
  const root = `${COMPILES_DIR}/${id}`;
  return {
    root,
    input: `${root}/input`,
    app: `${root}/app`,
    build: `${BUILDS_DIR}/${id}`,
    latest: `${BUILDS_DIR}/${LATEST_BUILD}`,
    plan: `${root}/plan.md`,
    log: `${root}/build.log`,
  };
}

/** Preview URL path of a compile's build. */
export function previewPath(id: string): string {
  return `/preview/${id}/`;
}

// ---------------------------------------------------------------------------
// *(plugins)* the build scan: loads from another site (spec §5 compile/done)
// ---------------------------------------------------------------------------

/** At most this many `external-load` warnings per compile; one more counts the rest. */
export const MAX_EXTERNAL_LOAD_WARNINGS = 20;

/** What the scan of one build may spend (see `scanBuildForExternalLoads`). */
export interface ScanLimits {
  /** A file larger than this is not read. */
  fileBytes: number;
  /** Bytes read in all (index.html first, then the CSS by path); the files after it are not read. */
  totalBytes: number;
  /** Files read in all, index.html included. */
  files: number;
  /** Folder entries the walk looks at. */
  entries: number;
}

/**
 * The scan's budget: a realistic build (an index.html of a few KiB, a few CSS files) is far below it, and every scanner
 * path is linear without a closure or a copy per token, so the worst build within it costs about 20 ms of CPU — it runs
 * on the event loop. Measured with `cpuMs` on Linux, idle / under a CPU burner: ≤ ~14 / ~25 ms for the worst file of
 * each kind at the limits (inline modules, thousands of tiny scripts, import maps, style attributes, tags, entities;
 * CSS parentheses, `url()`, `@import`, `image-set()`, `@namespace`), ~17 / ~22 ms for an inline module plus CSS up to
 * the total, ~13 / ~19 ms for an 8 MiB index.html with 20,000 CSS files (not read). The tests allow 2× the loaded
 * figures.
 */
export const SCAN_LIMITS: Readonly<ScanLimits> = Object.freeze({ fileBytes: 256 * 1024, totalBytes: 512 * 1024, files: 100, entries: 10_000 });

/**
 * What a load from another site is: a `<script src>` (also SVG's `href`), a `<link href>` of a loading type (by its
 * `rel` / `as`), an import map's address, an `import` in an inline script, a `<base href>`, a CSS `@import`, `url()` or
 * `image-set()` address.
 */
export type ExternalLoadKind = 'script' | 'stylesheet' | 'font' | 'link' | 'importmap' | 'module' | 'base' | 'import' | 'url';

/** One load from another site: the address as written (entities decoded, outer whitespace trimmed), its 1-based line. */
export interface ExternalLoad {
  address: string;
  kind: ExternalLoadKind;
  line: number;
}

/** A load found in a build file (`file`: relative to the build folder, `/`-separated). */
export interface BuildExternalLoad extends ExternalLoad {
  file: string;
}

/** A build file the scan did not read: larger than `fileBytes` (`large`), or over the budget (`budget`). */
export interface UnreadBuildFile {
  file: string;
  why: 'large' | 'budget';
}

/** What `scanBuildForExternalLoads` found, and what it left out. */
export interface BuildScan {
  loads: BuildExternalLoad[];
  unread: UnreadBuildFile[];
  /** The walk stopped at `entries`: CSS files further on were not looked at. */
  walkStopped: boolean;
}

/** An `http:` / `https:` address, or one that starts with two slashes (a browser reads `\` as `/` there). */
function isExternalAddress(address: string): boolean {
  return /^(?:https?:|[\\/][\\/])/i.test(address);
}

/** The address a browser loads: outer ASCII whitespace trimmed, tabs and line breaks inside removed. */
function cleanAddress(raw: string): string {
  return raw.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').replace(/[\t\n\r]/g, '');
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', colon: ':', sol: '/', bsol: '\\', period: '.', Tab: '\t', NewLine: '\n' };

/** An attribute value with its character references decoded (numeric ones, and the few named ones a URL may use). */
function decodeEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(?:#[xX]([0-9a-fA-F]{1,6});?|#([0-9]{1,7});?|([A-Za-z]+);)/g, (m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    const code = hex !== undefined ? parseInt(hex, 16) : dec !== undefined ? parseInt(dec, 10) : -1;
    if (code >= 0) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name!) ? NAMED_ENTITIES[name!] : m;
  });
}

/** `pos` → its 1-based line in `text` (the line starts are found once, on the first call). */
function lineCounter(text: string): (pos: number) => number {
  let starts: number[] | null = null;
  return (pos) => {
    if (!starts) {
      starts = [0];
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    }
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/** A character of a CSS identifier (so `myurl(` is no `url(`). */
function isCssIdentChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 95 || code === 92 || code >= 0x80;
}

function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

/** The bounds of a CSS string or address: its content `[start, end)` and the index after it (`next`). */
interface Span {
  start: number;
  end: number;
  next: number;
}

/** A CSS string starting at the quote `text[at]` (a line break or `to` ends it too). */
function cssString(text: string, at: number, to: number): Span {
  const quote = text.charCodeAt(at);
  for (let k = at + 1; k < to; k++) {
    const c = text.charCodeAt(k);
    if (c === 92) k++;
    else if (c === quote) return { start: at + 1, end: k, next: k + 1 };
    else if (c === 10) return { start: at + 1, end: k, next: k };
  }
  return { start: at + 1, end: to, next: to };
}

/** The address of a `url(` whose `(` is just before `at`; `next` is after its `)`. */
function cssUrl(text: string, at: number, to: number): Span {
  let k = at;
  while (k < to && isSpace(text.charCodeAt(k))) k++;
  const c = text.charCodeAt(k);
  if (c === 34 || c === 39) {
    const s = cssString(text, k, to);
    const close = text.indexOf(')', s.next);
    return { start: s.start, end: s.end, next: close < 0 || close >= to ? to : close + 1 };
  }
  const close = text.indexOf(')', k);
  const end = close < 0 || close >= to ? to : close;
  return { start: k, end, next: Math.min(to, end + 1) };
}

/** `text` holds the lower-case ASCII `word` at `at`, in any letter case (no allocation). */
function startsWithCi(text: string, at: number, word: string): boolean {
  if (at + word.length > text.length) return false;
  for (let k = 0; k < word.length; k++) {
    const c = text.charCodeAt(at + k);
    if ((c >= 65 && c <= 90 ? c + 32 : c) !== word.charCodeAt(k)) return false;
  }
  return true;
}

/**
 * Add `text[start, end)` to `out` when it is an address on another site (`cleanAddress`, `isExternalAddress`). Most
 * addresses are relative or `data:`: the first character after the leading whitespace decides that without a copy
 * (an external one starts with `h`, `/`, `\` — or `&` in HTML, an entity).
 */
function addAddress(text: string, start: number, end: number, kind: ExternalLoadKind, pos: number, lineOf: (pos: number) => number, out: ExternalLoad[], decode = false): void {
  let k = start;
  while (k < end && isSpace(text.charCodeAt(k))) k++;
  if (k >= end) return;
  let c = text.charCodeAt(k);
  if (decode && c === 38) {
    // an entity first: what it stands for decides (`&#46;` is "." — relative)
    const m = /^&(?:#[xX]([0-9a-fA-F]{1,6});?|#([0-9]{1,7});?|([A-Za-z]+);)/.exec(text.slice(k, Math.min(end, k + 12)));
    if (m) c = m[1] !== undefined ? parseInt(m[1], 16) : m[2] !== undefined ? parseInt(m[2], 10) : (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, m[3]) ? NAMED_ENTITIES[m[3]] : '&').charCodeAt(0);
  }
  if (c !== 104 && c !== 72 && c !== 47 && c !== 92) return;
  const raw = text.slice(start, end);
  const address = cleanAddress(decode ? decodeEntities(raw) : raw);
  if (isExternalAddress(address)) out.push({ address, kind, line: lineOf(pos) });
}

/** `image-set` / `-webkit-image-set` just before `at` (the `(` of a function): its strings are addresses. */
function isImageSet(text: string, from: number, at: number): boolean {
  if (at - from >= 9 && startsWithCi(text, at - 9, 'image-set')) {
    const before = at - 9;
    if (before === from || !isCssIdentChar(text.charCodeAt(before - 1))) return true;
    return before - from >= 8 && startsWithCi(text, before - 8, '-webkit-') && (before - 8 === from || !isCssIdentChar(text.charCodeAt(before - 9)));
  }
  return false;
}

/**
 * The CSS of `text[from, to)`: `@import` with a string or `url()`, every other `url()`, the strings of `image-set()`;
 * comments and other strings skipped; `@namespace` loads nothing. One pass, no copy of anything that is no address.
 */
function scanCss(text: string, from: number, to: number, lineOf: (pos: number) => number, out: ExternalLoad[]): void {
  /** For each open parenthesis: is it an `image-set(` (whose strings are addresses)? */
  const open: boolean[] = [];
  let i = from;
  while (i < to) {
    const c = text.charCodeAt(i);
    if (c === 47 && text.charCodeAt(i + 1) === 42) {
      const e = text.indexOf('*/', i + 2);
      i = e < 0 || e + 2 > to ? to : e + 2;
    } else if (c === 34 || c === 39) {
      const s = cssString(text, i, to);
      if (open.length && open[open.length - 1]) addAddress(text, s.start, s.end, 'url', i, lineOf, out);
      i = s.next;
    } else if (c === 64 && startsWithCi(text, i + 1, 'import') && !isCssIdentChar(text.charCodeAt(i + 7))) {
      let k = i + 7;
      while (k < to && isSpace(text.charCodeAt(k))) k++;
      const q = text.charCodeAt(k);
      if (q === 34 || q === 39) {
        const s = cssString(text, k, to);
        addAddress(text, s.start, s.end, 'import', i, lineOf, out);
        i = s.next;
      } else if (startsWithCi(text, k, 'url(')) {
        const u = cssUrl(text, k + 4, to);
        addAddress(text, u.start, u.end, 'import', i, lineOf, out);
        i = u.next;
      } else i = k;
    } else if (c === 64 && startsWithCi(text, i + 1, 'namespace') && !isCssIdentChar(text.charCodeAt(i + 10))) {
      // a namespace's name loads nothing: skip to the end of the rule (strings and url() included)
      let k = i + 10;
      while (k < to && text.charCodeAt(k) !== 59 && text.charCodeAt(k) !== 123) {
        const d = text.charCodeAt(k);
        if (d === 34 || d === 39) k = cssString(text, k, to).next;
        else if ((d === 117 || d === 85) && startsWithCi(text, k, 'url(')) k = cssUrl(text, k + 4, to).next;
        else k++;
      }
      i = k;
    } else if ((c === 117 || c === 85) && startsWithCi(text, i, 'url(') && (i === from || !isCssIdentChar(text.charCodeAt(i - 1)))) {
      const u = cssUrl(text, i + 4, to);
      addAddress(text, u.start, u.end, 'url', i, lineOf, out);
      i = u.next;
    } else if (c === 40) {
      open.push(isImageSet(text, from, i));
      i++;
    } else {
      if (c === 41) open.pop();
      else if (c === 123 || c === 125 || c === 59) open.length = 0; // a block or a declaration ends: nothing is open any more
      i++;
    }
  }
}

/** Loads from another site in a stylesheet (see `scanCss`), in order. */
export function externalLoadsInCss(css: string): ExternalLoad[] {
  const out: ExternalLoad[] = [];
  scanCss(css, 0, css.length, lineCounter(css), out);
  return out;
}

/** The `</name` patterns of `rawTextEnd`, one per tag name. */
const RAW_TEXT_ENDS = new Map<string, RegExp>();
/** Where the raw text of `<name>` ends (its `</name`), or the end of `text`. */
function rawTextEnd(text: string, from: number, name: string): number {
  let re = RAW_TEXT_ENDS.get(name);
  if (!re) RAW_TEXT_ENDS.set(name, (re = new RegExp(`</${name}`, 'gi')));
  re.lastIndex = from;
  const m = re.exec(text);
  return m ? m.index : text.length;
}

/** A `style` attribute that may hold an address (else it is not scanned). */
const STYLE_LOADS = /url\(|image-set/i;
/** `<link rel>` types that load something (any of them in the list counts); every other type loads nothing. */
const LOADING_RELS: readonly string[] = ['stylesheet', 'icon', 'apple-touch-icon', 'apple-touch-icon-precomposed', 'mask-icon', 'manifest', 'preload', 'modulepreload', 'prefetch', 'prerender'];
/** A `rel` list naming one of `LOADING_RELS` (tokens are separated by ASCII whitespace; any letter case). */
const LOADING_REL = new RegExp(`(?:^|[\\t\\n\\f\\r ])(?:${LOADING_RELS.join('|')})(?=$|[\\t\\n\\f\\r ])`, 'i');
/** Tags whose attributes the scan reads (any other tag only for a `style` attribute). */
const SCANNED_TAGS = new Set(['script', 'style', 'link', 'base', 'textarea', 'title']);
/** `<script type>`s that hold JavaScript (none, or one of these). */
const JS_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript', 'text/jscript', 'application/x-javascript']);

/** Token kinds of `jsTokens`. */
const NAME = 1;
const STRING = 2;
const PUNCT = 3;
const OTHER = 4;

/** Keywords whose "(…)" head is followed by a statement (so a "/" after its ")" starts a regular expression). */
const HEAD_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
/** Keywords after which a `/` starts a regular expression, not a division. */
const REGEX_AFTER = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

function isJsNameChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 36 || c === 95 || c >= 0x80;
}

function isJsSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || c === 0xa0 || c === 0xfeff || c === 0x2028 || c === 0x2029;
}

/** What `jsTokens` hands its tokens to. */
interface JsTokenSink {
  token(kind: number, start: number, end: number): void;
}

/**
 * The tokens of the script `code[from, to)`, in one pass (linear in its length), handed to `sink.token(kind, start,
 * end)` — `NAME` (identifiers, keywords; numbers count as `OTHER`), `STRING` (a quoted string or a template without
 * substitutions: start / end of its content), `PUNCT` (one character), `OTHER`: comments skipped; strings with their
 * escapes; template literals with their `${…}` substitutions tokenized as code; regular expressions told from
 * divisions by the token before them: a value (a name other than `REGEX_AFTER`'s keywords, a number, a string, `)`,
 * `]`, `}`, `++`, `--`) divides; an operator, such a keyword or the `)` of an `if` / `while` / `for` / `with` head starts
 * a regular expression. No closure and no copy per token (it runs for every inline script of a page).
 * Enough to find imports — not a JavaScript parser. Known limits (a wrong guess costs one extra `external-load`
 * warning, or one missed): a `/` right after a block's `}` (`function f() {}` then `/re/.test(s)`) is read as a
 * division, as after an object literal's; `++` / `--` before a `/` always count as postfix; a `</script` inside a
 * string ends the script, as it does in a browser.
 */
function jsTokens(code: string, from: number, to: number, sink: JsTokenSink): void {
  /** Brace depths of the template substitutions we are in (`${ … }`). */
  const templates: number[] = [];
  let depth = 0;
  /** The token before (for a `/`: a regular expression or a division?). */
  let prevKind = 0;
  let prevStart = 0;
  let prevEnd = 0;
  /** For each open "(": does it start the head of an `if` / `while` / `for` / `with`? */
  const heads: boolean[] = [];
  /** The ")" before closed such a head (a statement follows: a "/" starts a regular expression). */
  let closedHead = false;
  /** The token before is the second character of `++` / `--` (after a value: a "/" divides). */
  let incDec = false;
  /** ≥ 0: template text starts there (after "`", or after the "}" of a substitution: `whole` false). */
  let template = -1;
  let whole = false;
  let i = from;
  let kind = 0;
  let start = 0;
  let end = 0;
  while (i < to) {
    kind = 0;
    if (template >= 0) {
      let k = template;
      kind = OTHER;
      start = template;
      end = to;
      i = to;
      while (k < to) {
        const c = code.charCodeAt(k);
        if (c === 92) k += 2;
        else if (c === 96) {
          kind = whole ? STRING : OTHER;
          end = k;
          i = k + 1;
          break;
        } else if (c === 36 && code.charCodeAt(k + 1) === 123) {
          end = k;
          i = k + 2;
          templates.push(depth);
          depth = 0;
          break;
        } else k++;
      }
      const substitution = i === end + 2 && end < to;
      template = -1;
      prevKind = kind;
      prevStart = start;
      prevEnd = end;
      sink.token(kind, start, end);
      if (substitution) prevKind = 0; // a substitution starts like a script
      continue;
    }
    const c = code.charCodeAt(i);
    if (isJsSpace(c)) {
      i++;
      continue;
    }
    if (c === 47 && code.charCodeAt(i + 1) === 47) {
      const e = code.indexOf('\n', i + 2);
      i = e < 0 || e > to ? to : e;
      continue;
    }
    if (c === 47 && code.charCodeAt(i + 1) === 42) {
      const e = code.indexOf('*/', i + 2);
      i = e < 0 || e + 2 > to ? to : e + 2;
      continue;
    }
    let regex = false;
    if (c === 47) {
      if (prevKind === 0) regex = true;
      else if (prevKind === NAME) regex = prevEnd - prevStart <= 10 && REGEX_AFTER.has(code.slice(prevStart, prevEnd));
      else if (prevKind === PUNCT) {
        const p = code.charCodeAt(prevStart);
        regex = p === 41 ? closedHead : p !== 93 && p !== 125 && !incDec;
      }
    }
    if (regex) {
      let k = i + 1;
      let inClass = false;
      while (k < to) {
        const d = code.charCodeAt(k);
        if (d === 92) k += 2;
        else if (d === 10) break;
        else {
          if (d === 91) inClass = true;
          else if (d === 93) inClass = false;
          else if (d === 47 && !inClass) break;
          k++;
        }
      }
      k++;
      while (k < to && isJsNameChar(code.charCodeAt(k))) k++;
      kind = OTHER;
      start = i;
      end = Math.min(k, to);
      i = k;
    } else if (c === 34 || c === 39) {
      let k = i + 1;
      while (k < to) {
        const d = code.charCodeAt(k);
        if (d === 92) k += 2;
        else if (d === c || d === 10) break;
        else k++;
      }
      kind = STRING;
      start = i + 1;
      end = Math.min(k, to);
      i = k + 1;
    } else if (c === 96) {
      template = i + 1;
      whole = true;
      i++;
      continue;
    } else if (c === 125 && depth === 0 && templates.length) {
      depth = templates.pop()!;
      template = i + 1;
      whole = false;
      i++;
      continue;
    } else if (isJsNameChar(c)) {
      let k = i + 1;
      while (k < to && isJsNameChar(code.charCodeAt(k))) k++;
      kind = c >= 48 && c <= 57 ? OTHER : NAME;
      start = i;
      end = k;
      i = k;
    } else {
      if (c === 123) depth++;
      else if (c === 125) depth--;
      else if (c === 40) heads.push(prevKind === NAME && prevEnd - prevStart <= 5 && HEAD_KEYWORDS.has(code.slice(prevStart, prevEnd)));
      else if (c === 41) closedHead = heads.pop() ?? false;
      incDec = (c === 43 || c === 45) && prevKind === PUNCT && prevEnd === i && code.charCodeAt(prevStart) === c && !incDec;
      kind = PUNCT;
      start = i;
      end = i + 1;
      i++;
    }
    prevKind = kind;
    prevStart = start;
    prevEnd = end;
    sink.token(kind, start, end);
  }
}

/** Is `code[start, end)` the word `word`? */
function isWord(code: string, start: number, end: number, word: string): boolean {
  return end - start === word.length && code.startsWith(word, start);
}

/** States of `InlineImports`. */
const IDLE = 0;
const AFTER_IMPORT = 1;
const DYNAMIC = 2;
const CLAUSE = 3;
const FROM = 4;

/**
 * An inline script's `import "…"`, `import … from "…"`, `export … from "…"` and `import("…")`, read from its tokens
 * as they come (`jsTokens`: never inside a string, template text, regular expression or comment; `obj.import(…)` and
 * `import.meta` are no imports) by a small state machine — every token is looked at once or twice, so linear; no
 * closure per script.
 */
class InlineImports implements JsTokenSink {
  private state = IDLE;
  private afterDot = false;

  constructor(
    private readonly html: string,
    private readonly lineOf: (pos: number) => number,
    private readonly out: ExternalLoad[],
  ) {}

  token(kind: number, start: number, end: number): void {
    if (this.state !== IDLE || kind === NAME) this.step(kind, start, end);
    this.afterDot = kind === PUNCT && this.html.charCodeAt(start) === 46;
  }

  private add(start: number, end: number): void {
    addAddress(this.html, start, end, 'module', start, this.lineOf, this.out);
  }

  /** A token of an import / export clause before its `from`: a name, `*`, `{`, `}`, `,`. */
  private clause(kind: number, start: number, end: number): boolean {
    if (kind === NAME) return !isWord(this.html, start, end, 'import') && !isWord(this.html, start, end, 'export');
    if (kind !== PUNCT) return false;
    const c = this.html.charCodeAt(start);
    return c === 42 || c === 123 || c === 125 || c === 44; // * { } ,
  }

  private step(kind: number, start: number, end: number): void {
    const html = this.html;
    switch (this.state) {
      case AFTER_IMPORT:
        if (kind === STRING) {
          this.state = IDLE;
          return this.add(start, end);
        }
        if (kind === PUNCT && html.charCodeAt(start) === 40) {
          this.state = DYNAMIC; // import(
          return;
        }
        if (kind === PUNCT && html.charCodeAt(start) === 46) {
          this.state = IDLE; // import.meta
          return;
        }
        this.state = CLAUSE;
        return this.step(kind, start, end);
      case DYNAMIC:
        this.state = IDLE;
        if (kind === STRING) return this.add(start, end);
        return this.step(kind, start, end);
      case FROM:
        if (kind === STRING) {
          this.state = IDLE;
          return this.add(start, end);
        }
        this.state = CLAUSE; // "from" was a name of the clause (`import { from } from "…"`)
        return this.step(kind, start, end);
      case CLAUSE:
        if (kind === NAME && isWord(html, start, end, 'from')) {
          this.state = FROM;
          return;
        }
        if (this.clause(kind, start, end)) return;
        this.state = IDLE;
        return this.step(kind, start, end);
      default:
        if (kind !== NAME || this.afterDot || end - start !== 6) return;
        if (isWord(html, start, end, 'import')) this.state = AFTER_IMPORT;
        else if (isWord(html, start, end, 'export')) this.state = CLAUSE;
    }
  }
}

/**
 * An import map's addresses: its strings one after another, a key (a string followed by ":") never — so the values of
 * `imports` and of the maps of `scopes`, not a scope's own key; linear, JSON or not.
 */
class ImportMapAddresses implements JsTokenSink {
  private pending = -1;
  private pendingEnd = 0;

  constructor(
    private readonly html: string,
    private readonly lineOf: (pos: number) => number,
    private readonly out: ExternalLoad[],
  ) {}

  token(kind: number, start: number, end: number): void {
    this.flush(kind === PUNCT && this.html.charCodeAt(start) === 58);
    if (kind === STRING) {
      this.pending = start;
      this.pendingEnd = end;
    }
  }

  /** The string before was a value (not a key): its address counts. */
  flush(isKey: boolean): void {
    if (this.pending >= 0 && !isKey) addAddress(this.html, this.pending, this.pendingEnd, 'importmap', this.pending, this.lineOf, this.out);
    this.pending = -1;
  }
}

/** The attributes of the tag whose name ends at `from` (lower-case names, first one wins), and where the tag ends. */
function tagAttributes(html: string, from: number): { attrs: Map<string, { value: string; pos: number }>; end: number } {
  const n = html.length;
  const attrs = new Map<string, { value: string; pos: number }>();
  let j = from;
  for (;;) {
    while (j < n && (isSpace(html.charCodeAt(j)) || html.charCodeAt(j) === 47)) j++;
    if (j >= n) break;
    if (html.charCodeAt(j) === 62) {
      j++;
      break;
    }
    const start = j;
    j++; // an attribute name has at least one character (even "=")
    while (j < n) {
      const c = html.charCodeAt(j);
      if (isSpace(c) || c === 47 || c === 62 || c === 61) break;
      j++;
    }
    const attr = html.slice(start, j).toLowerCase();
    let k = j;
    while (k < n && isSpace(html.charCodeAt(k))) k++;
    let value = '';
    if (html.charCodeAt(k) === 61) {
      k++;
      while (k < n && isSpace(html.charCodeAt(k))) k++;
      const q = html.charCodeAt(k);
      if (q === 34 || q === 39) {
        const e = html.indexOf(q === 34 ? '"' : "'", k + 1);
        value = html.slice(k + 1, e < 0 ? n : e);
        j = e < 0 ? n : e + 1;
      } else {
        const s = k;
        while (k < n && !isSpace(html.charCodeAt(k)) && html.charCodeAt(k) !== 62) k++;
        value = html.slice(s, k);
        j = k;
      }
    }
    if (!attrs.has(attr)) attrs.set(attr, { value, pos: start });
  }
  return { attrs, end: j };
}

/** Where the tag whose name ends at `from` ends (after its `>`), quotes respected; and whether it has a `style` attribute. */
function skipTag(html: string, from: number): { end: number; style: boolean } {
  const n = html.length;
  let style = false;
  let j = from;
  while (j < n) {
    const c = html.charCodeAt(j);
    if (c === 62) return { end: j + 1, style };
    if (c === 34 || c === 39) {
      const e = html.indexOf(c === 34 ? '"' : "'", j + 1);
      j = e < 0 ? n : e + 1;
    } else {
      // `style` as an attribute name: after a space, followed by a space, "=" or the tag's end
      if ((c === 115 || c === 83) && isSpace(html.charCodeAt(j - 1)) && startsWithCi(html, j, 'style')) {
        const d = html.charCodeAt(j + 5);
        if (isSpace(d) || d === 61 || d === 62 || d === 47) style = true;
      }
      j++;
    }
  }
  return { end: n, style };
}

/**
 * Loads from another site in an HTML page, in order: `<script src>` (SVG: `href`, `xlink:href`), an inline script's
 * imports, an import map's addresses, `<link href>` of a loading type (`stylesheet`, `icon`, `manifest`, `preload`,
 * `modulepreload`, `prefetch` … anywhere in its `rel`; `canonical`, `alternate`, `preconnect`, `dns-prefetch` and the
 * like load nothing), `<base href>`, and the CSS of `<style>` elements and `style` attributes. Comments and the text of
 * `<textarea>` and `<title>` are skipped; images, media, links (`<a>`) and meta tags (`og:` / `twitter:`) are no loads
 * here.
 */
export function externalLoadsInHtml(html: string): ExternalLoad[] {
  const out: ExternalLoad[] = [];
  const lineOf = lineCounter(html);
  const n = html.length;
  const add = (raw: string, kind: ExternalLoadKind, pos: number) => addAddress(raw, 0, raw.length, kind, pos, lineOf, out, true);
  /** A `style` attribute's CSS (only one that can hold an address: `url(` or `image-set`). */
  const styleAttribute = (style: { value: string; pos: number }) => {
    if (!STYLE_LOADS.test(style.value)) return;
    const css = decodeEntities(style.value);
    const line = lineOf(style.pos);
    scanCss(css, 0, css.length, () => line, out);
  };
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const e = html.indexOf('-->', lt + 4);
      i = e < 0 ? n : e + 3;
      continue;
    }
    let j = lt + 1;
    const first = html.charCodeAt(j);
    if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) {
      i = j;
      continue;
    }
    while (j < n) {
      const c = html.charCodeAt(j);
      if (isSpace(c) || c === 47 || c === 62) break;
      j++;
    }
    const name = j - lt - 1 <= 8 ? html.slice(lt + 1, j).toLowerCase() : '';
    if (!SCANNED_TAGS.has(name)) {
      const t = skipTag(html, j);
      if (t.style) {
        const style = tagAttributes(html, j).attrs.get('style');
        if (style) styleAttribute(style);
      }
      i = t.end;
      continue;
    }
    const { attrs, end } = tagAttributes(html, j);
    i = end;
    const href = attrs.get('href');
    if (name === 'script') {
      const src = attrs.get('src') ?? href ?? attrs.get('xlink:href');
      if (src) add(src.value, 'script', src.pos);
      const close = rawTextEnd(html, i, 'script');
      const type = decodeEntities(attrs.get('type')?.value ?? '').trim().toLowerCase();
      if (type === 'importmap') {
        const map = new ImportMapAddresses(html, lineOf, out);
        jsTokens(html, i, close, map);
        map.flush(false);
      } else if (!src && JS_TYPES.has(type)) jsTokens(html, i, close, new InlineImports(html, lineOf, out));
      i = close;
    } else if (name === 'style') {
      const close = rawTextEnd(html, i, 'style');
      scanCss(html, i, close, lineOf, out);
      i = close;
    } else if (name === 'textarea' || name === 'title') {
      i = rawTextEnd(html, i, name);
    } else if (name === 'link' && href) {
      const relText = decodeEntities(attrs.get('rel')?.value ?? '');
      if (LOADING_REL.test(relText)) {
        const rel = relText.toLowerCase().split(/[\t\n\f\r ]+/);
        const as = decodeEntities(attrs.get('as')?.value ?? '').trim().toLowerCase();
        const kind: ExternalLoadKind = rel.includes('stylesheet') || as === 'style' ? 'stylesheet' : as === 'font' ? 'font' : rel.includes('modulepreload') || as === 'script' ? 'script' : 'link';
        add(href.value, kind, href.pos);
      }
    } else if (name === 'base' && href) {
      add(href.value, 'base', href.pos);
    }
    const style = attrs.get('style');
    if (style && name !== 'style') styleAttribute(style);
  }
  return out;
}

/**
 * Scan a build folder for loads from another site (spec §5 `compile/done`): its top-level `index.html` and every
 * `.css` file in it (any folder, any letter case of the extension), never JavaScript (bundles carry addresses in
 * strings) or anything else. Synchronous (it runs on the event loop) and bounded by `limits` (default `SCAN_LIMITS`):
 * links are not followed, the walk stops after `entries` (`walkStopped`), a file over `fileBytes` is not read, and
 * reading stops for good once the next file would pass `totalBytes` or `files` — index.html first, then the CSS by
 * path; what was left out is `unread`. An unreadable file or a missing folder is skipped: the scan never throws.
 * Loads sorted by file, then line; one per file and address. `readFile` (tests) reads a file as UTF-8.
 */
export function scanBuildForExternalLoads(dir: string, opts: { readFile?: (file: string) => string; limits?: Partial<ScanLimits> } = {}): BuildScan {
  const limits: ScanLimits = { ...SCAN_LIMITS, ...opts.limits };
  const read = opts.readFile ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  const css: string[] = [];
  const stack: string[] = [''];
  let seen = 0;
  let walkStopped = false;
  while (stack.length && !walkStopped) {
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rel ? path.join(dir, ...rel.split('/')) : dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > limits.entries) {
        walkStopped = true;
        break;
      }
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) stack.push(child);
      else if (e.isFile() && /\.css$/i.test(e.name)) css.push(child);
    }
  }
  css.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const files: { rel: string; css: boolean }[] = css.map((rel) => ({ rel, css: true }));
  if (fs.lstatSync(path.join(dir, 'index.html'), { throwIfNoEntry: false })?.isFile()) files.unshift({ rel: 'index.html', css: false });
  const loads: BuildExternalLoad[] = [];
  const unread: UnreadBuildFile[] = [];
  let spent = 0;
  let readCount = 0;
  let stopped = false;
  for (const f of files) {
    if (stopped || readCount >= limits.files) {
      stopped = true;
      unread.push({ file: f.rel, why: 'budget' });
      continue;
    }
    const abs = path.join(dir, ...f.rel.split('/'));
    const size = fs.statSync(abs, { throwIfNoEntry: false })?.size ?? 0;
    if (size > limits.fileBytes) {
      unread.push({ file: f.rel, why: 'large' });
      continue;
    }
    if (spent + size > limits.totalBytes) {
      stopped = true;
      unread.push({ file: f.rel, why: 'budget' });
      continue;
    }
    spent += size;
    readCount++;
    let text: string;
    try {
      text = read(abs);
    } catch {
      continue;
    }
    const seenHere = new Set<string>();
    for (const load of f.css ? externalLoadsInCss(text) : externalLoadsInHtml(text)) {
      if (seenHere.has(load.address)) continue;
      seenHere.add(load.address);
      loads.push({ file: f.rel, ...load });
    }
  }
  loads.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  return { loads, unread, walkStopped };
}

const LOAD_TEXT: Readonly<Record<ExternalLoadKind, string>> = {
  script: 'a script',
  stylesheet: 'a stylesheet',
  font: 'a font',
  link: 'a file (<link>)',
  importmap: 'a module (import map)',
  module: 'a module (import in an inline script)',
  base: 'every relative address (<base href>)',
  import: 'a stylesheet (CSS @import)',
  url: 'a file (CSS url())',
};

/** `n` bytes for a sentence: "1 MiB", "512 KiB". */
function bytesText(n: number): string {
  return n >= 1024 * 1024 ? `${+(n / 1024 / 1024).toFixed(1)} MiB` : `${Math.round(n / 1024)} KiB`;
}

/**
 * The `external-load` diagnostics of a succeeded compile (Appendix A.3): a warning per load found in `build/<id>/`
 * (`file` = the project-relative build file, its line, the address in the message), at most
 * `MAX_EXTERNAL_LOAD_WARNINGS` plus one that counts the rest; and an `info` note when the scan stopped at its budget
 * (`unread`, `walkStopped`), naming what it did not read.
 */
export function externalLoadWarnings(compileId: string, scan: BuildScan): DiagnosticInput[] {
  const build = compilePaths(compileId).build;
  const found = scan.loads;
  const warnings: DiagnosticInput[] = found.slice(0, MAX_EXTERNAL_LOAD_WARNINGS).map((f) => ({
    severity: 'warning',
    code: EXTERNAL_LOAD,
    compileId,
    file: `${build}/${f.file}`,
    line: f.line,
    message: say`The app of compile ${compileId} loads ${LOAD_TEXT[f.kind]} from another site: ${f.address}. A halugraph app takes its scripts, styles and fonts from the project (installed with npm), never from a CDN, so it works without that site (process/compile.md §7 (Self-contained)).`,
  }));
  if (found.length > MAX_EXTERNAL_LOAD_WARNINGS) {
    const more = found.length - MAX_EXTERNAL_LOAD_WARNINGS;
    warnings.push({ severity: 'warning', code: EXTERNAL_LOAD, compileId, file: build, message: `The app of compile ${compileId} loads ${more} more ${more === 1 ? 'file' : 'files'} from another site (not listed one by one).` });
  }
  if (scan.unread.length || scan.walkStopped) {
    const named = scan.unread.slice(0, 3).map((u) => `${u.file} (${u.why === 'large' ? `larger than ${bytesText(SCAN_LIMITS.fileBytes)}` : 'over the budget'})`);
    const rest = scan.unread.length > named.length ? ` and ${scan.unread.length - named.length} more` : '';
    const what = scan.unread.length ? `${scan.unread.length === 1 ? 'a file' : `${scan.unread.length} files`} not read: ${named.join(', ')}${rest}` : '';
    const walk = scan.walkStopped ? `${what ? '; ' : ''}the build has more than ${String(SCAN_LIMITS.entries).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} entries, not all were looked at` : '';
    warnings.push({ severity: 'info', code: EXTERNAL_LOAD, compileId, file: build, message: `The scan of compile ${compileId}'s build for loads from another site stopped at its budget (${bytesText(SCAN_LIMITS.totalBytes)}, ${SCAN_LIMITS.files} files): ${what}${walk}. Their loads were not checked.` });
  }
  return warnings;
}

/** The activity-log line for a compile's `external-load` diagnostics. */
export function externalLoadLogText(compileId: string, diagnostics: readonly DiagnosticInput[]): string {
  const loads = diagnostics.filter((d) => d.severity === 'warning');
  if (!loads.length) return `Build ${compileId}: the scan for loads from another site stopped at its budget (see Problems).`;
  const n = loads.length > MAX_EXTERNAL_LOAD_WARNINGS ? `more than ${MAX_EXTERNAL_LOAD_WARNINGS} files` : loads.length === 1 ? 'a file' : `${loads.length} files`;
  return say`Build ${compileId} loads ${n} from another site: see Problems (a halugraph app takes everything from the project).`;
}

function copy(record: CompileRecord): CompileRecord {
  return structuredClone(record);
}

/** The record that finished last (by `finishedAt`, ties → the newer id), or undefined. */
function newestFinished(records: CompileRecord[]): CompileRecord | undefined {
  let best: CompileRecord | undefined;
  for (const r of records) {
    if (!best) {
      best = r;
      continue;
    }
    const [a, b] = [r.finishedAt ?? '', best.finishedAt ?? ''];
    if (a > b || (a === b && compareCompileIds(r.id, best.id) > 0)) best = r;
  }
  return best;
}

/** A folder that is not a symlink. */
function isRealDir(p: string): boolean {
  return fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** rmrf that never rejects (cleanup of leftovers: a failure must not fail the caller). */
async function tryRmrf(p: string): Promise<void> {
  await rmrf(p).catch(() => undefined);
}

function isInterrupted(r: CompileRecord): boolean {
  return r.state === 'failed' && r.summary === INTERRUPTED_SUMMARY;
}

/** Shape-check a compile.json read from disk. */
function asRecord(value: unknown, id: string): CompileRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.id !== id || typeof v.graph !== 'string' || typeof v.requestedAt !== 'string' || !STATES.includes(v.state as CompileState)) return null;
  // *(agent compiles)* a malformed provenance field is dropped, the record kept
  if ('requestedBy' in v && v.requestedBy !== 'agent') delete v.requestedBy;
  // the reason and the message come only with requestedBy (types.ts): without it they go too
  if ('requestReason' in v && (!('requestedBy' in v) || !isOneLine(v.requestReason, MAX_REQUEST_REASON))) delete v.requestReason;
  if ('requestMessage' in v && (!('requestedBy' in v) || !isOneLine(v.requestMessage, MAX_REQUEST_MESSAGE))) delete v.requestMessage;
  return v as unknown as CompileRecord;
}

/** *(agent compiles)* A non-empty string of at most `max` characters (code points) without a line break. */
function isOneLine(value: unknown, max: number): boolean {
  return typeof value === 'string' && value !== '' && !/[\r\n]/.test(value) && [...value].length <= max;
}

/** *(tracked prompts)* What the stored conversation keeps of a line: a deleted entry's text lost these characters. */
function comparableLine(line: string): string {
  return line.replace(/[\s\p{Cc}\p{Cs}\ufffd\u202a-\u202e\u2066-\u2069]/gu, '');
}

/** Equal, or both cut with `…` and one the beginning of the other (the cut counts characters the other lost). */
function sameLine(a: string, b: string): boolean {
  if (a === b) return a !== '';
  if (!a.endsWith('…') || !b.endsWith('…')) return false;
  const [x, y] = [a.slice(0, -1), b.slice(0, -1)];
  return x !== '' && y !== '' && (x.startsWith(y) || y.startsWith(x));
}

export class CompileManager extends EventEmitter {
  readonly root: string;
  private readonly store: ProjectStore;
  private readonly git: Git;
  private readonly clock: () => Date;
  private readonly records = new Map<string, CompileRecord>();
  private readonly reserved = new Set<string>();
  private readonly writes = new Map<string, Promise<void>>();
  /** Compiles whose `done(succeeded)` is copying the build (see the header); settles once the state is final. */
  private readonly finishing = new Map<string, Promise<void>>();
  private readonly latestLock = new Mutex();
  /** Id of the compile that succeeded last in this process (its build is the one in build/latest). */
  private latestId: string | null = null;
  private readonly seedOptions: Omit<SeedCopyOptions, 'signal'>;
  /** Compiles whose app is being seeded, by id. */
  private readonly preparations = new Map<string, Preparation>();
  /** Settles after the `ready` of the last request (events stay in request order). */
  private readyChain: Promise<unknown> = Promise.resolve();
  /** Compiles being deleted. */
  private readonly deleting = new Set<string>();
  /**
   * Compiles a request in flight has chosen as `previous` (count per id) — held from the choice until the
   * record (and its seed copy) exists, so remove() cannot pull the seed away in between.
   */
  private readonly claims = new Map<string, number>();
  /** `previous` of every compile requested by this process (remove() keeps it while that compile is active). */
  private readonly previousOf = new Map<string, string>();
  /** *(plugins)* The `external-load` warnings of a succeeded `done`, until `takeBuildWarnings` hands them over. */
  private readonly buildWarnings = new Map<string, DiagnosticInput[]>();
  /** *(tracked prompts)* The messages of requests whose record does not exist yet (`forgetRequestMessage`). */
  private readonly asking = new Set<{ message?: string }>();
  /** *(tracked prompts)* Compiles being deleted whose record lost its message: written again if the delete fails. */
  private readonly rewriteAfterDelete = new Set<string>();
  private closed = false;

  constructor(root: string, store: ProjectStore, git: Git, opts: CompileManagerOptions = {}) {
    super();
    this.root = path.resolve(root);
    this.store = store;
    this.git = git;
    this.clock = opts.clock ?? (() => new Date());
    this.seedOptions = opts.seedCopy ?? {};
  }

  // -------------------------------------------------------------------------
  // queries
  // -------------------------------------------------------------------------

  /** All records, newest first. */
  list(): CompileRecord[] {
    return [...this.records.values()].sort((a, b) => compareCompileIds(b.id, a.id)).map(copy);
  }

  /** One record, or undefined. */
  get(id: string): CompileRecord | undefined {
    const r = this.records.get(id);
    return r && copy(r);
  }

  /** The succeeded compile that finished last — the same as latestBuild() (kept for callers of M1). */
  latestSucceeded(): CompileRecord | undefined {
    return this.latestBuild();
  }

  /**
   * The compile a new compile of `graph` builds on (the event's `previous`, spec §5.6): the succeeded
   * compile of the same graph that finished last (by `finishedAt`, ties → the newer id), else the one of
   * any graph that finished last — the build `/preview/latest/` serves.
   */
  previousFor(graph: string): CompileRecord | undefined {
    const latest = this.latestBuild();
    if (latest?.graph === graph) return latest; // (also decides finishedAt ties the way build/latest did)
    // (a compile being deleted is going away: never build on it)
    const own = newestFinished([...this.records.values()].filter((r) => r.state === 'succeeded' && r.graph === graph && !this.deleting.has(r.id)));
    return own ? copy(own) : latest;
  }

  /**
   * The compile whose build is in `build/latest`: the one that succeeded last (by `finishedAt`, ties →
   * the newer id, e.g. after a restart). Undefined while nothing succeeded. `/preview/latest/` serves
   * `build/<its id>/` directly, so the `build/latest` swap never shows through.
   */
  latestBuild(): CompileRecord | undefined {
    const tracked = this.latestId === null ? undefined : this.records.get(this.latestId);
    if (tracked?.state === 'succeeded') return copy(tracked);
    const best = newestFinished([...this.records.values()].filter((r) => r.state === 'succeeded'));
    return best && copy(best);
  }

  /** True while compile `id` is being prepared (its app is being seeded). */
  isPreparing(id: string): boolean {
    return this.preparations.has(id);
  }

  /** Project-relative paths of a compile (see compilePaths). */
  paths(id: string): CompilePaths {
    return compilePaths(id);
  }

  /** ProjectContext loaded from a compile's snapshot (for GET /api/resolved?compile=). Unknown id → 404. */
  async snapshotContext(id: string): Promise<ProjectContext> {
    this.require(id);
    const input = this.abs(compilePaths(id).input);
    if (!fs.existsSync(input)) throw new StoreError(404, `the snapshot of compile ${id} is missing`, `Expected ${compilePaths(id).input}/ — it may have been deleted.`);
    return (await new ProjectStore(input).loadContext()).ctx;
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  /**
   * Load every `agents/compiles/<id>/compile.json` (malformed ones are skipped). Records left queued or
   * running by a previous server become failed "interrupted (server restarted)".
   */
  async load(): Promise<void> {
    this.records.clear();
    this.latestId = null;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(this.abs(COMPILES_DIR), { withFileTypes: true });
    } catch {
      return;
    }
    // folders of compiles whose deletion was interrupted (what cannot be removed stays for the next start —
    // a leftover must never stop the server from starting)
    await Promise.all(entries.filter((e) => e.isDirectory() && e.name.startsWith(TRASH_PREFIX)).map((e) => tryRmrf(this.abs(`${COMPILES_DIR}/${e.name}`))));
    const builds = await fsp.readdir(this.abs(BUILDS_DIR), { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
    await Promise.all(builds.filter((e) => e.isDirectory() && e.name.startsWith(TRASH_PREFIX)).map((e) => tryRmrf(this.abs(`${BUILDS_DIR}/${e.name}`))));
    const loaded = await Promise.all(
      entries
        .filter((e) => e.isDirectory() && isCompileId(e.name))
        .map(async (e) => {
          try {
            return asRecord(JSON.parse(await fsp.readFile(this.abs(`${COMPILES_DIR}/${e.name}/${RECORD_FILE}`), 'utf8')), e.name);
          } catch {
            return null;
          }
        }),
    );
    const interrupted: string[] = [];
    const partialApps: string[] = [];
    for (const r of loaded) {
      if (!r) continue;
      if (r.state === 'queued' || r.state === 'running') {
        r.state = 'failed';
        r.summary = INTERRUPTED_SUMMARY;
        r.finishedAt = this.clock().toISOString();
        interrupted.push(r.id);
      }
      if (r.preparingFrom !== undefined) {
        // the server stopped while this compile's app was being seeded: the copy is incomplete
        delete r.preparingFrom;
        partialApps.push(this.abs(compilePaths(r.id).app));
        if (!interrupted.includes(r.id)) interrupted.push(r.id);
      }
      this.records.set(r.id, r);
    }
    await Promise.all(partialApps.map((app) => tryRmrf(app)));
    await Promise.all(interrupted.map((id) => this.commitChange(id)));
  }

  /**
   * Request a compile of `graph` (default: `.hlg` main — also for a blank name): unknown / invalid graph
   * → 400; allocate the id, snapshot `.hlg`, `graphs/`, `nodes/` into `input/`, write compile.json
   * (queued, HEAD commit), start seeding `app/` from `previous` (see the module header) and validate the
   * snapshot. The caller queues the agent's event once `ready` settles with outcome `ready`.
   */
  async request(graph?: string, now: Date = this.clock(), opts: CompileRequestOptions = {}): Promise<CompileRequestResult> {
    let name!: string;
    let id!: string;
    let previous: string | undefined;
    let seed: string | undefined;
    let record: CompileRecord;
    let seeding: ReturnType<CompileManager['prepare']> | undefined;
    let attachments = { reference: 0, embed: 0 };
    let held: string[] = [];
    let release: () => void = () => undefined;
    const asked = { message: opts.message };
    this.asking.add(asked);
    try {
      // *(agent compiles)* steps 1–3 under the save lock: a save is in the snapshot entirely or not at all
      await this.store.withSaveLock(async () => {
        name = typeof graph === 'string' && graph.trim() !== '' ? graph : await this.mainGraph();
        assertEntityName('graph', name);
        if (!entityFile(this.root, 'graph', name).exists) throw await this.store.unknownGraph(name, 400);
        await this.assertNotMap(name);
        if (opts.requireApp) await this.assertAppGraph(name);
        previous = this.previousFor(name)?.id;
        seed = previous !== undefined && !this.closed && isRealDir(this.abs(compilePaths(previous).app)) ? previous : undefined;
        // held until the record and its copy exist (remove() refuses a claimed compile)
        if (previous !== undefined) this.claim(previous, +1);
        id = await this.allocate(now);
        try {
          const input = this.abs(compilePaths(id).input);
          await this.snapshotFiles(input, name);
          ({ files: held, counts: attachments } = await this.closureAssets(input, name));
          release = this.store.holdAssets(held, id);
        } catch (err) {
          this.reserved.delete(id);
          await rmrf(this.abs(compilePaths(id).root));
          throw err;
        }
      });
      try {
        await this.copyAssets(this.abs(compilePaths(id).input), held);
      } catch (err) {
        this.reserved.delete(id);
        await rmrf(this.abs(compilePaths(id).root));
        throw err;
      } finally {
        release();
      }
      const commit = await this.git.head().catch(() => null);
      record = { id, graph: name, state: 'queued', requestedAt: now.toISOString(), commit };
      if (opts.by === 'agent') record.requestedBy = 'agent';
      if (opts.by === 'agent' && opts.reason) record.requestReason = opts.reason;
      if (opts.by === 'agent' && asked.message && (opts.mayQuote?.() ?? true)) record.requestMessage = asked.message;
      if (seed !== undefined) record.preparingFrom = seed;
      this.records.set(id, record);
      this.asking.delete(asked);
      if (previous !== undefined) this.previousOf.set(id, previous);
      this.reserved.delete(id);
      await this.commitChange(id);
      seeding = seed === undefined ? undefined : this.prepare(id, seed);
    } finally {
      this.asking.delete(asked);
      if (previous !== undefined) this.claim(previous, -1);
    }
    const paths = compilePaths(id);
    const waitsForEarlier = this.preparations.size > (seeding ? 1 : 0);

    const before = this.readyChain;
    const ready = (async (): Promise<CompilePreparation> => {
      const seeded = seeding ? await seeding : undefined;
      await before;
      const r = this.records.get(id);
      if (seeded?.kind === 'shutdown' || !r) return { outcome: 'withdrawn', reason: 'shutdown', record: r ? copy(r) : copy(record) };
      if (r.state === 'cancelled') return { outcome: 'withdrawn', reason: 'cancelled', record: copy(r) };
      const out: CompilePreparation = { outcome: 'ready', record: copy(r) };
      if (seeded?.kind === 'seeded') out.seededFrom = seed;
      if (seeded?.kind === 'failed') out.seedError = seeded.error;
      return out;
    })();
    this.readyChain = ready.catch(() => undefined);

    let all: Diagnostic[];
    try {
      const { ctx, diagnostics } = await new ProjectStore(this.abs(paths.input)).loadContext();
      all = diagnosticsForGraph([...diagnostics, ...validateProject(ctx)], ctx, name).map((d) => ({ ...d, message: sayTail(say, d.message) }));
    } catch (err) {
      // (never leave a copy running for a request that failed)
      if (seed !== undefined) await this.cancel(id).catch(() => undefined);
      throw err;
    }
    const result: CompileRequestResult = { record: copy(this.records.get(id) ?? record), paths, diagnostics: all, attachments, preparing: seeding !== undefined || waitsForEarlier, ready };
    if (previous !== undefined) result.previous = previous;
    if (seed !== undefined) result.seed = seed;
    return result;
  }

  /**
   * Delete a finished compile: `agents/compiles/<id>/` and `agents/compiles/build/<id>/` are moved aside
   * (renames — the record disappears at once), the record is dropped (`'removed'` is emitted), then the
   * folders are removed. Unknown → 404; queued / preparing / running / finishing, the latest build, a
   * compile being copied as a seed, or one already being deleted → 409.
   */
  async remove(id: string): Promise<{ removed: string[] }> {
    const r = this.require(id);
    if (r.state === 'queued' || r.state === 'running' || this.finishing.has(id)) {
      const what = this.preparations.has(id) ? 'still being prepared' : this.finishing.has(id) ? 'finishing' : `still ${r.state}`;
      throw new StoreError(409, `compile ${id} is ${what}`, 'Cancel it first (Compiles panel → Cancel compile), then delete it.');
    }
    if (this.latestBuild()?.id === id) {
      throw new StoreError(409, `compile ${id} is the latest build (served at /preview/latest/)`, 'Compile again — once a newer build has succeeded, this one can be deleted.');
    }
    for (const [target, prep] of this.preparations) {
      if (prep.from === id) throw new StoreError(409, `compile ${id} is being copied into compile ${target}`, `Try again once compile ${target} has been prepared (a few seconds).`);
    }
    if (this.claims.has(id)) {
      throw new StoreError(409, `compile ${id} is being copied into a new compile`, 'A compile that builds on it was just requested: try again in a few seconds.');
    }
    for (const other of this.records.values()) {
      if (other.state !== 'queued' && other.state !== 'running') continue;
      if ((this.previousOf.get(other.id) ?? other.seededFrom) !== id) continue;
      throw new StoreError(
        409,
        `compile ${id} is the previous compile of compile ${other.id}, which is still ${other.state}`,
        `The agent compares compile ${other.id} with it (its input and app). Delete it once compile ${other.id} has finished, or cancel compile ${other.id} first.`,
      );
    }
    if (this.deleting.has(id)) throw new StoreError(409, `compile ${id} is already being deleted`, 'Wait a moment and refresh the list.');
    this.deleting.add(id);
    try {
      await this.writes.get(id); // a pending compile.json write would re-create the folder
      const suffix = `${id}-${process.pid}-${randomBytes(4).toString('hex')}`;
      const paths = compilePaths(id);
      const buildDir = this.abs(paths.build);
      const buildTrash = this.abs(`${BUILDS_DIR}/${TRASH_PREFIX}${suffix}`);
      const rootDir = this.abs(paths.root);
      const rootTrash = this.abs(`${COMPILES_DIR}/${TRASH_PREFIX}${suffix}`);
      const removed: string[] = [];
      const trash: string[] = [];
      const moveAside = async (from: string, to: string): Promise<boolean> => {
        try {
          // (Windows: retried while a scanner / indexer holds a file for a moment; a program working in the
          // folder — a terminal, a dev server — keeps it locked: 409 below)
          await renameRetrying(from, to);
          return true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw new StoreError(409, `compile ${id} could not be deleted: ${(err as Error).message}`, 'A program may be using files in its folder (an editor, a terminal, a dev server): close it and try again.');
        }
      };
      const movedBuild = await moveAside(buildDir, buildTrash);
      if (movedBuild) trash.push(buildTrash);
      try {
        if (await moveAside(rootDir, rootTrash)) {
          trash.push(rootTrash);
          removed.push(paths.root);
        }
      } catch (err) {
        if (movedBuild) await renameRetrying(buildTrash, buildDir).catch(() => undefined);
        throw err;
      }
      if (movedBuild) removed.push(paths.build);
      this.records.delete(id);
      this.writes.delete(id);
      this.previousOf.delete(id);
      this.buildWarnings.delete(id);
      if (this.latestId === id) this.latestId = null;
      this.emit('removed', id);
      // (the compile is gone either way: what cannot be removed now goes at the next start, see load())
      await Promise.all(trash.map((t) => tryRmrf(t)));
      return { removed };
    } finally {
      this.deleting.delete(id);
      if (this.rewriteAfterDelete.delete(id) && this.records.has(id)) await this.commitChange(id).catch(() => undefined);
    }
  }

  /**
   * *(tracked prompts, spec §6.7)* Take `requestMessage` out of every record whose message is `line` (a message's first
   * line, `firstLineOf`; null: out of every record). Returns the changed `compile.json` paths and adds them to `changed`,
   * also when it rejects because one cannot be written; that record keeps its message, so the call can be repeated.
   */
  async forgetRequestMessage(line: string | null, changed: Set<string> = new Set()): Promise<string[]> {
    const wanted = line === null ? null : comparableLine(line);
    const matches = (message: string | undefined): boolean => message !== undefined && (wanted === null || sameLine(comparableLine(message), wanted));
    for (const asked of this.asking) if (matches(asked.message)) delete asked.message;
    const hit = [...this.records.values()].filter((r) => matches(r.requestMessage)).sort((a, b) => compareCompileIds(a.id, b.id));
    const fileOf = (r: CompileRecord): string => `${COMPILES_DIR}/${r.id}/${RECORD_FILE}`;
    const results = await Promise.allSettled(
      hit.map(async (r) => {
        const message = r.requestMessage;
        delete r.requestMessage;
        if (this.deleting.has(r.id)) {
          this.rewriteAfterDelete.add(r.id); // a write now would bring the folder back
          changed.add(fileOf(r));
          return;
        }
        try {
          await this.commitChange(r.id);
          changed.add(fileOf(r));
        } catch (err) {
          r.requestMessage = message;
          throw err;
        }
      }),
    );
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    return hit.map(fileOf);
  }

  /**
   * Server shutdown: stop every running seed copy (in-flight file operations settle first) and refuse
   * new seeds. Records are left as they are (see the module header). Idempotent.
   */
  async close(): Promise<void> {
    this.closed = true;
    const preps = [...this.preparations.values()];
    for (const p of preps) p.abort.abort(SHUTDOWN);
    await Promise.all(preps.map((p) => p.done));
  }

  /** Agent: `compile start`. queued → running (idempotent while running). */
  async start(id: string): Promise<CompileRecord> {
    const r = this.require(id);
    this.assertNotDeleting(r);
    this.assertPrepared(r);
    if (r.state === 'running') return copy(r);
    this.assertActive(r);
    this.markRunning(r);
    await this.commitChange(id);
    return copy(r);
  }

  /** Agent: `compile progress`. Text is trimmed; value (0..1) is clamped. A queued compile starts. */
  async progress(id: string, text: string, value?: number): Promise<CompileRecord> {
    const r = this.require(id);
    if (typeof text !== 'string') throw new StoreError(400, 'progress text must be a string');
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new StoreError(400, 'progress must be a number between 0 and 1');
    }
    this.assertNotDeleting(r);
    this.assertPrepared(r);
    this.assertActive(r);
    if (r.state !== 'running') this.markRunning(r);
    r.progress = value === undefined ? { text: text.trim() } : { text: text.trim(), value: Math.min(1, Math.max(0, value)) };
    await this.commitChange(id);
    return copy(r);
  }

  /**
   * Agent: `compile done`. `succeeded` requires `agents/compiles/build/<id>/index.html` (else 400 with a
   * hint) and replaces `build/latest` with a copy of the build. Done on a cancelled compile is a no-op.
   */
  async done(id: string, status: 'succeeded' | 'failed', summary?: string): Promise<CompileRecord> {
    const r = this.require(id);
    if (status !== 'succeeded' && status !== 'failed') throw new StoreError(400, `status must be "succeeded" or "failed", not ${JSON.stringify(status)}`);
    const pending = this.finishing.get(id);
    if (pending) {
      await pending;
      return this.done(id, status, summary);
    }
    if (r.state === 'cancelled') return copy(r);
    this.assertNotDeleting(r);
    this.assertPrepared(r);
    const resumed = isInterrupted(r);
    if ((r.state === 'succeeded' || r.state === 'failed') && !resumed) {
      if (r.state === status) return copy(r);
      throw new StoreError(409, `compile ${id} already finished (${r.state})`, 'Call wait for the next event.');
    }
    if (status === 'succeeded') {
      const paths = compilePaths(id);
      const index = this.abs(`${paths.build}/index.html`);
      if (!fs.statSync(index, { throwIfNoEntry: false })?.isFile()) {
        throw new StoreError(
          400,
          `compile ${id} has no build: ${paths.build}/index.html does not exist`,
          `Build the app into ${paths.build}/ with the shared toolchain (process/compile.md, "Build") so that ${paths.build}/index.html exists, then call "compile done ${id}" again — or report "compile done ${id} --failed --summary <why>".`,
        );
      }
      // "finishing" until the record says succeeded, so waiting calls see the final state
      let settle!: () => void;
      this.finishing.set(id, new Promise<void>((resolve) => (settle = resolve)));
      try {
        await this.latestLock.run(() => this.replaceLatest(id));
        // *(plugins)* loads from another site: scanned once, here (the transition), never failing the compile
        const warnings = externalLoadWarnings(id, scanBuildForExternalLoads(this.abs(paths.build)));
        if (warnings.length) this.buildWarnings.set(id, warnings);
        r.previewUrl = previewPath(id);
        this.finish(r, status, summary, resumed);
        this.latestId = id;
      } finally {
        this.finishing.delete(id);
        settle();
      }
    } else {
      this.finish(r, status, summary, resumed);
    }
    await this.commitChange(id);
    return copy(r);
  }

  /**
   * *(plugins)* The `external-load` warnings the succeeded `done` of compile `id` found (see the module header), handed
   * over once: [] afterwards, and for any other compile.
   */
  takeBuildWarnings(id: string): DiagnosticInput[] {
    const warnings = this.buildWarnings.get(id) ?? [];
    this.buildWarnings.delete(id);
    return warnings;
  }

  /**
   * UI: cancel a queued / running compile. Returns whether the state changed (false as well while a
   * successful `done` is copying the build). Unknown id → 404.
   */
  async cancel(id: string, opts: CompileCancelOptions = {}): Promise<boolean> {
    const r = this.require(id);
    if ((r.state !== 'queued' && r.state !== 'running') || this.finishing.has(id) || this.deleting.has(id)) return false;
    r.state = 'cancelled';
    r.finishedAt = this.clock().toISOString();
    if (typeof opts.summary === 'string' && opts.summary.trim()) r.summary = opts.summary.trim();
    const prep = this.preparations.get(id);
    if (prep) {
      delete r.preparingFrom;
      prep.abort.abort(CANCELLED);
    }
    // *(agent compiles)* in the same step as the state change: a wait arriving during the write gets no stale event
    opts.onCancelled?.();
    await this.commitChange(id);
    if (prep) await prep.done; // the partial app/ is gone and no event will be queued
    return true;
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  private abs(rel: string): string {
    return path.join(this.root, ...rel.split('/'));
  }

  private require(id: string): CompileRecord {
    const r = typeof id === 'string' && isCompileId(id) ? this.records.get(id) : undefined;
    if (!r) throw new StoreError(404, `unknown compile ${JSON.stringify(id)}`, 'List compiles with "compile list".');
    return r;
  }

  /** Count a request's claim on its `previous` compile up (+1) or down (-1). */
  private claim(id: string, delta: 1 | -1): void {
    const n = (this.claims.get(id) ?? 0) + delta;
    if (n > 0) this.claims.set(id, n);
    else this.claims.delete(id);
  }

  /** 409 while the compile is being deleted (an interrupted compile the agent tries to resume). */
  private assertNotDeleting(r: CompileRecord): void {
    if (!this.deleting.has(r.id)) return;
    throw new StoreError(409, `compile ${r.id} is being deleted`, `The user deleted it: stop working on compile ${r.id} and run tools/cmd/halugraph-client wait for the next event.`);
  }

  /** 409 while the compile's app is still being seeded (its event has not been queued yet). */
  private assertPrepared(r: CompileRecord): void {
    const prep = this.preparations.get(r.id);
    if (!prep) return;
    throw new StoreError(
      409,
      `compile ${r.id} is still being prepared`,
      `halugraph is copying the app of compile ${prep.from} into ${compilePaths(r.id).app}/. Its compile event arrives through tools/cmd/halugraph-client wait once the copy is done — wait for it.`,
    );
  }

  /**
   * Seed `app/` of compile `id` from compile `from` in the background. Settles (never rejects) with what
   * happened; the record is updated before it settles.
   */
  private prepare(id: string, from: string): Promise<{ kind: 'seeded' | 'cancelled' | 'shutdown' } | { kind: 'failed'; error: string }> {
    const abort = new AbortController();
    if (this.closed) abort.abort(SHUTDOWN); // close() ran while this request was on its way: copy nothing
    const app = this.abs(compilePaths(id).app);
    const task = (async () => {
      try {
        await copySeed(this.abs(compilePaths(from).app), app, { ...this.seedOptions, signal: abort.signal });
        if (!abort.signal.aborted) return { kind: 'seeded' as const };
      } catch (err) {
        if (!abort.signal.aborted) {
          await rmrf(app).catch(() => undefined);
          const message = err instanceof Error ? err.message : String(err);
          // *(M7)* a full disk / quota is named as such (spec §5.3; the copy runs after the 200, so no 507)
          return { kind: 'failed' as const, error: isDiskFullError(err) ? `the disk is full (${message})` : message };
        }
      }
      // aborted (possibly right after the copy finished)
      if (abort.signal.reason === SHUTDOWN) return { kind: 'shutdown' as const };
      await rmrf(app).catch(() => undefined);
      return { kind: 'cancelled' as const };
    })();
    const finished = task.then(async (res) => {
      const r = this.records.get(id);
      if (r && (res.kind === 'seeded' || res.kind === 'failed')) {
        if (r.state === 'cancelled') {
          // cancelled between the end of the copy and here: same result as a cancel during the copy
          await rmrf(app).catch(() => undefined);
          return { kind: 'cancelled' as const };
        }
        delete r.preparingFrom;
        if (res.kind === 'seeded') r.seededFrom = from;
        await this.commitChange(id).catch(() => undefined);
      }
      return res;
    });
    const done = finished.then(
      () => undefined,
      () => undefined,
    );
    this.preparations.set(id, { from, abort, done });
    void done.then(() => this.preparations.delete(id));
    return finished;
  }

  /** 409 unless the compile can still make progress (queued, running or interrupted). */
  private assertActive(r: CompileRecord): void {
    if (r.state === 'queued' || r.state === 'running' || isInterrupted(r)) return;
    // (the client command is spelled out here: instructions.ts imports this module)
    if (r.state === 'cancelled') {
      throw new StoreError(409, `compile ${r.id} was cancelled`, `The user cancelled it: stop working on compile ${r.id} and run tools/cmd/halugraph-client wait for the next event.`);
    }
    throw new StoreError(409, `compile ${r.id} already finished (${r.state})`, 'Run tools/cmd/halugraph-client wait for the next event.');
  }

  /** Set the final state of a compile (the caller persists it). */
  private finish(r: CompileRecord, status: 'succeeded' | 'failed', summary: string | undefined, resumed: boolean): void {
    r.state = status;
    r.finishedAt = this.clock().toISOString();
    if (typeof summary === 'string' && summary.trim()) r.summary = summary.trim();
    else if (resumed) delete r.summary;
  }

  private markRunning(r: CompileRecord): void {
    const resumed = isInterrupted(r);
    r.state = 'running';
    r.startedAt = r.startedAt && !resumed ? r.startedAt : this.clock().toISOString();
    if (resumed) {
      delete r.summary;
      delete r.finishedAt;
    }
  }

  private async mainGraph(): Promise<string> {
    try {
      return (await this.store.readHlg()).main;
    } catch {
      throw new StoreError(400, 'no graph given and the project has no .hlg main graph', 'Pass the graph name to compile.');
    }
  }

  /** Reserve a fresh id and create its folder (exclusive mkdir, so parallel requests never share one). */
  private async allocate(now: Date): Promise<string> {
    await fsp.mkdir(this.abs(COMPILES_DIR), { recursive: true });
    for (;;) {
      const id = compileId(now, (c) => this.records.has(c) || this.reserved.has(c) || fs.existsSync(this.abs(`${COMPILES_DIR}/${c}`)));
      this.reserved.add(id);
      try {
        await fsp.mkdir(this.abs(`${COMPILES_DIR}/${id}`));
        return id;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          this.reserved.delete(id);
          throw err;
        }
      }
    }
  }

  /**
   * Copy `.hlg`, `graphs/` (without the maps), `nodes/` (both without dotfiles / temp files) into `input`. The
   * attachments follow in copyAssets.
   */
  private async snapshotFiles(input: string, graph: string): Promise<void> {
    await fsp.mkdir(input, { recursive: true });
    const skipNoise = (rel: string) => !rel.split('/').some((s) => s.startsWith('.') || isTempFile(s));
    const hlg = path.join(this.root, HLG_FILE);
    if (fs.existsSync(hlg)) await fsp.copyFile(hlg, path.join(input, HLG_FILE));
    for (const dir of [GRAPHS_DIR, NODES_DIR]) {
      const src = path.join(this.root, dir);
      if (fs.existsSync(src)) await copyDir(src, path.join(input, dir), { filter: skipNoise });
      else await fsp.mkdir(path.join(input, dir), { recursive: true });
    }
    await this.dropMaps(input, graph);
  }

  /**
   * *(maps)* Remove the map files from the copied graphs in `input`, and the folders that held nothing else: a snapshot of
   * a project with maps equals one without, so the agent's diff of two snapshots never shows a map. A file too damaged to
   * tell counts as a map when a line of it says so, unless `graph` needs it.
   */
  private async dropMaps(input: string, graph: string): Promise<void> {
    const top = path.join(input, GRAPHS_DIR);
    const maps: string[] = [];
    const unclear: string[] = [];
    for (const entry of await fsp.readdir(top, { withFileTypes: true, recursive: true })) {
      if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
      const file = path.join(entry.parentPath, entry.name);
      const text = await fsp.readFile(file, 'utf8');
      // (cheap first: nearly every graph is without the word)
      if (!/kind/i.test(text)) continue;
      const { value, diagnostics } = parseGraphYaml(text);
      if (isMap(value)) maps.push(file);
      else if (MAP_LINE.test(text) && diagnostics.some((d) => d.severity === 'error')) unclear.push(file);
    }
    if (unclear.length > 0) {
      const { ctx } = await new ProjectStore(input).loadContext();
      const needed = new Set([...graphClosure(ctx, graph)].filter((name) => Object.hasOwn(ctx.graphs, name)).map((name) => entityFile(input, 'graph', name).abs));
      maps.push(...unclear.filter((file) => !needed.has(file)));
    }
    for (const file of maps) {
      await fsp.rm(file);
      for (let dir = path.dirname(file); dir !== top && (await fsp.readdir(dir)).length === 0; dir = path.dirname(dir)) await fsp.rmdir(dir);
    }
  }

  /**
   * The attachment files of `graph`'s closure, read from the copied graphs in `input` (spec §12): only content-addressed
   * paths (`isAssetPath`), each once, sorted — plus the closure's attachments by role.
   */
  private async closureAssets(input: string, graph: string): Promise<{ files: string[]; counts: { reference: number; embed: number } }> {
    const { ctx } = await new ProjectStore(input).loadContext();
    const files = new Set<string>();
    const counts = { reference: 0, embed: 0 };
    for (const g of graphClosure(ctx, graph)) {
      for (const node of getOwn(ctx.graphs, g)?.nodes ?? []) {
        for (const a of node.attachments ?? []) {
          counts[a.role === 'embed' ? 'embed' : 'reference']++;
          if (isAssetPath(a.file)) files.add(a.file);
        }
      }
    }
    return { files: [...files].sort(), counts };
  }

  /**
   * Attachment `files` → `input/assets/` (spec §12): only regular files (a symlink or folder posing as an asset is
   * never followed), cloned where the file system can (`COPYFILE_FICLONE`) and with the source's mtime — so the asset
   * facts cache knows them. Missing files are skipped: the snapshot's validation reports them (`missing-attachment`,
   * it lists `input/assets/`).
   */
  private async copyAssets(input: string, files: readonly string[]): Promise<void> {
    for (const file of files) {
      const src = path.join(this.root, ASSETS_DIR, path.posix.basename(file));
      const st = await fsp.lstat(src).catch(() => null);
      if (!st?.isFile()) continue;
      const dst = path.join(input, ASSETS_DIR, path.posix.basename(file));
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.copyFile(src, dst, fs.constants.COPYFILE_FICLONE);
      await fsp.utimes(dst, st.atimeMs / 1000, st.mtimeMs / 1000);
    }
  }

  /** *(maps)* 400 when graph `name` is a map, whoever asks. */
  private async assertNotMap(name: string): Promise<void> {
    if (!isMap((await this.store.readGraph(name))?.graph)) return;
    throw new StoreError(400, `"${name}" is a map; maps are never compiled`, 'Compile a graph with an App node: leave out the graph to compile the main graph.');
  }

  /**
   * *(agent compiles, spec §5.6 “Graph”)* 400 when graph `name` parses (no YAML error) and has no App node (`output`);
   * the hint names the graphs that have one. A graph that does not parse is not refused (its validation reports it).
   */
  private async assertAppGraph(name: string): Promise<void> {
    const doc = await this.store.readGraph(name);
    if (!doc || doc.diagnostics.some((d) => d.severity === 'error') || hasAppNode(doc.graph)) return;
    const apps: string[] = [];
    for (const g of await this.store.listGraphs()) {
      const other = await this.store.readGraph(g.name).catch(() => null);
      if (other && !other.diagnostics.some((d) => d.severity === 'error') && hasAppNode(other.graph)) apps.push(g.name);
    }
    const hint = apps.length
      ? `Graphs with an App node: ${apps.slice(0, 20).join(', ')}${apps.length > 20 ? ', …' : ''}. Leave out the graph to compile the main graph.`
      : 'No graph has an App node — tell the artist.';
    throw new StoreError(400, `graph "${name}" has no App node, so it cannot be compiled`, hint);
  }

  /** Replace build/latest with a copy of build/<id>: copy to a temp folder, then swap by renames. */
  private async replaceLatest(id: string): Promise<void> {
    const builds = this.abs(BUILDS_DIR);
    const latest = path.join(builds, LATEST_BUILD);
    const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`;
    const fresh = path.join(builds, `.latest-new-${suffix}`);
    const old = path.join(builds, `.latest-old-${suffix}`);
    try {
      await copyDir(path.join(builds, id), fresh, { linksInside: true }); // (M7) never a copy of what a link leads to outside
      const hadLatest = fs.existsSync(latest);
      // (Windows: the preview server may be reading a file of build/latest right now — retried)
      if (hadLatest) await renameRetrying(latest, old);
      try {
        await renameRetrying(fresh, latest);
      } catch (err) {
        if (hadLatest) await renameRetrying(old, latest).catch(() => undefined);
        throw err;
      }
    } finally {
      await Promise.all([rmrf(fresh), rmrf(old)]);
    }
  }

  /** Persist the record's current state (chained per id, latest wins) and emit 'change'. */
  private async commitChange(id: string): Promise<void> {
    const file = this.abs(`${COMPILES_DIR}/${id}/${RECORD_FILE}`);
    const prev = this.writes.get(id) ?? Promise.resolve();
    const next = prev.then(() => {
      const current = this.records.get(id);
      return current ? atomicWrite(file, `${JSON.stringify(current, null, 2)}\n`) : undefined;
    });
    this.writes.set(
      id,
      next.catch(() => undefined),
    );
    const r = this.records.get(id);
    if (r) this.emit('change', copy(r));
    await next;
  }
}
