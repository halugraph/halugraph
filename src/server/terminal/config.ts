/**
 * Whether this server offers terminals (spec §11 "Security"), decided once at startup:
 *
 *   --no-terminal / VIBEGRAPH_NO_TERMINAL=1      → off ("turned off …"), no backend is loaded at all
 *   a non-loopback --host (0.0.0.0, a LAN name…) → off unless --allow-remote-terminal (then on, `remote`
 *                                                  true: the CLI prints a warning)
 *   otherwise                                     → the PTY backend loader (backend.ts) decides
 *
 * A host NAME counts as loopback only when it says so (`localhost`, `*.localhost`) AND every address it
 * resolves to is loopback (the server listens on what the name resolves to: a `*.localhost` name that a DNS
 * server answers with a LAN address would expose the terminals). A lookup failure counts as remote (fails
 * closed). IP literals are decided without a lookup.
 */
import dns from 'node:dns';
import net from 'node:net';
import type { TerminalAvailability } from '../../shared/types';
import { isLoopbackHost } from '../security';
import { loadPtyBackend, type LoadedBackend, type PtyBackend } from './backend';

export const TERMINAL_OFF_REASON = 'terminals are turned off (--no-terminal / VIBEGRAPH_NO_TERMINAL)';

export interface TerminalConfig {
  /** false: --no-terminal (default true). */
  enabled?: boolean;
  /** --allow-remote-terminal. */
  allowRemote?: boolean;
  /** The backend loader (tests inject one). */
  load?: () => Promise<LoadedBackend>;
  /** Resolves a host name to all its addresses (tests inject one; default dns.promises.lookup, all). */
  lookup?: (host: string) => Promise<{ address: string; family: number }[]>;
}

const defaultLookup = (host: string) => dns.promises.lookup(host, { all: true, verbatim: true });

/** null when `host` is a loopback-only bind (see the module header), else why not. */
async function remoteReason(host: string, lookup: NonNullable<TerminalConfig['lookup']>): Promise<string | null> {
  const remote = (why: string) => `the server listens on ${host}${why}, which other machines can reach — start vibegraph with --allow-remote-terminal to allow terminals anyway`;
  if (!isLoopbackHost(host)) return remote('');
  const bare = host.trim().replace(/^\[(.*)\]$/, '$1');
  if (net.isIP(bare)) return null;
  let addrs: { address: string }[];
  try {
    addrs = await lookup(bare);
  } catch (err) {
    return remote(` (it does not resolve: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
  }
  if (!addrs.length) return remote(' (it resolves to no address)');
  const bad = addrs.filter((a) => !isLoopbackHost(a.address)).map((a) => a.address);
  return bad.length ? remote(` (= ${bad.join(', ')})`) : null;
}

export interface PreparedTerminals {
  backend: PtyBackend | null;
  availability: TerminalAvailability;
  /** Terminals are on although the server is reachable from other machines. */
  remote: boolean;
}

export async function prepareTerminals(host: string, config: TerminalConfig = {}): Promise<PreparedTerminals> {
  if (config.enabled === false) return { backend: null, availability: { available: false, reason: TERMINAL_OFF_REASON }, remote: false };
  const why = await remoteReason(host, config.lookup ?? defaultLookup);
  const loopback = why === null;
  if (!loopback && !config.allowRemote) return { backend: null, availability: { available: false, reason: why }, remote: false };
  const loaded = await (config.load ?? (() => loadPtyBackend()))();
  return { backend: loaded.backend, availability: loaded.availability, remote: !loopback && loaded.availability.available };
}
