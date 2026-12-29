/**
 * What is under way before a connection exists (spec §13.19 The flow), in memory only: a gateway restart ends it all.
 *
 * * **Requests**: what an assistant asked for at `/_/oauth/authorize`, for 10 minutes. A request belongs to the browser that began it (the
 *   SHA-256 of its cookie) and to the first account that looks at it, and is used once. At most `MAX_REQUESTS`; past that, or past a
 *   network's cap, the busiest network loses its own oldest one first (`PendingTree`, as for sign-ins).
 * * **Codes**: 32 random bytes for 60 seconds, kept as a SHA-256 and gone at the first try, right or wrong. A used code is remembered
 *   for a while, so that a second use can end the connection the first one made.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AssistantScope } from '../../shared/cloudApi';
import type { Clock } from '../contracts';
import { levelsOfClient, PENDING_PER_NETWORK, PendingTree } from '../auth/loginRecords';
import { ipRateKey } from '../auth/rateLimit';

export const REQUEST_TTL_MS = 10 * 60_000;
export const CODE_TTL_MS = 60_000;
export const USED_CODE_TTL_MS = 10 * 60_000;
export const MAX_REQUESTS = 500;
export const MAX_CODES = 1000;
const RANDOM_RE = /^[A-Za-z0-9_-]{43}$/;

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
export const random = (): string => randomBytes(32).toString('base64url');
/** Two SHA-256 in hex, compared in constant time. */
const sameHash = (a: string, b: string): boolean => timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

export interface AssistantRequest {
  id: string;
  client: string;
  redirect: string;
  challenge: string;
  scopes: AssistantScope[];
  resource: string;
  state: string | null;
  expiresAt: number;
  browserHash: string;
  /** The first account that looked at it. */
  userId: number | null;
}

export interface AssistantCode {
  userId: number;
  client: string;
  redirect: string;
  challenge: string;
  scopes: AssistantScope[];
  resource: string;
  /** The session that approved, and its browser. */
  sessionId: string;
  browser: string | undefined;
  password: string | null;
  /** The user's access number at approval (service.ts). */
  access: number;
  expiresAt: number;
}

/** A code that was presented; `replayed`: a second time. */
export interface UsedCode {
  connection: string | null;
  replayed: boolean;
  until: number;
}

export type PendingStore = ReturnType<typeof createPendingStore>;

export function createPendingStore(o: { clock: Clock; maxRequests?: number }) {
  const maxRequests = o.maxRequests ?? MAX_REQUESTS;
  const requests = new Map<string, AssistantRequest>();
  const tree = new PendingTree();
  const codes = new Map<string, AssistantCode>();
  const used = new Map<string, UsedCode>();

  function drop(id: string): void {
    requests.delete(id);
    tree.remove(id);
  }

  function prune(): void {
    const now = o.clock.now();
    for (const [id, r] of requests) if (now >= r.expiresAt) drop(id);
    for (const [h, c] of codes) if (now >= c.expiresAt) codes.delete(h);
    for (const [h, u] of used) if (now >= u.until) used.delete(h);
  }

  function live(id: string): AssistantRequest | null {
    const r = requests.get(id);
    if (!r) return null;
    if (o.clock.now() < r.expiresAt) return r;
    drop(id);
    return null;
  }

  return {
    /** A new request; `browser`: the cookie the browser already has (several requests of one browser share it). */
    addRequest(r: Omit<AssistantRequest, 'id' | 'expiresAt' | 'browserHash' | 'userId'>, ip: string, browser: string | null): { id: string; browser: string } {
      prune();
      const id = random();
      const cookie = browser !== null && RANDOM_RE.test(browser) ? browser : random();
      requests.set(id, { ...r, id, expiresAt: o.clock.now() + REQUEST_TTL_MS, browserHash: sha256(cookie), userId: null });
      const groups = tree.add(id, levelsOfClient(ipRateKey(ip).slice(0, 128)));
      const evict = (g: Parameters<PendingTree['victim']>[0]): boolean => {
        const victim = tree.victim(g);
        if (victim !== null) drop(victim);
        return victim !== null;
      };
      for (const g of [...groups].reverse()) while (g.level !== null && g.n > PENDING_PER_NETWORK[g.level] && evict(g));
      while (tree.size > maxRequests && evict(tree.root));
      return { id, browser: cookie };
    },

    /** The request for this browser and account (which it belongs to from now on), or null for every other one. */
    request(id: string, browser: string | null, userId: number): AssistantRequest | null {
      const r = live(id);
      if (!r || browser === null || !RANDOM_RE.test(browser) || !sameHash(sha256(browser), r.browserHash)) return null;
      if (r.userId !== null && r.userId !== userId) return null;
      r.userId = userId;
      return r;
    },

    /** Use a request up; false: somebody else did, or it ended. */
    takeRequest(id: string): boolean {
      if (!live(id)) return false;
      drop(id);
      return true;
    },

    addCode(c: Omit<AssistantCode, 'expiresAt'>): string {
      prune();
      while (codes.size >= MAX_CODES) codes.delete(codes.keys().next().value as string);
      const code = random();
      codes.set(sha256(code), { ...c, expiresAt: o.clock.now() + CODE_TTL_MS });
      return code;
    },

    /** Present a code: gone from now on. `code` null: it ran out, or was used before (`used.replayed`). null: never seen. */
    takeCode(value: string): { code: AssistantCode | null; used: UsedCode } | null {
      if (!RANDOM_RE.test(value)) return null;
      const hash = sha256(value);
      const before = used.get(hash);
      if (before) {
        before.replayed = true;
        return { code: null, used: before };
      }
      const code = codes.get(hash);
      if (!code) return null;
      codes.delete(hash);
      const mark: UsedCode = { connection: null, replayed: false, until: o.clock.now() + USED_CODE_TTL_MS };
      while (used.size >= MAX_CODES) used.delete(used.keys().next().value as string);
      used.set(hash, mark);
      return { code: o.clock.now() < code.expiresAt ? code : null, used: mark };
    },

    /** Forget the user's requests and codes. */
    dropUser(userId: number): void {
      for (const [id, r] of requests) if (r.userId === userId) drop(id);
      for (const [h, c] of codes) if (c.userId === userId) codes.delete(h);
    },

    users: (): Set<number> => new Set([...[...codes.values()].map((c) => c.userId), ...[...requests.values()].flatMap((r) => (r.userId === null ? [] : [r.userId]))]),
    size: () => ({ requests: requests.size, codes: codes.size }),
  };
}
