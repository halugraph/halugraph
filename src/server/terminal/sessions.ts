/**
 * Terminal sessions (spec §11 "Terminal panel"): `TerminalManager` owns every server-side PTY session of
 * one server; routes.ts exposes it over REST and WebSocket, the agent launcher (agents.ts) creates its
 * sessions through `createSession` too.
 *
 *  - A session runs a shell (shells.ts `resolveShell`: the login shell / Git Bash / PowerShell, or the kind
 *    asked for) in the project root, with HALUGRAPH_URL / HALUGRAPH_ROOT / HALUGRAPH_TERMINAL in its environment.
 *    `initialCommand` is TYPED into that shell once its prompt appeared (the first output, then 200 ms of
 *    quiet; at most 4 s after the start) — so the shell stays usable after e.g. the agent CLI exits.
 *  - Output is framed in whole UTF-8 characters (stream.ts), kept in a replay ring buffer (~1 MiB) and
 *    sent to every attached client. A client attaching (a new tab, a reload) first gets the replay between
 *    `{type:'replay',phase:'start'}` and `…'end'` (in frames of ≤ 64 KiB), then live output; an exited
 *    session also sends `{type:'exit'}` then. Input from any client is written.
 *  - Titles from OSC 0 / 2 (`{type:'title'}` to the clients + a `'change'`).
 *  - Resize: integers 1…1000; a size equal to the current one is a no-op (Git Bash under ConPTY can lose
 *    the first key typed after a resize — measured on Windows).
 *  - Flow control: while any client has more than 1 MiB unsent, the PTY is paused (the program blocks on
 *    its output) until all are below 256 KiB; a client stuck for 15 s is dropped (it reattaches and gets
 *    the replay).
 *  - Exit: `running` false + `exitCode`, `{type:'exit', code, signal}` to the clients, `'change'`. Exited
 *    sessions stay listed until deleted (their tab shows the exit); at most 16 are kept (oldest dropped).
 *  - At most `maxSessions` (default 8) RUNNING sessions → StoreError 409 beyond.
 *  - `delete(id)` / `close()` end the whole process tree (killTree.ts): POSIX SIGHUP + SIGCONT to the
 *    session / group / descendants, SIGKILL for whatever is left after 800 ms; Windows, before the console
 *    closes: the attached processes listed (≤ 1 s — backend.ts `windowsConsoleProcesses`), `taskkill /T /F`
 *    of the shell's tree (≤ 1 s), the rest of the list ended at once; then node-pty's kill (closes the
 *    pseudo console), `taskkill /T /F` after 1.2 s. Both finish within ~2.2 s (Windows: + list and tree;
 *    measured stop of a server with a terminal: 1.6 s; §5.2: 3 s).
 *    Windows, afterwards: the orphan sweep (killTree.ts `sweepSuspendedOrphans`) ends the killed shells'
 *    children that survived the console close (by parent pid) and the programs a killed Git Bash left
 *    SUSPENDED (they hold the pseudo console open forever) — in the background after `delete`, awaited by
 *    `close()` until 2.8 s after it began.
 *  - The shell's pid is read lazily (node-pty 1.2-beta reports 0 right after spawn). With `reaper: true`
 *    (server.ts) it is handed to a reaper process (reaper.ts, POSIX) once known, so the tree also ends when
 *    the server is killed hard; forgotten at the exit.
 *  - `pendingInput`: input not yet taken by the OS — routes.ts pauses a flooding WebSocket on it.
 *  - *(M7)* `TerminalInfo.lastIoAt`: the last input or output, stamped at most every `IO_STAMP_MS` (10 s), so it
 *    is at most 10 s stale; `TerminalManager.lastIoAt()` is the newest over every session (also deleted ones) —
 *    `GET /api/activity` (spec §13.4). A new stamp alone never emits `'change'` (no state broadcast).
 *  - *(halugraph AI, spec §11.6, §13.17)* `CreateSessionOptions.ai` → `TerminalInfo.ai` (kept for the session's whole
 *    life, also after its exit: the tab's Restart starts it the same way); `defaultShellKind()` — the shell a session
 *    without one runs (the launcher refuses a halugraph AI launch from a shell that is not POSIX).
 *  - *(auto start, spec §13.4, §13.17)* `CreateSessionOptions.auto` → `TerminalInfo.auto`. While nobody has used such a session,
 *    its output does not count for `TerminalManager.lastIoAt()`: a waiting agent that redraws its screen must not keep a
 *    workspace awake. Typed input (`isTerminalReply` is not) or `autoUsed()` (an event for the agent) ends that for good, and `'used'`
 *    says so once.
 *
 * *(tracked prompts, spec §6.7)* The environment names the session (`HALUGRAPH_TERMINAL`), and `'exited'` (its id) says
 * that its shell ended: the bridge then knows that the command-line agent in it is gone.
 *
 * Emits `'change'` whenever the list or a TerminalInfo changed (server.ts → a state broadcast).
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { TerminalControlMessage } from '../../shared/api';
import type { AgentCli, TerminalAvailability, TerminalInfo, TerminalShellKind } from '../../shared/types';
import { StoreError } from '../paths';
import type { PtyBackend, PtyExit, PtyProcess } from './backend';
import { listProcesses, pidAlive, signalAll, sweepSuspendedOrphans, taskkillTree, treeMembers, type OrphanSweep } from './killTree';
import { startReaper, type Reaper } from './reaper';
import { currentShellSystem, resolveShell, terminalEnv, type ResolvedShell, type ShellSystem } from './shells';
import { OscTitleParser, ReplayBuffer, Utf8Splitter } from './stream';

export const DEFAULT_MAX_SESSIONS = 8;
/** Exited sessions kept for their tabs. */
export const MAX_EXITED_SESSIONS = 16;
export const REPLAY_BYTES = 1024 * 1024;
export const MIN_TERMINAL_SIZE = 1;
export const MAX_TERMINAL_SIZE = 1000;
/** Replay frames are at most this big. */
export const REPLAY_FRAME_BYTES = 64 * 1024;
/** *(M7)* `lastIoAt` is stamped at most this often (spec §13.4). */
export const IO_STAMP_MS = 10_000;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
const FLOW_CHECK_MS = 25;
const STALL_MS = 15_000;
/** initialCommand: typed after this much quiet following the first output… */
const PROMPT_QUIET_MS = 200;
/** …or this long after the start at the latest. */
const PROMPT_MAX_WAIT_MS = 4000;
/** POSIX: SIGKILL whatever ignored the hangup after this long. */
const HANGUP_GRACE_MS = 800;
/** Windows: the kill waits this long at most for the list of processes attached to the console… */
const CONSOLE_LIST_MS = 1000;
/** …and for `taskkill /T` of the shell's tree before it. */
const TREE_KILL_MS = 1000;
/** Windows: taskkill the tree when node-pty's kill did not end it within this long. */
const WIN_KILL_GRACE_MS = 1200;
/** A kill gives up waiting for the exit after this long in total. */
const KILL_BUDGET_MS = 2200;
/** Windows: the orphan sweep looks at processes started this long before a kill began (and after). */
export const ORPHAN_WINDOW_MS = 3000;
/** close() waits for the orphan sweep until this long after it began (§5.2: shutdown < 3 s). */
const CLOSE_BUDGET_MS = 2800;

/** One attached client (routes.ts adapts a WebSocket). */
export interface TerminalClient {
  /** Buffer → a binary frame, string → a text (control) frame. */
  send(data: Buffer | string): void;
  /** Bytes queued but not yet sent. */
  readonly bufferedAmount: number;
  close(code: number, reason: string): void;
  terminate(): void;
}

/** What `createSession` accepts (REST: TerminalCreateRequest; the agent launcher adds the rest). */
export interface CreateSessionOptions {
  shell?: TerminalShellKind;
  cols: number;
  rows: number;
  kind?: 'shell' | 'agent';
  agent?: AgentCli;
  /** Initial tab title (default: the shell's name). */
  title?: string;
  /**
   * Typed into the shell once its prompt appeared, followed by Enter. A function gets the resolved shell
   * (e.g. to quote for PowerShell vs Git Bash) — return '' to type nothing.
   */
  initialCommand?: string | ((shell: ResolvedShell) => string);
  /** *(halugraph AI, spec §11.6, §13.17)* OpenCode started with halugraph AI (`TerminalInfo.ai`; the launcher sets it). */
  ai?: 'halugraph';
  /** *(halugraph AI)* The model it is started with (`TerminalInfo.aiModel`). */
  aiModel?: string;
  /** *(auto start, spec §13.17)* It started by itself (`TerminalInfo.auto`). */
  auto?: true;
}

export interface TerminalManagerOptions {
  root: string;
  /** The server's base URL (HALUGRAPH_URL; read when a session starts). */
  url: () => string;
  backend: PtyBackend | null;
  availability: TerminalAvailability;
  maxSessions?: number;
  replayBytes?: number;
  /** Shell lookup (tests). */
  shellSystem?: ShellSystem;
  /** Base environment (default process.env at spawn time). */
  env?: () => NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /**
   * POSIX: register every shell with a reaper process (reaper.ts), so the trees also end when this server
   * is killed hard. server.ts turns it on; off by default (tests with fake pids must never register them).
   */
  reaper?: boolean;
  /**
   * After a kill: end what the killed shell left behind that no tree kill can reach (killTree.ts
   * `sweepSuspendedOrphans` — Git Bash's programs left SUSPENDED). Default: that sweep on Windows, none
   * elsewhere (the POSIX kill already covers session, group and descendants); null = none (tests inject).
   */
  sweepOrphans?: ((o: OrphanSweep) => Promise<unknown>) | null;
  /** Windows: ends a shell's tree before its console closes (default `taskkill /T /F`; tests with fake pids inject). */
  treeKill?: (pid: number) => Promise<void>;
  /** *(M7)* Clock of `lastIoAt` (default Date.now). */
  now?: () => number;
}

/**
 * *(auto start)* Is this input only what a terminal answers by itself (device attributes, cursor position, mode, colour and
 * version reports, focus in / out), so that nobody typed?
 */
export function isTerminalReply(data: Buffer | string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^(?:\x1b\[[?>=]?[\d;]*(?:\$y|[cnRtuy])|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P_][^\x1b]*\x1b\\)+$/.test(data.toString());
}

/** A positive integer within 1…1000, else a StoreError 400. */
export function validateSize(value: unknown, field: 'cols' | 'rows'): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_TERMINAL_SIZE || value > MAX_TERMINAL_SIZE) {
    throw new StoreError(400, `"${field}" must be a whole number between ${MIN_TERMINAL_SIZE} and ${MAX_TERMINAL_SIZE} (got ${JSON.stringify(value) ?? String(value)})`, 'Send the terminal size in character cells, e.g. {"cols": 80, "rows": 24}.');
  }
  return value;
}

function isValidSize(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= MIN_TERMINAL_SIZE && v <= MAX_TERMINAL_SIZE;
}

/** True once `pid` is no longer alive (polled), false after `ms` (or at once for an unknown pid, 0). */
function waitPidGone(pid: number, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (!(pid > 0)) {
      const t = setTimeout(() => resolve(false), ms);
      t.unref();
      return;
    }
    const until = Date.now() + ms;
    const tick = () => {
      if (!pidAlive(pid)) return resolve(true);
      if (Date.now() >= until) return resolve(false);
      setTimeout(tick, 25).unref();
    };
    tick();
  });
}

/** `p`, or `fallback` when it did not settle within `ms` (or rejected). */
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    timer.unref();
    p.then(
      (v) => (clearTimeout(timer), resolve(v)),
      () => (clearTimeout(timer), resolve(fallback)),
    );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms).unref());
}

/** One PTY session (see the module header). */
export class TerminalSession {
  readonly id: string;
  readonly shell: ResolvedShell;
  private readonly data: TerminalInfo;
  private readonly pty: PtyProcess;
  private readonly replay: ReplayBuffer;
  private readonly splitter = new Utf8Splitter();
  private readonly osc = new OscTitleParser();
  private readonly clients = new Set<TerminalClient>();
  private readonly onChange: () => void;
  private readonly platform: NodeJS.Platform;
  private exitInfo: PtyExit | null = null;
  private readonly exited: Promise<PtyExit>;
  private resolveExited!: (e: PtyExit) => void;
  private paused = false;
  private flowTimer: NodeJS.Timeout | null = null;
  private stalledSince = new Map<TerminalClient, number>();
  private killing: Promise<void> | null = null;
  /** Windows: the processes attached to the console when the kill began (roots of the orphan sweep). */
  attached: readonly number[] = [];
  private promptTimer: NodeJS.Timeout | null = null;
  private pendingCommand: string | null = null;

  private readonly treeKill: (pid: number) => Promise<void>;
  private readonly now: () => number;
  private readonly onIo: (at: number) => void;
  private readonly onUse: () => void;
  /** When `lastIoAt` was last stamped (ms; -Infinity: never). */
  private ioStampMs = -Infinity;
  /** *(auto start)* It started by itself and nobody has used it yet. */
  unused: boolean;

  constructor(
    id: string,
    shell: ResolvedShell,
    pty: PtyProcess,
    info: TerminalInfo,
    opts: { replayBytes: number; onChange: () => void; platform: NodeJS.Platform; initialCommand?: string; treeKill?: (pid: number) => Promise<void>; now?: () => number; onIo?: (at: number) => void; onUse?: () => void },
  ) {
    this.id = id;
    this.treeKill = opts.treeKill ?? taskkillTree;
    this.now = opts.now ?? Date.now;
    this.onIo = opts.onIo ?? (() => undefined);
    this.onUse = opts.onUse ?? (() => undefined);
    this.shell = shell;
    this.pty = pty;
    this.data = info;
    this.unused = info.auto === true;
    this.replay = new ReplayBuffer(opts.replayBytes);
    this.onChange = opts.onChange;
    this.platform = opts.platform;
    this.exited = new Promise((r) => (this.resolveExited = r));
    if (opts.initialCommand) {
      this.pendingCommand = opts.initialCommand;
      this.promptTimer = setTimeout(() => this.typeInitialCommand(), PROMPT_MAX_WAIT_MS);
      this.promptTimer.unref();
    }
    pty.onData((d) => this.onOutput(d));
    pty.onExit((e) => this.onExit(e));
  }

  /** A copy of the public info. */
  info(): TerminalInfo {
    return { ...this.data };
  }

  get running(): boolean {
    return this.exitInfo === null;
  }

  /** The shell's pid (0 while unknown). */
  get pid(): number {
    return this.pty.pid;
  }

  /** Input bytes written but not yet taken by the OS (routes.ts pauses a flooding client above 1 MiB). */
  get pendingInput(): number {
    // a session being killed takes no input: nothing is pending (routes.ts must not pause its sockets again)
    return this.running && !this.killing ? (this.pty.pendingInput ?? 0) : 0;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** Resolves with the exit once the shell ended. */
  whenExited(): Promise<PtyExit> {
    return this.exited;
  }

  private typeInitialCommand(): void {
    if (this.promptTimer) clearTimeout(this.promptTimer);
    this.promptTimer = null;
    const cmd = this.pendingCommand;
    this.pendingCommand = null;
    if (cmd && this.running) this.pty.write(`${cmd}\r`);
  }

  /** *(M7)* Input or output happened: stamp `lastIoAt` when the last stamp is 10 s old (never a `'change'`). */
  private noteIo(): void {
    const now = this.now();
    if (now - this.ioStampMs < IO_STAMP_MS) return;
    this.ioStampMs = now;
    this.data.lastIoAt = new Date(now).toISOString();
    if (!this.unused) this.onIo(now);
  }

  /** *(auto start)* Somebody uses it now: its input and output count from here on. */
  use(): void {
    if (!this.unused) return;
    this.unused = false;
    this.ioStampMs = -Infinity;
    this.onUse();
  }

  private onOutput(raw: Buffer): void {
    if (raw.length) this.noteIo();
    const chunk = this.splitter.push(raw);
    if (this.pendingCommand !== null) {
      // the prompt is out once the output paused
      if (this.promptTimer) clearTimeout(this.promptTimer);
      this.promptTimer = setTimeout(() => this.typeInitialCommand(), PROMPT_QUIET_MS);
      this.promptTimer.unref();
    }
    if (!chunk.length) return;
    this.emitOutput(chunk);
  }

  private emitOutput(chunk: Buffer): void {
    const titles = this.osc.push(chunk);
    this.replay.push(chunk);
    for (const c of this.clients) this.safeSend(c, chunk);
    for (const title of titles) this.setTitle(title);
    this.checkFlow();
  }

  private setTitle(title: string): void {
    if (!title || title === this.data.title) return;
    this.data.title = title;
    this.broadcast({ type: 'title', title });
    this.onChange();
  }

  private onExit(e: PtyExit): void {
    if (this.exitInfo) return;
    const rest = this.splitter.flush();
    if (rest.length) this.emitOutput(rest);
    this.exitInfo = e;
    if (this.promptTimer) clearTimeout(this.promptTimer);
    this.promptTimer = null;
    this.pendingCommand = null;
    this.data.running = false;
    this.data.exitCode = e.exitCode;
    this.broadcast({ type: 'exit', code: e.exitCode, signal: e.signal });
    this.resumeFlow();
    this.onChange();
    this.resolveExited(e);
  }

  private safeSend(c: TerminalClient, data: Buffer | string): void {
    try {
      c.send(data);
    } catch {
      this.clients.delete(c);
    }
  }

  private broadcast(msg: TerminalControlMessage): void {
    const text = JSON.stringify(msg);
    for (const c of this.clients) this.safeSend(c, text);
  }

  // ---- flow control ----------------------------------------------------------

  private checkFlow(): void {
    if (this.paused || !this.running) return;
    for (const c of this.clients) {
      if (c.bufferedAmount > HIGH_WATER) {
        this.paused = true;
        this.pty.pause();
        this.flowTimer = setInterval(() => this.flowTick(), FLOW_CHECK_MS);
        this.flowTimer.unref();
        return;
      }
    }
  }

  private flowTick(): void {
    const now = Date.now();
    let blocked = false;
    for (const c of [...this.clients]) {
      if (c.bufferedAmount <= LOW_WATER) {
        this.stalledSince.delete(c);
        continue;
      }
      const since = this.stalledSince.get(c) ?? now;
      this.stalledSince.set(c, since);
      if (now - since > STALL_MS) {
        this.detach(c);
        c.terminate();
        continue;
      }
      blocked = true;
    }
    if (!blocked) this.resumeFlow();
  }

  private resumeFlow(): void {
    if (this.flowTimer) clearInterval(this.flowTimer);
    this.flowTimer = null;
    this.stalledSince.clear();
    if (this.paused) {
      this.paused = false;
      this.pty.resume();
    }
  }

  // ---- clients ---------------------------------------------------------------

  /** Attach a client: replay, then live output (see the module header). */
  attach(client: TerminalClient): void {
    this.safeSend(client, JSON.stringify({ type: 'replay', phase: 'start' } satisfies TerminalControlMessage));
    for (const frame of this.replay.chunks(REPLAY_FRAME_BYTES)) this.safeSend(client, frame);
    this.safeSend(client, JSON.stringify({ type: 'replay', phase: 'end' } satisfies TerminalControlMessage));
    if (this.exitInfo) this.safeSend(client, JSON.stringify({ type: 'exit', code: this.exitInfo.exitCode, signal: this.exitInfo.signal } satisfies TerminalControlMessage));
    this.clients.add(client);
    this.checkFlow();
  }

  detach(client: TerminalClient): void {
    this.clients.delete(client);
    this.stalledSince.delete(client);
    if (this.paused && ![...this.clients].some((c) => c.bufferedAmount > LOW_WATER)) this.resumeFlow();
  }

  /** Bytes typed by a client. */
  input(data: Buffer | string): void {
    if (this.running && !this.killing && data.length) {
      if (this.unused && !isTerminalReply(data)) this.use();
      this.noteIo();
      this.pty.write(data);
    }
  }

  /** A text frame from a client: a JSON control message (anything else is ignored). */
  control(text: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null) return;
    const m = msg as Record<string, unknown>;
    if (m.type === 'resize' && isValidSize(m.cols) && isValidSize(m.rows)) this.resize(m.cols, m.rows);
  }

  /** Resize (validated by the caller); false when nothing changed. */
  resize(cols: number, rows: number): boolean {
    if (!this.running || (cols === this.data.cols && rows === this.data.rows)) return false;
    this.data.cols = cols;
    this.data.rows = rows;
    this.pty.resize(cols, rows);
    this.onChange();
    return true;
  }

  // ---- ending ----------------------------------------------------------------

  private async waitExit(ms: number): Promise<boolean> {
    if (!this.running) return true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((r) => {
      timer = setTimeout(() => r(false), ms);
      timer.unref();
    });
    const ok = await Promise.race([this.exited.then(() => true as const), timeout]);
    clearTimeout(timer);
    return ok;
  }

  /** End the whole process tree (see the module header); resolves once done (≤ ~2.2 s). */
  kill(): Promise<void> {
    this.killing ??= this.killTree();
    return this.killing;
  }

  private async killTree(): Promise<void> {
    const start = Date.now();
    if (this.running) {
      if (this.platform === 'win32') {
        // Nothing may be left half-done by the console's close event (MSYS hangs in it: a bash killed
        // mid-fork left the fork child waiting forever, measured). So, BEFORE the console closes:
        // (1) list what is attached to the console (node-pty's helper, backend.ts `windowsConsoleProcesses`
        //     — it attaches through the shell's pid, so the shell must still live; node-pty's own kill lists
        //     too late) — also a job whose parent already ended;
        // (2) the shell's whole tree at once — taskkill /T walks parent pids while the chain is intact (MSYS
        //     forks included; native: it works even when the list timed out under load);
        // (3) every listed process that is left, at once (TerminateProcess);
        // (4) then closing the pseudo console ends what attached meanwhile (~1 s, measured).
        const pid = this.pty.pid;
        this.attached = (await withTimeout(this.pty.consoleProcesses?.() ?? Promise.resolve([]), CONSOLE_LIST_MS, [])).filter((p) => Number.isInteger(p) && p > 0 && p !== process.pid);
        if (pid > 0) await withTimeout(this.treeKill(pid), TREE_KILL_MS, undefined);
        for (const p of this.attached) {
          try {
            process.kill(p); // TerminateProcess
          } catch {
            // gone already
          }
        }
        this.pty.kill();
        // done once the shell's process is gone — node-pty reports the exit only ~1 s later (measured);
        // a pid still alive (or already reused) waits for that event, then the tree is killed again
        const gone = await Promise.race([this.waitExit(WIN_KILL_GRACE_MS), waitPidGone(pid, WIN_KILL_GRACE_MS)]);
        if (!gone) {
          await this.treeKill(this.pty.pid || pid);
          await this.waitExit(Math.max(0, KILL_BUDGET_MS - (Date.now() - start)));
        }
      } else {
        await this.killPosix(start);
      }
    }
    this.close(1000, 'terminal closed');
    this.pty.destroy?.();
  }

  private async killPosix(start: number): Promise<void> {
    let pid = this.pty.pid;
    for (let i = 0; !pid && i < 10 && this.running; i++) {
      await sleep(20);
      pid = this.pty.pid;
    }
    if (!pid) {
      this.pty.kill('SIGHUP');
      await this.waitExit(KILL_BUDGET_MS);
      return;
    }
    const before = treeMembers(pid, await listProcesses(this.platform));
    signalAll(before, 'SIGHUP', pid);
    signalAll(before, 'SIGCONT', pid);
    this.pty.kill('SIGHUP');
    await this.waitExit(HANGUP_GRACE_MS);
    const after = treeMembers(pid, await listProcesses(this.platform));
    const left = [...new Set([...before, ...after])].filter((p) => pidAlive(p));
    if (left.length) signalAll(left, 'SIGKILL', pid);
    await this.waitExit(Math.max(100, KILL_BUDGET_MS - (Date.now() - start)));
  }

  /** Close every client connection. */
  close(code: number, reason: string): void {
    for (const c of this.clients) {
      try {
        c.close(code, reason);
      } catch {
        // already closed
      }
    }
    this.clients.clear();
    this.resumeFlow();
  }
}

/** All terminal sessions of one server (see the module header). */
export class TerminalManager extends EventEmitter {
  private readonly opts: TerminalManagerOptions;
  private readonly sessions = new Map<string, TerminalSession>();
  private counter = 0;
  private closed = false;
  /** undefined: not started yet (it starts with the first session); null: none (Windows, off). */
  private reaper: Reaper | null | undefined;
  /** The orphan sweeps run one at a time; kills while one is queued share the next (earliest start). */
  private sweeping: Promise<void> = Promise.resolve();
  private sweepQueued = false;
  private sweepSince = Infinity;
  private sweepRoots: { pid: number; since: number }[] = [];
  private sweepImages = new Set<string>();
  /** *(M7)* The newest `lastIoAt` stamp of any session (ms), or null. */
  private lastIoMs: number | null = null;

  constructor(opts: TerminalManagerOptions) {
    super();
    this.opts = opts;
  }

  /** *(M7)* The last terminal input or output of any session (ISO, ≤ 10 s stale), or null (spec §13.4). */
  lastIoAt(): string | null {
    return this.lastIoMs === null ? null : new Date(this.lastIoMs).toISOString();
  }

  get availability(): TerminalAvailability {
    return { ...this.opts.availability };
  }

  get maxSessions(): number {
    return this.opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  }

  /** The reaper's pid (0: none started — Windows, `reaper` off, no session yet). */
  get reaperPid(): number {
    return this.reaper?.pid ?? 0;
  }

  /** Every session, oldest first. */
  list(): TerminalInfo[] {
    return [...this.sessions.values()].map((s) => s.info());
  }

  get(id: string): TerminalSession | undefined {
    return this.sessions.get(id);
  }

  private unavailable(): StoreError {
    const reason = this.closed ? 'the server is shutting down' : (this.opts.availability.reason ?? 'terminals are not available');
    return new StoreError(503, `terminals are unavailable: ${reason}`, 'Use the manual instructions: start the agent in a terminal of your own (Agent panel → Start agent → Manual).');
  }

  /**
   * *(halugraph AI)* The kind of shell a session started without one runs (`resolveShell('default')` with this
   * manager's shell system), or null when this system has none. The launcher checks it before a halugraph AI launch.
   */
  defaultShellKind(): TerminalShellKind | null {
    try {
      return resolveShell(undefined, this.opts.shellSystem ?? currentShellSystem()).kind;
    } catch {
      return null;
    }
  }

  /** Start a session (see the module header). Throws StoreError 400 / 409 / 503. */
  createSession(opts: CreateSessionOptions): TerminalInfo {
    const backend = this.opts.backend;
    if (this.closed || !this.opts.availability.available || !backend) throw this.unavailable();
    const cols = validateSize(opts.cols, 'cols');
    const rows = validateSize(opts.rows, 'rows');
    const shell = resolveShell(opts.shell, this.opts.shellSystem ?? currentShellSystem());
    const running = [...this.sessions.values()].filter((s) => s.running).length;
    if (running >= this.maxSessions) {
      throw new StoreError(409, `too many terminals (${running} running; at most ${this.maxSessions})`, 'Close a terminal tab (or exit its shell) and try again.');
    }
    const platform = this.opts.platform ?? process.platform;
    // (OpenCode) the Git Bash for OPENCODE_GIT_BASH_PATH is looked up with the same file check as the shell
    const id = `t${++this.counter}-${crypto.randomBytes(3).toString('hex')}`;
    const env = terminalEnv(this.opts.env?.() ?? process.env, shell, { url: this.opts.url(), root: this.opts.root, terminal: id }, platform, this.opts.shellSystem?.exists);
    const pty = backend.spawn(shell.file, shell.args, { cols, rows, cwd: this.opts.root, env });
    const kind = opts.kind ?? 'shell';
    const info: TerminalInfo = {
      id,
      title: opts.title?.trim() || shell.title,
      kind,
      shell: shell.kind,
      cols,
      rows,
      running: true,
      createdAt: new Date().toISOString(),
    };
    if (opts.agent) info.agent = opts.agent;
    if (opts.ai === 'halugraph') info.ai = 'halugraph';
    if (opts.aiModel !== undefined) info.aiModel = opts.aiModel;
    if (opts.auto) info.auto = true;
    const initialCommand = typeof opts.initialCommand === 'function' ? opts.initialCommand(shell) : opts.initialCommand;
    const session = new TerminalSession(id, shell, pty, info, {
      replayBytes: this.opts.replayBytes ?? REPLAY_BYTES,
      onChange: () => this.emit('change'),
      platform,
      initialCommand: initialCommand || undefined,
      treeKill: this.opts.treeKill,
      now: this.opts.now,
      onIo: (at) => {
        if (this.lastIoMs === null || at > this.lastIoMs) this.lastIoMs = at;
      },
      onUse: () => this.emit('used'),
    });
    this.sessions.set(id, session);
    void session.whenExited().then(() => {
      this.emit('exited', id);
      this.pruneExited();
    });
    this.registerWithReaper(session);
    this.emit('change');
    return session.info();
  }

  /** *(auto start)* A session that started by itself runs, and nobody has used it. */
  autoUnused(): boolean {
    return [...this.sessions.values()].some((s) => s.unused && s.running);
  }

  /** *(auto start)* Something is there for the agent: sessions that started by themselves count as used. */
  autoUsed(): void {
    for (const s of this.sessions.values()) s.use();
  }

  /** Hand the shell's pid to the reaper once known (node-pty 1.2-beta: 0 right after spawn); forget it at the exit. */
  private registerWithReaper(session: TerminalSession): void {
    if (!this.opts.reaper) return;
    if (this.reaper === undefined) this.reaper = startReaper({ platform: this.opts.platform ?? process.platform });
    const reaper = this.reaper;
    if (!reaper) return;
    let tries = 0;
    const tick = () => {
      if (!session.running || this.closed) return;
      const pid = session.pid;
      if (pid > 1) {
        reaper.add(pid);
        void session.whenExited().then(() => reaper.remove(pid));
        return;
      }
      if (++tries < 250) setTimeout(tick, 20).unref();
    };
    tick();
  }

  private pruneExited(): void {
    const exited = [...this.sessions.values()].filter((s) => !s.running);
    for (const s of exited.slice(0, Math.max(0, exited.length - MAX_EXITED_SESSIONS))) {
      s.close(1000, 'terminal closed');
      this.sessions.delete(s.id);
    }
  }

  /**
   * After killing running shells (a kill that began at `start`): the orphan sweep (see `sweepOrphans`) for
   * the kill window and the killed shells (`roots`: pid + start time), queued behind a running one.
   * Resolves when the sweep that covers these kills finished; never rejects.
   */
  private sweepAfterKill(start: number, killed: readonly TerminalSession[]): Promise<void> {
    const sweep = this.opts.sweepOrphans === undefined ? ((this.opts.platform ?? process.platform) === 'win32' ? sweepSuspendedOrphans : null) : this.opts.sweepOrphans;
    if (!sweep) return Promise.resolve();
    this.sweepSince = Math.min(this.sweepSince, start - ORPHAN_WINDOW_MS);
    for (const s of killed) {
      // the shell's creation is a moment before createdAt (set once spawn returned); its children come later
      const since = Math.max(0, Date.parse(s.info().createdAt) - ORPHAN_WINDOW_MS);
      for (const pid of new Set([s.pid, ...s.attached])) if (pid > 0 && pid !== process.pid) this.sweepRoots.push({ pid, since });
      // MSYS starts programs suspended: only a Git Bash's own installation (<root>\bin\bash.exe) is swept for them
      if (s.shell.kind === 'gitbash') this.sweepImages.add(path.win32.dirname(path.win32.dirname(s.shell.file)));
    }
    if (!this.sweepQueued) {
      this.sweepQueued = true;
      this.sweeping = this.sweeping.then(async () => {
        this.sweepQueued = false;
        const since = Math.max(0, this.sweepSince);
        const roots = this.sweepRoots.splice(0);
        const images = [...this.sweepImages];
        this.sweepImages.clear();
        this.sweepSince = Infinity;
        const consolesInUse = [...this.sessions.values()].filter((s) => s.running).length;
        try {
          await sweep({ since, ownerPid: process.pid, consolesInUse, roots, images });
        } catch {
          // best effort
        }
      });
    }
    return this.sweeping;
  }

  /** Kill the session's process tree and forget it; false when there is no such session. */
  async delete(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;
    const start = Date.now();
    const wasRunning = session.running;
    await session.kill();
    if (this.sessions.delete(id)) this.emit('change');
    if (wasRunning) void this.sweepAfterKill(start, [session]); // in the background: the tab closes at once
    return true;
  }

  /** End every session (server shutdown; ≤ ~2.8 s with the Windows orphan sweep). Later creates answer 503. Idempotent. */
  async close(): Promise<void> {
    this.closed = true;
    const start = Date.now();
    const all = [...this.sessions.values()];
    const killed = all.filter((s) => s.running);
    await Promise.all(all.map((s) => s.kill()));
    this.reaper?.close();
    this.sessions.clear();
    if (all.length) this.emit('change');
    if (killed.length) {
      let timer: NodeJS.Timeout | undefined;
      const budget = new Promise<void>((r) => {
        timer = setTimeout(r, Math.max(0, CLOSE_BUDGET_MS - (Date.now() - start)));
        timer.unref();
      });
      await Promise.race([this.sweepAfterKill(start, killed), budget]);
      clearTimeout(timer);
    }
  }
}
