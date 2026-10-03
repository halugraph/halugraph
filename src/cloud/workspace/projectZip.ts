/**
 * *(M7, zip; spec §13.15 Download .zip, What a download holds)* A project as a `.zip`, inside the workspace: the
 * listing (`listTree`), the history's allowlist (`historyProblemOf`, `listHistory`, `downloadGitConfig`,
 * `downloadRemoteUrl`), the dialog's check (`checkProject`) and the stream (`streamProject`). The supervisor's routes
 * (supervisor.ts) call `checkProject` and `streamProject`; the codec (`src/cloud/zip/`: the writer and the name rules)
 * comes in through `ZipCodec`, so a test can hand in its own writer.
 *
 * **The working tree as git sees it:** `git ls-files -z -s` (tracked, with the index mode) and `git ls-files -z
 * --others --exclude-standard` (untracked, not ignored) in the project folder — a nested project lists only itself —,
 * or, without a repository, the untracked listing against an empty temporary repository (removed afterwards), so the
 * project's own `.gitignore` files decide. Every listed path is checked from the root down (each folder component
 * `lstat`ed once per pass): a folder on the way that is a link → skipped; gone → skipped silently; a folder (an untracked
 * nested repository, a gitlink) → `nested-repository`; a regular file → a file (executable for index mode 100755 or any
 * execute bit); a link → a link (its target, never followed); anything else → `special-file`; a name that fails a
 * `name-*` rule with the longest top folder in front (`NAME_CHECK_STEM`, as the writer checks `<stem>/<path>`), has a
 * `.git` segment (a crafted index can track `.git/hooks/post-checkout`: only the history's allowlist writes into a
 * `.git`), or is not UTF-8 → `unsafe-name`. Names Windows cannot hold are written and counted (`windowsNames`).
 *
 * **History** (`history: true`): offered only when `.git` is a real folder at the root and git's top level is the
 * project (`historyProblem` otherwise). An allowlist goes in (spec §13.15 table): `HEAD`, `packed-refs`, `refs/**`,
 * `index`, `shallow`, `logs/**`, the merge files, `info/exclude`, `info/attributes`, `objects/**` without temporary
 * files and derived caches, and `config` **rewritten** (`downloadGitConfig`): the format keys, `extensions.*`, per remote
 * `url` / `pushurl` (network transports only, credentials removed: `downloadRemoteUrl`), `fetch`, `promisor`,
 * `partialclonefilter`, per branch `remote` / `merge`. Never `hooks/`, `modules/`, `worktrees/`, rebase or sequencer
 * state, `FETCH_HEAD`, `lfs/`, locks, the agent-files record, links or special files.
 *
 * **A consistent history while git works** (no lock): (1) the snapshot — the allowlisted files outside `objects/` and
 * the rewritten config — into memory, ≤ 64 MiB (`logs/` left out first: `reflogsOmitted`; still over → the check's
 * `historyProblem` `git-metadata`, a stream's cut `zip-too-large` `git-metadata`). Its files are read **by path** when their turn comes (git replaces them by rename: no inode match),
 * `O_NOFOLLOW`, a regular file opened where asked for (`/proc/self/fd`: no link on the way); the loose refs first, then
 * `packed-refs` (git's order: a `pack-refs` meanwhile loses no ref), then `HEAD` — gone or not a regular file cuts the
 * download — and the rest. An index that names a path `gitMustNotWrite` (`indexIsSafe`: inside `.git`, leaving the
 * project; the snapshot's copy is checked, never the live index), or a path below a link — one the index tracks or one
 * of the working tree the `.zip` holds, compared by `linkKey` (case, Unicode form, HFS+ / Windows folding) — is left
 * out (checked after the working tree's listing): `git checkout -- .` would write it on the user's computer, into
 * `.git` through a link `s → .git` unless that git's own leading-link check stops it. (2) the listing of `objects/`,
 * every `.pack` / `.idx` opened now (≤ 256 held); (3) streaming: a loose object gone (or not the listed file) by its
 * turn is regenerated from `git cat-file --batch` (deflated `"<type> <size>\0" + content`), a pack gone that was not
 * held cuts the download.
 *
 * **Order:** the top folder `<stem>/` (sent at once, before any listing), the working tree in byte order, the `.git`
 * folders (`refs/`, `refs/heads/`, `refs/tags/`, `objects/`, `objects/info/`, `objects/pack/` and every folder that holds
 * a taken file), `objects/`, the snapshot, the end. Limits (`ZIP_DOWNLOAD_LIMITS`): 200 000 entries and 2 GB of
 * content — the check counts with `lstat` only and stops one past a limit; the stream counts what it reads and cuts.
 * Working-tree and `objects/` files are opened `O_NOFOLLOW` one at a time and their `fstat` must match the listing's
 * `lstat` (`dev`, `ino`, type): else the entry is skipped (working tree), regenerated (a loose object) or the download
 * cut (a pack). A working-tree file that vanished is skipped; any other read error cuts.
 *
 * Every git runs with the workspace's environment plus `-c core.fsmonitor=false -c core.hooksPath=/dev/null`.
 * Linux only, like all of `src/cloud`; no clock of its own, no `localeCompare`.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import zlib from 'node:zlib';
import { rmrf } from '../../server/fsutil';
import { AGENT_FILES_LIMITS, ZIP_DOWNLOAD_LIMITS, ZIP_HELD_PACK_FILES, ZIP_SNAPSHOT_MAX_BYTES, ZIP_STEM_RE, type ZipHistoryProblem, type ZipSkipReason } from '../../shared/zipRules';
import type { SupervisorZipCheck } from '../contracts';
import { nameProblem as codecNameProblem, isGitAlias, windowsNameProblem as codecWindowsNameProblem } from '../zip/names';
import type { CreateZipWriter, NameProblem, WindowsNameProblem, ZipWriter } from '../zip/types';
import { createZipWriter as codecCreateZipWriter } from '../zip/write';
import { agentFilesCheck, comparePaths } from './agentFiles';
import { killGit, runGit, spawnGit } from './gitExec';
import { ProjectError } from './projectError';

/** The codec a download uses (the defaults are `src/cloud/zip/`; tests hand in their own writer). */
export interface ZipCodec {
  nameProblem: NameProblem;
  windowsNameProblem: WindowsNameProblem;
  createZipWriter: CreateZipWriter;
}

export const DEFAULT_ZIP_CODEC: ZipCodec = {
  nameProblem: (n) => codecNameProblem(n),
  windowsNameProblem: (n) => codecWindowsNameProblem(n),
  createZipWriter: (o) => codecCreateZipWriter(o),
};

/** The `-c` pairs before every git of a download (spec §13.15 In the workspace). */
export const DOWNLOAD_GIT_CONFIG: readonly string[] = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false'];

/** Limits of a download (tests lower them). */
export interface DownloadLimits {
  entries: number;
  bytes: number;
  snapshotBytes: number;
  heldPackFiles: number;
  /** The largest `.git/config` read as a whole (`--list`); larger → the format keys only. */
  configBytes: number;
}

export const DOWNLOAD_LIMITS: Readonly<DownloadLimits> = Object.freeze({
  entries: ZIP_DOWNLOAD_LIMITS.entries,
  bytes: ZIP_DOWNLOAD_LIMITS.bytes,
  snapshotBytes: ZIP_SNAPSHOT_MAX_BYTES,
  heldPackFiles: ZIP_HELD_PACK_FILES,
  configBytes: 1024 * 1024,
});

/**
 * The longest top folder a download can have (`ZIP_STEM_RE`: a 32-character slug part and `-yyyymmdd-hhmm`): every
 * listed path is checked as `<this>/<path>`, as the writer checks `<stem>/<path>` — so a path that passes the listing
 * passes the writer with any real stem (the rules only get stricter with length), and a top-level `a:b` is no drive.
 */
export const NAME_CHECK_STEM = `${'x'.repeat(32)}-20000101-0000`;

const GONE = new Set(['ENOENT', 'ENOTDIR']);
const isGone = (err: unknown): boolean => GONE.has((err as NodeJS.ErrnoException)?.code ?? '');

// ---------------------------------------------------------------------------
// The configuration of a downloaded .git (pure)
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const HOST_RE = /^[A-Za-z0-9_](?:[A-Za-z0-9._-]*)$|^\[[0-9A-Fa-f:.]+\]$/;
const USER_RE = /^[A-Za-z0-9._~+-]+$/;

/**
 * A remote address as it may go into a download's `.git/config`, or null: `https://` / `http://` without their user
 * name and password, `ssh://` without its password, `git://` without credentials, scp-like `[user@]host:path` kept
 * (a plain host and user); a local path, `file://`, `ext::`, `fd::`, any `<transport>::…` and anything with a control
 * character → null.
 */
export function downloadRemoteUrl(url: string): string | null {
  // `<transport>::<address>` (ext::, fd:: …) runs a helper: never
  if (url === '' || url.length > 4096 || CONTROL_RE.test(url) || /^[A-Za-z0-9+.-]*::/.test(url)) return null;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(.*)$/s.exec(url);
  if (m) {
    const scheme = m[1].toLowerCase();
    if (!['https', 'http', 'ssh', 'git'].includes(scheme)) return null;
    const at = m[2].lastIndexOf('@');
    const userinfo = at >= 0 ? m[2].slice(0, at) : '';
    const hostPort = at >= 0 ? m[2].slice(at + 1) : m[2];
    const hp = /^(\[[^\]]*\]|[^:]*)(?::(\d{1,5}))?$/.exec(hostPort);
    if (!hp || !HOST_RE.test(hp[1]) || hp[1].startsWith('-')) return null;
    let user = '';
    if (scheme === 'ssh' && userinfo !== '') {
      user = userinfo.split(':')[0];
      if (!USER_RE.test(user) || user.startsWith('-')) return null;
      user += '@';
    }
    return `${scheme}://${user}${hostPort}${m[3]}`;
  }
  // scp-like: [user@]host:path (no `/` before the colon)
  const scp = /^(?:([^@/:]+)@)?([^@/:]+):(.*)$/s.exec(url);
  if (!scp) return null;
  const [, user, host, rest] = scp;
  if (user !== undefined && (!USER_RE.test(user) || user.startsWith('-'))) return null;
  if (!HOST_RE.test(host) || host.startsWith('-')) return null;
  return `${user !== undefined ? `${user}@` : ''}${host}:${rest}`;
}

/** The format keys `git init` writes, in their order. */
export const FORMAT_KEYS: readonly string[] = ['repositoryformatversion', 'filemode', 'bare', 'logallrefupdates', 'symlinks', 'ignorecase', 'precomposeunicode'];
const REMOTE_KEYS: readonly string[] = ['url', 'pushurl', 'fetch', 'promisor', 'partialclonefilter'];
const BRANCH_KEYS: readonly string[] = ['remote', 'merge'];

/** `git config --null --list` output (`key\nvalue\0` …; a key without `=` has no `\n`) → pairs. */
export function parseConfigList(out: string): [string, string | null][] {
  const pairs: [string, string | null][] = [];
  for (const rec of out.split('\0')) {
    if (rec === '') continue;
    const nl = rec.indexOf('\n');
    pairs.push(nl < 0 ? [rec, null] : [rec.slice(0, nl), rec.slice(nl + 1)]);
  }
  return pairs;
}

/** A config value quoted as git reads it (always in double quotes); null when it cannot be written (a control character). */
export function quoteConfigValue(v: string): string | null {
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(v)) return null; // eslint-disable-line no-control-regex
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\t/g, '\\t')}"`;
}

/** A subsection name as git reads it in `[section "name"]`; null when it holds a line break or NUL. */
function quoteSubsection(s: string): string | null {
  if (/[\u0000\n\r]/.test(s)) return null; // eslint-disable-line no-control-regex
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * A downloaded repository's `.git/config`, written anew from the workspace's pairs (`git config --file .git/config
 * --null --list`, which never follows `include.path`): `[core]` with the format keys (in their order, the last value of
 * each), `[extensions]` with every `extensions.*` key, per remote `url` / `pushurl` (each through `downloadRemoteUrl`),
 * `fetch`, `promisor`, `partialclonefilter` (a remote with no address left is dropped), per branch `remote` / `merge`.
 * Nothing else survives. Values are always double-quoted and escaped; a value with a control character (other than a
 * tab) is dropped, a subsection with a line break or NUL drops its section.
 */
export function downloadGitConfig(pairs: readonly (readonly [string, string | null])[]): string {
  const core = new Map<string, string>();
  const ext = new Map<string, string>();
  const remotes = new Map<string, [string, string][]>();
  const branches = new Map<string, [string, string][]>();
  for (const [key, value] of pairs) {
    if (value === null) continue;
    const first = key.indexOf('.');
    const last = key.lastIndexOf('.');
    if (first < 0) continue;
    const section = key.slice(0, first).toLowerCase();
    const name = key.slice(last + 1).toLowerCase();
    const sub = first === last ? null : key.slice(first + 1, last);
    if (section === 'core' && sub === null && FORMAT_KEYS.includes(name)) core.set(name, value);
    else if (section === 'extensions' && sub === null && /^[a-z0-9-]+$/.test(name)) ext.set(name, value);
    else if (section === 'remote' && sub !== null && REMOTE_KEYS.includes(name)) {
      let v: string | null = value;
      if (name === 'url' || name === 'pushurl') v = downloadRemoteUrl(value);
      if (v === null) continue;
      const list = remotes.get(sub) ?? [];
      list.push([name, v]);
      remotes.set(sub, list);
    } else if (section === 'branch' && sub !== null && BRANCH_KEYS.includes(name)) {
      const list = branches.get(sub) ?? [];
      list.push([name, value]);
      branches.set(sub, list);
    }
  }
  const lines: string[] = [];
  const section = (header: string, entries: [string, string][]): void => {
    const body = entries.map(([k, v]) => {
      const q = quoteConfigValue(v);
      return q === null ? null : `\t${k} = ${q}`;
    });
    if (body.every((b) => b === null)) return;
    lines.push(header, ...body.filter((b): b is string => b !== null));
  };
  section('[core]', FORMAT_KEYS.filter((k) => core.has(k)).map((k) => [k, core.get(k)!]));
  section('[extensions]', [...ext.entries()]);
  for (const [name, list] of remotes) {
    const q = quoteSubsection(name);
    if (q === null || !list.some(([k]) => k === 'url' || k === 'pushurl')) continue;
    // the keys in the allowlist's order, each key's values in their order
    section(`[remote ${q}]`, REMOTE_KEYS.flatMap((k) => list.filter(([kk]) => kk === k)));
  }
  for (const [name, list] of branches) {
    const q = quoteSubsection(name);
    if (q === null) continue;
    section(`[branch ${q}]`, BRANCH_KEYS.flatMap((k) => list.filter(([kk]) => kk === k).slice(-1)));
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

// ---------------------------------------------------------------------------
// git helpers
// ---------------------------------------------------------------------------

/**
 * Run git and hand every NUL-terminated record of stdout to `onRecord` (a Buffer, raw bytes); `onRecord` returning false
 * stops git (enough read). Rejects when git fails (a `ProjectError` 500 with its last line) or a record is over 64 KiB.
 */
function gitRecords(args: readonly string[], o: { cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number }, onRecord: (rec: Buffer) => boolean | void): Promise<void> {
  if (o.signal?.aborted) return Promise.reject(new ProjectError(503, 'stopped'));
  return new Promise((resolve, reject) => {
    const child = spawnGit([...DOWNLOAD_GIT_CONFIG, ...args], { cwd: o.cwd, env: o.env });
    let pending: Buffer = Buffer.alloc(0);
    let failure: Error | null = null;
    let stopped = false;
    let stderr = '';
    const stop = (err?: Error): void => {
      if (err) failure ??= err;
      else stopped = true;
      killGit(child);
    };
    const timer = setTimeout(() => stop(new ProjectError(504, 'listing the project took too long', 'timeout')), o.timeoutMs ?? 10 * 60_000);
    timer.unref();
    const onAbort = (): void => stop(new ProjectError(503, 'stopped'));
    o.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout!.on('data', (d: Buffer) => {
      if (failure || stopped) return;
      let buf = pending.length ? Buffer.concat([pending, d]) : d;
      try {
        for (let nul = buf.indexOf(0); nul >= 0; nul = buf.indexOf(0)) {
          const rec = buf.subarray(0, nul);
          buf = buf.subarray(nul + 1);
          if (onRecord(rec) === false) return stop();
        }
      } catch (err) {
        return stop(err as Error);
      }
      if (buf.length > 64 * 1024) return stop(new ProjectError(500, 'git listed a path over 64 KiB'));
      pending = Buffer.from(buf);
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      if (stderr.length < 16 * 1024) stderr += d;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      if (failure) return reject(failure);
      if (stopped) return resolve();
      if (code !== 0) return reject(new ProjectError(500, `git ${args[0]} failed: ${stderr.trim().split('\n').at(-1)?.slice(0, 300) ?? ''}`));
      if (pending.length > 0) {
        try {
          onRecord(pending);
        } catch (err) {
          return reject(err as Error);
        }
      }
      resolve();
    });
  });
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
/** Raw path bytes → the path, or null when they are not UTF-8. */
function decodePath(raw: Buffer): string | null {
  try {
    return utf8.decode(raw);
  } catch {
    return null;
  }
}

/** git's view of `root`: its top level (a real path) or null (no work tree, or git refuses it). */
async function gitToplevel(root: string, env?: NodeJS.ProcessEnv): Promise<string | null> {
  const r = await runGit([...DOWNLOAD_GIT_CONFIG, 'rev-parse', '--show-toplevel'], { cwd: root, env, timeoutMs: 30_000 }).catch(() => null);
  if (!r || r.code !== 0) return null;
  const top = r.stdout.replace(/\n$/, '');
  return top ? fsp.realpath(top).catch(() => null) : null;
}

/** Why the project's history cannot go into a download, or null (spec §13.15 table). */
export async function historyProblemOf(root: string, env?: NodeJS.ProcessEnv): Promise<ZipHistoryProblem | null> {
  const realRoot = await fsp.realpath(root);
  const dotGit = path.join(root, '.git');
  const st = await fsp.lstat(dotGit).catch(() => null);
  if (!st) return (await gitToplevel(root, env)) === null ? 'no-git' : 'nested';
  if (st.isSymbolicLink()) return 'outside';
  if (st.isFile()) return 'gitfile';
  if (!st.isDirectory()) return 'no-git';
  for (const part of ['objects', 'refs']) {
    const s = await fsp.lstat(path.join(dotGit, part)).catch(() => null);
    if (s?.isSymbolicLink()) return 'outside';
  }
  if (await fsp.lstat(path.join(dotGit, 'objects', 'info', 'alternates')).catch(() => null)) return 'alternates';
  if (await fsp.lstat(path.join(dotGit, 'reftable')).catch(() => null)) return 'reftable';
  const top = await gitToplevel(root, env);
  if (top === null) return 'no-git';
  if (top !== realRoot) return 'nested';
  return null;
}

// ---------------------------------------------------------------------------
// The working tree
// ---------------------------------------------------------------------------

export interface TreeEntry {
  /** Project path, `/`-separated. */
  rel: string;
  kind: 'file' | 'link';
  executable: boolean;
  /** lstat's size (a link: its target's length). */
  size: number;
  dev: number;
  ino: number;
  mtime: Date;
}

export interface TreeListing {
  entries: TreeEntry[];
  /** Files and links (stops one past the limit). */
  count: number;
  bytes: number;
  /** Past `entries` or `bytes`: the listing stopped. */
  over: boolean;
  skipped: { path: string; why: ZipSkipReason }[];
  skippedCount: number;
  windowsNames: number;
}

/** Index modes of tracked paths (null for an untracked path). */
type Listed = Map<string, number | null>;

/** The paths git would put into the project (tracked with their index mode, untracked not ignored). */
async function listPaths(root: string, o: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; hasRepo: boolean }, onUnsafe: (shown: string) => void): Promise<Listed> {
  const listed: Listed = new Map();
  const add = (raw: Buffer, mode: number | null): void => {
    const rel = decodePath(raw);
    if (rel === null) return onUnsafe(raw.toString('utf8'));
    if (!listed.has(rel) || mode !== null) listed.set(rel, mode);
  };
  if (o.hasRepo) {
    await gitRecords(['ls-files', '-z', '-s'], { cwd: root, env: o.env, signal: o.signal }, (rec) => {
      const tab = rec.indexOf(0x09);
      if (tab < 0) throw new ProjectError(500, 'git ls-files: an unexpected record');
      const mode = Number.parseInt(rec.subarray(0, rec.indexOf(0x20)).toString('latin1'), 8);
      add(rec.subarray(tab + 1), Number.isFinite(mode) ? mode : 0);
    });
    await gitRecords(['ls-files', '-z', '--others', '--exclude-standard'], { cwd: root, env: o.env, signal: o.signal }, (rec) => add(rec, null));
    return listed;
  }
  // no repository: the project's own .gitignore files decide, through an empty temporary repository
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-zip-ignore-'));
  try {
    const init = await runGit(['init', '--quiet', '--bare', '--template=', tmp], { cwd: tmp, env: o.env, timeoutMs: 30_000 });
    if (init.code !== 0) throw new ProjectError(500, 'git init of the temporary repository failed');
    await gitRecords([`--git-dir=${tmp}`, `--work-tree=${root}`, 'ls-files', '-z', '--others', '--exclude-standard'], { cwd: root, env: o.env, signal: o.signal }, (rec) => add(rec, null));
  } finally {
    await rmrf(tmp).catch(() => undefined);
  }
  return listed;
}

/**
 * The working tree as the `.zip` will hold it (see the module header): listed with `lstat` only, in byte order of
 * paths, stopping one past `limits.entries` / `limits.bytes`.
 */
export async function listTree(root: string, o: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; codec?: ZipCodec; limits?: Pick<DownloadLimits, 'entries' | 'bytes'> } = {}): Promise<TreeListing> {
  const codec = o.codec ?? DEFAULT_ZIP_CODEC;
  const limits = o.limits ?? DOWNLOAD_LIMITS;
  const hasRepo = (await gitToplevel(root, o.env)) !== null;
  const skippedAll: { path: string; why: ZipSkipReason }[] = [];
  const skip = (p: string, why: ZipSkipReason): void => void skippedAll.push({ path: p, why });
  const listed = await listPaths(root, { env: o.env, signal: o.signal, hasRepo }, (shown) => skip(shown, 'unsafe-name'));
  const paths = [...listed.keys()].sort(comparePaths);
  const folders = new Map<string, 'dir' | 'link' | 'gone' | 'other'>();
  const folderKind = async (rel: string): Promise<'dir' | 'link' | 'gone' | 'other'> => {
    const known = folders.get(rel);
    if (known) return known;
    const st: fs.Stats | null | 'error' = await fsp.lstat(path.join(root, rel)).catch((err: unknown) => (isGone(err) ? null : 'error' as const));
    const kind = st === null ? 'gone' : st === 'error' ? 'other' : st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'other';
    folders.set(rel, kind);
    return kind;
  };
  const out: TreeListing = { entries: [], count: 0, bytes: 0, over: false, skipped: [], skippedCount: 0, windowsNames: 0 };
  for (const raw of paths) {
    if (o.signal?.aborted) throw new ProjectError(503, 'stopped');
    // git lists an untracked nested repository as `sub/`
    const isDirListing = raw.endsWith('/');
    const rel = isDirListing ? raw.replace(/\/+$/, '') : raw;
    const segs = rel.split('/');
    // a `.git` segment: only the history's allowlist ever writes into a .git (a crafted index can list .git/hooks/…)
    if (rel === '' || segs.includes('.git') || codec.nameProblem(`${NAME_CHECK_STEM}/${rel}`) !== null) {
      skip(rel || raw, 'unsafe-name');
      continue;
    }
    let blocked = false;
    for (let i = 1; i < segs.length && !blocked; i++) {
      const k = await folderKind(segs.slice(0, i).join('/'));
      if (k !== 'dir') blocked = true; // a link on the way (git never lists below one), or gone
    }
    if (blocked) continue;
    const mode = listed.get(raw) ?? null;
    let st: fs.Stats;
    try {
      st = await fsp.lstat(path.join(root, rel));
    } catch (err) {
      if (isGone(err)) continue;
      throw err;
    }
    if (st.isDirectory() || mode === 0o160000 || isDirListing) {
      skip(rel, 'nested-repository');
      continue;
    }
    let kind: 'file' | 'link';
    if (st.isFile()) kind = 'file';
    else if (st.isSymbolicLink()) kind = 'link';
    else {
      skip(rel, 'special-file');
      continue;
    }
    if (codec.windowsNameProblem(rel) !== null) out.windowsNames++;
    out.count++;
    out.bytes += st.size;
    out.entries.push({ rel, kind, executable: kind === 'file' && (mode === 0o100755 || (st.mode & 0o111) !== 0), size: st.size, dev: st.dev, ino: st.ino, mtime: st.mtime });
    if (out.count > limits.entries || out.bytes > limits.bytes) {
      out.over = true;
      break;
    }
  }
  skippedAll.sort((a, b) => comparePaths(a.path, b.path));
  out.skipped = skippedAll.slice(0, AGENT_FILES_LIMITS.listed);
  out.skippedCount = skippedAll.length;
  return out;
}

// ---------------------------------------------------------------------------
// The history
// ---------------------------------------------------------------------------

/**
 * Whether git must never write `rel` (a path an index names) on the user's computer: empty, absolute, a `\`, an empty,
 * `.` or `..` segment, a `.git` segment or a `.git` alias (`isGitAlias`). git checks no path of an index it reads:
 * `git checkout -- .` writes an entry `.git/hooks/post-checkout` where it says.
 */
export function gitMustNotWrite(rel: string): boolean {
  if (rel === '' || rel.startsWith('/') || rel.includes('\\')) return true;
  return rel.split('/').some((seg) => seg === '' || seg === '.' || seg === '..' || seg === '.git' || isGitAlias(seg));
}

/** Code points HFS+ ignores in a name (git's `is_hfs_dotgit` list, as `src/cloud/zip/names.ts`). */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
const NON_ASCII_RE = /[^\u0000-\u007f]/; // eslint-disable-line no-control-regex

/**
 * *(S-1)* The key of `rel` on every file system a download reaches, to tell whether a path lies below a link there:
 * per segment the code points HFS+ ignores dropped, NFC, case folded (upper, then lower case: `ß` = `ss`), trailing
 * dots and spaces dropped (Windows). Two paths with one key may be one file on the user's computer.
 */
export function linkKey(rel: string): string {
  return rel
    .split('/')
    .map((seg) => {
      const s = NON_ASCII_RE.test(seg) ? seg.replace(HFS_IGNORED, '').normalize('NFC').toUpperCase().toLowerCase().normalize('NFC') : seg.toLowerCase();
      return s.replace(/[. ]+$/, '');
    })
    .join('/');
}

/**
 * Whether an index (its bytes, from the snapshot) names only paths git may write (`gitMustNotWrite`, and UTF-8) and no
 * path below a link (*S-1*, `linkKey`): a link the index itself tracks (mode `120000`) or one of `links` — the links of
 * the working tree the `.zip` holds. git that checks out `s/hooks/post-checkout` below a link `s → .git` writes into
 * `.git` unless its own leading-link check stops it; the download does not count on the user's git. git reads **that
 * copy** — any index version — as the index of a scratch repository (`git init --template=`, the object format of the
 * repository at `cwd`; removed afterwards): `gitEnv` drops `GIT_INDEX_FILE`, so pointing git at the copy through the
 * environment would check the live index instead, which the workspace may have swapped back meanwhile. An index git
 * cannot read is not safe either.
 */
export async function indexIsSafe(index: Buffer, o: { cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; links?: Iterable<string> }): Promise<boolean> {
  const stopped = (): void => {
    if (o.signal?.aborted) throw new ProjectError(503, 'stopped');
  };
  stopped();
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-zip-index-'));
  try {
    const fmt = await runGit([...DOWNLOAD_GIT_CONFIG, 'rev-parse', '--show-object-format'], { cwd: o.cwd, env: o.env, signal: o.signal, timeoutMs: 30_000 });
    stopped();
    const format = fmt.stdout.trim();
    if (fmt.code !== 0 || !/^sha(?:1|256)$/.test(format)) return false;
    const work = path.join(tmp, 'w');
    const init = await runGit([...DOWNLOAD_GIT_CONFIG, 'init', '--quiet', '--template=', `--object-format=${format}`, work], { cwd: tmp, env: o.env, signal: o.signal, timeoutMs: 30_000 });
    stopped();
    if (init.code !== 0) return false;
    await fsp.writeFile(path.join(work, '.git', 'index'), index, { mode: 0o600 });
    let safe = true;
    // the keys of every folder an entry lies in, and of every link the index tracks: in any order (case folds)
    const folders = new Set<string>();
    const links = new Set<string>();
    for (const l of o.links ?? []) links.add(linkKey(l));
    await gitRecords(['ls-files', '-z', '-s'], { cwd: work, env: o.env, signal: o.signal, timeoutMs: 120_000 }, (rec) => {
      // `<mode> <oid> <stage>\t<path>`
      const tab = rec.indexOf(0x09);
      const rel = tab < 0 ? null : decodePath(rec.subarray(tab + 1));
      if (rel === null || gitMustNotWrite(rel)) return (safe = false);
      const key = linkKey(rel);
      if (rec.subarray(0, rec.indexOf(0x20)).toString('latin1') === '120000') links.add(key);
      for (let at = key.indexOf('/'); at >= 0; at = key.indexOf('/', at + 1)) folders.add(key.slice(0, at));
      return true;
    });
    if (!safe) return false;
    for (const l of links) if (folders.has(l)) return false;
    return true;
  } catch (err) {
    if (err instanceof ProjectError && err.status === 503) throw err; // stopped
    return false;
  } finally {
    await rmrf(tmp).catch(() => undefined);
  }
}

/** Files of `.git` taken as they are, outside `objects/` (the snapshot), besides `refs/**` and `logs/**`. */
const SNAPSHOT_FILES: readonly string[] = ['packed-refs', 'HEAD', 'index', 'shallow', 'ORIG_HEAD', 'MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'info/exclude', 'info/attributes'];
const LOOSE_DIR_RE = /^[0-9a-f]{2}$/;
const LOOSE_FILE_RE = /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/;

/** Is `objects/<rel>` taken (spec §13.15 allowlist: everything but temporary files and git's derived caches)? */
export function isTakenObjectPath(rel: string): boolean {
  const segs = rel.split('/');
  const base = segs[segs.length - 1];
  if (base.endsWith('.lock')) return false;
  if (segs.length === 1) return !base.startsWith('tmp_') && !base.startsWith('incoming-');
  if (segs[0] === 'info') {
    if (segs.length !== 2) return false; // commit-graphs/…
    return !['commit-graph', 'packs', 'alternates', 'http-alternates'].includes(base);
  }
  if (segs[0] === 'pack') {
    if (segs.length !== 2) return false;
    return !base.startsWith('tmp_') && !base.startsWith('multi-pack-index') && !base.endsWith('.bitmap') && !base.endsWith('.rev');
  }
  if (segs[0].startsWith('tmp_') || segs[0].startsWith('incoming-')) return false;
  return segs.length === 2 && LOOSE_DIR_RE.test(segs[0]) && LOOSE_FILE_RE.test(base);
}

export interface GitFileEntry {
  /** Relative to `.git`, `/`-separated. */
  rel: string;
  size: number;
  dev: number;
  ino: number;
  mtime: Date;
}

/** Regular files under `.git/<dir>` (recursively; links, special files and `*.lock` left out), in byte order. */
async function walkGit(gitDir: string, dir: string, filter: (rel: string) => boolean = () => true): Promise<GitFileEntry[]> {
  const out: GitFileEntry[] = [];
  const walk = async (rel: string): Promise<void> => {
    let names: string[];
    try {
      names = await fsp.readdir(path.join(gitDir, rel));
    } catch (err) {
      if (isGone(err)) return;
      throw err;
    }
    for (const name of names) {
      const r = `${rel}/${name}`;
      const st: fs.Stats | null = await fsp.lstat(path.join(gitDir, r)).catch((err: unknown) => (isGone(err) ? null : Promise.reject(err)));
      if (!st || name.endsWith('.lock')) continue;
      if (st.isDirectory()) await walk(r);
      else if (st.isFile() && filter(r)) out.push({ rel: r, size: st.size, dev: st.dev, ino: st.ino, mtime: st.mtime });
    }
  };
  const top = await fsp.lstat(path.join(gitDir, dir)).catch(() => null);
  if (top?.isDirectory()) await walk(dir);
  return out.sort((a, b) => comparePaths(a.rel, b.rel));
}

/** The snapshot's files, listed (not read): the fixed ones, `refs/**`, `logs/**`. */
async function listSnapshot(gitDir: string): Promise<{ rest: GitFileEntry[]; logs: GitFileEntry[] }> {
  const rest: GitFileEntry[] = [];
  for (const rel of SNAPSHOT_FILES) {
    const st = await fsp.lstat(path.join(gitDir, rel)).catch(() => null);
    if (st?.isFile()) rest.push({ rel, size: st.size, dev: st.dev, ino: st.ino, mtime: st.mtime });
  }
  rest.push(...(await walkGit(gitDir, 'refs')));
  return { rest, logs: await walkGit(gitDir, 'logs') };
}

/** The workspace's `.git/config` rewritten (`downloadGitConfig`); a config over `configBytes` gives the format keys only. */
export async function rewrittenConfig(gitDir: string, o: { env?: NodeJS.ProcessEnv; configBytes?: number } = {}): Promise<string> {
  const file = path.join(gitDir, 'config');
  const st = await fsp.lstat(file).catch(() => null);
  if (!st?.isFile()) return '';
  const max = o.configBytes ?? DOWNLOAD_LIMITS.configBytes;
  const args = st.size > max ? ['config', '--file', file, '--null', '--get-regexp', '^(core\\.(repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|precomposeunicode)|extensions\\..*)$'] : ['config', '--file', file, '--null', '--list'];
  const r = await runGit([...DOWNLOAD_GIT_CONFIG, ...args], { cwd: gitDir, env: o.env, timeoutMs: 30_000, maxOutput: 2 * max });
  if (r.code !== 0 && r.code !== 1) throw new ProjectError(500, 'git config cannot read the repository configuration');
  // --get-regexp --null separates key and value with a newline as --list does
  return downloadGitConfig(parseConfigList(r.stdout));
}

/** The folders a download's `.git` always holds (git does not open a repository without `refs/`). */
export const GIT_FOLDERS: readonly string[] = ['', 'refs', 'refs/heads', 'refs/tags', 'objects', 'objects/info', 'objects/pack'];

/** Every folder of `.git` the `.zip` holds: `GIT_FOLDERS` and every parent of a taken file, in byte order. */
export function gitFoldersOf(files: Iterable<string>): string[] {
  const set = new Set<string>(GIT_FOLDERS);
  for (const f of files) {
    const segs = f.split('/');
    for (let i = 1; i < segs.length; i++) set.add(segs.slice(0, i).join('/'));
  }
  return [...set].sort(comparePaths);
}

export interface HistorySize {
  entries: number;
  bytes: number;
  /** The reflogs would pass the snapshot's limit: left out. */
  reflogsOmitted: boolean;
  /** The snapshot passes its limit even without the reflogs (`git-metadata`). */
  tooLarge: boolean;
}

/** The history's size, with `lstat` only (the dialog's check). */
export async function historySize(root: string, o: { env?: NodeJS.ProcessEnv; limits?: Pick<DownloadLimits, 'snapshotBytes' | 'configBytes'> } = {}): Promise<HistorySize> {
  const limits = o.limits ?? DOWNLOAD_LIMITS;
  const gitDir = path.join(root, '.git');
  const snap = await listSnapshot(gitDir);
  const config = Buffer.byteLength(await rewrittenConfig(gitDir, { env: o.env, configBytes: limits.configBytes }));
  const restBytes = snap.rest.reduce((n, f) => n + f.size, 0) + config;
  const logBytes = snap.logs.reduce((n, f) => n + f.size, 0);
  const tooLarge = restBytes > limits.snapshotBytes;
  const reflogsOmitted = !tooLarge && restBytes + logBytes > limits.snapshotBytes;
  const objects = await walkGit(gitDir, 'objects', (rel) => isTakenObjectPath(rel.slice('objects/'.length)));
  const files = [...snap.rest.map((f) => f.rel), 'config', ...(reflogsOmitted ? [] : snap.logs.map((f) => f.rel)), ...objects.map((f) => f.rel)];
  const folders = gitFoldersOf(files);
  return {
    entries: files.length + folders.length,
    bytes: restBytes + (reflogsOmitted ? 0 : logBytes) + objects.reduce((n, f) => n + f.size, 0),
    reflogsOmitted,
    tooLarge,
  };
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/** The dialog's check (`POST /control/projects/<slug>/zip/check`): sizes with `lstat` only, the skipped, the agent files. */
export async function checkProject(root: string, o: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; codec?: ZipCodec; limits?: DownloadLimits } = {}): Promise<SupervisorZipCheck> {
  const limits = o.limits ?? DOWNLOAD_LIMITS;
  const tree = await listTree(root, { env: o.env, signal: o.signal, codec: o.codec, limits });
  const problem = await historyProblemOf(root, o.env);
  const out: SupervisorZipCheck = { tree: { entries: tree.count, bytes: tree.bytes }, history: null, limits: { entries: ZIP_DOWNLOAD_LIMITS.entries, bytes: ZIP_DOWNLOAD_LIMITS.bytes } };
  if (problem) out.historyProblem = problem;
  else {
    const h = await historySize(root, { env: o.env, limits });
    // a snapshot over its limit even without the reflogs cannot go in: the history is unavailable (git-metadata)
    if (h.tooLarge) out.historyProblem = 'git-metadata';
    else {
      out.history = { entries: h.entries, bytes: h.bytes };
      if (h.reflogsOmitted) out.reflogsOmitted = true;
    }
  }
  if (tree.skippedCount > 0) {
    out.skipped = tree.skipped;
    out.skippedCount = tree.skippedCount;
  }
  if (tree.windowsNames > 0) out.windowsNames = tree.windowsNames;
  const files = await agentFilesCheck(root, { paths: tree.entries.map((e) => e.rel) });
  if (files.count > 0) out.agentFiles = { changed: files.changed, count: files.count };
  return out;
}

// ---------------------------------------------------------------------------
// The stream
// ---------------------------------------------------------------------------

/** Test hooks of `streamProject` (spec §13.15 tests: a commit after the snapshot, a gc after the listing …). */
export interface StreamHooks {
  /** The snapshot's files are listed (and the config rewritten), none read yet. */
  afterSnapshotListing?: () => Promise<void> | void;
  /** A snapshot file was read (its path under `.git`). */
  onSnapshotRead?: (rel: string) => Promise<void> | void;
  afterSnapshot?: () => Promise<void> | void;
  afterListing?: () => Promise<void> | void;
  /** Before each entry after the top folder (its name inside the `.zip`). */
  beforeEntry?: (name: string) => Promise<void> | void;
  /** A loose object was regenerated from `git cat-file` (its path under `.git`). */
  onRegenerated?: (rel: string) => void;
}

export interface StreamOptions {
  history: boolean;
  /** The top folder (`ZIP_STEM_RE`). */
  folder: string;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  codec?: ZipCodec;
  limits?: DownloadLimits;
  hooks?: StreamHooks;
  /** The supervisor's journal (why a download was cut). */
  log?: (line: string) => void;
}

/** A download cut while streaming (the reason goes to the journal; the browser sees a failed download). */
export class DownloadCut extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DownloadCut';
  }
}

/** `git cat-file --batch`, one process per download, started on first need: an object's type and content. */
class CatFile {
  private child: ReturnType<typeof spawnGit> | null = null;
  private buf: Buffer = Buffer.alloc(0);
  private waiters: (() => void)[] = [];
  private ended = false;

  constructor(private readonly gitDir: string, private readonly env?: NodeJS.ProcessEnv) {}

  private start(): ReturnType<typeof spawnGit> {
    if (this.child) return this.child;
    const child = spawnGit([...DOWNLOAD_GIT_CONFIG, `--git-dir=${this.gitDir}`, 'cat-file', '--batch'], { cwd: this.gitDir, env: this.env, stdin: true });
    child.stdout!.on('data', (d: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      this.wake();
    });
    child.stdout!.on('end', () => {
      this.ended = true;
      this.wake();
    });
    child.stdin!.on('error', () => undefined);
    child.on('error', () => {
      this.ended = true;
      this.wake();
    });
    this.child = child;
    return child;
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  private async need(n: number): Promise<void> {
    while (this.buf.length < n) {
      if (this.ended) throw new DownloadCut('git cat-file ended early');
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }

  /** The object (null when git does not have it). Objects are read whole: a regenerated loose object is small in practice. */
  async read(oid: string): Promise<{ type: string; content: Buffer } | null> {
    const child = this.start();
    child.stdin!.write(`${oid}\n`);
    for (;;) {
      const nl = this.buf.indexOf(0x0a);
      if (nl >= 0) break;
      if (this.buf.length > 4096) throw new DownloadCut('git cat-file answered an unexpected header');
      await this.need(this.buf.length + 1);
    }
    const nl = this.buf.indexOf(0x0a);
    const header = this.buf.subarray(0, nl).toString('latin1');
    this.buf = this.buf.subarray(nl + 1);
    if (header.endsWith(' missing')) return null;
    const m = /^[0-9a-f]+ (blob|tree|commit|tag) (\d+)$/.exec(header);
    if (!m) throw new DownloadCut('git cat-file answered an unexpected header');
    const size = Number(m[2]);
    await this.need(size + 1);
    const content = Buffer.from(this.buf.subarray(0, size));
    this.buf = this.buf.subarray(size + 1);
    return { type: m[1], content };
  }

  close(): void {
    if (this.child) {
      this.child.stdin!.end();
      killGit(this.child);
    }
    this.ended = true;
    this.wake();
  }
}

/** A loose object's bytes from its type and content: `"<type> <size>\0" + content`, zlib-deflated. */
export function looseObjectBytes(type: string, content: Buffer): Buffer {
  return zlib.deflateSync(Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content]));
}

/**
 * The `.zip` of a project as a byte stream with backpressure (see the module header). The top folder is written at
 * once; everything else follows. An abort of `signal` (the request closed, a rename or a trash) or a cut (a limit, a
 * read error, a pack gone) destroys the stream with an error: the writer never writes an end record then.
 */
export function streamProject(root: string, o: StreamOptions): Readable {
  if (!ZIP_STEM_RE.test(o.folder)) throw new ProjectError(400, 'invalid folder', 'bad-request');
  const codec = o.codec ?? DEFAULT_ZIP_CODEC;
  const limits = o.limits ?? DOWNLOAD_LIMITS;
  const hooks = o.hooks ?? {};
  const writer: ZipWriter = codec.createZipWriter();
  const out = new PassThrough({ highWaterMark: 64 * 1024 });
  writer.output.on('error', (err) => out.destroy(err));
  writer.output.pipe(out);
  const top = `${o.folder}/`;
  const gitDir = path.join(root, '.git');
  const held = new Map<string, fsp.FileHandle>();
  let cat: CatFile | null = null;
  let entries = 0;
  let bytes = 0;
  const cut = (why: string): DownloadCut => new DownloadCut(why);
  const countEntry = (): void => {
    entries++;
    if (entries > limits.entries + 1) throw cut(`more than ${limits.entries} entries`);
  };
  const countBytes = (n: number): void => {
    bytes += n;
    if (bytes > limits.bytes) throw cut(`more than ${limits.bytes} bytes of content`);
  };
  const stopped = (): void => {
    if (o.signal.aborted) throw cut('stopped');
  };

  /** A regular file opened O_NOFOLLOW whose fstat matches the listing (null: gone, or not the listed file). */
  const openMatching = async (file: string, e: { dev: number; ino: number }): Promise<fsp.FileHandle | null> => {
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (isGone(err) || code === 'ELOOP') return null;
      throw err;
    }
    const st = await fh.stat();
    if (!st.isFile() || st.dev !== e.dev || st.ino !== e.ino) {
      await fh.close();
      return null;
    }
    return fh;
  };

  const addFile = async (name: string, fh: fsp.FileHandle, executable: boolean, mtime: Date, store?: boolean): Promise<void> => {
    // lazy: nothing is read before the writer asks, and a limit passed while reading errors the data stream
    const data = Readable.from(
      (async function* () {
        for await (const chunk of fh.createReadStream({ start: 0, autoClose: false })) {
          countBytes((chunk as Buffer).length);
          yield chunk as Buffer;
        }
      })(),
      { objectMode: false },
    );
    try {
      await writer.add({ name, kind: 'file', executable, mtime, data, ...(store !== undefined ? { store } : {}) });
    } finally {
      await fh.close().catch(() => undefined);
    }
  };

  const run = async (): Promise<void> => {
    const epoch = new Date(0);
    // (1) the top folder, at once
    await writer.add({ name: top, kind: 'dir', mtime: epoch });
    countEntry();
    // the history's snapshot, before anything under objects/ is listed
    let snapshot: { rel: string; data: Buffer; mtime: Date }[] = [];
    let objects: GitFileEntry[] = [];
    if (o.history) {
      const problem = await historyProblemOf(root, o.env);
      if (problem) throw new ProjectError(409, `the history is unavailable (${problem})`, undefined);
      const listedSnap = await listSnapshot(gitDir);
      const config = await rewrittenConfig(gitDir, { env: o.env, configBytes: limits.configBytes });
      await hooks.afterSnapshotListing?.();
      const realGitDir = await fsp.realpath(gitDir);
      let total = Buffer.byteLength(config);
      // the listed sizes first (a huge index is never read), then what is read
      if (listedSnap.rest.reduce((n, f) => n + f.size, total) > limits.snapshotBytes) throw cut('zip-too-large: git-metadata');
      /**
       * A snapshot file as it is now, by path: git replaces HEAD, refs, packed-refs and the index by rename (a new
       * inode), so the listing's inode is not asked for. Opened `O_NOFOLLOW`, a regular file, and where it was asked
       * for (`/proc/self/fd`: no link on the way). null: gone or not that; 'over': larger than `max`.
       */
      const read = async (rel: string, max: number): Promise<{ data: Buffer; mtime: Date } | null | 'over'> => {
        let fh: fsp.FileHandle;
        try {
          fh = await fsp.open(path.join(gitDir, rel), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        } catch (err) {
          if (isGone(err) || (err as NodeJS.ErrnoException).code === 'ELOOP') return null;
          throw err;
        }
        try {
          const st = await fh.stat();
          if (!st.isFile()) return null;
          const at = await fsp.readlink(`/proc/self/fd/${fh.fd}`);
          const want = path.join(realGitDir, rel);
          if (at !== want && at !== `${want} (deleted)`) return null; // a folder on the way became a link
          if (st.size > max) return 'over';
          const data = await fh.readFile();
          return data.length > max ? 'over' : { data, mtime: st.mtime };
        } finally {
          await fh.close();
          await hooks.onSnapshotRead?.(rel);
        }
      };
      const take = async (rel: string): Promise<boolean> => {
        const got = await read(rel, limits.snapshotBytes - total);
        if (got === 'over') throw cut('zip-too-large: git-metadata');
        if (!got) return false;
        total += got.data.length;
        snapshot.push({ rel, data: got.data, mtime: got.mtime });
        return true;
      };
      // the loose refs first, then packed-refs (git's order: a pack-refs meanwhile moves a ref into packed-refs before
      // it deletes the loose one, so no ref is lost), then HEAD — never left out — and the rest
      for (const f of listedSnap.rest) if (f.rel.startsWith('refs/')) await take(f.rel);
      for (const rel of SNAPSHOT_FILES) {
        if (!(await take(rel)) && rel === 'HEAD') throw cut('.git/HEAD is gone or not a regular file');
      }
      snapshot.push({ rel: 'config', data: Buffer.from(config), mtime: epoch });
      const logs: { rel: string; data: Buffer; mtime: Date }[] = [];
      let logBytes = 0;
      const logsListed = listedSnap.logs.reduce((n, f) => n + f.size, 0);
      for (const f of total + logsListed > limits.snapshotBytes ? [] : listedSnap.logs) {
        const got = await read(f.rel, limits.snapshotBytes - total - logBytes);
        if (got === null) continue;
        if (got === 'over') {
          logs.length = 0;
          o.log?.(`zip: the reflogs of ${root} pass the snapshot's limit; left out`);
          break;
        }
        logBytes += got.data.length;
        logs.push({ rel: f.rel, data: got.data, mtime: got.mtime });
      }
      if (total + logsListed > limits.snapshotBytes) o.log?.(`zip: the reflogs of ${root} pass the snapshot's limit; left out`);
      snapshot.push(...logs);
      snapshot = snapshot.sort((a, b) => comparePaths(a.rel, b.rel));
    }
    await hooks.afterSnapshot?.();
    stopped();
    // the listings: the working tree, objects/ (every pack and index held open now)
    const tree = await listTree(root, { env: o.env, signal: o.signal, codec, limits });
    if (tree.over) throw cut('the working tree passes the limits');
    if (o.history) {
      // an index that names a path inside .git (or one git must not write), or one below a link — its own, or one of
      // the working tree the .zip holds (S-1) — is left out: git rebuilds one (`git reset`)
      const index = snapshot.find((f) => f.rel === 'index');
      const links = tree.entries.filter((e) => e.kind === 'link').map((e) => e.rel);
      if (index && !(await indexIsSafe(index.data, { cwd: root, env: o.env, signal: o.signal, links }))) {
        snapshot = snapshot.filter((f) => f !== index);
        o.log?.(`zip: the index of ${root} names a path git must not write (inside .git, below a link, or leaving the project); left out`);
      }
      objects = await walkGit(gitDir, 'objects', (rel) => isTakenObjectPath(rel.slice('objects/'.length)));
      for (const f of objects) {
        if (held.size >= limits.heldPackFiles) break;
        if (!/^objects\/pack\/pack-[^/]+\.(?:pack|idx)$/.test(f.rel)) continue;
        const fh = await openMatching(path.join(gitDir, f.rel), f);
        if (fh) held.set(f.rel, fh);
      }
    }
    await hooks.afterListing?.();
    // (2) the working tree, in byte order
    for (const e of tree.entries) {
      stopped();
      const name = `${top}${e.rel}`;
      await hooks.beforeEntry?.(name);
      const file = path.join(root, e.rel);
      if (e.kind === 'link') {
        const st: fs.Stats | null = await fsp.lstat(file).catch((err: unknown) => (isGone(err) ? null : Promise.reject(err)));
        if (!st?.isSymbolicLink() || st.dev !== e.dev || st.ino !== e.ino) continue;
        const target: Buffer | null = await fsp.readlink(file, { encoding: 'buffer' }).catch((err: unknown) => (isGone(err) ? null : Promise.reject(err)));
        if (!target) continue;
        countEntry();
        countBytes(target.length);
        await writer.add({ name, kind: 'link', mtime: e.mtime, data: target });
        continue;
      }
      const fh = await openMatching(file, e);
      if (!fh) continue; // vanished, or no longer the listed file
      countEntry();
      await addFile(name, fh, e.executable, e.mtime);
    }
    if (!o.history) return;
    // (3) the .git folders
    const gitTop = `${top}.git/`;
    const taken = [...objects.map((f) => f.rel), ...snapshot.map((f) => f.rel)];
    for (const folder of gitFoldersOf(taken)) {
      stopped();
      const name = folder === '' ? gitTop : `${gitTop}${folder}/`;
      await hooks.beforeEntry?.(name);
      countEntry();
      await writer.add({ name, kind: 'dir', mtime: epoch });
    }
    // (4) objects/
    for (const f of objects) {
      stopped();
      const name = `${gitTop}${f.rel}`;
      await hooks.beforeEntry?.(name);
      countEntry();
      const heldFh = held.get(f.rel);
      if (heldFh) {
        held.delete(f.rel);
        await addFile(name, heldFh, false, f.mtime);
        continue;
      }
      const fh = await openMatching(path.join(gitDir, f.rel), f);
      if (fh) {
        await addFile(name, fh, false, f.mtime);
        continue;
      }
      const loose = /^objects\/([0-9a-f]{2})\/([0-9a-f]{38}|[0-9a-f]{62})$/.exec(f.rel);
      if (!loose) throw cut(`${f.rel} is gone`);
      cat ??= new CatFile(gitDir, o.env);
      const obj = await cat.read(loose[1] + loose[2]);
      if (!obj) {
        o.log?.(`zip: ${f.rel} is gone and git no longer has it; left out`);
        entries--;
        continue;
      }
      const data = looseObjectBytes(obj.type, obj.content);
      countBytes(data.length);
      hooks.onRegenerated?.(f.rel);
      await writer.add({ name, kind: 'file', mtime: f.mtime, data, store: true });
    }
    // (5) the snapshot
    for (const f of snapshot) {
      stopped();
      const name = `${gitTop}${f.rel}`;
      await hooks.beforeEntry?.(name);
      countEntry();
      countBytes(f.data.length);
      await writer.add({ name, kind: 'file', mtime: f.mtime, data: f.data });
    }
  };

  const cleanup = async (): Promise<void> => {
    cat?.close();
    for (const fh of held.values()) await fh.close().catch(() => undefined);
    held.clear();
  };
  const onAbort = (): void => writer.abort(cut('stopped'));
  o.signal.addEventListener('abort', onAbort, { once: true });
  void run()
    .then(() => writer.finish())
    .then(
      () => undefined,
      (err: unknown) => {
        o.log?.(`zip: the download of ${root} was cut: ${(err as Error)?.message ?? String(err)}`);
        writer.abort(err instanceof Error ? err : new Error(String(err)));
      },
    )
    .finally(() => {
      o.signal.removeEventListener('abort', onAbort);
      void cleanup();
    });
  return out;
}
