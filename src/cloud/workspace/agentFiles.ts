/**
 * *(M7, zip; spec §13.15 Agent files)* Which files of a project steer an agent, whether they differ from every
 * version halugraph has seeded, and the **agent-files record** an import leaves (D31).
 *
 * `agentFilesCheck(root, {paths})` → `{changed (≤ 20, path order), count}` over a listing the caller already has (a
 * `.zip`'s written entries, a download's listing, an imported commit's `git ls-tree -r --name-only`): it never walks.
 * A file is **changed** when it is not a regular file (a link counts as changed, also a link where a folder of the
 * list is, `.claude` → elsewhere), when it cannot be read (`EACCES`, an I/O error), or when its git blob id (SHA-1 of
 * `blob <n>\0` + its bytes, in-process) is not among the known ids for its path (`agentFilesKnown.json`, made by
 * `scripts/agent-files-known.mjs`). A path the template never had counts as changed; a known path the project lacks
 * does not — except `opencode.json`: with neither `opencode.json` nor `opencode.jsonc` at the root it is listed
 * (OpenCode then runs every command without asking, §11.6). A file whose template has placeholder lines (`AGENTS.md`'s
 * `**Project:** {{PROJECT_NAME}} — {{PROJECT_DESCRIPTION}}`) is **folded** first: a line matching one of that
 * version's placeholder lines — each placeholder standing for any text without a line break — becomes the placeholder
 * line itself, then it is hashed. At most `AGENT_FILES_LIMITS.files` files and `.bytes` bytes are read, in path order;
 * the rest counts as changed (counted, not read).
 *
 * **Which files** (the project's paths): everything under a folder named `.claude`, `.codex`, `.opencode` or `.agents`
 * (at the root or deeper); everything under `process/`, `tools/cmd/` and `tools/doc/` at the root (and those folders, or
 * `tools`, when they are links); files named `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`,
 * `opencode.json` or `opencode.jsonc` in any folder; `.mcp.json` at the root. These are what the pinned CLIs
 * (`deploy/workspace/versions.env`: Claude Code 2.1.358, Codex 0.180.0, OpenCode 1.19.6) load as settings,
 * permissions, hooks, MCP servers, rules, skills, commands, agents, plugins and instructions — Claude Code
 * `.claude/{settings.json,settings.local.json,commands,agents,skills,hooks}`, `.mcp.json`, `CLAUDE.md` /
 * `CLAUDE.local.md` (a subfolder's too when it works there); Codex `.codex/{config.toml,rules}`, `AGENTS.md` /
 * `AGENTS.override.md` from the git root down to its folder; OpenCode `opencode.json(c)`, `.opencode/{agent,command,
 * plugin,tool,…}`, `AGENTS.md` (`CLAUDE.md` as its fallback); `.agents/` (rules, skills and MCP configuration that
 * agents read there — Antigravity's `.agents/{rules,mcp_config.json}`) — plus what the manual tells the agent to follow and run
 * (`process/`, `tools/`). Checked from the CLIs' documentation for those versions (not by a run: the tests never start a
 * real agent); a pin update checks the list again (these versions:
 * Claude Code's changelog, Codex's release notes, OpenCode's source — no new place).
 *
 * **The record** (`<project>/.git/halugraph-agent-files.json` = `{"v": 1, "source", "changed", "count"}`, ≤ 64 KiB,
 * 0644): written by an import whose check found `count > 0` (`writeAgentFilesRecord`) and by a pull that brought such files
 * (`recordPulledAgentFiles`), read by the hosted project
 * server (`readAgentFilesRecord`: `.git` a real folder, the file opened `O_NOFOLLOW`, ≤ 64 KiB, shape-checked —
 * missing → null; present but unreadable or invalid → `{changed: [], count: 0, unknown: true}`), removed by **Hide this
 * note** (`removeAgentFilesRecord`). A download never carries it; an uploaded `.git` is never written as files.
 *
 * Linux only, like all of `src/cloud`. No clock, no `localeCompare`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AgentFilesInfo } from '../../shared/api';
import { AGENT_FILES_LIMITS, asAgentFilesInfo } from '../../shared/zipRules';
import KNOWN_JSON from './agentFilesKnown.json';

/** The record's file name inside the project's `.git` folder. */
export const AGENT_FILES_RECORD = 'halugraph-agent-files.json';

/** Folders whose whole content steers an agent, at any depth. */
export const AGENT_DIR_NAMES: readonly string[] = ['.claude', '.codex', '.opencode', '.agents'];
/** Folders at the project root whose whole content is the manual's procedures and tools. */
export const AGENT_ROOT_DIRS: readonly string[] = ['process', 'tools/cmd', 'tools/doc'];
/** File names that steer an agent in any folder. */
export const AGENT_FILE_NAMES: readonly string[] = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', 'opencode.json', 'opencode.jsonc'];
/** Files at the project root only. */
export const AGENT_ROOT_FILES: readonly string[] = ['.mcp.json'];
/** A path that matters only when it is not a regular file (a link at `tools` stands for `tools/cmd` and `tools/doc`). */
const LINK_ONLY: readonly string[] = ['tools'];
/** The template's placeholders (`src/server/init.ts`); a line of a text template holding one is a placeholder line. */
export const TEMPLATE_PLACEHOLDER_KEYS: readonly string[] = ['PROJECT_NAME', 'PROJECT_DESCRIPTION', 'HALUGRAPH_VERSION', 'CREATED'];

/** Is `rel` (a `/`-separated project path) an agent file of the list (see the module header)? */
export function isAgentFilePath(rel: string): boolean {
  if (rel === '' || rel.startsWith('/')) return false;
  const segs = rel.split('/');
  if (segs.some((s) => AGENT_DIR_NAMES.includes(s))) return true;
  for (const d of AGENT_ROOT_DIRS) if (rel === d || rel.startsWith(`${d}/`)) return true;
  if (AGENT_FILE_NAMES.includes(segs[segs.length - 1])) return true;
  return AGENT_ROOT_FILES.includes(rel) || LINK_ONLY.includes(rel);
}

/** git's blob id (SHA-1) of `bytes`: SHA-1 of `blob <n>\0` + the bytes. */
export function gitBlobId(bytes: Uint8Array): string {
  return crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** One version of a file with placeholder lines: the template text's blob id and its placeholder lines. */
export interface FoldedVersion {
  id: string;
  lines: string[];
}

/** `agentFilesKnown.json`: per project path, the plain blob ids and the folded versions. */
export interface KnownAgentFiles {
  v: 1;
  /** The first template commit taken (the rebrand). */
  since: string;
  files: Record<string, { ids?: string[]; folded?: FoldedVersion[] }>;
}

const SHA1_RE = /^[0-9a-f]{40}$/;

/** Shape-check a known-ids document (the committed JSON, or a test's); throws on anything else. */
export function asKnownAgentFiles(v: unknown): KnownAgentFiles {
  const bad = (why: string): Error => new Error(`agentFilesKnown.json is invalid: ${why}`);
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad('not an object');
  const o = v as Record<string, unknown>;
  if (o.v !== 1) throw bad('v');
  if (typeof o.since !== 'string') throw bad('since');
  if (typeof o.files !== 'object' || o.files === null || Array.isArray(o.files)) throw bad('files');
  const files: KnownAgentFiles['files'] = Object.create(null) as KnownAgentFiles['files'];
  for (const [p, entry] of Object.entries(o.files as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null) throw bad(`files[${JSON.stringify(p)}]`);
    const e = entry as Record<string, unknown>;
    const out: { ids?: string[]; folded?: FoldedVersion[] } = {};
    if (e.ids !== undefined) {
      if (!Array.isArray(e.ids) || !e.ids.every((x) => typeof x === 'string' && SHA1_RE.test(x))) throw bad(`files[${JSON.stringify(p)}].ids`);
      out.ids = e.ids as string[];
    }
    if (e.folded !== undefined) {
      if (!Array.isArray(e.folded)) throw bad(`files[${JSON.stringify(p)}].folded`);
      out.folded = e.folded.map((f: unknown) => {
        const ff = f as Record<string, unknown>;
        if (typeof ff !== 'object' || ff === null || typeof ff.id !== 'string' || !SHA1_RE.test(ff.id) || !Array.isArray(ff.lines) || !ff.lines.every((l) => typeof l === 'string')) {
          throw bad(`files[${JSON.stringify(p)}].folded`);
        }
        return { id: ff.id, lines: ff.lines as string[] };
      });
    }
    files[p] = out;
  }
  return { v: 1, since: o.since, files };
}

let defaultKnown: KnownAgentFiles | null = null;
/** The committed known ids (`agentFilesKnown.json`), checked once. */
export function knownAgentFiles(): KnownAgentFiles {
  defaultKnown ??= asKnownAgentFiles(KNOWN_JSON as unknown);
  return defaultKnown;
}

const PLACEHOLDER_RE = new RegExp(`\\{\\{(?:${TEMPLATE_PLACEHOLDER_KEYS.join('|')})\\}\\}`);
const PLACEHOLDER_SPLIT_RE = new RegExp(`\\{\\{(?:${TEMPLATE_PLACEHOLDER_KEYS.join('|')})\\}\\}`, 'g');

/** Does a template line hold a placeholder? */
export function isPlaceholderLine(line: string): boolean {
  return PLACEHOLDER_RE.test(line);
}

/**
 * Does `line` (a byte string: latin1 of the bytes, without its `\n`) match the placeholder line whose literal parts
 * (between the placeholders, as byte strings) are `parts`? Each placeholder stands for any text without a line break.
 * Linear: the first part anchored at the start, the last at the end, the others found leftmost in order.
 */
export function matchesPlaceholderParts(line: string, parts: readonly string[]): boolean {
  if (line.includes('\r')) return false;
  if (parts.length === 1) return line === parts[0];
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (!line.startsWith(first)) return false;
  const end = line.length - last.length;
  if (end < first.length || line.slice(end) !== last) return false;
  let pos = first.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const at = line.indexOf(parts[i], pos);
    if (at < 0 || at + parts[i].length > end) return false;
    pos = at + parts[i].length;
  }
  return true;
}

/** The latin1 "byte string" of a UTF-8 text (how the folding compares bytes). */
const byteString = (text: string): string => Buffer.from(text, 'utf8').toString('latin1');

/**
 * Fold `bytes`: every line that matches one of `lines` (placeholder lines of one template version) becomes that
 * placeholder line itself. Lines are split at `\n`; a line holding `\r` never matches.
 */
export function foldPlaceholderLines(bytes: Uint8Array, lines: readonly string[]): Buffer {
  const templates = lines.map((l) => ({ text: byteString(l), parts: l.split(PLACEHOLDER_SPLIT_RE).map(byteString) }));
  const out = Buffer.from(bytes).toString('latin1').split('\n').map((line) => {
    for (const t of templates) if (matchesPlaceholderParts(line, t.parts)) return t.text;
    return line;
  });
  return Buffer.from(out.join('\n'), 'latin1');
}

/** Are `bytes` one of the versions halugraph has seeded at `rel`? */
export function isKnownAgentFile(rel: string, bytes: Uint8Array, known: KnownAgentFiles = knownAgentFiles()): boolean {
  const entry = Object.prototype.hasOwnProperty.call(known.files, rel) ? known.files[rel] : undefined;
  if (!entry) return false;
  if (entry.ids?.length && entry.ids.includes(gitBlobId(bytes))) return true;
  for (const f of entry.folded ?? []) if (gitBlobId(foldPlaceholderLines(bytes, f.lines)) === f.id) return true;
  return false;
}

/** Byte order of the UTF-8 forms (the order of a download's listing). */
export function comparePaths(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export interface AgentFilesCheckOptions {
  /** The project paths to judge (`/`-separated, relative to `root`); other paths are ignored. */
  paths: Iterable<string>;
  /** Default: the committed `agentFilesKnown.json`. */
  known?: KnownAgentFiles;
  /** Default `AGENT_FILES_LIMITS` (tests lower them). */
  limits?: { files: number; bytes: number; listed: number };
  /** Reads a regular file (tests count the reads); default: opened `O_NOFOLLOW | O_NONBLOCK`, its `fstat` a regular file. */
  readFile?: (file: string, size: number) => Promise<Buffer>;
}

export interface AgentFilesCheck {
  /** At most `listed` (20) paths, in path order. */
  changed: string[];
  count: number;
}

async function readRegular(file: string, size: number): Promise<Buffer> {
  const fh = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' });
    const buf = Buffer.alloc(Math.max(st.size, size) + 1);
    let n = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
      if (n === buf.length) throw Object.assign(new Error('the file grew while it was read'), { code: 'EGREW' });
    }
    return buf.subarray(0, n);
  } finally {
    await fh.close();
  }
}

const GONE = new Set(['ENOENT', 'ENOTDIR']);

/** See the module header. */
export async function agentFilesCheck(root: string, o: AgentFilesCheckOptions): Promise<AgentFilesCheck> {
  const known = o.known ?? knownAgentFiles();
  const limits = o.limits ?? AGENT_FILES_LIMITS;
  const read = o.readFile ?? readRegular;
  const candidates = [...new Set([...o.paths].filter(isAgentFilePath))].sort(comparePaths);
  const changed: string[] = [];
  /** Folder (project path) → is it a real folder (not a link)? */
  const folders = new Map<string, boolean>();
  const realFolder = async (rel: string): Promise<boolean | null> => {
    const cached = folders.get(rel);
    if (cached !== undefined) return cached;
    const st = await fsp.lstat(path.join(root, rel)).catch((err: NodeJS.ErrnoException) => (GONE.has(err.code ?? '') ? null : err));
    if (st === null) return null;
    const ok = !(st instanceof Error) && st.isDirectory();
    folders.set(rel, ok);
    return ok;
  };
  let filesRead = 0;
  let bytesRead = 0;
  let count = 0;
  const add = (rel: string): void => {
    count++;
    if (changed.length < limits.listed) changed.push(rel);
  };
  for (const rel of candidates) {
    // a folder on the way that is a link (or no folder) → changed (also `.claude` → elsewhere)
    const segs = rel.split('/');
    let blocked = false;
    let gone = false;
    for (let i = 1; i < segs.length; i++) {
      const ok = await realFolder(segs.slice(0, i).join('/'));
      if (ok === null) {
        gone = true;
        break;
      }
      if (!ok) {
        blocked = true;
        break;
      }
    }
    if (gone) continue;
    if (blocked) {
      add(rel);
      continue;
    }
    const st = await fsp.lstat(path.join(root, rel)).catch((err: NodeJS.ErrnoException) => (GONE.has(err.code ?? '') ? null : err));
    if (st === null) continue; // gone meanwhile: the project lacks it
    if (st instanceof Error || !st.isFile()) {
      // a link, a folder, a FIFO …, or lstat failed (EACCES on the folder)
      if (!(st instanceof Error) && st.isDirectory() && !isAgentFolderItself(rel)) continue;
      if (!(st instanceof Error) && LINK_ONLY.includes(rel) && st.isDirectory()) continue;
      add(rel);
      continue;
    }
    if (LINK_ONLY.includes(rel)) continue; // a regular file named `tools` steers nothing
    if (filesRead >= limits.files || bytesRead + st.size > limits.bytes) {
      add(rel); // counted, not read
      continue;
    }
    filesRead++;
    bytesRead += st.size;
    let bytes: Buffer;
    try {
      bytes = await read(path.join(root, rel), st.size);
    } catch (err) {
      if (GONE.has((err as NodeJS.ErrnoException).code ?? '')) continue;
      add(rel); // cannot be read (EACCES, an I/O error, no longer a regular file)
      continue;
    }
    if (!isKnownAgentFile(rel, bytes, known)) add(rel);
  }
  // OpenCode without its configuration runs every command without asking (§11.6 OPENCODE_NO_CONFIG_HINT)
  const hasConfig = async (name: string): Promise<boolean> => {
    const st = await fsp.lstat(path.join(root, name)).catch(() => null);
    return st !== null;
  };
  if (!(await hasConfig('opencode.json')) && !(await hasConfig('opencode.jsonc'))) {
    // listed in its place in path order
    const at = changed.findIndex((p) => comparePaths(p, 'opencode.json') > 0);
    count++;
    if (at < 0) {
      if (changed.length < limits.listed) changed.push('opencode.json');
    } else {
      changed.splice(at, 0, 'opencode.json');
      if (changed.length > limits.listed) changed.length = limits.listed;
    }
  }
  return { changed, count };
}

/** A path that names a whole agent folder (`.claude`, `app/.codex`, `process`, `tools/cmd`): a link there is changed. */
function isAgentFolderItself(rel: string): boolean {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  return AGENT_DIR_NAMES.includes(base) || AGENT_ROOT_DIRS.includes(rel);
}

// ---------------------------------------------------------------------------
// The record (D31)
// ---------------------------------------------------------------------------

/** `<root>/.git` when it is a real folder (never a link, never a gitfile); null when missing or a file; 'link' for a link. */
async function gitFolder(root: string): Promise<string | null | 'link'> {
  const dir = path.join(root, '.git');
  const st = await fsp.lstat(dir).catch(() => null);
  if (!st) return null;
  if (st.isSymbolicLink()) return 'link';
  return st.isDirectory() ? dir : null;
}

type AgentFilesSource = NonNullable<AgentFilesInfo['source']>;

/** The record's JSON (≤ 64 KiB: paths dropped from the end until it fits; `count` stays). */
export function agentFilesRecordText(info: { changed: readonly string[]; count: number }, source: AgentFilesSource): string {
  const changed = info.changed.slice(0, AGENT_FILES_LIMITS.listed);
  const count = Math.max(info.count, changed.length);
  for (;;) {
    const text = `${JSON.stringify({ v: 1, source, changed, count })}\n`;
    if (Buffer.byteLength(text) <= AGENT_FILES_LIMITS.recordBytes || changed.length === 0) return text;
    changed.pop();
  }
}

/**
 * Write the record into `<root>/.git` (a real folder; else an error): `O_CREAT | O_TRUNC | O_NOFOLLOW`, 0644. The
 * caller (an import, in its staging folder) writes it only when `count > 0`.
 */
export async function writeAgentFilesRecord(root: string, info: { changed: readonly string[]; count: number }, source: AgentFilesSource): Promise<void> {
  const dir = await gitFolder(root);
  if (dir === null || dir === 'link') throw new Error('the project has no .git folder for the agent-files record');
  const file = path.join(dir, AGENT_FILES_RECORD);
  const fh = await fsp.open(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o644);
  try {
    await fh.writeFile(agentFilesRecordText(info, source));
    await fh.chmod(0o644);
  } finally {
    await fh.close();
  }
}

const UNKNOWN: AgentFilesInfo = Object.freeze({ changed: [], count: 0, unknown: true }) as AgentFilesInfo;

/**
 * The project's record (`HostedStartOptions.agentFiles`): missing (no `.git` folder, no record) → null; present but
 * unreadable, too large, a link, invalid → `{changed: [], count: 0, unknown: true}`; else what it says, shape-checked.
 */
export async function readAgentFilesRecord(root: string): Promise<AgentFilesInfo | null> {
  const dir = await gitFolder(root);
  if (dir === null) return null;
  if (dir === 'link') return { ...UNKNOWN, changed: [] };
  const file = path.join(dir, AGENT_FILES_RECORD);
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { ...UNKNOWN, changed: [] }; // ELOOP (a link), EACCES …
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > AGENT_FILES_LIMITS.recordBytes) return { ...UNKNOWN, changed: [] };
    const buf = Buffer.alloc(AGENT_FILES_LIMITS.recordBytes + 1);
    let n = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
      if (n > AGENT_FILES_LIMITS.recordBytes) return { ...UNKNOWN, changed: [] };
    }
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n)));
    } catch {
      return { ...UNKNOWN, changed: [] };
    }
    const rec = json as Record<string, unknown> | null;
    if (typeof rec !== 'object' || rec === null || rec.v !== 1 || (rec.source !== 'upload' && rec.source !== 'github' && rec.source !== 'pull')) return { ...UNKNOWN, changed: [] };
    const info = asAgentFilesInfo({ changed: rec.changed, count: rec.count, source: rec.source });
    return info ?? { ...UNKNOWN, changed: [] };
  } catch {
    return { ...UNKNOWN, changed: [] };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * *(auto start)* After a pull that changed `paths` (`HostedStartOptions.pulledAgentFiles`): the agent files among them that are not
 * halugraph's own go into the record, so that halugraph AI does not start on them by itself. A record nobody has dealt with keeps
 * its source and gets them too; one that cannot be read stays as it is.
 */
export async function recordPulledAgentFiles(root: string, paths: readonly string[]): Promise<void> {
  const mine = new Set(paths.filter(isAgentFilePath));
  if (mine.size === 0) return;
  const check = await agentFilesCheck(root, { paths: mine });
  // a missing opencode.json is listed by every check: it counts only when the pull took it away
  const unasked = check.changed.includes('opencode.json') && !mine.has('opencode.json') ? 1 : 0;
  const changed = check.changed.filter((p) => mine.has(p));
  const count = check.count - unasked;
  if (count <= 0) return;
  const before = await readAgentFilesRecord(root);
  if (before?.unknown) return;
  const fresh = changed.filter((p) => !before?.changed.includes(p));
  const all = [...(before?.changed ?? []), ...fresh].sort(comparePaths);
  await writeAgentFilesRecord(root, { changed: all, count: before ? before.count + fresh.length : count }, before?.source ?? 'pull');
}

/** Hide this note: remove the record (a link there is removed, never followed); nothing when `.git` is no real folder. */
export async function removeAgentFilesRecord(root: string): Promise<void> {
  const dir = await gitFolder(root);
  if (dir === null || dir === 'link') return;
  await fsp.unlink(path.join(dir, AGENT_FILES_RECORD)).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
  });
}
