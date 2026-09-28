/**
 * Running-instance bookkeeping (spec §5.2): one server per project, many per machine.
 *
 *  - `<root>/util/instance.json` — `InstanceInfo` of the server running for that project.
 *  - Socket: `<root>/util/vibegraph.sock`, or `<tmpdir>/vibegraph-<sha1(root)[0:12]>.sock` when that
 *    absolute path would be longer than 100 bytes (unix socket paths are limited to ~104–108 bytes).
 *  - Registry: `$VIBEGRAPH_HOME/instances/<sha1(root)[0:16]>.json` (default `~/.vibegraph`), same content,
 *    for `vibegraph list`.
 *
 * Roots are used as given (resolved to absolute); pass a canonical root (paths.canonicalRoot) so the
 * same folder always hashes the same.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite, rmrf, sha1 } from './fsutil';
import { INSTANCE_FILE, SOCKET_FILE } from './paths';

/** Maximum socket path length in bytes before falling back to the tmp dir. */
export const SOCKET_PATH_LIMIT = 100;
/** Default time budget for the liveness HTTP probe. */
export const ALIVE_TIMEOUT_MS = 1000;

export interface InstanceInfo {
  pid: number;
  /** Absolute project root. */
  root: string;
  /** Base URL of the UI, e.g. http://127.0.0.1:4747/ */
  url: string;
  host: string;
  port: number;
  /** Unix socket path, or null when TCP only. */
  socket: string | null;
  /** vibegraph version of the server. */
  version: string;
  /** ISO timestamp. */
  startedAt: string;
}

function absRoot(root: string): string {
  return path.resolve(root);
}

/** Socket path for a project (spec §5.2 100-byte rule). */
export function chooseSocketPath(root: string): string {
  const abs = absRoot(root);
  const preferred = path.join(abs, ...SOCKET_FILE.split('/'));
  if (Buffer.byteLength(preferred, 'utf8') <= SOCKET_PATH_LIMIT) return preferred;
  return path.join(os.tmpdir(), `vibegraph-${sha1(abs).slice(0, 12)}.sock`);
}

/** `<root>/util/instance.json` */
export function instanceFile(root: string): string {
  return path.join(absRoot(root), ...INSTANCE_FILE.split('/'));
}

/** Parse + shape-check an InstanceInfo; null when it is not one. */
function asInstanceInfo(value: unknown): InstanceInfo | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.pid !== 'number' || typeof v.root !== 'string' || !v.root || typeof v.url !== 'string' || !v.url) return null;
  return {
    pid: v.pid,
    root: v.root,
    url: v.url,
    host: typeof v.host === 'string' ? v.host : '',
    port: typeof v.port === 'number' ? v.port : 0,
    socket: typeof v.socket === 'string' ? v.socket : null,
    version: typeof v.version === 'string' ? v.version : '',
    startedAt: typeof v.startedAt === 'string' ? v.startedAt : '',
  };
}

async function readInfoFile(file: string): Promise<InstanceInfo | null> {
  try {
    return asInstanceInfo(JSON.parse(await fsp.readFile(file, 'utf8')));
  } catch {
    return null;
  }
}

function serialize(info: InstanceInfo): string {
  return `${JSON.stringify(info, null, 2)}\n`;
}

/** The project's instance.json, or null when missing / malformed. */
export function readInstance(root: string): Promise<InstanceInfo | null> {
  return readInfoFile(instanceFile(root));
}

/** Write `<info.root>/util/instance.json` atomically. */
export async function writeInstance(info: InstanceInfo): Promise<void> {
  await atomicWrite(instanceFile(info.root), serialize(info));
}

/**
 * Remove the project's instance.json and its socket file. Only the two socket paths vibegraph itself
 * uses for this root are ever deleted — never an arbitrary path read from instance.json.
 */
export async function removeInstance(root: string): Promise<void> {
  const abs = absRoot(root);
  const sockets = new Set([path.join(abs, ...SOCKET_FILE.split('/')), chooseSocketPath(abs)]);
  await Promise.all([rmrf(instanceFile(abs)), ...[...sockets].map((s) => fsp.rm(s, { force: true }).catch(() => undefined))]);
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'; // exists, owned by someone else
  }
}

function sameRoot(a: string, b: string): boolean {
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * True when the instance's process exists AND `GET <url>api/project` answers (within `timeoutMs`,
 * default 1 s) with a project whose root is the same folder.
 */
export async function isAlive(info: InstanceInfo, opts: { timeoutMs?: number } = {}): Promise<boolean> {
  if (!info || !pidAlive(info.pid)) return false;
  let url: URL;
  try {
    const base = info.url.endsWith('/') ? info.url : `${info.url}/`;
    url = new URL('api/project', base);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? ALIVE_TIMEOUT_MS), headers: { accept: 'application/json' } });
    if (!res.ok) {
      await res.body?.cancel();
      return false;
    }
    const body = (await res.json()) as { root?: unknown };
    return typeof body?.root === 'string' && sameRoot(body.root, info.root);
  } catch {
    return false;
  }
}

/**
 * Startup check for a project: `running` is the live instance (then touch nothing — the caller exits 3);
 * otherwise a leftover instance.json / socket is removed and `stale` is true.
 */
export async function detectRunningInstance(root: string, opts: { timeoutMs?: number } = {}): Promise<{ running: InstanceInfo | null; stale: boolean }> {
  const file = instanceFile(root);
  if (!fs.existsSync(file)) return { running: null, stale: false };
  const info = await readInstance(root);
  if (info && (await isAlive(info, opts))) return { running: info, stale: false };
  await removeInstance(root);
  return { running: null, stale: true };
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/** `$VIBEGRAPH_HOME/instances` (default `~/.vibegraph/instances`), read from the env on every call. */
export function registryDir(): string {
  const home = process.env.VIBEGRAPH_HOME || path.join(os.homedir(), '.vibegraph');
  return path.join(path.resolve(home), 'instances');
}

/** Registry entry of a project: `<registryDir>/<sha1(root)[0:16]>.json`. */
export function registryFile(root: string): string {
  return path.join(registryDir(), `${sha1(absRoot(root)).slice(0, 16)}.json`);
}

/** Add / replace the registry entry for `info.root`. */
export async function register(info: InstanceInfo): Promise<void> {
  await atomicWrite(registryFile(info.root), serialize(info));
}

/** Remove the registry entry of `root` (only when it names `pid`, if given). Missing is fine. */
export async function unregister(root: string, pid?: number): Promise<void> {
  const file = registryFile(root);
  if (pid !== undefined) {
    const current = await readInfoFile(file);
    if (current && current.pid !== pid) return;
  }
  await rmrf(file);
}

/** Live registered instances sorted by root; dead and malformed entries are deleted. */
export async function listInstances(opts: { timeoutMs?: number } = {}): Promise<InstanceInfo[]> {
  const dir = registryDir();
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return [];
  }
  const checked = await Promise.all(
    names
      .filter((n) => n.endsWith('.json') && !n.startsWith('.'))
      .map(async (n) => {
        const file = path.join(dir, n);
        const info = await readInfoFile(file);
        if (info && (await isAlive(info, opts))) return info;
        await rmrf(file);
        return null;
      }),
  );
  return checked.filter((i): i is InstanceInfo => i !== null).sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
}
