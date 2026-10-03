/**
 * Unpacking a payload archive (spec §14.1 Unpacking, §14.7 step 8; installers) with the **system** `tar` — there is
 * no tar code of our own:
 * - POSIX: `tar` from the PATH (GNU tar or bsdtar; both refuse `..` and absolute member names by default).
 * - Windows: `%SystemRoot%\System32\tar.exe` (bsdtar, present since Windows 10 1803) **by absolute path**, so Git's GNU
 *   tar on the PATH is never used (`tarCommand`, a pure rule with a `platform` argument).
 * Either way the target folder is the working folder and the archive is named relative to it (`tarArgs`): the
 * archive sits next to the target in `<B>/versions/`, so tar only ever sees ASCII names (a release name, `..`), even
 * when `<B>` holds a user name bsdtar's code page cannot spell. The process gets `windowsHide`.
 *
 * Then `walkPayload` walks the tree with `lstat` and refuses a symbolic link, a device, a FIFO or a socket, more than
 * `UNPACK_MAX_ENTRIES` entries or more than `UNPACK_MAX_BYTES`; any refusal or failure deletes the target. The
 * archives are verified (signature + SHA-256) before they get here, so these checks catch our own build mistakes —
 * they are not the security boundary.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';

/** At most this many entries (files and folders) in a payload (spec §14.1). */
export const UNPACK_MAX_ENTRIES = 20_000;
/** At most this many bytes of files in a payload (spec §14.1). */
export const UNPACK_MAX_BYTES = 64 * 1024 * 1024;
/** tar's limit (a payload unpacks in about a second). */
export const TAR_TIMEOUT_MS = 2 * 60 * 1000;

export interface UnpackLimits {
  maxEntries?: number;
  maxBytes?: number;
}

export interface UnpackOptions {
  platform?: NodeJS.Platform;
  /** For `SystemRoot` (Windows) and the child's environment (default `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  limits?: UnpackLimits;
  /** tar's limit (default `TAR_TIMEOUT_MS`; tests inject a short one). */
  timeoutMs?: number;
  /** Another program instead of the system tar (tests: a fake that hangs). Its args come before `tarArgs`. */
  tar?: { file: string; args?: readonly string[] };
  /** Ends tar and fails with `stopped` (the updater's 10-minute limit). */
  signal?: AbortSignal;
  /** Sees the child (tests; the updater tracks it). */
  onChild?: (child: ChildProcess) => void;
}

export type UnpackResult = { ok: true } | { ok: false; error: string };

/** An environment variable by name, ignoring letter case (Windows environments do). */
function envGet(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase() && env[k] !== undefined && env[k] !== '');
  return key === undefined ? undefined : env[key];
}

/** The tar to run: POSIX `tar` (the PATH); Windows `%SystemRoot%\System32\tar.exe` (an absolute `SystemRoot`, else `C:\Windows`). */
export function tarCommand(platform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>>): string {
  if (platform !== 'win32') return 'tar';
  const root = envGet(env, 'SystemRoot');
  const abs = root !== undefined && /^[A-Za-z]:[\\/]/.test(root) ? root.replace(/[\\/]+$/, '') : 'C:\\Windows';
  return `${abs}\\System32\\tar.exe`;
}

/** tar's arguments: extract the gzip archive `archiveRel` (relative to the working folder, the target) there. */
export function tarArgs(archiveRel: string): string[] {
  return ['-xzf', archiveRel];
}

/** Walk `dir` with lstat: null when it is a plain tree of files and folders within the caps, else the reason. */
export async function walkPayload(dir: string, limits: Required<UnpackLimits>): Promise<string | null> {
  let entries = 0;
  let bytes = 0;
  const stack: string[] = [''];
  while (stack.length > 0) {
    const rel = stack.pop()!;
    const names = await fsp.readdir(path.join(dir, rel));
    for (const name of names) {
      const r = rel === '' ? name : `${rel}/${name}`;
      const st = await fsp.lstat(path.join(dir, r));
      entries++;
      if (entries > limits.maxEntries) return `the package holds more than ${limits.maxEntries} entries`;
      if (st.isDirectory()) stack.push(r);
      else if (st.isFile()) {
        bytes += st.size;
        if (bytes > limits.maxBytes) return `the package unpacks to more than ${limits.maxBytes} bytes`;
      } else return `the package holds a link, a device or a pipe: ${r}`;
    }
  }
  return null;
}

/** Kill a child and (POSIX: it leads its own process group) its children, e.g. GNU tar's gzip. */
function killTree(child: ChildProcess): void {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** Run tar in `dest` (which must exist); the reason it failed, or null. */
function runTar(archive: string, dest: string, opts: UnpackOptions): Promise<string | null> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const file = opts.tar?.file ?? tarCommand(platform, env);
  const args = [...(opts.tar?.args ?? []), ...tarArgs(path.relative(dest, archive))];
  return new Promise((resolve) => {
    if (opts.signal?.aborted) return resolve('stopped');
    let settled = false;
    let stopReason: string | null = null; // killed: the reason, reported once the child is gone
    let stderr = '';
    const child = spawn(file, args, {
      cwd: dest,
      env: env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32', // its own process group, so a kill also ends gzip
    });
    const finish = (reason: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(reason);
    };
    const stop = (reason: string): void => {
      stopReason ??= reason;
      killTree(child);
    };
    const timer = setTimeout(() => stop('tar did not finish in time'), opts.timeoutMs ?? TAR_TIMEOUT_MS);
    const onAbort = (): void => stop('stopped');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      if (stderr.length < 4096) stderr += d;
    });
    child.on('error', (err) => finish(`tar could not run (${(err as NodeJS.ErrnoException).code ?? err.message})`));
    child.on('close', (code, signal) => {
      if (stopReason !== null) return finish(stopReason);
      if (code === 0) return finish(null);
      const first = stderr.split(/\r?\n/).find((l) => l.trim() !== '')?.trim().slice(0, 200);
      finish(`tar could not unpack the package (${first ?? (signal ? `signal ${signal}` : `exit ${code}`)})`);
    });
    opts.onChild?.(child);
  });
}

/**
 * Unpack `archive` into `dest` (replaced when it exists; created with its parents), then `walkPayload`. Any failure
 * removes `dest`. Never throws for a bad archive.
 */
export async function unpackArchive(archive: string, dest: string, opts: UnpackOptions = {}): Promise<UnpackResult> {
  const limits = { maxEntries: opts.limits?.maxEntries ?? UNPACK_MAX_ENTRIES, maxBytes: opts.limits?.maxBytes ?? UNPACK_MAX_BYTES };
  const fail = async (error: string): Promise<UnpackResult> => {
    await fsp.rm(dest, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, error };
  };
  await fsp.rm(dest, { recursive: true, force: true });
  await fsp.mkdir(dest, { recursive: true });
  const tarError = await runTar(archive, dest, opts);
  if (tarError !== null) return fail(tarError);
  if (opts.signal?.aborted) return fail('stopped');
  let walkError: string | null;
  try {
    walkError = await walkPayload(dest, limits);
  } catch (err) {
    walkError = `the unpacked package cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'})`;
  }
  if (walkError !== null) return fail(walkError);
  return { ok: true };
}
