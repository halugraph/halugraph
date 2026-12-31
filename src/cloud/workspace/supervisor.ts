/**
 * The workspace supervisor — `halugraph-cloud workspace` (M7, spec §13.1, §13.4, §13.8). It runs inside a
 * workspace as the user (docker: `0.0.0.0:7070` in the container's own network namespace; process backend:
 * `127.0.0.1:0`, a child of the gateway) and is the gateway's only way into the workspace:
 *
 *   /control/*         the control API of `SupervisorClient` (src/cloud/contracts.ts; README.md lists the routes)
 *   /p/<slug>/…        → the project server, 127.0.0.1:<port>     (HTTP streaming and WebSocket upgrades)
 *   /pv/<slug>/…       → its preview listener, 127.0.0.1:<pport>  (HTTP only)
 *
 * Every request — upgrades included — must carry `x-halugraph-workspace-key` equal to the key read from
 * `--key-file` (never from the environment); the comparison is constant-time, and a wrong or missing key gets
 * 403 with the connection closed, before anything else is looked at. Request targets are never normalised: a
 * `/p/` or `/pv/` target is proxied verbatim or refused (400), a control route is matched on the raw path, which
 * must be in its plain form (`controlTarget`).
 *
 * Bundles (pull, import) are saved to `~/.halugraph-tmp/bundle-XXXXXX/` on the home volume (not the /tmp tmpfs).
 * At start, the expired trash, staging folders a crash left in `~/projects` (`.import-*`, `.creating-*`,
 * `.template-*`) and old bundles are listed before the listener opens and removed in the background after it (a
 * large tree never delays readiness).
 *
 * `POST /control/projects/template` (spec §13.8 New project from a template) clones a template's repository into a
 * staging folder (templates.ts: the URL checked again, git with a clean environment, bounded in time and size, checked
 * like an import) and renames it into `~/projects/<slug>`. It is a route of its own — an older supervisor answers it
 * 405 without a code (the gateway's `outdated`) instead of making an empty project from a field it ignores. While a
 * clone runs its name is taken: a create, an import, a rename to or from it and a second clone into it answer 409
 * `exists` at once instead of waiting minutes behind the clone's lock (and running after the gateway gave up on them).
 *
 * `POST /control/projects/<slug>/site-archive {compile, maxFiles, maxBytes}` (spec §13.13 Publish) streams a succeeded
 * build as a site archive (siteArchive.ts): the build is resolved from the compile records on disk, so it needs no
 * project server (none is started), and nothing is written into the home. Every refusal is structured JSON (`code`,
 * `rule`, the numbers, an escaped path); its 404s always carry a `code`, so a 404 without one means a supervisor older
 * than the route (the gateway's `outdated`).
 *
 * *(M7, zip; spec §13.15)* Project archives: `GET /control/zip` → `{zip: 1}`; `POST /control/projects/<slug>/zip/check
 * {}` (projectZip.ts `checkProject`); `POST /control/projects/<slug>/zip {history, folder}` streams the `.zip`
 * (`streamProject`: the headers and the top folder at once, backpressure, at most 2 streams — 409 `busy`; a request
 * takes its slot before the history check —, the reading stops when the request closes; a rename or a trash of the
 * slug aborts its streams first, also one still in its history check: cut before the first byte); `POST /control/uploads`
 * saves a raw `.zip` (`application/zip`, ≤ 95 MiB) to `~/.halugraph-tmp/upload-XXXXXX/in.zip` (0600; a failed or cut
 * save removes its folder at once; unclaimed uploads go after 15 minutes and at start); `POST /control/projects/zip
 * {slug, name?, description?, upload, file}` makes the project (projects.ts `createFromZip`, zipImport.ts) under the
 * slug's lock in `~/projects/.upload-<slug>-<12 hex>` and removes the upload in every case. While a template or a `.zip`
 * makes a project its name is taken (`making`). Refusals of the codec are structured JSON (`{error, code, rule, …}`:
 * `zip-too-large` 413, `zip-invalid` / `not-a-project` 422, `history-unavailable` 409); the free text is for the
 * gateway's journal only.
 *
 * *(agent compiles, spec §13.5)* `PUT /control/disk {level, usedBytes, quotaBytes, hostLow, measuredAt}`: the gateway's
 * view of the disk (≤ 4 KiB, else 413; `asDiskState`, else 400 `bad-request`) is written to `disk.json` in a private folder made
 * with `mkdtemp` on /tmp at start (`hlg-disk-XXXXXX`, 0700; off the user's volume, so a full volume cannot block it):
 * one write at a time, through the folder opened `O_DIRECTORY | O_NOFOLLOW` (on Linux every name in it goes through
 * `/proc/self/fd/<fd>`: a link swapped in for the folder during a push is not followed either), into a fresh
 * `disk.json.tmp` (`O_EXCL | O_NOFOLLOW`, 0600; removed when a write fails) renamed over `disk.json` — a link or a
 * folder the workspace put at either name is removed, never followed; a folder that went away (or a link in its
 * place) is made again. Every project server gets the file's path (`ProjectServerSpec.diskStateFile`) and reads it for each
 * agent compile request (projectServer.ts). A push is not activity. The folder is removed at close.
 *
 * *(halugraph AI, spec §13.17 The supervisor)* `--ai-listen` (default `127.0.0.1:7078`, loopback only), `--ai-socket`
 * (`/run/halugraph/ai/gemini.sock`) and `--ai-dir` (`/tmp/halugraph-ai`); the defaults are the container's, so wsd's
 * command line names none of them. Before the ready line: when the socket's folder is there (a wsd that makes `ai/`),
 * the files' folder is made (0700; one that exists must be a real folder of this user, never a link — its files are
 * removed first; else halugraph AI is unavailable, logged), `ai.key` = `aiKeyOf(workspace key)` is written into it
 * (0600), and the forwarder (aiForward.ts) listens; a failure leaves halugraph AI out of this workspace, never the
 * supervisor. A project start whose options carry `ai` (`asStartOptions`, a bad field → 400) writes `opencode.json`
 * (0600) and the launcher `opencode` (0700) (aiOpencode.ts; the key again when it is missing) and gives the project
 * server their paths (`ProjectServerSpec.ai`); without `ai` the two files go and the spec has none. Every write goes
 * through the folder opened `O_DIRECTORY | O_NOFOLLOW` into a fresh temp file (`O_EXCL | O_NOFOLLOW`) renamed over the
 * name — a link the workspace put at a name is replaced, never followed —, a file that already holds the text and mode
 * is left alone, and the writes run one at a time.
 *
 * On SIGTERM (and `POST /control/shutdown`) every running template clone and `.zip` import is stopped (git's process
 * group killed, the staging folder removed) and every project server is stopped in parallel, then it exits (the
 * forwarder closes with it).
 */
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex, Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { rmrf } from '../../server/fsutil';
import { isValidSlug } from '../../shared/cloudNames';
import { isCompileIdText } from '../../shared/compileIds';
import { AI_DIR_IN_CONTAINER, AI_FORWARD_PORT, AI_SOCKET_IN_CONTAINER } from '../../shared/halugraphAi';
import { detectRunningInstance } from '../../server/instance';
import type { AiStartOptions, Clock, SupervisorActivity, SupervisorDiskState, SupervisorProject, TemplateSource } from '../contracts';
import { aiKeyOf } from '../aiKey';
import { isLoopbackHost, startAiForwarder, type AiForwarder } from './aiForward';
import { aiOpencodeConfig, aiOpencodeLauncher } from './aiOpencode';
import { templateRepoProblem } from '../templateRepo';
import { cloudCommand } from '../entry';
import { HttpError, readJsonBody, sendError, sendJson } from '../gateway/respond';
import { branchCommit, cloneBundle, openBundle, setTracking } from './gitOps';
import { emailHostOf, identityFromEnv, parseHostName, parseIdentity, seedGitConfig, seedHome, type WorkspaceIdentity } from './home';
import { ProjectDirs, ProjectError } from './projects';
import {
  BUNDLE_CONTENT_TYPE,
  DEFAULT_MAX_RUNNING_PROJECTS,
  MAX_BUNDLE_BYTES,
  MAX_CONTROL_BODY_BYTES,
  MAX_DISK_STATE_BYTES,
  MAX_RUNNING_PROJECTS_CAP,
  MAX_ZIP_UPLOAD_BYTES,
  SITE_ARCHIVE_CONTENT_TYPE,
  UPLOAD_ID_RE,
  ZIP_CONTENT_TYPE,
  USAGE_MAX_AGE_MS,
  WORKSPACE_KEY_HEADER,
  asActivityResponse,
  asDiskState,
  asGitOperation,
  asGitPullResult,
  asGitRemoteInfo,
  asStartOptions,
  checkBranch,
  isSha,
  isValidWorkspaceKey,
  keyMatches,
  maxIso,
  parseListen,
  utcStamp,
  type SupervisorUsage,
} from './protocol';
import { proxyHttp, proxyUpgrade, writeRawResponse } from './proxy';
import { SiteArchiveRefused, planSiteArchive, writeSiteArchive } from './siteArchive';
import type { TemplateLimits } from './templates';
import { ZIP_STEM_RE, ZIP_STREAM_LIMITS, type ZipWarning } from '../../shared/zipRules';
import { ZipRefusal } from '../zip/types';
import { isUploadFileName } from './client';
import { DEFAULT_ZIP_CODEC, DOWNLOAD_LIMITS, checkProject, historyProblemOf, streamProject, type DownloadLimits, type StreamHooks, type ZipCodec } from './projectZip';
import type { ZipImportCodec, ZipImportLimits } from './zipImport';
import { ProjectRunner, type CommandFor, type ProjectServerAi, type ProjectServerSpec, type RunningProject } from './runner';
import { CachedMeasure, walkUsage } from './usage';
import { isInside } from '../../server/paths';
import { SITE_NAMES_HEADER, parseSiteNames, type SiteNames } from '../../shared/siteNames';

export interface SupervisorOptions {
  home: string;
  host: string;
  port: number;
  /** The workspace key (from `--key-file`). */
  key: string;
  clock?: Clock;
  log?: (line: string) => void;
  /** `--max-running-projects` (default 4); a start request may lower or raise it within 1…64. */
  maxRunningProjects?: number;
  /** For the first-start `.gitconfig` (spec §13.4). */
  identity?: WorkspaceIdentity | null;
  /**
   * `--public-host`: a password user's `user.email` host (`<login>@<host>`, `parseHostName`); unknown (default) →
   * taken from the first project start's `publicOrigin`.
   */
  publicHost?: string | null;
  /** The skeleton copied into an empty home (default none; the CLI defaults to /etc/skel on Linux). */
  skelDir?: string | null;
  /** Base environment of project servers and git (default process.env); HOME is always the home. */
  env?: NodeJS.ProcessEnv;
  /** How a project server is started (default `cloudCommand`). */
  command?: CommandFor;
  readyTimeoutMs?: number;
  stopGraceMs?: number;
  /** Largest bundle accepted or produced (default 2 GiB; tests lower it). */
  maxBundleBytes?: number;
  /** Polling interval of the project server's pull operation (default 200 ms). */
  pollMs?: number;
  /** Called once `POST /control/shutdown` has been answered and everything stopped. */
  onShutdown?: () => void;
  /** The bounds of a template clone (default `TEMPLATE_LIMITS`; tests lower them). */
  templateLimits?: Partial<TemplateLimits>;
  /** *(M7, zip)* The codec of a download (default `src/cloud/zip/`; tests: a writer of their own). */
  zipCodec?: Partial<ZipCodec>;
  /** *(M7, zip)* The codec of an import (default `src/cloud/zip/`; tests: a fake reader and extractor). */
  zipImportCodec?: ZipImportCodec;
  /** *(M7, zip)* Limits of a download and of an import (tests lower them). */
  downloadLimits?: Partial<DownloadLimits>;
  zipImportLimits?: Partial<ZipImportLimits>;
  /** *(M7, zip)* Test hooks of every download stream. */
  zipHooks?: StreamHooks;
  /** *(M7, zip)* The largest upload saved (default `MAX_ZIP_UPLOAD_BYTES`, 95 MiB). */
  maxUploadBytes?: number;
  /** *(M7, zip)* An unclaimed upload is removed after this long (default 15 minutes), checked every `uploadSweepMs` (1 minute). */
  uploadKeepMs?: number;
  uploadSweepMs?: number;
  /** *(M7, zip)* Tests: how an upload's `in.zip` is opened (default: created 0600, `wx`) — a full disk is injected here. */
  openUploadFile?: (file: string) => Writable;
  /** *(agent compiles)* Where the private folder of `disk.json` is made (default `os.tmpdir()`, the /tmp tmpfs; tests: their own). */
  diskStateRoot?: string;
  /** *(agent compiles)* Test hooks of each disk state write (`DiskWriteHooks`): a swapped folder, a full /tmp. */
  diskWriteHooks?: DiskWriteHooks;
  /** *(halugraph AI, spec §13.17)* The forwarder and the OpenCode files (`--ai-*`); absent → none (tests). */
  ai?: SupervisorAiOptions;
  /** *(halugraph AI)* Test hooks of each write into the files' folder (a slow write). */
  aiWriteHooks?: { beforeWrite?: (name: string) => void | Promise<void> };
}

/** *(halugraph AI, spec §13.17 The supervisor)* `--ai-listen`, `--ai-socket` and `--ai-dir`. */
export interface SupervisorAiOptions {
  /** The forwarder: loopback only (127.0.0.0/8 or ::1); docker `127.0.0.1:7078`, the process backend `127.0.0.1:0`. */
  listen: { host: string; port: number };
  /** The workspace's own broker socket (absolute); its folder is wsd's `ai/` (no folder: an older wsd, or no user halugraph-ai then — no halugraph AI). */
  socketPath: string;
  /** The folder of `ai.key`, `opencode.json` and the launcher `opencode` (absolute). */
  dir: string;
}

/** *(halugraph AI, spec §13.17 The files)* The names in the files' folder. */
export const AI_KEY_FILE = 'ai.key';
export const AI_CONFIG_FILE = 'opencode.json';
export const AI_LAUNCHER_FILE = 'opencode';

/** *(agent compiles)* Test hooks of `writeDiskState`. */
export interface DiskWriteHooks {
  /** Runs once the private folder is checked, right before the state is written into it (a link swapped in here). */
  beforeWrite?: () => void | Promise<void>;
  /** How the state goes into the open temp file (default `fh.writeFile`): a full /tmp is injected here. */
  write?: (fh: fsp.FileHandle, data: string) => Promise<void>;
}

/** *(M7, zip)* An unclaimed upload is removed after 15 minutes (spec §13.15 In the workspace). */
export const UPLOAD_KEEP_MS = 15 * 60_000;

/** *(M7, zip)* The HTTP status of a structured `.zip` refusal. */
export function zipRefusalStatus(code: string): number {
  return code === 'zip-too-large' ? 413 : code === 'history-unavailable' ? 409 : 422;
}

/** How long a shutdown waits for running template clones to stop and clean up. */
const CLONE_STOP_WAIT_MS = 10_000;

/** The largest `maxFiles` and `maxBytes` a site-archive request may ask for (`publishing.max_site_files`, `max_site_mb`). */
export const SITE_ARCHIVE_MAX_FILES = 20_000;
export const SITE_ARCHIVE_MAX_BYTES = 1024 * 1024 * 1024;

/** The body of `POST /control/projects/<slug>/site-archive`, checked (a string is the problem). */
export function siteArchiveRequest(b: Record<string, unknown>): { compile: string; maxFiles: number; maxBytes: number } | string {
  for (const k of Object.keys(b)) if (k !== 'compile' && k !== 'maxFiles' && k !== 'maxBytes') return `unknown field ${JSON.stringify(k.slice(0, 40))}`;
  const { compile, maxFiles, maxBytes } = b;
  if (compile !== 'latest' && !isCompileIdText(compile)) return 'compile must be a compile id or "latest"';
  const whole = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= max;
  if (!whole(maxFiles, SITE_ARCHIVE_MAX_FILES)) return `maxFiles must be a whole number 1…${SITE_ARCHIVE_MAX_FILES}`;
  if (!whole(maxBytes, SITE_ARCHIVE_MAX_BYTES)) return `maxBytes must be a whole number 1…${SITE_ARCHIVE_MAX_BYTES}`;
  return { compile: compile as string, maxFiles, maxBytes };
}

export interface RunningSupervisor {
  port: number;
  /** *(halugraph AI)* The forwarder's port, or null: halugraph AI is unavailable in this workspace. */
  aiPort: number | null;
  /** Stop every project server, then the listener. */
  close(): Promise<void>;
  closed: Promise<void>;
}

const systemClock: Clock = { now: () => Date.now() };

/** Serializes work per key (a project slug); several keys are taken in a fixed order. */
class KeyedLocks {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(keys)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const take = async (i: number): Promise<T> => {
      if (i === sorted.length) return fn();
      const key = sorted[i];
      const prev = this.tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((r) => (release = r));
      const tail = prev.then(() => mine);
      this.tails.set(key, tail);
      await prev.catch(() => undefined);
      try {
        return await take(i + 1);
      } finally {
        release();
        if (this.tails.get(key) === tail) this.tails.delete(key);
      }
    };
    return take(0);
  }
}

/** JSON request to a project server on loopback (≤ `maxBytes` answer, JSON only). */
function localJson(port: number, method: string, urlPath: string, body: unknown, timeoutMs: number, maxBytes = 1024 * 1024): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { host: `127.0.0.1:${port}`, accept: 'application/json' };
    if (text !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(text));
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, agent: false, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) {
          req.destroy(new Error('the project server answered too much'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        if (!/^application\/json\b/i.test(String(res.headers['content-type'] ?? ''))) return reject(new Error(`the project server answered ${res.statusCode} without JSON`));
        try {
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown });
        } catch {
          reject(new Error('the project server answered invalid JSON'));
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('the project server did not answer in time')));
    req.on('error', reject);
    req.end(text);
  });
}

/** The private folder of the home that holds bundles while a pull or an import reads them (never the /tmp tmpfs). */
export const BUNDLE_TMP_DIR = '.halugraph-tmp';
/**
 * The temp folders made inside it (`mkdtemp` adds six characters): bundles, *(M7, zip)* uploads (`upload-XXXXXX`) and an
 * import's scratch folders (`ignore-XXXXXX`); only these are swept at start.
 */
const BUNDLE_TMP_RE = /^(?:bundle|upload|ignore)-[A-Za-z0-9]{6}$/;

const openBundleFile = (file: string): Writable => fs.createWriteStream(file, { mode: 0o600, flags: 'wx' });

/**
 * Save a request body to `file` (0600, created), at most `max` bytes (413 before or while reading); 400 when
 * empty. Every failure of the destination — it cannot be opened, a write fails, also while waiting for 'drain' —
 * rejects (finding #19: an unhandled 'error' crashed the supervisor, a missed 'close' hung the route); a full
 * disk or quota (ENOSPC / EDQUOT) is 507 `full`. The request is read but never destroyed, so a refusal can
 * still be answered.
 */
export async function saveBody(req: Readable & { headers?: IncomingHttpHeaders }, file: string, max: number, open: (file: string) => Writable = openBundleFile): Promise<number> {
  const declared = Number(req.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > max) throw new HttpError(413, `the bundle is larger than ${max} bytes`);
  const out = open(file);
  // listens for 'error' from now on (no unhandled error) and settles even when the stream already closed
  const done = finished(out);
  done.catch(() => undefined); // handled here; awaited below (an error while the body is still arriving is no unhandled rejection)
  let n = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      n += chunk.length;
      if (n > max) throw new HttpError(413, `the bundle is larger than ${max} bytes`);
      if (!out.write(chunk)) await Promise.race([once(out, 'drain'), done]);
    }
    out.end();
    await done;
  } catch (err) {
    out.destroy();
    await done.catch(() => undefined);
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOSPC' || code === 'EDQUOT') throw new HttpError(507, 'the workspace is full: the bundle does not fit', 'Free some space (empty the trash, remove old builds), then try again.', 'full');
    throw err;
  }
  if (n === 0) throw new HttpError(400, 'the bundle is empty');
  return n;
}

/**
 * `~/<name>` as a private (0700) real folder: made when missing; anything else there (a link, a file) is moved
 * aside to `~/<name>.broken-<yyyymmddThhmmssZ>[-n]` — never followed, never deleted.
 */
async function privateHomeDir(home: string, name: string, now: number, log: (line: string) => void): Promise<string> {
  const dir = path.join(home, name);
  const st = await fsp.lstat(dir).catch(() => null);
  if (st?.isDirectory()) {
    if ((st.mode & 0o077) !== 0) await fsp.chmod(dir, 0o700);
    return dir;
  }
  if (st) {
    const base = `${name}.broken-${utcStamp(now)}`;
    let aside = base;
    for (let n = 2; await fsp.lstat(path.join(home, aside)).catch(() => null); n++) aside = `${base}-${n}`;
    await fsp.rename(dir, path.join(home, aside));
    log(`supervisor: ~/${name} was no folder (a link or a file); moved aside to ~/${aside}`);
  }
  await fsp.mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err;
  });
  const again = await fsp.lstat(dir);
  if (!again.isDirectory()) throw new Error(`~/${name} is not a folder`);
  return dir;
}

/**
 * The request target of a control route, matched raw (finding #18, spec §13.1: the supervisor never normalises):
 * origin-form only, and the path part without a backslash, a `%`-escape, a `#`, an empty or a dot segment. The
 * query may hold escapes (branch names). Null → 400.
 */
export function controlTarget(rawUrl: string): { path: string; query: string } | null {
  if (!rawUrl.startsWith('/')) return null;
  const q = rawUrl.indexOf('?');
  const p = q < 0 ? rawUrl : rawUrl.slice(0, q);
  if (/[\\%#]/.test(p) || p.includes('//')) return null;
  if (p.split('/').some((seg) => seg === '.' || seg === '..')) return null;
  return { path: p, query: q < 0 ? '' : rawUrl.slice(q + 1) };
}

/** `/p/<slug>…` or `/pv/<slug>…` → [kind, slug, the upstream path with the query], forwarded verbatim; else null. */
export function proxyTarget(rawUrl: string): { kind: 'p' | 'pv'; slug: string; path: string } | null {
  const m = /^\/(p|pv)\/([^/?#]+)(.*)$/s.exec(rawUrl);
  if (!m || !isValidSlug(m[2])) return null;
  let rest = m[3];
  if (rest === '' || rest.startsWith('?')) rest = `/${rest}`;
  if (!rest.startsWith('/')) return null;
  return { kind: m[1] as 'p' | 'pv', slug: m[2], path: rest };
}

/** True for a target under `/p/` or `/pv/`: it is proxied or refused, never routed to `/control`. */
const isProxyPath = (rawUrl: string): boolean => rawUrl.startsWith('/p/') || rawUrl.startsWith('/pv/');

function errorExtras(err: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const e = err as { running?: unknown; pid?: unknown };
  if (Array.isArray(e.running)) out.running = e.running;
  if (typeof e.pid === 'number') out.pid = e.pid;
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms).unref());
}

/** *(agent compiles)* The disk state's file name in the supervisor's private folder (spec §13.5). */
export const DISK_STATE_FILE = 'disk.json';

/** *(agent compiles)* How the private folder of `disk.json` is opened: a real folder only, never through a link. */
const DISK_DIR_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

/**
 * *(agent compiles)* The name every write of the disk state goes through: on Linux the open folder itself
 * (`/proc/self/fd/<fd>`), so a link swapped in for `dir` after it was opened is never followed; elsewhere (macOS:
 * `halugraph-cloud dev` only — cloud mode is Linux-only, spec §13) the folder's path.
 */
export function diskFolderName(platform: string, fd: number, dir: string): string {
  return platform === 'linux' ? `/proc/self/fd/${fd}` : dir;
}

/**
 * *(agent compiles)* `dir` opened as this process's own private (0700) real folder (`O_DIRECTORY | O_NOFOLLOW`): made
 * when missing; a link or a file in its place is removed (never followed), a folder of another owner refused, a mode
 * changed back to 0700. A folder the workspace made unreadable (0300, 0000) is not repaired: the open fails, the push
 * answers 500 until the workspace restarts, and the gate falls back to `statfs` (spec §13.5).
 */
async function openPrivateDir(dir: string): Promise<fsp.FileHandle> {
  let dh: fsp.FileHandle;
  try {
    dh = await fsp.open(dir, DISK_DIR_FLAGS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ELOOP' && code !== 'ENOTDIR') throw err;
    // a link or a file (ENOTDIR on Linux; ELOOP for a link on macOS): removed, never followed
    if (code !== 'ENOENT') await fsp.unlink(dir);
    await fsp.mkdir(dir, { mode: 0o700 });
    dh = await fsp.open(dir, DISK_DIR_FLAGS);
  }
  try {
    const st = await dh.stat();
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
    if ((st.mode & 0o777) !== 0o700) await dh.chmod(0o700); // whatever the umask
    return dh;
  } catch (err) {
    await dh.close().catch(() => undefined);
    throw err;
  }
}

/**
 * *(agent compiles)* Write `state` to `<dir>/disk.json` atomically, through the open folder (`diskFolderName`): a fresh
 * temp file (`O_CREAT | O_EXCL | O_NOFOLLOW`, 0600; whatever is at its name — a link, a folder — is removed first)
 * renamed over the file (a link there is replaced, not followed; a folder there is removed first, else no write could
 * ever replace it). A write, chmod or rename that fails (a full /tmp) removes the temp file. `fsp.rm` never follows a
 * link, also not inside a folder it removes. The caller runs one write at a time.
 */
async function writeDiskState(dir: string, state: SupervisorDiskState, hooks: DiskWriteHooks = {}): Promise<void> {
  const dh = await openPrivateDir(dir);
  try {
    await hooks.beforeWrite?.();
    const file = path.join(diskFolderName(process.platform, dh.fd, dir), DISK_STATE_FILE);
    const tmp = `${file}.tmp`;
    await fsp.rm(tmp, { recursive: true, force: true });
    const fh = await fsp.open(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      try {
        await (hooks.write ?? ((h, data) => h.writeFile(data)))(fh, JSON.stringify(state));
        await fh.chmod(0o600);
      } finally {
        await fh.close();
      }
      if ((await fsp.lstat(file).catch(() => null))?.isDirectory()) await fsp.rm(file, { recursive: true, force: true });
      await fsp.rename(tmp, file);
    } catch (err) {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  } finally {
    await dh.close().catch(() => undefined);
  }
}

/**
 * *(halugraph AI)* The files' folder opened as this process's own real folder (`O_DIRECTORY | O_NOFOLLOW`: a link or a
 * file in its place fails), a folder of another owner refused, its mode set back to 0700.
 */
async function openAiDir(dir: string): Promise<fsp.FileHandle> {
  const dh = await fsp.open(dir, DISK_DIR_FLAGS);
  try {
    const st = await dh.stat();
    if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
    if ((st.mode & 0o777) !== 0o700) await dh.chmod(0o700);
    return dh;
  } catch (err) {
    await dh.close().catch(() => undefined);
    throw err;
  }
}

/**
 * *(halugraph AI, spec §13.17 The supervisor)* The files' folder at start: made (0700) when missing; one that exists
 * must be a real folder (never a link) of this user, and whatever is in it goes (an earlier run's key and files).
 * Anything else throws: halugraph AI is then unavailable, and nothing there is touched.
 */
async function prepareAiDir(dir: string): Promise<void> {
  const st = await fsp.lstat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (st === null) await fsp.mkdir(dir, { mode: 0o700 });
  else if (!st.isDirectory()) throw new Error(`${dir} is a link or a file, not a folder`);
  const dh = await openAiDir(dir);
  try {
    const base = diskFolderName(process.platform, dh.fd, dir);
    for (const name of await fsp.readdir(base)) await fsp.rm(path.join(base, name), { recursive: true, force: true });
  } finally {
    await dh.close().catch(() => undefined);
  }
}

/** *(halugraph AI)* Whether `file` (never through a link) is already a regular file of this user with exactly `text` and `mode`. */
async function holdsText(file: string, text: string, mode: number): Promise<boolean> {
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || (st.mode & 0o777) !== mode || st.size !== Buffer.byteLength(text)) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return (await fh.readFile('utf8')) === text;
  } catch {
    return false;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * *(halugraph AI)* Write `<dir>/<name>` (`mode`) unless it holds `text` already → whether it was written. Through the
 * open folder (`diskFolderName`) into a fresh temp file (`O_CREAT | O_EXCL | O_NOFOLLOW`; whatever is at its name goes
 * first) renamed over the name: a link there is replaced, never followed; a folder there is removed first.
 */
async function writeAiFile(dir: string, name: string, text: string, mode: number, hooks: SupervisorOptions['aiWriteHooks']): Promise<boolean> {
  const dh = await openAiDir(dir);
  try {
    const file = path.join(diskFolderName(process.platform, dh.fd, dir), name);
    if (await holdsText(file, text, mode)) return false;
    await hooks?.beforeWrite?.(name);
    const tmp = `${file}.tmp`;
    await fsp.rm(tmp, { recursive: true, force: true });
    const fh = await fsp.open(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
    try {
      try {
        await fh.writeFile(text);
        await fh.chmod(mode);
      } finally {
        await fh.close();
      }
      if ((await fsp.lstat(file).catch(() => null))?.isDirectory()) await fsp.rm(file, { recursive: true, force: true });
      await fsp.rename(tmp, file);
    } catch (err) {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    return true;
  } finally {
    await dh.close().catch(() => undefined);
  }
}

/** *(halugraph AI)* Remove `<dir>/<name>…` (never through a link: `rm` removes a link itself). */
async function removeAiFiles(dir: string, names: readonly string[]): Promise<void> {
  const dh = await openAiDir(dir);
  try {
    const base = diskFolderName(process.platform, dh.fd, dir);
    for (const name of names) await fsp.rm(path.join(base, name), { recursive: true, force: true });
  } finally {
    await dh.close().catch(() => undefined);
  }
}

export async function startSupervisor(o: SupervisorOptions): Promise<RunningSupervisor> {
  if (!isValidWorkspaceKey(o.key)) throw new Error('the workspace key is missing or malformed');
  const clock = o.clock ?? systemClock;
  const log = o.log ?? (() => undefined);
  const home = path.resolve(o.home);
  const env: NodeJS.ProcessEnv = { ...(o.env ?? process.env), HOME: home };
  delete env.HALUGRAPH_USER_ID;
  delete env.HALUGRAPH_USER_LOGIN;
  delete env.HALUGRAPH_USER_NAME;
  const maxBundle = o.maxBundleBytes ?? MAX_BUNDLE_BYTES;
  const defaultLimit = Math.min(MAX_RUNNING_PROJECTS_CAP, Math.max(1, o.maxRunningProjects ?? DEFAULT_MAX_RUNNING_PROJECTS));
  const pollMs = o.pollMs ?? 200;
  // (agent compiles) one disk state write at a time (the folder is made right before the listener opens)
  let diskWrites: Promise<void> = Promise.resolve();
  // (halugraph AI) the forwarder and its files' folder, once ready (null: unavailable); one write of the files at a time
  let ai: { dir: string; forwarder: AiForwarder; baseUrl: string } | null = null;
  let aiWrites: Promise<unknown> = Promise.resolve();
  const aiKeyText = `${aiKeyOf(o.key)}\n`;

  const seeded = await seedHome({ home, identity: o.identity ?? null, skelDir: o.skelDir ?? null, emailHost: o.publicHost ?? null, now: clock.now() });
  if (seeded.movedAside) log(`supervisor: ~/projects was no folder inside the home (a file or a link); moved aside to ~/${seeded.movedAside}, a new ~/projects made`);
  // a password user's ~/.gitconfig needs the public host (user.email <login>@<host>, spec §13.4): without
  // --public-host it comes with the first project start, before that project server (and any terminal) runs. One at
  // a time; a failure is logged, never fatal to the start, and tried again at the next one.
  let gitconfigPending = seeded.needsEmailHost === true && o.identity ? o.identity : null;
  let gitconfigChain: Promise<void> = Promise.resolve();
  const seedGitconfigAtStart = (publicOrigin: string): Promise<void> => {
    if (!gitconfigPending) return Promise.resolve();
    gitconfigChain = gitconfigChain.then(async () => {
      const identity = gitconfigPending;
      if (!identity) return;
      const host = emailHostOf(publicOrigin);
      if (!host) return void log(`supervisor: no host name in the public origin ${JSON.stringify(publicOrigin)}; ~/.gitconfig not written`);
      try {
        if (await seedGitConfig({ home, identity, emailHost: host })) log(`supervisor: ~/.gitconfig written (user.email ${identity.login}@${host})`);
        gitconfigPending = null;
      } catch (err) {
        log(`supervisor: ~/.gitconfig could not be written (tried again at the next project start): ${(err as Error).message}`);
      }
    });
    return gitconfigChain;
  };
  const dirs = new ProjectDirs({ home, clock, env });
  const runner = new ProjectRunner({ clock, log, env, command: o.command ?? ((sub) => cloudCommand(sub)), readyTimeoutMs: o.readyTimeoutMs, stopGraceMs: o.stopGraceMs });
  const locks = new KeyedLocks();
  let ownActivityAt: string | null = null;
  let shutdownRequested = false;
  /** Aborted when the supervisor closes: running template clones stop (and remove their staging folders). */
  const closingSignal = new AbortController();
  const clones = new Set<Promise<unknown>>();
  /** The names template clones and `.zip` imports are being made into (taken until they end, see the module header). */
  const making = new Map<string, 'template' | 'upload'>();
  const refuseCloning = (...slugs: string[]): void => {
    const slug = slugs.find((s) => making.has(s));
    if (slug !== undefined) throw new ProjectError(409, `a project named "${slug}" is being made from ${making.get(slug) === 'upload' ? 'a .zip' : 'a template'}`, 'exists', 'Choose another name.');
  };
  // *(M7, zip)* download streams (≤ 2) and the abort of each slug's streams (a rename, a trash)
  const zipCodec: ZipCodec = { ...DEFAULT_ZIP_CODEC, ...o.zipCodec };
  const downloadLimits: DownloadLimits = { ...DOWNLOAD_LIMITS, ...o.downloadLimits };
  const zipStreams = new Map<string, Set<AbortController>>();
  let zipStreamCount = 0;
  const abortZipStreams = (...slugs: string[]): void => {
    for (const slug of slugs) for (const ac of zipStreams.get(slug) ?? []) ac.abort();
  };
  /** Saved uploads (id → when), until a project claims them; unclaimed ones go after `uploadKeepMs`. */
  const uploads = new Map<string, { at: number; claimed: boolean }>();
  const noteActivity = (): void => {
    ownActivityAt = new Date(clock.now()).toISOString();
  };

  // leftovers of an earlier run (a crash in an import or a create, bundles of a pull) are listed now, before the
  // listener can start new ones, and removed — like the expired trash — in the background once it listens: a large
  // tree must never hold up the gateway's readiness wait (findings #48, #49)
  const bundleRoot = (): Promise<string> => privateHomeDir(home, BUNDLE_TMP_DIR, clock.now(), log);
  const bundleLeftovers = await bundleRoot()
    .then((root) => fsp.readdir(root))
    .then((names) => names.filter((n) => BUNDLE_TMP_RE.test(n)).map((n) => path.join(home, BUNDLE_TMP_DIR, n)))
    .catch((err: Error) => {
      log(`supervisor: ~/${BUNDLE_TMP_DIR} cannot be prepared: ${err.message}`);
      return [] as string[];
    });
  const stagingLeftovers = await dirs.stagingLeftovers();
  const purge = (): Promise<void> =>
    dirs.purgeTrash().then(
      (removed) => void (removed.length && log(`supervisor: purged ${removed.length} trash entr${removed.length === 1 ? 'y' : 'ies'} older than 7 days`)),
      (err: Error) => log(`supervisor: trash purge failed: ${err.message}`),
    );
  const purgeTimer = setInterval(() => void purge(), 60 * 60 * 1000);
  purgeTimer.unref();
  // (M7, zip) unclaimed uploads go after 15 minutes
  const uploadKeepMs = o.uploadKeepMs ?? UPLOAD_KEEP_MS;
  const uploadTimer = setInterval(() => {
    for (const [id, u] of uploads) {
      if (u.claimed || clock.now() - u.at <= uploadKeepMs) continue;
      uploads.delete(id);
      void fsp.rm(path.join(home, BUNDLE_TMP_DIR, id), { recursive: true, force: true }).then(
        () => log(`supervisor: removed the unclaimed upload ~/${BUNDLE_TMP_DIR}/${id}`),
        (err: Error) => log(`supervisor: removing ~/${BUNDLE_TMP_DIR}/${id} failed: ${err.message}`),
      );
    }
  }, o.uploadSweepMs ?? 60_000);
  uploadTimer.unref();

  const usage = new CachedMeasure<SupervisorUsage>(clock, USAGE_MAX_AGE_MS, async () => {
    const seen = new Set<string>();
    const projects: SupervisorUsage['projects'] = [];
    for (const p of await dirs.list()) {
      const compilesDir = path.join(p.root, 'agents', 'compiles');
      const real = await fsp.realpath(compilesDir).catch(() => null);
      const compiles = real && isInside(real, p.root) ? await walkUsage(compilesDir, seen) : { bytes: 0 };
      const rest = await walkUsage(p.root, seen);
      projects.push({ slug: p.slug, bytes: compiles.bytes + rest.bytes, compilesBytes: compiles.bytes });
    }
    const trash = await walkUsage(dirs.trashDir, seen);
    return { projects, trashBytes: trash.bytes, measuredAt: new Date(clock.now()).toISOString() };
  });

  const projectInfo = async (slug: string): Promise<SupervisorProject | null> => {
    const root = await dirs.resolve(slug);
    if (!root) return null;
    return toProject(slug, await dirs.readName(root), runner.get(slug));
  };
  const toProject = (slug: string, name: string | undefined, r: RunningProject | null): SupervisorProject => {
    const p: SupervisorProject = { slug, running: r !== null };
    if (name !== undefined) p.name = name;
    if (r) Object.assign(p, { port: r.port, previewPort: r.previewPort, terminalToken: r.terminalToken, startedAt: r.startedAt });
    return p;
  };
  const mustResolve = async (slug: string): Promise<string> => {
    const root = await dirs.resolve(slug);
    if (!root) throw new ProjectError(404, `no project named "${slug.slice(0, 60)}"`, 'not-found');
    return root;
  };
  /** 409 when a server started from a terminal runs for the project (spec §13.1). */
  const refuseIfRunningElsewhere = async (slug: string, root: string): Promise<void> => {
    if (runner.get(slug)) return;
    const { running } = await detectRunningInstance(root);
    if (running) {
      throw Object.assign(new ProjectError(409, `already running from a terminal (pid ${running.pid}) — stop it with \`halugraph stop ~/projects/${slug}\``, 'running-elsewhere'), { pid: running.pid });
    }
  };
  const mustRun = (slug: string): RunningProject => {
    const r = runner.get(slug);
    if (!r) throw new ProjectError(409, `the project "${slug}" is not running`, 'not-running', 'Open the project first.');
    return r;
  };
  /** A private temp folder for one bundle, on the home volume (`~/.halugraph-tmp/bundle-XXXXXX`). */
  const tmpDir = async (): Promise<string> => fsp.mkdtemp(path.join(await bundleRoot(), 'bundle-'));

  /**
   * *(halugraph AI, spec §13.17 The files)* The OpenCode files of a project start (one write at a time): with `opts`
   * the key (again when missing), `opencode.json` and the launcher — each written only when its text differs — and
   * their paths for the project server; without, the two files go. A folder removed meanwhile is made again; any
   * failure (a link put in the folder's place) leaves halugraph AI out of this start, logged, never the start itself.
   */
  /** *(brands, spec §13.18)* The site's names, as the gateway's last request gave them; null: halugraph. */
  let names: SiteNames | null = null;
  const aiFilesFor = (opts: AiStartOptions | undefined): Promise<ProjectServerAi | undefined> => {
    const job = aiWrites.then(async (): Promise<ProjectServerAi | undefined> => {
      if (!ai) return undefined;
      const { dir, baseUrl } = ai;
      try {
        const there = (await fsp.lstat(dir).catch(() => null)) !== null;
        if (!opts) {
          // a folder that is gone has nothing to remove
          if (there) await removeAiFiles(dir, [AI_CONFIG_FILE, AI_LAUNCHER_FILE]);
          return undefined;
        }
        const opencodeConfig = path.join(dir, AI_CONFIG_FILE);
        const launcher = path.join(dir, AI_LAUNCHER_FILE);
        const config = aiOpencodeConfig({
          model: opts.model,
          baseUrl,
          keyFile: path.join(dir, AI_KEY_FILE),
          thinking: opts.thinking,
          contextTokens: opts.contextTokens,
          maxOutputTokens: opts.maxOutputTokens,
          ...(opts.price !== undefined ? { price: opts.price } : {}),
          ...(opts.models !== undefined ? { models: opts.models } : {}),
          ...(opts.local !== undefined ? { local: opts.local } : {}),
          ...(names ? { aiName: names.aiName } : {}),
        });
        const script = aiOpencodeLauncher({
          configPath: opencodeConfig,
          model: opts.model,
          ...(opts.models !== undefined ? { models: opts.models } : {}),
          ...(opts.local !== undefined ? { local: opts.local } : {}),
          baseUrl,
          keyFile: path.join(dir, AI_KEY_FILE),
          ...(names ? { aiName: names.aiName } : {}),
        });
        if (!there) await fsp.mkdir(dir, { mode: 0o700 });
        await writeAiFile(dir, AI_KEY_FILE, aiKeyText, 0o600, o.aiWriteHooks);
        await writeAiFile(dir, AI_CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`, 0o600, o.aiWriteHooks);
        await writeAiFile(dir, AI_LAUNCHER_FILE, script, 0o700, o.aiWriteHooks);
        return { model: opts.model, ...(opts.models !== undefined ? { models: opts.models.map((m) => m.model) } : {}), ...(opts.local !== undefined ? { local: { model: opts.local.model, name: opts.local.name } } : {}), opencodeConfig, launcher };
      } catch (err) {
        log(`supervisor: ai: the OpenCode files could not be written (${(err as Error).message}); this project start has no halugraph AI`);
        return undefined;
      }
    });
    aiWrites = job.catch(() => undefined);
    return job;
  };

  // ---- routes ---------------------------------------------------------------

  type Handler = (req: IncomingMessage, res: ServerResponse, params: string[], url: URL) => Promise<void>;
  const routes: { method: string; re: RegExp; handle: Handler }[] = [];
  const route = (method: string, re: RegExp, handle: Handler): void => void routes.push({ method, re, handle });
  const json = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const body = await readJsonBody(req, MAX_CONTROL_BODY_BYTES);
    if (body === undefined) return {};
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'expected a JSON object');
    return body as Record<string, unknown>;
  };

  route('GET', /^\/control\/projects$/, async (_req, res) => {
    const list = await dirs.list();
    sendJson(res, 200, { projects: list.map((p) => toProject(p.slug, p.name, runner.get(p.slug))) });
  });

  route('POST', /^\/control\/projects$/, async (req, res) => {
    const b = await json(req);
    if (typeof b.slug !== 'string' || !isValidSlug(b.slug)) throw new ProjectError(400, 'invalid project name', 'bad-request');
    if (b.name !== undefined && (typeof b.name !== 'string' || b.name.length > 200)) throw new ProjectError(400, 'invalid name', 'bad-request');
    if (b.description !== undefined && (typeof b.description !== 'string' || b.description.length > 10_000)) throw new ProjectError(400, 'invalid description', 'bad-request');
    const slug = b.slug;
    refuseCloning(slug);
    await locks.run([slug], () => dirs.create(slug, { name: b.name as string | undefined, description: b.description as string | undefined }));
    noteActivity();
    usage.invalidate();
    sendJson(res, 200, await projectInfo(slug));
  });

  route('POST', /^\/control\/projects\/import$/, async (req, res, _p, url) => {
    const slug = url.searchParams.get('slug') ?? '';
    const branch = url.searchParams.get('branch') ?? '';
    if (!isValidSlug(slug)) throw new ProjectError(400, 'invalid project name', 'bad-request');
    if (!checkBranch(branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
    const tmp = await tmpDir();
    try {
      const bundle = path.join(tmp, 'in.bundle');
      await saveBody(req, bundle, maxBundle);
      refuseCloning(slug);
      await locks.run([slug], async () => {
        const entry = dirs.entryPath(slug);
        const taken = async (): Promise<boolean> => fsp.lstat(entry).then(() => true, () => false);
        if (await taken()) throw new ProjectError(409, `a project named "${slug}" already exists`, 'exists', 'Choose another name.');
        await fsp.mkdir(dirs.projectsDir, { recursive: true });
        const staging = dirs.stagingPath('import', slug);
        await cloneBundle({ bundle, branch, dest: staging, env });
        try {
          if (await taken()) throw new ProjectError(409, `a project named "${slug}" already exists`, 'exists', 'Choose another name.');
          await fsp.rename(staging, entry);
        } catch (err) {
          await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
          throw err;
        }
      });
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
    noteActivity();
    usage.invalidate();
    sendJson(res, 200, await projectInfo(slug));
  });

  route('POST', /^\/control\/projects\/template$/, async (req, res) => {
    const b = await json(req);
    const bad = (what: string) => new ProjectError(400, what, 'bad-request');
    if (typeof b.slug !== 'string' || !isValidSlug(b.slug)) throw bad('invalid project name');
    if (b.name !== undefined && (typeof b.name !== 'string' || b.name.length > 200)) throw bad('invalid name');
    if (b.description !== undefined && (typeof b.description !== 'string' || b.description.length > 10_000)) throw bad('invalid description');
    const t = b.template;
    if (typeof t !== 'object' || t === null || Array.isArray(t)) throw bad('invalid template');
    const { id, url, branch, insecureHttp } = t as Record<string, unknown>;
    if (typeof id !== 'string' || !isValidSlug(id)) throw bad('invalid template id');
    if (insecureHttp !== undefined && typeof insecureHttp !== 'boolean') throw bad('invalid template: insecureHttp');
    const urlProblem = typeof url === 'string' ? templateRepoProblem(url, { allowHttp: insecureHttp === true }) : 'is missing';
    if (urlProblem !== null || typeof url !== 'string') throw bad(`invalid template: the repository ${urlProblem}`);
    if (branch !== undefined && !checkBranch(branch)) throw bad('invalid branch name');
    const template: TemplateSource = { id, url, ...(branch !== undefined ? { branch } : {}), ...(insecureHttp === true ? { insecureHttp: true } : {}) };
    const slug = b.slug;
    const r = { ...(b.name !== undefined ? { name: b.name as string } : {}), ...(b.description !== undefined ? { description: b.description as string } : {}), template };
    refuseCloning(slug);
    making.set(slug, 'template');
    const job = locks.run([slug], () => dirs.createFromTemplate(slug, r, { signal: closingSignal.signal, ...(o.templateLimits ? { limits: o.templateLimits } : {}) }));
    const tracked = job.catch(() => undefined);
    clones.add(tracked);
    try {
      await job;
    } finally {
      clones.delete(tracked);
      making.delete(slug);
    }
    noteActivity();
    usage.invalidate();
    sendJson(res, 200, await projectInfo(slug));
  });

  route('GET', /^\/control\/projects\/([^/]+)$/, async (_req, res, [slug]) => {
    const p = await projectInfo(slug);
    if (!p) throw new ProjectError(404, `no project named "${slug.slice(0, 60)}"`, 'not-found');
    sendJson(res, 200, p);
  });

  route('POST', /^\/control\/projects\/([^/]+)\/rename$/, async (req, res, [slug]) => {
    const b = await json(req);
    const to = b.to;
    if (typeof to !== 'string' || !isValidSlug(to)) throw new ProjectError(400, 'invalid new project name', 'bad-request');
    refuseCloning(slug, to);
    abortZipStreams(slug, to); // (M7, zip) downloads of the project are cut first
    await locks.run([slug, to], async () => {
      const root = await mustResolve(slug);
      await refuseIfRunningElsewhere(slug, root);
      await runner.stop(slug);
      await dirs.rename(slug, to);
    });
    noteActivity();
    usage.invalidate();
    sendJson(res, 200, await projectInfo(to));
  });

  route('POST', /^\/control\/projects\/([^/]+)\/trash$/, async (_req, res, [slug]) => {
    abortZipStreams(slug); // (M7, zip) downloads of the project are cut first
    const trashedAs = await locks.run([slug], async () => {
      const root = await mustResolve(slug);
      await refuseIfRunningElsewhere(slug, root);
      await runner.stop(slug);
      return dirs.trash(slug);
    });
    noteActivity();
    usage.invalidate();
    sendJson(res, 200, { trashedAs });
  });

  route('POST', /^\/control\/projects\/([^/]+)\/start$/, async (req, res, [slug]) => {
    const b = await json(req);
    const parsed = asStartOptions(b, slug);
    if (!parsed.ok) throw new ProjectError(400, parsed.error, 'bad-request');
    const opts = parsed.value;
    const r = await locks.run([slug], async () => {
      const root = await mustResolve(slug);
      await seedGitconfigAtStart(opts.publicOrigin);
      const spec: ProjectServerSpec = { root, publicOrigin: opts.publicOrigin, maxAttachmentMb: opts.maxAttachmentMb, hosted: opts.hosted, previewBaseUrl: opts.previewBaseUrl, codexSandbox: opts.codexSandbox, diskStateFile };
      if (opts.push !== undefined) spec.push = opts.push; // auth: password — Push in the workspace (spec §13.8)
      if (opts.agents !== undefined) spec.agents = opts.agents; // (brands, spec §13.18) what the launcher offers
      if (names) spec.names = names;
      // (halugraph AI, spec §13.17) the OpenCode files of this start, when the options carry `ai` and the forwarder runs
      const files = await aiFilesFor(opts.ai);
      if (files) spec.ai = files;
      return runner.start(slug, spec, opts.maxRunningProjects ?? defaultLimit);
    });
    sendJson(res, 200, toProject(slug, await dirs.readName(r.root), r));
  });

  route('POST', /^\/control\/projects\/([^/]+)\/stop$/, async (_req, res, [slug]) => {
    if (!isValidSlug(slug)) throw new ProjectError(400, 'invalid project name', 'bad-request');
    await locks.run([slug], () => runner.stop(slug));
    sendJson(res, 200, { ok: true });
  });

  route('GET', /^\/control\/projects\/([^/]+)\/git$/, async (_req, res, [slug]) => {
    await mustResolve(slug);
    const r = mustRun(slug);
    const { status, json: answer } = await localJson(r.port, 'GET', '/api/git/remote', undefined, 30_000);
    if (status !== 200) return void sendJson(res, status >= 400 && status < 500 ? status : 502, answer);
    const info = asGitRemoteInfo(answer);
    if (!info) throw new HttpError(502, 'the project server sent an invalid answer');
    sendJson(res, 200, info);
  });

  route('POST', /^\/control\/projects\/([^/]+)\/bundle$/, async (req, res, [slug]) => {
    const b = await json(req);
    if (!checkBranch(b.branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
    const branch = b.branch;
    const root = await mustResolve(slug);
    if (!(await branchCommit(root, branch, env))) throw new ProjectError(404, `the project has no branch "${branch}"`, 'not-found');
    const bundle = openBundle(root, branch, env);
    res.on('close', () => {
      if (!res.writableFinished) bundle.kill();
    });
    const stream = bundle.stream;
    let sent = 0;
    let started = false;
    await new Promise<void>((resolve) => {
      stream.on('data', (chunk: Buffer) => {
        if (!started) {
          started = true;
          res.writeHead(200, { 'content-type': BUNDLE_CONTENT_TYPE, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        }
        sent += chunk.length;
        if (sent > maxBundle) {
          log(`supervisor: the bundle of ${slug} is larger than ${maxBundle} bytes; aborted`);
          bundle.kill();
          res.destroy();
          return;
        }
        if (!res.write(chunk)) {
          stream.pause();
          res.once('drain', () => stream.resume());
        }
      });
      stream.on('end', () => resolve());
      stream.on('close', () => resolve());
      stream.on('error', () => resolve());
    });
    const done = await bundle.done;
    if (res.destroyed) return;
    if (done.code !== 0) {
      if (started) return void res.destroy();
      throw new ProjectError(500, `git bundle failed: ${done.stderr.trim().split('\n').at(-1)?.slice(0, 300) ?? ''}`);
    }
    if (!started) throw new ProjectError(500, 'git bundle wrote nothing');
    res.end();
  });

  route('POST', /^\/control\/projects\/([^/]+)\/site-archive$/, async (req, res, [slug]) => {
    // spec §13.13: a succeeded build as a site archive; no project server needed, nothing written into the home
    const r = siteArchiveRequest(await json(req));
    if (typeof r === 'string') throw new ProjectError(400, `invalid site-archive request: ${r}`, 'bad-request');
    const root = await mustResolve(slug);
    const stop = new AbortController();
    res.on('close', () => stop.abort());
    const plan = await planSiteArchive(root, r, stop.signal);
    if (stop.signal.aborted) return;
    res.writeHead(200, { 'content-type': SITE_ARCHIVE_CONTENT_TYPE, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    const outcome = await writeSiteArchive(plan, res, stop.signal);
    if (outcome !== 'end') log(`supervisor: the site archive of ${slug} (build ${plan.compile}) ended ${outcome}`);
  });

  route('POST', /^\/control\/projects\/([^/]+)\/pull$/, async (req, res, [slug], url) => {
    const branch = url.searchParams.get('branch') ?? '';
    if (!checkBranch(branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
    await mustResolve(slug);
    mustRun(slug);
    const tmp = await tmpDir();
    let gone = false;
    res.on('close', () => (gone = !res.writableFinished));
    /** The answer, sent only after the bundle is gone. */
    let answer: { status: number; body: unknown };
    try {
      const bundle = path.join(tmp, 'pull.bundle');
      await saveBody(req, bundle, maxBundle);
      const r = mustRun(slug);
      const started = await localJson(r.port, 'POST', '/api/git/pull', { bundle, branch }, 60_000);
      let op = asGitOperation(started.json);
      const direct = asGitPullResult(started.json);
      if (started.status >= 400) answer = { status: started.status < 500 ? started.status : 502, body: started.json };
      else if (direct && !op) answer = { status: 200, body: direct };
      else {
        if (!op) throw new HttpError(502, 'the project server sent an invalid answer');
        const deadline = clock.now() + 20 * 60_000;
        while (op.state === 'running' && !gone) {
          if (clock.now() > deadline) throw new ProjectError(504, 'the pull did not finish in time');
          await sleep(pollMs);
          const next = await localJson(r.port, 'GET', `/api/git/operations/${encodeURIComponent(op.id)}`, undefined, 30_000);
          const parsed = asGitOperation(next.json);
          if (next.status !== 200 || !parsed) throw new HttpError(502, 'the project server sent an invalid answer');
          op = parsed;
        }
        if (op.state === 'failed' || !op.result || !('merged' in op.result)) {
          const e = op.error ?? { code: 'failed' as const, message: 'the pull failed' };
          answer = { status: 409, body: { error: e.message, ...(e.hint ? { hint: e.hint } : {}), code: e.code } };
        } else answer = { status: 200, body: op.result };
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
    if (!gone) sendJson(res, answer.status, answer.body);
  });

  // ---- (M7, zip) project archives (spec §13.15) ---------------------------------------------------------------

  route('GET', /^\/control\/zip$/, async (_req, res) => {
    sendJson(res, 200, { zip: 1 });
  });

  route('POST', /^\/control\/projects\/([^/]+)\/zip\/check$/, async (req, res, [slug]) => {
    await json(req);
    const root = await mustResolve(slug);
    const stop = new AbortController();
    res.on('close', () => stop.abort());
    sendJson(res, 200, await checkProject(root, { env, signal: stop.signal, codec: zipCodec, limits: downloadLimits }));
  });

  route('POST', /^\/control\/projects\/([^/]+)\/zip$/, async (req, res, [slug]) => {
    const b = await json(req);
    for (const k of Object.keys(b)) if (k !== 'history' && k !== 'folder') throw new ProjectError(400, `invalid zip request: unknown field ${JSON.stringify(k.slice(0, 40))}`, 'bad-request');
    if (typeof b.history !== 'boolean') throw new ProjectError(400, 'invalid zip request: history must be true or false', 'bad-request');
    if (typeof b.folder !== 'string' || !ZIP_STEM_RE.test(b.folder)) throw new ProjectError(400, 'invalid zip request: folder', 'bad-request');
    const history = b.history;
    const folder = b.folder;
    const root = await mustResolve(slug);
    if (zipStreamCount >= ZIP_STREAM_LIMITS.supervisorStreams) throw new ProjectError(409, 'another download is still running', 'busy');
    // the slot and the slug's abort are taken before the history check awaits: two requests inside it fill both
    // slots (a third is refused), and a rename or a trash meanwhile cuts this one too
    const ac = new AbortController();
    const set = zipStreams.get(slug) ?? new Set<AbortController>();
    set.add(ac);
    zipStreams.set(slug, set);
    zipStreamCount++;
    res.on('close', () => ac.abort());
    try {
      const problem = history ? await historyProblemOf(root, env) : null;
      if (ac.signal.aborted) {
        // a rename or a trash (or the request closed) during the check: cut, before the first byte (what the check
        // saw of a moved folder says nothing)
        res.destroy();
        return;
      }
      if (problem) throw new ZipRefusal({ code: 'history-unavailable', rule: problem });
      const stream = streamProject(root, { history, folder, signal: ac.signal, env, codec: zipCodec, limits: downloadLimits, hooks: o.zipHooks, log });
      res.writeHead(200, { 'content-type': ZIP_CONTENT_TYPE, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.flushHeaders();
      await new Promise<void>((resolve) => {
        stream.on('data', (chunk: Buffer) => {
          if (!res.write(chunk)) {
            stream.pause();
            res.once('drain', () => stream.resume());
          }
        });
        stream.on('end', () => {
          res.end();
          resolve();
        });
        stream.on('error', (err) => {
          log(`supervisor: the download of ${slug} ended: ${err.message}`);
          res.destroy(); // no clean end: the gateway (and the browser) see a failed download
          resolve();
        });
        res.on('close', () => {
          if (!res.writableFinished) stream.destroy();
          resolve();
        });
      });
    } finally {
      zipStreamCount--;
      set.delete(ac);
      if (set.size === 0) zipStreams.delete(slug);
    }
  });

  route('POST', /^\/control\/uploads$/, async (req, res) => {
    if (String(req.headers['content-type'] ?? '') !== ZIP_CONTENT_TYPE) throw new HttpError(415, `an upload must be ${ZIP_CONTENT_TYPE}`);
    const max = o.maxUploadBytes ?? MAX_ZIP_UPLOAD_BYTES;
    const tooLarge = () => new ZipRefusal({ code: 'zip-too-large', rule: 'upload-bytes', limit: max });
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) throw tooLarge();
    const tmp = await fsp.mkdtemp(path.join(await bundleRoot(), 'upload-'));
    const id = path.basename(tmp);
    let bytes: number;
    try {
      bytes = await saveBody(req, path.join(tmp, 'in.zip'), max, o.openUploadFile);
    } catch (err) {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      if (err instanceof HttpError && err.status === 413) throw tooLarge();
      throw err;
    }
    uploads.set(id, { at: clock.now(), claimed: false });
    noteActivity();
    sendJson(res, 200, { upload: id, bytes });
  });

  route('POST', /^\/control\/projects\/zip$/, async (req, res) => {
    const b = await json(req);
    const bad = (what: string) => new ProjectError(400, what, 'bad-request');
    if (typeof b.slug !== 'string' || !isValidSlug(b.slug)) throw bad('invalid project name');
    if (b.name !== undefined && (typeof b.name !== 'string' || b.name.length > 200)) throw bad('invalid name');
    if (b.description !== undefined && (typeof b.description !== 'string' || b.description.length > 10_000)) throw bad('invalid description');
    if (typeof b.upload !== 'string' || !UPLOAD_ID_RE.test(b.upload)) throw bad('invalid upload');
    if (!isUploadFileName(b.file)) throw bad('invalid file name');
    const slug = b.slug;
    const uploadDir = path.join(home, BUNDLE_TMP_DIR, b.upload);
    const zipFile = path.join(uploadDir, 'in.zip');
    const saved = await fsp.lstat(zipFile).catch(() => null);
    if (!saved?.isFile()) throw new ProjectError(404, 'the upload is gone (it was not claimed within 15 minutes, or the workspace restarted)', 'upload-missing');
    const record = uploads.get(b.upload) ?? { at: clock.now(), claimed: true };
    record.claimed = true;
    uploads.set(b.upload, record);
    let made: { root: string; warnings: ZipWarning[]; warningsTotal?: number };
    const tmpRoot = await bundleRoot();
    try {
      refuseCloning(slug);
      making.set(slug, 'upload');
      const job = locks.run([slug], () =>
        dirs.createFromZip(
          slug,
          { zipFile, file: b.file as string, ...(b.name !== undefined ? { name: b.name as string } : {}), ...(b.description !== undefined ? { description: b.description as string } : {}) },
          { signal: closingSignal.signal, importOptions: { ...(o.zipImportCodec ? { codec: o.zipImportCodec } : {}), ...(o.zipImportLimits ? { limits: o.zipImportLimits } : {}), tmpRoot, log } },
        ),
      );
      const tracked = job.catch(() => undefined);
      clones.add(tracked);
      try {
        made = await job;
      } finally {
        clones.delete(tracked);
        making.delete(slug);
      }
    } catch (err) {
      if (closingSignal.signal.aborted && err instanceof ProjectError && err.status === 503) throw new ProjectError(503, 'stopped: the workspace is shutting down', 'cancelled');
      throw err;
    } finally {
      uploads.delete(b.upload);
      await fsp.rm(uploadDir, { recursive: true, force: true }).catch(() => undefined);
    }
    noteActivity();
    usage.invalidate();
    const info = await projectInfo(slug);
    // at most 20 warnings; warningsTotal says how many there were when more (the gateway's "and N more warnings.")
    const more = made.warningsTotal !== undefined && made.warningsTotal > made.warnings.length ? { warningsTotal: made.warningsTotal } : {};
    sendJson(res, 200, { ...info, ...(made.warnings.length ? { warnings: made.warnings } : {}), ...more });
  });

  route('POST', /^\/control\/projects\/([^/]+)\/tracking$/, async (req, res, [slug]) => {
    const b = await json(req);
    if (!checkBranch(b.branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
    if (!isSha(b.sha)) throw new ProjectError(400, 'invalid commit sha', 'bad-request');
    const root = await mustResolve(slug);
    await setTracking(root, b.branch, b.sha, env);
    sendJson(res, 200, { ok: true });
  });

  route('GET', /^\/control\/activity$/, async (_req, res) => {
    const running = runner.list();
    const results = await Promise.all(
      running.map(async (r) => {
        try {
          const { status, json: answer } = await localJson(r.port, 'GET', '/api/activity', undefined, 5000, 64 * 1024);
          const activity = status === 200 ? asActivityResponse(answer) : null;
          return activity ? { slug: r.slug, activity } : null;
        } catch {
          return null;
        }
      }),
    );
    const projects = results.filter((p): p is SupervisorActivity['projects'][number] => p !== null);
    const nowIso = new Date(clock.now()).toISOString();
    const lastActivityAt = maxIso([ownActivityAt, ...projects.flatMap((p) => [p.activity.lastIoAt, p.activity.lastAgentActivityAt, p.activity.compileActive ? nowIso : null])]);
    sendJson(res, 200, { lastActivityAt, projects } satisfies SupervisorActivity);
  });

  route('GET', /^\/control\/usage$/, async (_req, res) => {
    sendJson(res, 200, await usage.get());
  });

  // (agent compiles, spec §13.5) the gateway's view of the disk, for the project servers' agent-compile gate
  route('PUT', /^\/control\/disk$/, async (req, res) => {
    const state = asDiskState(await readJsonBody(req, MAX_DISK_STATE_BYTES));
    if (!state) throw new ProjectError(400, 'invalid disk state', 'bad-request');
    const write = diskWrites.then(() => writeDiskState(diskDir, state, o.diskWriteHooks));
    diskWrites = write.catch(() => undefined);
    await write;
    sendJson(res, 200, { ok: true });
  });

  route('POST', /^\/control\/trash\/empty$/, async (_req, res) => {
    await dirs.emptyTrash();
    noteActivity();
    usage.invalidate();
    sendJson(res, 200, { ok: true });
  });

  route('POST', /^\/control\/shutdown$/, async (_req, res) => {
    shutdownRequested = true;
    sendJson(res, 200, { ok: true });
    res.once('finish', () => void close());
  });

  // ---- the listener ---------------------------------------------------------

  const forbidden = (res: ServerResponse): void => {
    const body = JSON.stringify({ error: 'forbidden' });
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close', 'cache-control': 'no-store' });
    res.end(body, () => res.socket?.destroy());
  };

  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    if (!keyMatches(o.key, req.headers[WORKSPACE_KEY_HEADER])) return forbidden(res);
    const rawUrl = req.url ?? '/';
    if (isProxyPath(rawUrl)) {
      // proxied verbatim, or refused — never parsed into something else (a `\..\` turned into /control/…)
      const target = proxyTarget(rawUrl);
      if (!target) return sendError(res, 400, 'bad request: not a project path');
      const r = runner.get(target.slug);
      if (!r) return sendError(res, 503, `the project "${target.slug}" is not running`, undefined, 'not-running');
      return proxyHttp(req, res, target.kind === 'p' ? r.port : r.previewPort, target.path);
    }
    const ct = controlTarget(rawUrl);
    if (!ct) return sendError(res, 400, 'bad request: the path is not in its plain form');
    names = parseSiteNames(req.headers[SITE_NAMES_HEADER]);
    const url = new URL('http://supervisor.invalid/');
    url.search = ct.query;
    const method = req.method ?? 'GET';
    let pathMatched = false;
    for (const r of routes) {
      const m = r.re.exec(ct.path);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      void r.handle(req, res, m.slice(1), url).catch((err: unknown) => {
        if (res.headersSent) return void res.destroy();
        // a refusal before the whole body was read (413, a bad name, a full disk …): close instead of reading the
        // rest of a bundle of up to 2 GiB to keep the connection
        const close: Record<string, string> = req.complete ? {} : { connection: 'close' };
        if (err instanceof ProjectError) return sendJson(res, err.status, { error: err.message, ...(err.hint ? { hint: err.hint } : {}), ...(err.code ? { code: err.code } : {}), ...errorExtras(err) }, close);
        if (err instanceof SiteArchiveRefused) return sendJson(res, err.status, err.body, close);
        // (M7, zip) a structured refusal: the gateway words it from code + rule; `error` is for its journal
        if (err instanceof ZipRefusal) return sendJson(res, zipRefusalStatus(err.info.code), { error: err.message, ...err.info }, close);
        if (err instanceof HttpError) return sendError(res, err.status, err.message, err.hint, err.code, close);
        log(`supervisor: ${req.method} ${ct.path} failed: ${(err as Error)?.stack ?? String(err)}`);
        sendError(res, 500, 'the supervisor failed', (err as Error)?.message?.slice(0, 300), undefined, close);
      });
      return;
    }
    if (pathMatched) return sendError(res, 405, 'method not allowed');
    sendError(res, 404, 'not found');
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on('error', () => socket.destroy());
    if (!keyMatches(o.key, req.headers[WORKSPACE_KEY_HEADER])) return writeRawResponse(socket, 403, 'Forbidden', JSON.stringify({ error: 'forbidden' }));
    const rawUrl = req.url ?? '/';
    const target = proxyTarget(rawUrl);
    if (!target && isProxyPath(rawUrl)) return writeRawResponse(socket, 400, 'Bad Request', JSON.stringify({ error: 'bad request: not a project path' }));
    if (!target || target.kind !== 'p') return writeRawResponse(socket, 404, 'Not Found', JSON.stringify({ error: 'not found' }));
    const r = runner.get(target.slug);
    if (!r) return writeRawResponse(socket, 503, 'Service Unavailable', JSON.stringify({ error: `the project "${target.slug}" is not running` }));
    proxyUpgrade(req, socket, head, r.port, target.path);
  };

  const server = http.createServer({ requestTimeout: 0, headersTimeout: 60_000, maxHeaderSize: 64 * 1024 }, onRequest);
  server.on('upgrade', onUpgrade);
  server.on('clientError', (_err, socket) => socket.destroy());
  // (agent compiles) the gateway's view of the disk lives off the user's volume, in a private folder of /tmp
  const diskDir = await fsp.mkdtemp(path.join(o.diskStateRoot ?? os.tmpdir(), 'hlg-disk-'));
  await fsp.chmod(diskDir, 0o700);
  const diskStateFile = path.join(diskDir, DISK_STATE_FILE);
  // (halugraph AI) the folder, the key and the forwarder before the ready line (the caller prints it)
  ai = await startAi(o, aiKeyText, log, () => names);
  server.listen(o.port, o.host);
  try {
    await once(server, 'listening');
  } catch (err) {
    await ai?.forwarder.close().catch(() => undefined);
    await fsp.rm(diskDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : o.port;

  void (async () => {
    for (const p of [...stagingLeftovers, ...bundleLeftovers]) {
      await rmrf(p).then(
        () => log(`supervisor: removed ${path.relative(home, p)} (left by an earlier run)`),
        (err: Error) => log(`supervisor: removing ${path.relative(home, p)} failed: ${err.message}`),
      );
    }
    await purge();
  })();

  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      clearInterval(purgeTimer);
      clearInterval(uploadTimer);
      for (const set of zipStreams.values()) for (const ac of set) ac.abort();
      server.close();
      // template clones stop first (git killed, staging folders removed): nothing is left half made
      closingSignal.abort();
      if (clones.size > 0) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([Promise.all([...clones]), new Promise<void>((r) => (timer = setTimeout(r, CLONE_STOP_WAIT_MS)))]);
        clearTimeout(timer);
      }
      await runner.stopAll().catch((err: Error) => log(`supervisor: stopping project servers failed: ${err.message}`));
      await ai?.forwarder.close().catch((err: Error) => log(`supervisor: ai: closing the forwarder failed: ${err.message}`));
      server.closeIdleConnections();
      const force = setTimeout(() => server.closeAllConnections(), 2000);
      force.unref();
      await new Promise<void>((r) => {
        if (!server.listening) return r();
        server.once('close', () => r());
      }).catch(() => undefined);
      server.closeAllConnections();
      clearTimeout(force);
      await diskWrites;
      await fsp.rm(diskDir, { recursive: true, force: true }).catch((err: Error) => log(`supervisor: removing ${diskDir} failed: ${err.message}`));
      if (shutdownRequested) o.onShutdown?.();
      resolveClosed();
    })();
    return closing;
  };
  return { port, aiPort: ai?.forwarder.port ?? null, close, closed };
}

/**
 * *(halugraph AI, spec §13.17 The supervisor)* At start: no socket folder (`dirname(--ai-socket)` not a real folder:
 * an older wsd) → none; the files' folder (`prepareAiDir`), `ai.key`, the forwarder — the first that fails leaves
 * halugraph AI out of this workspace (logged). → the running forwarder and the files' folder, or null.
 */
async function startAi(o: SupervisorOptions, keyText: string, log: (line: string) => void, names: () => SiteNames | null): Promise<{ dir: string; forwarder: AiForwarder; baseUrl: string } | null> {
  const a = o.ai;
  if (!a) return null;
  const folder = await fsp.lstat(path.dirname(a.socketPath)).catch(() => null);
  if (!folder?.isDirectory()) {
    log('supervisor: ai: no socket folder (an older wsd, or one started before user halugraph-ai existed); halugraph AI is unavailable in this workspace until it restarts');
    return null;
  }
  const unavailable = (why: string): null => {
    log(`supervisor: ai: ${why}; halugraph AI is unavailable in this workspace`);
    return null;
  };
  try {
    await prepareAiDir(a.dir);
    await writeAiFile(a.dir, AI_KEY_FILE, keyText, 0o600, o.aiWriteHooks);
  } catch (err) {
    return unavailable(`${a.dir} cannot be used (${(err as Error).message})`);
  }
  let forwarder: AiForwarder;
  try {
    forwarder = await startAiForwarder({ host: a.listen.host, port: a.listen.port, socketPath: a.socketPath, log, names });
  } catch (err) {
    return unavailable(`the forwarder cannot listen on ${a.listen.host}:${a.listen.port} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
  }
  const host = a.listen.host.includes(':') ? `[${a.listen.host}]` : a.listen.host;
  return { dir: a.dir, forwarder, baseUrl: `http://${host}:${forwarder.port}/v1beta` };
}

// ---------------------------------------------------------------------------
// halugraph-cloud workspace
// ---------------------------------------------------------------------------

export const DEFAULT_KEY_FILE = '/run/halugraph/workspace.key';
export const DEFAULT_LISTEN = '0.0.0.0:7070';

export interface SupervisorArgs {
  listen: { host: string; port: number };
  keyFile: string;
  home: string;
  maxRunningProjects: number;
  identity: WorkspaceIdentity | null;
  skelDir: string | null;
  exitWithStdin: boolean;
  /** `--public-host` (a password user's e-mail host), when given. */
  publicHost?: string;
  /** *(halugraph AI)* `--ai-listen`, `--ai-socket`, `--ai-dir` (the container's defaults when not given). */
  ai: SupervisorAiOptions;
}

const USAGE = `usage: halugraph-cloud workspace [--listen <host:port>] [--key-file <file>] [--home <dir>]
  [--max-running-projects <n>] [--user-id <id> --login <login> [--name <name>]] [--public-host <host>]
  [--skel <dir> | --no-skel] [--exit-with-stdin]
  [--ai-listen <loopback host:port>] [--ai-socket <file>] [--ai-dir <dir>]`;

/** Parse the flags of `halugraph-cloud workspace`; a string is the error. */
export function parseSupervisorArgs(argv: readonly string[], env: NodeJS.ProcessEnv): SupervisorArgs | string {
  const flags = new Map<string, string>();
  const bool = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--exit-with-stdin' || a === '--no-skel') {
      bool.add(a);
      continue;
    }
    if (!['--listen', '--key-file', '--home', '--max-running-projects', '--user-id', '--login', '--name', '--public-host', '--skel', '--ai-listen', '--ai-socket', '--ai-dir'].includes(a)) return `unknown argument: ${a}\n${USAGE}`;
    const v = argv[i + 1];
    if (v === undefined) return `${a} needs a value\n${USAGE}`;
    flags.set(a, v);
    i++;
  }
  const listen = parseListen(flags.get('--listen') ?? DEFAULT_LISTEN);
  if (!listen) return `invalid --listen (expected host:port)\n${USAGE}`;
  const maxRaw = flags.get('--max-running-projects');
  const max = maxRaw === undefined ? DEFAULT_MAX_RUNNING_PROJECTS : Number(maxRaw);
  if (!Number.isInteger(max) || max < 1 || max > MAX_RUNNING_PROJECTS_CAP) return `invalid --max-running-projects (1…${MAX_RUNNING_PROJECTS_CAP})`;
  let identity: WorkspaceIdentity | null = null;
  if (flags.has('--user-id') || flags.has('--login')) {
    identity = parseIdentity(flags.get('--user-id'), flags.get('--login'), flags.get('--name'));
    if (!identity) return 'invalid --user-id / --login';
  } else {
    identity = identityFromEnv(env);
  }
  const home = path.resolve(flags.get('--home') ?? (env.HOME || os.homedir()));
  const skelDir = bool.has('--no-skel') ? null : (flags.get('--skel') ?? (process.platform === 'linux' ? '/etc/skel' : null));
  // (halugraph AI, spec §13.17 The supervisor) the forwarder on loopback only; absolute paths
  const aiListen = parseListen(flags.get('--ai-listen') ?? `127.0.0.1:${AI_FORWARD_PORT}`);
  if (!aiListen || !isLoopbackHost(aiListen.host)) return `invalid --ai-listen (a loopback address: 127.0.0.1:<port> or [::1]:<port>)\n${USAGE}`;
  const aiSocket = flags.get('--ai-socket') ?? AI_SOCKET_IN_CONTAINER;
  if (!path.isAbsolute(aiSocket)) return `invalid --ai-socket (an absolute path)\n${USAGE}`;
  const aiDir = flags.get('--ai-dir') ?? AI_DIR_IN_CONTAINER;
  if (!path.isAbsolute(aiDir)) return `invalid --ai-dir (an absolute path)\n${USAGE}`;
  const ai: SupervisorAiOptions = { listen: aiListen, socketPath: aiSocket, dir: aiDir };
  const out: SupervisorArgs = { listen, keyFile: flags.get('--key-file') ?? DEFAULT_KEY_FILE, home, maxRunningProjects: max, identity, skelDir, exitWithStdin: bool.has('--exit-with-stdin'), ai };
  const hostRaw = flags.get('--public-host');
  if (hostRaw !== undefined) {
    const host = parseHostName(hostRaw);
    if (!host) return `invalid --public-host (a host name such as halugraph.com: no scheme, port or path)\n${USAGE}`;
    out.publicHost = host;
  }
  return out;
}

/** Read the workspace key: a regular file of at most 1 KiB holding a base64url key. */
export async function readKeyFile(file: string): Promise<string> {
  const st = await fsp.stat(file);
  if (!st.isFile() || st.size > 1024) throw new Error(`${file} is not a key file`);
  const key = (await fsp.readFile(file, 'utf8')).trim();
  if (!isValidWorkspaceKey(key)) throw new Error(`${file} does not hold a valid workspace key`);
  return key;
}

/** `halugraph-cloud workspace …` → exit code. */
export async function runSupervisor(argv: readonly string[]): Promise<number> {
  const args = parseSupervisorArgs(argv, process.env);
  if (typeof args === 'string') {
    process.stderr.write(`halugraph-cloud workspace: ${args}\n`);
    return 2;
  }
  let key: string;
  try {
    key = await readKeyFile(args.keyFile);
  } catch (err) {
    process.stderr.write(`halugraph-cloud workspace: ${(err as Error).message}\n`);
    return 1;
  }
  const log = (line: string): void => void process.stderr.write(`${line}\n`);
  let sup: RunningSupervisor;
  let shutdownRequested!: () => void;
  const shutdown = new Promise<void>((r) => (shutdownRequested = r));
  try {
    sup = await startSupervisor({ home: args.home, host: args.listen.host, port: args.listen.port, key, log, maxRunningProjects: args.maxRunningProjects, identity: args.identity, publicHost: args.publicHost ?? null, skelDir: args.skelDir, ai: args.ai, onShutdown: () => shutdownRequested() });
  } catch (err) {
    process.stderr.write(`halugraph-cloud workspace: ${(err as Error).message}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify({ ready: { port: sup.port } })}\n`);
  const stop = (): void => void sup.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const stdin = process.stdin;
  if (args.exitWithStdin) {
    stdin.on('end', stop);
    stdin.on('close', stop);
    stdin.on('error', stop);
    stdin.resume();
  }
  await Promise.race([sup.closed, shutdown.then(() => sup.closed)]);
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
  if (args.exitWithStdin) stdin.destroy();
  // a handle nobody closed must not keep the process alive
  setTimeout(() => process.exit(0), 3000).unref();
  return 0;
}
