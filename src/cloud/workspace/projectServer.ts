/**
 * `halugraph-cloud project-server <spec.json> [--exit-with-stdin]` (internal; spec §13.1): the §5 server for one
 * project in hosted mode, started by the supervisor (runner.ts). It reads the spec file (`ProjectServerSpec`),
 * calls `startServer({ root, host: '127.0.0.1', port: 0, previewPort: 0, open: false, uiDir: null,
 * allowOrigins: [publicOrigin], maxAttachmentMb, hosted: { info, previewBaseUrl, codexSandbox, push?, agentFiles,
 * dismissAgentFiles } })` (*(M7, zip)* the agent-files record, agentFiles.ts) and prints
 * one line on stdout once listening:
 *
 *   {"ready":{"port":N,"previewPort":M,"terminalToken":"…"}}
 *
 * or, when a server already runs for the project (started from a terminal; exit code 3 like `halugraph`, §5.2),
 * `{"alreadyRunning":{"pid":N,"url":"…"}}`; any other failure prints `{"error":{"message","hint"?}}` (exit 1).
 * It stops cleanly on SIGTERM / SIGINT, on `POST /api/shutdown`, and — with `--exit-with-stdin` — when its
 * stdin pipe ends (the supervisor is gone).
 *
 * *(agent compiles, spec §13.5)* `hosted.agentCompileGate` (`createAgentCompileGate`): the agent's compile requests reach
 * this server over its socket or MCP, never through the gateway, so the disk rules are checked here, for each request,
 * from the supervisor's `disk.json` (`ProjectServerSpec.diskStateFile`; the gateway's view, `PUT /control/disk`). The
 * file is hostile input — the agent can write it: opened with `O_NOFOLLOW | O_NONBLOCK` (a link, a FIFO → no file), a
 * regular file of at most 4 KiB, strict UTF-8 JSON, `asDiskState`. `hostLow` → 507 with the host text; a fresh `full` →
 * 507 with the full text (`diskRefusal`, the gateway's words). Without a valid file, or without a fresh volume
 * measurement in it (none yet, or older than `DISK_STATE_MAX_AGE_MS` either way): statfs of the project's root, bytes
 * and inodes, the higher ratio, ≥ 98 % → the full text with those numbers (the host rule cannot be checked then);
 * statfs failing → allowed (a write then fails with ENOSPC as before). It never throws.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { diskRefusal, usageLevel } from '../../shared/cloudNames';
import { isAiModel } from '../../shared/halugraphAi';
import { AlreadyRunningError, StartupError, startServer, type HostedStartOptions, type RunningServer, type StartOptions } from '../../server/server';
import type { SupervisorDiskState } from '../contracts';
import { readAgentFilesRecord, recordPulledAgentFiles, removeAgentFilesRecord } from './agentFiles';
import { asDiskState, asStartOptions, MAX_DISK_STATE_BYTES, TERMINAL_TOKEN_RE } from './protocol';
import type { ProjectServerAi, ProjectServerSpec } from './runner';
import { asSiteNames } from '../../shared/siteNames';
import { say, setSiteNames } from '../../server/siteWords';

/** *(agent compiles)* The gate's refusal: `HostedStartOptions.agentCompileGate`'s answer (spec §5.6, §13.5). */
export type AgentCompileRefusal = { status: 507; error: string; hint: string };

/** *(agent compiles)* What the gate needs of `statfs` (Node's `fsp.statfs`; numbers or bigints). */
export interface StatfsNumbers {
  bsize: number | bigint;
  blocks: number | bigint;
  bfree: number | bigint;
  bavail?: number | bigint;
  files: number | bigint;
  ffree: number | bigint;
}

/**
 * *(agent compiles)* A volume measurement in the disk state older (or further in the future) than this counts as none:
 * the gateway pushes after every usage poll (60 s), so an older one means it stopped pushing.
 */
export const DISK_STATE_MAX_AGE_MS = 15 * 60_000;

/**
 * *(agent compiles)* The supervisor's `disk.json` as hostile input → the checked state, or null (missing, a link, not
 * a regular file — a FIFO never blocks and is never read: `isFile`, and the positional reads fail on a pipe with
 * ESPIPE, two guards —, over 4 KiB, not strict UTF-8 JSON, the wrong shape). Never throws.
 */
export async function readDiskState(file: string): Promise<SupervisorDiskState | null> {
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_DISK_STATE_BYTES) return null;
    const buf = Buffer.alloc(MAX_DISK_STATE_BYTES + 1);
    let n = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
      if (n > MAX_DISK_STATE_BYTES) return null; // it grew since the stat
    }
    return asDiskState(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n))) as unknown);
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** The volume's numbers from statfs, as wsd measures them (spec §13.5: bytes and inodes, the higher ratio). */
function volumeOf(st: StatfsNumbers): { usedBytes: number; quotaBytes: number; ratio: number } {
  const bsize = Number(st.bsize);
  const blocks = Number(st.blocks);
  const files = Number(st.files);
  const usedBytes = Math.max(0, (blocks - Number(st.bfree)) * bsize);
  const quotaBytes = blocks * bsize;
  const bytesRatio = quotaBytes > 0 ? usedBytes / quotaBytes : 0;
  const inodeRatio = files > 0 ? Math.max(0, files - Number(st.ffree)) / files : 0;
  return { usedBytes, quotaBytes, ratio: Math.max(bytesRatio, inodeRatio) };
}

export interface AgentCompileGateOptions {
  /** `ProjectServerSpec.diskStateFile`; absent → statfs only. */
  stateFile?: string;
  /** The project's root: its volume is measured when the file has no fresh measurement. */
  root: string;
  /** Tests: the clock and statfs (default `Date.now`, `fsp.statfs`). */
  now?: () => number;
  statfs?: (p: string) => Promise<StatfsNumbers>;
}

/** *(agent compiles, spec §13.5)* The hosted disk gate of the agent's compile requests (module header). */
export function createAgentCompileGate(o: AgentCompileGateOptions): () => Promise<AgentCompileRefusal | null> {
  const now = o.now ?? (() => Date.now());
  const statfs = o.statfs ?? ((p: string) => fsp.statfs(p));
  return async () => {
    const state = o.stateFile !== undefined ? await readDiskState(o.stateFile) : null;
    if (state?.hostLow) return diskRefusal({ level: 'ok', usedBytes: 0, quotaBytes: 0, hostLow: true }, say);
    if (state && state.level !== null && state.usedBytes !== null && state.quotaBytes !== null && state.measuredAt !== null) {
      const age = now() - Date.parse(state.measuredAt);
      if (Math.abs(age) <= DISK_STATE_MAX_AGE_MS) return diskRefusal({ level: state.level, usedBytes: state.usedBytes, quotaBytes: state.quotaBytes, hostLow: false }, say);
    }
    // no valid file, no fresh measurement in it: the project's volume as statfs sees it
    try {
      const v = volumeOf(await statfs(o.root));
      return usageLevel(v.ratio) === 'full' ? diskRefusal({ level: 'full', usedBytes: v.usedBytes, quotaBytes: v.quotaBytes, hostLow: false }, say) : null;
    } catch {
      return null;
    }
  };
}

const isSpecPath = (f: unknown): f is string => typeof f === 'string' && path.isAbsolute(f) && f.length <= 4096 && !f.includes('\0');

/** *(halugraph AI, spec §13.17 Start options)* The spec's `ai` → a fresh object with only its known fields, or the problem. */
function asProjectServerAi(v: unknown): ProjectServerAi | string {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'ai must be an object';
  const a = v as Record<string, unknown>;
  if (!isAiModel(a.model)) return 'ai.model must be a Gemini model id';
  if (!isSpecPath(a.opencodeConfig)) return 'ai.opencodeConfig must be an absolute path';
  if (!isSpecPath(a.launcher)) return 'ai.launcher must be an absolute path';
  const out: ProjectServerAi = { model: a.model, opencodeConfig: a.opencodeConfig, launcher: a.launcher };
  if (a.models !== undefined) {
    const list: unknown = a.models;
    if (!Array.isArray(list) || list.length < 1 || list.length > 4 || !list.every(isAiModel) || list[0] !== a.model || new Set(list).size !== list.length) {
      return 'ai.models must be 1 to 4 different Gemini model ids, ai.model first';
    }
    out.models = [...list];
  }
  return out;
}

/** Validate a spec file's JSON; a string is the problem. */
export function parseProjectServerSpec(v: unknown): ProjectServerSpec | string {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'the spec is not a JSON object';
  const s = v as Record<string, unknown>;
  if (typeof s.root !== 'string' || !path.isAbsolute(s.root)) return 'root must be an absolute path';
  const hosted = s.hosted as { project?: unknown } | undefined;
  const slug = typeof hosted?.project === 'string' ? hosted.project : '';
  // (halugraph AI) the spec's `ai` is the files of this start, not the start options' `ai`: checked below
  const { ai: _ai, names: _names, ...options } = s;
  void _ai;
  void _names;
  const checked = asStartOptions(options, slug);
  if (!checked.ok) return checked.error;
  const { hosted: info, previewBaseUrl, publicOrigin, maxAttachmentMb, codexSandbox, push, agents } = checked.value;
  const out: ProjectServerSpec = { root: s.root, hosted: info, previewBaseUrl, publicOrigin, maxAttachmentMb, codexSandbox };
  if (push !== undefined) out.push = push;
  if (agents !== undefined) out.agents = agents;
  if (s.names !== undefined) {
    const names = asSiteNames(s.names);
    if (names === null) return 'names must be the site names';
    out.names = names;
  }
  if (s.diskStateFile !== undefined) {
    const f = s.diskStateFile;
    if (!isSpecPath(f)) return 'diskStateFile must be an absolute path';
    out.diskStateFile = f;
  }
  if (s.ai !== undefined) {
    const ai = asProjectServerAi(s.ai);
    if (typeof ai === 'string') return ai;
    out.ai = ai;
  }
  return out;
}

/** The StartOptions of a hosted project server (spec §13.1). */
export function hostedStartOptions(spec: ProjectServerSpec, log: (line: string) => void): StartOptions {
  // *(M7, zip; spec §11.6, §13.15 Agent files)* the launcher's note of an imported project, and Hide this note
  const hosted: HostedStartOptions = { info: spec.hosted, previewBaseUrl: spec.previewBaseUrl, codexSandbox: spec.codexSandbox, agentFiles: readAgentFilesRecord, dismissAgentFiles: removeAgentFilesRecord, pulledAgentFiles: recordPulledAgentFiles };
  // *(agent compiles, spec §13.5)* the disk rules for the agent's compile requests (they never pass the gateway)
  hosted.agentCompileGate = createAgentCompileGate({ stateFile: spec.diskStateFile, root: spec.root });
  // auth: password: Push runs in the workspace — the server serves remote / push / pull itself (spec §13.8)
  if (spec.push !== undefined) hosted.push = spec.push;
  // (halugraph AI, spec §13.17) the launcher offers OpenCode with halugraph AI from these two files
  if (spec.ai !== undefined) hosted.ai = { ...spec.ai };
  // (brands, spec §13.18) the launcher offers and starts only these
  if (spec.agents !== undefined) hosted.agents = spec.agents;
  return {
    root: spec.root,
    host: '127.0.0.1',
    port: 0,
    explicitPort: true,
    previewPort: 0,
    open: false,
    uiDir: null,
    allowOrigins: [spec.publicOrigin],
    maxAttachmentMb: spec.maxAttachmentMb,
    hosted,
    log,
  };
}

/** The terminal token of a running server (`RunningServer.terminalToken`) when it has the shape the gateway accepts. */
export function terminalTokenOf(server: RunningServer): string | null {
  const token: unknown = server.terminalToken;
  return typeof token === 'string' && TERMINAL_TOKEN_RE.test(token) ? token : null;
}

export interface ProjectServerDeps {
  start?: (opts: StartOptions) => Promise<RunningServer>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Arm a 3 s force-exit after the stop (default true; false when called in-process by a test). */
  forceExit?: boolean;
}

/** `halugraph-cloud project-server <spec.json> [--exit-with-stdin]` → exit code. */
export async function runProjectServer(argv: readonly string[], deps: ProjectServerDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const fail = (message: string, hint?: string, code = 1): number => {
    out(JSON.stringify({ error: hint ? { message, hint } : { message } }));
    err(`halugraph-cloud project-server: ${message}${hint ? `\n  hint: ${hint}` : ''}`);
    return code;
  };
  const file = argv[0];
  const rest = argv.slice(1);
  if (!file || file.startsWith('--') || rest.some((a) => a !== '--exit-with-stdin')) return fail('usage: halugraph-cloud project-server <spec.json> [--exit-with-stdin]', undefined, 2);
  const exitWithStdin = rest.includes('--exit-with-stdin');

  let spec: ProjectServerSpec;
  try {
    const parsed = parseProjectServerSpec(JSON.parse(await fsp.readFile(file, 'utf8')) as unknown);
    if (typeof parsed === 'string') return fail(`invalid spec ${file}: ${parsed}`);
    spec = parsed;
  } catch (e) {
    return fail(`cannot read the spec ${file}: ${(e as Error).message}`);
  }

  setSiteNames(spec.names ?? null); // this process serves one site
  let server: RunningServer;
  try {
    server = await (deps.start ?? startServer)(hostedStartOptions(spec, (line) => err(line)));
  } catch (e) {
    if (e instanceof AlreadyRunningError) {
      out(JSON.stringify({ alreadyRunning: { pid: e.pid, url: e.url } }));
      err(e.message);
      return 3;
    }
    if (e instanceof StartupError) return fail(e.message, e.hint);
    return fail((e as Error)?.message ?? String(e));
  }
  const token = terminalTokenOf(server);
  if (!token) {
    await server.close();
    return fail('the project server has no usable terminal token');
  }
  const port = Number(new URL(server.url).port);
  const previewPort = Number(new URL(server.previewBaseUrl).port);
  out(JSON.stringify({ ready: { port, previewPort, terminalToken: token } }));

  const stop = (): void => void server.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const stdin = process.stdin;
  if (exitWithStdin) {
    stdin.on('end', stop);
    stdin.on('close', stop);
    stdin.on('error', stop);
    stdin.resume();
  }
  await server.closed;
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
  if (exitWithStdin) {
    stdin.off('end', stop);
    stdin.off('close', stop);
    stdin.destroy();
  }
  if (deps.forceExit !== false) setTimeout(() => process.exit(0), 3000).unref();
  return 0;
}
