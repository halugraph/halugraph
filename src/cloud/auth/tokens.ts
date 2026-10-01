/**
 * The GitHub user access tokens of live sessions (spec §13.3): in memory only, keyed by the session's public id,
 * never written to disk and never logged. A token lives at most 8 hours (GitHub's user token lifetime); after a
 * gateway restart or expiry an action that needs one sends the user through a one-click re-authorization.
 * The routes module drops a session's token when the session ends (`SessionStore.onEnded`).
 */
import { inspect } from 'node:util';
import type { Clock, UserTokenVault } from '../contracts';

export const USER_TOKEN_MAX_MS = 8 * 60 * 60 * 1000;

export function createTokenVault(clock: Clock): UserTokenVault & { size(): number } {
  const tokens = new Map<string, { token: string; expiresAt: number }>();
  const sweep = (now: number) => {
    for (const [k, t] of tokens) if (now >= t.expiresAt) tokens.delete(k);
  };
  const vault = {
    set(publicId: string, token: string, expiresAt: number) {
      const now = clock.now();
      sweep(now);
      tokens.set(publicId, { token, expiresAt: Math.min(expiresAt, now + USER_TOKEN_MAX_MS) });
    },
    get(publicId: string) {
      const t = tokens.get(publicId);
      if (!t) return null;
      if (clock.now() >= t.expiresAt) {
        tokens.delete(publicId);
        return null;
      }
      return t.token;
    },
    delete(publicId: string) {
      tokens.delete(publicId);
    },
    size: () => tokens.size,
    toJSON: () => '[UserTokenVault]',
    [inspect.custom]: () => '[UserTokenVault]',
  };
  return vault;
}
