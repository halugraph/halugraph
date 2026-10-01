/**
 * How `wsd` runs host commands (spec §13.1): `fallocate`, `truncate`, `mkfs.ext4`, `e2fsck`, `losetup`, `mount`,
 * `umount`, `resize2fs`, `dumpe2fs`, `iptables` / `ip6tables` — always `execFile` with a fixed argv, never a shell,
 * with a minimal environment (nothing of wsd's own environment reaches a child) and a timeout.
 *
 * Everything that runs commands takes a `CommandRunner`, so tests record the exact argv (`recordingRunner`) and
 * nothing privileged ever runs on the development machine.
 */
import { execFile } from 'node:child_process';

export interface CommandResult {
  /** Exit code; 127 when the program could not be started, 124 on timeout. */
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

const MAX_OUTPUT = 4 * 1024 * 1024;

/** The real runner: `execFile` (no shell), `COMMAND_ENV`, output capped at 4 MiB, killed on timeout. */
export function execRunner(): CommandRunner {
  return {
    run(file, args, o = {}) {
      return new Promise((resolve) => {
        execFile(
          file,
          [...args],
          { env: { ...COMMAND_ENV }, timeout: o.timeoutMs ?? 120_000, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT, shell: false, windowsHide: true },
          (err, stdout, stderr) => {
            if (!err) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
            const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string };
            let code: number;
            if (typeof e.code === 'number') code = e.code;
            else if (e.code === 'ENOENT' || e.code === 'EACCES') code = 127;
            else if (e.killed || e.signal) code = 124;
            else code = 1;
            resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || e.message });
          },
        );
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
