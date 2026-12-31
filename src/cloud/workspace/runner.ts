/**
 * The project servers of a workspace (spec §13.1): each one a child `halugraph-cloud project-server <spec.json>`
 * (`cloudCommand`, so the same build as the supervisor) that prints `{"ready":{"port","previewPort",
 * "terminalToken"}}` once listening. At most `limit` run (or start) at once; a project already running from a
 * terminal (its `util/instance.json` answers) is refused with 409 naming the pid. Stopping is
 * `POST /api/shutdown` (≤ 3 s), then the whole process tree is killed; nothing a project server started
 * outlives it.
 *
 * The child gets a stdin pipe it watches (`--exit-with-stdin`): when the supervisor dies, however it dies,
 * its project servers stop too.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { detectRunningInstance } from '../../server/instance';
import { pidAlive, signalAll } from '../../server/terminal/killTree';
import type { OfferedAi } from '../../shared/offeredAgents';
import type { HostedInfo } from '../../shared/types';
import type { Clock } from '../contracts';
import type { CloudCommand } from '../entry';
import { killTree, readJsonLine, treeOf, waitForExit } from './children';
import { ProjectError } from './projects';
import { TERMINAL_TOKEN_RE } from './protocol';
import type { SiteNames } from '../../shared/siteNames';

/** What `project-server <spec.json>` reads (written 0600 into a private temp folder, removed once it is ready). */
export interface ProjectServerSpec {
  root: string;
  publicOrigin: string;
  maxAttachmentMb: number;
  hosted: HostedInfo;
  previewBaseUrl: string;
  codexSandbox: 'none' | 'native';
  /** *(auth: password)* Where Push runs (`SupervisorStartOptions.push`; also in `hosted.push`); absent = `gateway`. */
  push?: 'gateway' | 'workspace';
  /**
   * *(agent compiles, spec §13.5)* The supervisor's `disk.json` (absolute; the gateway's view of the disk, `PUT
   * /control/disk`), read for each agent compile request; absent → the project server measures its volume (statfs).
   */
  diskStateFile?: string;
  /**
   * *(halugraph AI, spec §13.17 Start options)* The workspace's OpenCode files for halugraph AI (absolute paths, the
   * model `AI_MODEL_RE`), written by the supervisor for this start: present only when the start options carry `ai` and
   * the supervisor's forwarder runs. The project server offers OpenCode with halugraph AI from them
   * (`HostedStartOptions.ai`).
   */
  ai?: ProjectServerAi;
  /** *(brands, spec §13.18)* The AIs the launcher offers and starts (`HostedStartOptions.agents`); absent: all. */
  agents?: OfferedAi[];
  /** *(brands, spec §13.18)* What the site and its AI are called (`setSiteNames`); absent: halugraph. */
  names?: SiteNames;
}

/** *(halugraph AI)* `ProjectServerSpec.ai`: the default model, `<ai-dir>/opencode.json` and the launcher `<ai-dir>/opencode`. */
export interface ProjectServerAi {
  model: string;
  /** Every model the two files offer, `model` first; absent: only that one. */
  models?: string[];
  /** *(the local model)* The files offer it too: its id and name; absent: not. */
  local?: { model: string; name: string };
  opencodeConfig: string;
  launcher: string;
}

export interface RunningProject {
  slug: string;
  root: string;
  pid: number;
  port: number;
  previewPort: number;
  terminalToken: string;
  startedAt: string;
}

export type CommandFor = (sub: readonly string[]) => CloudCommand;

export interface RunnerOptions {
  clock: Clock;
  log: (line: string) => void;
  /** The project servers' environment (HOME = the workspace home). */
  env: NodeJS.ProcessEnv;
  command: CommandFor;
  /** Default 90 s (a cold start from the sources through tsx is slow). */
  readyTimeoutMs?: number;
  /** `POST /api/shutdown` and the wait for the exit after it (default 3 s each). */
  stopGraceMs?: number;
}

interface Entry {
  slug: string;
  ready: Promise<RunningProject>;
  info: RunningProject | null;
  child: ChildProcess | null;
}

const POSIX = process.platform !== 'win32';

/** `POST http://127.0.0.1:<port>/api/shutdown` within `ms`; errors ignored. */
function postShutdown(port: number, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/shutdown', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': '2' }, timeout: ms, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve());
      res.on('error', () => resolve());
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve());
    req.end('{}');
  });
}

export class ProjectRunner {
  private readonly entries = new Map<string, Entry>();
  private readonly o: Required<Omit<RunnerOptions, 'readyTimeoutMs' | 'stopGraceMs'>> & { readyTimeoutMs: number; stopGraceMs: number };

  constructor(o: RunnerOptions) {
    this.o = { ...o, readyTimeoutMs: o.readyTimeoutMs ?? 90_000, stopGraceMs: o.stopGraceMs ?? 3000 };
  }

  /** The running (ready) project server of `slug`, or null. */
  get(slug: string): RunningProject | null {
    return this.entries.get(slug)?.info ?? null;
  }

  /** Every ready project server. */
  list(): RunningProject[] {
    return [...this.entries.values()].flatMap((e) => (e.info ? [e.info] : []));
  }

  /** Starting or running. */
  slugs(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * Start `slug` (the caller holds its lock): the running one when it already runs; 409 over `limit` or when it
   * runs from a terminal; 500 when the child fails to start.
   */
  async start(slug: string, spec: ProjectServerSpec, limit: number): Promise<RunningProject> {
    const existing = this.entries.get(slug);
    if (existing) return existing.ready;
    if (this.entries.size >= limit) {
      const running = this.slugs();
      throw Object.assign(
        new ProjectError(409, `at most ${limit} projects can run at once (running: ${running.join(', ')})`, 'too-many-projects', 'Stop a running project first.'),
        { running },
      );
    }
    const entry: Entry = { slug, ready: Promise.resolve(null as unknown as RunningProject), info: null, child: null };
    this.entries.set(slug, entry);
    entry.ready = this.launch(entry, spec).catch((err: unknown) => {
      if (this.entries.get(slug) === entry) this.entries.delete(slug);
      throw err;
    });
    return entry.ready;
  }

  private async launch(entry: Entry, spec: ProjectServerSpec): Promise<RunningProject> {
    const { running } = await detectRunningInstance(spec.root);
    if (running) throw this.elsewhere(entry.slug, running.pid);
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-ps-'));
    try {
      const specFile = path.join(tmp, 'spec.json');
      await fsp.writeFile(specFile, JSON.stringify(spec), { mode: 0o600 });
      const cmd = this.o.command(['project-server', specFile, '--exit-with-stdin']);
      const child = spawn(cmd.command, cmd.args, {
        cwd: spec.root,
        env: { ...this.o.env, ...cmd.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: POSIX, // its own process group: the tree is killed as one
        windowsHide: true,
      });
      entry.child = child;
      child.stdin!.on('error', () => undefined); // never written; only its end matters to the child
      this.forwardStderr(entry.slug, child);
      child.once('exit', () => {
        if (this.entries.get(entry.slug) === entry && entry.info) {
          this.entries.delete(entry.slug);
          this.o.log(`supervisor: project server of ${entry.slug} exited`);
        }
      });
      let line: Record<string, unknown>;
      try {
        line = (await readJsonLine(child.stdout!, { timeoutMs: this.o.readyTimeoutMs })).value;
      } catch (err) {
        await this.kill(child);
        throw new ProjectError(500, `the project server of "${entry.slug}" did not start: ${(err as Error).message}`, 'start-failed');
      }
      child.stdout!.resume(); // nothing else is read from it
      const ready = line.ready as Record<string, unknown> | undefined;
      const already = line.alreadyRunning as Record<string, unknown> | undefined;
      if (already && typeof already.pid === 'number') {
        await this.kill(child);
        throw this.elsewhere(entry.slug, already.pid);
      }
      const ok = (p: unknown): p is number => typeof p === 'number' && Number.isInteger(p) && p > 0 && p < 65536;
      if (!ready || !ok(ready.port) || !ok(ready.previewPort) || typeof ready.terminalToken !== 'string' || !TERMINAL_TOKEN_RE.test(ready.terminalToken)) {
        await this.kill(child);
        const message = typeof (line.error as { message?: unknown } | undefined)?.message === 'string' ? (line.error as { message: string }).message : 'it answered without a valid ready line';
        throw new ProjectError(500, `the project server of "${entry.slug}" did not start: ${message.slice(0, 500)}`, 'start-failed');
      }
      entry.info = {
        slug: entry.slug,
        root: spec.root,
        pid: child.pid!,
        port: ready.port,
        previewPort: ready.previewPort,
        terminalToken: ready.terminalToken,
        startedAt: new Date(this.o.clock.now()).toISOString(),
      };
      if (child.exitCode !== null || child.signalCode !== null) throw new ProjectError(500, `the project server of "${entry.slug}" exited right after starting`, 'start-failed');
      return entry.info;
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private elsewhere(slug: string, pid: number): ProjectError {
    return Object.assign(
      new ProjectError(409, `already running from a terminal (pid ${pid}) — stop it with \`halugraph stop ~/projects/${slug}\``, 'running-elsewhere', `halugraph stop ~/projects/${slug}`),
      { pid },
    );
  }

  private forwardStderr(slug: string, child: ChildProcess): void {
    let partial = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      partial += d;
      const lines = partial.split('\n');
      partial = lines.pop()!.slice(-4096);
      for (const l of lines) if (l.trim()) this.o.log(`[${slug}] ${l.slice(0, 2000)}`);
    });
  }

  private async kill(child: ChildProcess, known: readonly number[] = []): Promise<void> {
    if (child.pid && child.exitCode === null && child.signalCode === null) await killTree(child.pid, known);
    else signalAll(known.filter((p) => p !== child.pid && pidAlive(p)), 'SIGKILL');
    await waitForExit(child, 2000);
  }

  /** Stop `slug` (the caller holds its lock): `POST /api/shutdown` ≤ grace, then the tree; no-op when not running. */
  async stop(slug: string): Promise<void> {
    const entry = this.entries.get(slug);
    if (!entry) return;
    await entry.ready.catch(() => undefined);
    if (this.entries.get(slug) !== entry) return;
    const child = entry.child;
    if (child?.pid) {
      const members = POSIX ? await treeOf(child.pid) : [];
      if (entry.info) await postShutdown(entry.info.port, this.o.stopGraceMs);
      const exited = await waitForExit(child, this.o.stopGraceMs);
      if (!exited) this.o.log(`supervisor: the project server of ${slug} did not stop in time; killing its process tree`);
      // anything it started that survived its own shutdown goes too
      await this.kill(child, members);
    }
    if (this.entries.get(slug) === entry) this.entries.delete(slug);
  }

  /** Stop every project server in parallel. */
  async stopAll(): Promise<void> {
    await Promise.all(this.slugs().map((s) => this.stop(s)));
  }
}
