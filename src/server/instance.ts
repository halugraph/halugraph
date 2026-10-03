/**
 * Running-instance bookkeeping (spec §5.2): one server per project, many per machine.
 *
 *  - `<root>/util/instance.json` — `InstanceInfo` of the server running for that project.
 *  - Socket (POSIX): `<root>/util/halugraph.sock`, or `<tmpdir>/halugraph-<sha1(root)[0:12]>.sock` when
 *    that absolute path would be longer than 100 bytes (unix socket paths are limited to ~104–108 bytes).
 *    Windows *(M4)*: the named pipe `\\.\pipe\halugraph-<sha1(root)[0:12]>` (platform.ts `pipePath`, root
 *    case-folded). A pipe disappears with the process listening on it, so it is never deleted.
 *  - Registry: `$HALUGRAPH_HOME/instances/<sha1(root)[0:16]>.json` (default `~/.halugraph`), same content,
 *    for `halugraph list`.
 *  - *(installers)* `InstanceInfo.app`: the folder the server's code runs from, canonical (spec §5.2);
 *    `liveInstancesUnder(dir)` splits the live instances by it (`halugraph stop --all --app-under`, the updater's
 *    clean-up): an instance without `app` (an older server) is never inside.
 *
 * Roots are used as given (resolved to absolute); pass a canonical root (paths.canonicalRoot) so the
 * same folder always hashes the same.
 *
 * Liveness probes only ever go to this machine (`isLocalUrl`): instance.json may come from a cloned
 * repository, and its `url` must never make halugraph contact another host (a remote url counts as
 * stale). Accepted: `localhost`, loopback / unspecified addresses, addresses of local interfaces, and
 * this machine's own host name when it resolves to local addresses only.
 */
import dns from 'node:dns';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite, rmrf, sha1 } from './fsutil';
import { INSTANCE_FILE, SOCKET_FILE, canonicalRoot, isInside } from './paths';
import { pipePath, rootKey } from './platform';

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
  /** Port of the preview listener (same host, its own origin); null in files of older servers. */
  previewPort: number | null;
  /** Unix socket path (Windows: named pipe path), or null when TCP only. */
  socket: string | null;
  /** halugraph version of the server. */
  version: string;
  /** ISO timestamp. */
  startedAt: string;
  /**
   * *(installers, spec §5.2, §14.7)* The folder the server's code runs from (the one holding `bin/halugraph.js`,
   * `dist/` and `templates/`; an installed copy's `<B>/versions/<R>`), canonical: `appDir()` of
   * `src/server/desktop/install.ts`. Absent in files of older servers. The updater never removes a version folder a
   * live instance runs from, and `stop --all --app-under <dir>` selects by it (both sides canonical).
   */
  app?: string;
}

function absRoot(root: string): string {
  return path.resolve(root);
}

/** Unix socket path for a project (spec §5.2 100-byte rule). */
export function unixSocketPath(root: string): string {
  const abs = absRoot(root);
  const preferred = path.join(abs, ...SOCKET_FILE.split('/'));
  if (Buffer.byteLength(preferred, 'utf8') <= SOCKET_PATH_LIMIT) return preferred;
  return path.join(os.tmpdir(), `halugraph-${sha1(abs).slice(0, 12)}.sock`);
}

/** The agent socket of a project: the unix socket path, or on Windows the named pipe (spec §10). */
export function chooseSocketPath(root: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? pipePath(root) : unixSocketPath(root);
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
    previewPort: typeof v.previewPort === 'number' ? v.previewPort : null,
    socket: typeof v.socket === 'string' ? v.socket : null,
    version: typeof v.version === 'string' ? v.version : '',
    startedAt: typeof v.startedAt === 'string' ? v.startedAt : '',
    // *(installers)* absent in files of older servers (and dropped when it is not a string)
    ...(typeof v.app === 'string' && v.app ? { app: v.app } : {}),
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
 * Remove the project's instance.json and its socket file. Only the two unix socket paths halugraph itself
 * uses for this root are ever deleted — never an arbitrary path read from instance.json, never a pipe
 * (a Windows named pipe is gone with its process; a socket file left by a WSL / POSIX run of the same
 * folder is still removed).
 */
export async function removeInstance(root: string): Promise<void> {
  const abs = absRoot(root);
  const sockets = new Set([path.join(abs, ...SOCKET_FILE.split('/')), unixSocketPath(abs)]);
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

/**
 * True when two root spellings name the same folder: equal after resolving (case-folded on Windows, whose
 * file names ignore case — `canonicalRoot` gives the on-disk case, but an older server's instance.json, a
 * folder renamed in another case since, or a subst / mapped drive may still spell it differently), else
 * equal real paths.
 */
export function sameRoot(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (rootKey(a, platform) === rootKey(b, platform)) return true;
  try {
    return rootKey(fs.realpathSync.native(a), platform) === rootKey(fs.realpathSync.native(b), platform);
  } catch {
    return false;
  }
}

/** IPv4-mapped IPv6 (`::ffff:127.0.0.1`, or `::ffff:7f00:1` as URLs spell it) → the IPv4 address. */
function mappedIPv4(ip: string): string | null {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (!hex) return null;
  const [hi, lo] = [parseInt(hex[1], 16), parseInt(hex[2], 16)];
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/**
 * True when `address` (an IP literal, IPv6 optionally bracketed / with a zone) is this machine:
 * loopback (127.0.0.0/8, ::1), unspecified (0.0.0.0, ::) or an address of a local network interface.
 * Names (even `localhost`) are not addresses → false.
 */
export function isLocalAddress(address: string): boolean {
  let ip = address.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  const family = net.isIP(ip);
  if (family === 0) return false;
  if (family === 4 && (ip.startsWith('127.') || ip === '0.0.0.0')) return true;
  if (family === 6) {
    if (ip === '::1' || ip === '::') return true;
    const v4 = mappedIPv4(ip);
    if (v4) return isLocalAddress(v4);
  }
  const norm = (a: string) => {
    const lower = a.toLowerCase();
    const z = lower.indexOf('%');
    return z >= 0 ? lower.slice(0, z) : lower;
  };
  return Object.values(os.networkInterfaces()).some((list) => (list ?? []).some((a) => norm(a.address) === ip || (net.isIPv6(ip) && net.isIPv6(a.address) && sameIPv6(norm(a.address), ip))));
}

/** Compare two IPv6 literals regardless of spelling (URL parsing already compresses them). */
function sameIPv6(a: string, b: string): boolean {
  try {
    return new URL(`http://[${a}]/`).hostname === new URL(`http://[${b}]/`).hostname;
  } catch {
    return false;
  }
}

/** dns.lookup(all) bounded by `ms`; [] on failure or timeout. */
function lookupAll(hostname: string, ms: number): Promise<string[]> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve([]), ms);
    timer.unref();
    dns.lookup(hostname, { all: true }, (err, addresses) => {
      clearTimeout(timer);
      resolve(err ? [] : addresses.map((a) => a.address));
    });
  });
}

/**
 * True when `url` points at this machine: `localhost`, a local IP literal (see isLocalAddress), or this
 * machine's own host name (`os.hostname()`, also with `.local`) resolving to local addresses only.
 * Other names are never resolved — a DNS query for an attacker's name would already leak.
 */
export async function isLocalUrl(url: URL, opts: { timeoutMs?: number } = {}): Promise<boolean> {
  const host = url.hostname.toLowerCase();
  if (host === 'localhost') return true;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (net.isIP(bare)) return isLocalAddress(bare);
  const own = os.hostname().toLowerCase();
  if (!own || (host !== own && host !== `${own}.local`)) return false;
  const addresses = await lookupAll(host, opts.timeoutMs ?? ALIVE_TIMEOUT_MS);
  return addresses.length > 0 && addresses.every(isLocalAddress);
}

export interface AliveOptions {
  /** Budget for the HTTP probe (default 1 s). */
  timeoutMs?: number;
  /** fetch implementation (tests observe the probes). */
  fetch?: typeof fetch;
}

/**
 * True when the instance's process exists AND its url is on this machine (isLocalUrl — never a remote
 * host) AND `GET <url>api/project` answers (within `timeoutMs`, default 1 s) with a project whose root
 * is the same folder.
 */
export async function isAlive(info: InstanceInfo, opts: AliveOptions = {}): Promise<boolean> {
  if (!info || !pidAlive(info.pid)) return false;
  let url: URL;
  try {
    const base = info.url.endsWith('/') ? info.url : `${info.url}/`;
    url = new URL('api/project', base);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (!(await isLocalUrl(url, opts))) return false;
  try {
    const res = await (opts.fetch ?? fetch)(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? ALIVE_TIMEOUT_MS), headers: { accept: 'application/json' } });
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
export async function detectRunningInstance(root: string, opts: AliveOptions = {}): Promise<{ running: InstanceInfo | null; stale: boolean }> {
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

/** `$HALUGRAPH_HOME/instances` (default `~/.halugraph/instances`), read from the env on every call. */
export function registryDir(): string {
  const home = process.env.HALUGRAPH_HOME || path.join(os.homedir(), '.halugraph');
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
export async function listInstances(opts: AliveOptions = {}): Promise<InstanceInfo[]> {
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

/**
 * *(installers, spec §5.1, §14.7)* The live instances (`listInstances`) split by `app`: `inside` runs from inside
 * `dir`, `outside` does not — an instance without `app` (an older server) included there. Both sides are compared
 * canonically (`canonicalRoot`: a `dir` or an `app` behind a symbolic link matches) by the platform's rules.
 */
export async function liveInstancesUnder(
  dir: string,
  opts: AliveOptions & { platform?: NodeJS.Platform } = {},
): Promise<{ inside: InstanceInfo[]; outside: InstanceInfo[] }> {
  const platform = opts.platform ?? process.platform;
  const base = canonicalRoot(dir, platform);
  const inside: InstanceInfo[] = [];
  const outside: InstanceInfo[] = [];
  for (const i of await listInstances(opts)) {
    (i.app !== undefined && isInside(canonicalRoot(i.app, platform), base, platform) ? inside : outside).push(i);
  }
  return { inside, outside };
}
