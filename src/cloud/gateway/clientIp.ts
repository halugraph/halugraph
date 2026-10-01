/**
 * The client's IP address for rate limits and the audit log — never for identity (spec §13.3). Apache sets
 * `X-Halugraph-Client-IP` from Cloudflare's `CF-Connecting-IP` (§13.9) and reaches the gateway over its unix socket;
 * the header is believed only from such a peer (a unix-socket listener, or a loopback TCP peer in development). Any
 * other peer, a missing, repeated or unparsable value → the bucket `unknown`.
 */
import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import { CLIENT_IP_HEADER } from '../../shared/cloudApi';

export const UNKNOWN_IP = 'unknown';

/** Lower case; IPv4-mapped IPv6 as IPv4; null when it is not an address. */
export function normalizeIp(raw: string): string | null {
  const v = raw.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped && net.isIPv4(mapped[1])) return mapped[1];
  return net.isIP(v) ? v : null;
}

function isLoopbackPeer(addr: string | undefined): boolean {
  if (!addr) return false;
  const ip = normalizeIp(addr);
  if (ip === null) return false;
  return ip === '::1' || (net.isIPv4(ip) && ip.startsWith('127.'));
}

/**
 * @param listenerIsUnix whether the gateway's listening socket is a unix socket — decided from the listener's address
 *   (a path), never from the request's socket lacking a port (a destroyed TCP socket has none either).
 */
export function clientIp(req: IncomingMessage, listenerIsUnix: boolean): string {
  if (!listenerIsUnix && !isLoopbackPeer(req.socket.remoteAddress)) return UNKNOWN_IP;
  const raw = req.headers[CLIENT_IP_HEADER];
  if (typeof raw !== 'string') return UNKNOWN_IP;
  return normalizeIp(raw) ?? UNKNOWN_IP;
}
