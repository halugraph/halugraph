/**
 * How `wsd` runs host commands (spec §13.1): `fallocate`, `truncate`, `mkfs.ext4`, `e2fsck`, `losetup`, `mount`,
 * `umount`, `resize2fs`, `dumpe2fs`, `iptables` / `ip6tables` — always `execFile` with a fixed argv, never a shell,
 * with a minimal environment (nothing of wsd's own environment reaches a child) and a timeout.
 *
 * Everything that runs commands takes a `CommandRunner`, so tests record the exact argv (`recordingRunner`) and
 * nothing privileged ever runs on the development machine. Output is bounded (head + tail), never a reason to kill.
 */
import { spawn } from 'node:child_process';

export interface CommandResult {
  /** Exit code; 127 when the program could not be started, 124 on timeout (or another signal). */
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Default 120 s (an e2fsck of a large image takes a while). */
  timeoutMs?: number;
}

export interface CommandRunner {
  run(file: string, args: readonly string[], o?: RunOptions): Promise<CommandResult>;
}

/** The environment of every command: a fixed PATH and the C locale (parseable output), nothing else. */
export const COMMAND_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  LC_ALL: 'C',
});

/** Of a long output, the first and the last MiB are kept (what a parser or a person reads); never a kill for it. */
export const OUTPUT_HEAD_BYTES = 1024 * 1024;
export const OUTPUT_TAIL_BYTES = 1024 * 1024;

/** The first `OUTPUT_HEAD_BYTES` and the last `OUTPUT_TAIL_BYTES` of a stream, with a marker for what is between. */
function boundedOutput() {
  const head: Buffer[] = [];
  let headLen = 0;
  const tail: Buffer[] = [];
  let tailLen = 0;
  let omitted = 0;
  return {
    push(chunk: Buffer) {
      if (headLen < OUTPUT_HEAD_BYTES) {
        const take = Math.min(chunk.length, OUTPUT_HEAD_BYTES - headLen);
        head.push(chunk.subarray(0, take));
        headLen += take;
        chunk = chunk.subarray(take);
        if (chunk.length === 0) return;
      }
      tail.push(chunk);
      tailLen += chunk.length;
      while (tailLen > OUTPUT_TAIL_BYTES) {
        const over = tailLen - OUTPUT_TAIL_BYTES;
        const first = tail[0];
        if (first.length <= over) {
          tail.shift();
          tailLen -= first.length;
          omitted += first.length;
        } else {
          tail[0] = first.subarray(over);
          tailLen -= over;
          omitted += over;
        }
      }
    },
    text(): string {
      const h = Buffer.concat(head).toString('utf8');
      const t = Buffer.concat(tail).toString('utf8');
      return omitted > 0 ? `${h}\n[… ${omitted} bytes left out …]\n${t}` : h + t;
    },
  };
}

/** The real runner, and its running commands. */
export interface ExecRunner extends CommandRunner {
  /**
   * SIGTERM to every command still running, SIGKILL to those left after `graceMs` (default the kill grace); resolves
   * once they have all ended → how many there were. wsd calls it last when it stops — after its maintenance ended.
   */
  terminateAll(graceMs?: number): Promise<number>;
}

/**
 * The real runner: `spawn` (no shell), `COMMAND_ENV`, no stdin. Output is kept as its head and tail — a command is
 * never killed for printing a lot (an `e2fsck -y` of a damaged image prints a line per fix). On timeout it gets
 * SIGTERM (e2fsck stops cleanly on it; resize2fs does not — a shrink cut short leaves the filesystem for
 * `e2fsck -f -y`, which is why the volume verbs get a bound of hours), and SIGKILL only after `killGraceMs`
 * (default 30 s).
 */
export function execRunner(o: { killGraceMs?: number } = {}): ExecRunner {
  const grace = o.killGraceMs ?? 30_000;
  /** Running commands → a function that ends them (SIGTERM, then SIGKILL after the grace) and resolves when closed. */
  const live = new Map<ReturnType<typeof spawn>, (graceMs: number, why: string) => Promise<void>>();
  return {
    async terminateAll(graceMs = grace) {
      const ends = [...live.values()];
      await Promise.all(ends.map((end) => end(graceMs, 'wsd is stopping')));
      return ends.length;
    },
    run(file, args, ro = {}) {
      return new Promise((resolve) => {
        const out = boundedOutput();
        const err = boundedOutput();
        let timedOut = false;
        let settled = false;
        let killTimer: NodeJS.Timeout | undefined;
        let closed!: () => void;
        const closedP = new Promise<void>((r) => (closed = r));
        const finish = (r: CommandResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(killTimer);
          live.delete(child);
          closed();
          resolve(r);
        };
        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(file, [...args], { env: { ...COMMAND_ENV }, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
          return resolve({ code: 127, stdout: '', stderr: (e as Error).message });
        }
        let reason = '';
        const end = (graceMs: number, why: string) => {
          if (!timedOut) {
            timedOut = true;
            reason = why;
            child.kill('SIGTERM');
            killTimer = setTimeout(() => child.kill('SIGKILL'), graceMs);
          }
          return closedP;
        };
        live.set(child, end);
        const timer = setTimeout(() => void end(grace, `timed out after ${ro.timeoutMs ?? 120_000} ms`), ro.timeoutMs ?? 120_000);
        child.stdout!.on('data', (c: Buffer) => out.push(c));
        child.stderr!.on('data', (c: Buffer) => err.push(c));
        child.once('error', (e: NodeJS.ErrnoException) => {
          const code = e.code === 'ENOENT' || e.code === 'EACCES' ? 127 : 1;
          finish({ code, stdout: out.text(), stderr: err.text() || e.message });
        });
        child.once('close', (code, signal) => {
          const stderr = err.text();
          if (timedOut) return finish({ code: 124, stdout: out.text(), stderr: stderr || reason });
          if (signal) return finish({ code: 124, stdout: out.text(), stderr: stderr || `killed by ${signal}` });
          finish({ code: code ?? 1, stdout: out.text(), stderr });
        });
      });
    },
  };
}

export interface RecordedCommand {
  file: string;
  args: string[];
}

export type CommandScript = (file: string, args: readonly string[]) => CommandResult | undefined | Promise<CommandResult | undefined>;

/**
 * Test runner: records every call and answers from `script` (undefined → exit 0, empty output). The rendered
 * form `lines()` ("file arg arg …") makes plans easy to compare.
 */
export function recordingRunner(script?: CommandScript): CommandRunner & { calls: RecordedCommand[]; lines(): string[] } {
  const calls: RecordedCommand[] = [];
  return {
    calls,
    lines: () => calls.map((c) => [c.file, ...c.args].join(' ')),
    async run(file, args) {
      calls.push({ file, args: [...args] });
      const r = await script?.(file, args);
      return r ?? { code: 0, stdout: '', stderr: '' };
    },
  };
}

/** A promise-chain mutex per key (one ensure / stop / grow per user at a time). */
export function keyedMutex<K>(): <T>(key: K, fn: () => Promise<T>) => Promise<T> {
  const tails = new Map<K, Promise<unknown>>();
  return async <T>(key: K, fn: () => Promise<T>): Promise<T> => {
    const prev = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    tails.set(key, tail);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

/** A short, single-line description of a failed command for errors and the journal (stderr trimmed). */
export function describeFailure(file: string, args: readonly string[], r: CommandResult): string {
  const err = (r.stderr || r.stdout).replace(/\s+/g, ' ').trim().slice(0, 300);
  return `${file} ${args.join(' ')} exited with ${r.code}${err ? `: ${err}` : ''}`;
}
