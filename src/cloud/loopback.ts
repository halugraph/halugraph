/**
 * Loopback hosts (spec §13.9, §13.11): the one allow list of "this machine" that cloud mode's development rules use —
 * the process backend's fake GitHub, and the `http://` template repositories of tests and `halugraph-cloud dev`
 * (§13.8 New project from a template). A leaf module (no imports from cloud mode), so `config.ts` and
 * `templateRepo.ts` can both use it without an import cycle; `config.ts` re-exports it.
 */
import net from 'node:net';

/** A DNS label: lower-case letters, digits and inner hyphens, 1…63 characters. */
export const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A loopback host: `localhost` and `*.localhost` (RFC 6761), 127.0.0.0/8, `::1` (brackets, letter case and a trailing
 * dot do not matter). Everything else — real names, other addresses — is not.
 */
export function isLoopbackHost(raw: string): boolean {
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host === '') return false;
  if (net.isIPv6(host)) return host === '::1' || host === '0:0:0:0:0:0:0:1';
  if (net.isIPv4(host)) return host.startsWith('127.');
  return host === 'localhost' || (host.endsWith('.localhost') && host.split('.').every((l) => LABEL_RE.test(l)));
}
