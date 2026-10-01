/**
 * The per-launch terminal token (spec §11 "Security"): 32 random bytes (base64url), created when the server
 * starts, embedded into the UI's index.html as `<meta name="halugraph-terminal-token">` (http.ts) and
 * required on every terminal route — REST as the `x-halugraph-terminal-token` header, the WebSocket as
 * `?token=`. Defense in depth next to the Host / Origin checks: another web page cannot read the UI's
 * HTML (CORP same-origin, no CORS), so it cannot learn the token.
 * `tokenMatches` compares in constant time (SHA-256 of both, then timingSafeEqual — equal lengths always).
 */
import crypto from 'node:crypto';

export function createTerminalToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** Is `given` (a header / query value of unknown shape) exactly the token? Constant time. */
export function tokenMatches(expected: string, given: unknown): boolean {
  if (typeof given !== 'string' || given.length === 0 || given.length > 1024 || !expected) return false;
  const a = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const b = crypto.createHash('sha256').update(given, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}
