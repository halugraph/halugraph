/**
 * *(featured, spec §13.16 Card data)* The per-version card cache: a published build's card (`siteCard.ts`
 * `extractSiteCard`) is made lazily, at most once per snapshot version, the first time the featured view or the admin
 * page needs it — never at publish. At most `concurrency` (4) extractions at once; `getAll` waits for at most its
 * budget in all (a card not ready by then arrives through `onLate`); definitive outcomes are kept per version (LRU of
 * `SITE_CARD_CACHE_VERSIONS`, or of the largest `getAll` so far when that asked for more — the admin page asks for
 * every live site's card, so a load never evicts what the next one needs) until `forget`; an I/O error is retried after
 * `SITE_CARD_RETRY_MS`.
 *
 * * **One extraction per version**: concurrent `get`s share it; a snapshot never changes, so a card — with or without
 *   a picture ("no picture by the rules" is a definitive outcome too) — is kept until the version is forgotten (the
 *   site sweep deleted it) or falls out of the LRU (least recently used first).
 * * **Not definitive**: a version without a manifest (gone, quarantined), a manifest or a file that cannot be read
 *   (`EMFILE`, damaged storage: logged) — `null`, and nothing is tried for that version until `SITE_CARD_RETRY_MS` have
 *   passed on the injected clock.
 * * **Reads** through the site store only (`manifest`, `open`: `O_NOFOLLOW`, the size checked against the manifest),
 *   each at most the bytes `extractSiteCard` asks for (256 KiB of `index.html`, 256 KiB of a picture).
 * * `forget` during an extraction: its result is dropped, the next `get` starts again.
 */
import type { Clock, SiteCard, SiteCardSource, SiteStore } from '../contracts';
import { extractSiteCard, type CardFiles } from './siteCard';

export const SITE_CARD_CACHE_VERSIONS = 4096;
export const SITE_CARD_RETRY_MS = 60_000;
export const SITE_CARD_CONCURRENCY = 4;

const VERSION_RE = /^[0-9a-f]{24}$/;

export interface SiteCardsOptions {
  sites: Pick<SiteStore, 'manifest' | 'open'>;
  clock: Clock;
  log: (line: string) => void;
  /** Default `SITE_CARD_CONCURRENCY`. */
  concurrency?: number;
  /** Definitive outcomes kept (default `SITE_CARD_CACHE_VERSIONS`; tests). */
  maxVersions?: number;
}

/** A version without a manifest: not an error, not definitive. */
class Gone extends Error {}

export function createSiteCards(o: SiteCardsOptions): SiteCardSource {
  const concurrency = Math.max(1, Math.floor(o.concurrency ?? SITE_CARD_CONCURRENCY));
  const maxVersions = Math.max(1, Math.floor(o.maxVersions ?? SITE_CARD_CACHE_VERSIONS));
  /**
   * The largest `getAll` so far (distinct versions): the LRU holds at least that many, so the admin page (every live
   * site's version) does not evict and re-extract cards on every load once there are more live sites than
   * `maxVersions`. Deleted versions are `forget`-ed, so this follows the live sites, not every version ever made.
   */
  let workingSet = 0;
  /** Definitive cards, least recently used first. */
  const done = new Map<string, SiteCard>();
  /** Versions that failed → when they may be tried again (oldest first, bounded like `done`). */
  const failedUntil = new Map<string, number>();
  /** Extractions in progress (a token per start, so a forgotten one is not kept). */
  const making = new Map<string, { token: object; promise: Promise<SiteCard | null> }>();
  const lateListeners = new Set<(version: string) => void>();
  /** Versions a `getAll` gave up waiting for: reported through `onLate` when their card comes. */
  const awaitedLate = new Set<string>();

  // ---------------------------------------------------------------- at most `concurrency` at once
  let running = 0;
  const queue: (() => void)[] = [];
  async function limited<T>(fn: () => Promise<T>): Promise<T> {
    if (running >= concurrency) await new Promise<void>((resolve) => queue.push(resolve));
    running++;
    try {
      return await fn();
    } finally {
      running--;
      queue.shift()?.();
    }
  }

  const bounded = <V>(m: Map<string, V>, key: string, value: V) => {
    m.delete(key);
    m.set(key, value);
    while (m.size > Math.max(maxVersions, workingSet)) m.delete(m.keys().next().value as string);
  };

  /** Read at most `max` bytes from the start of file `index`. */
  async function readHead(version: string, index: number, max: number): Promise<Uint8Array | null> {
    const fh = await o.sites.open(version, index);
    try {
      const buf = Buffer.alloc(max);
      let got = 0;
      while (got < max) {
        const { bytesRead } = await fh.read(buf, got, max - got, got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      return buf.subarray(0, got);
    } finally {
      await fh.close();
    }
  }

  async function make(version: string): Promise<SiteCard> {
    const m = await o.sites.manifest(version);
    if (!m) throw new Gone();
    const files: CardFiles = {
      lookup(p) {
        const i = m.lookup(p);
        return i < 0 ? null : { index: i, size: m.size(i), etag: m.etag(i) };
      },
      read: (index, max) => readHead(version, index, Math.min(max, m.size(index))),
    };
    return extractSiteCard(files);
  }

  function start(version: string): Promise<SiteCard | null> {
    const token = {};
    const promise = limited(() => make(version)).then(
      (card) => {
        if (making.get(version)?.token !== token) return card;
        making.delete(version);
        bounded(done, version, card);
        if (awaitedLate.delete(version)) for (const cb of lateListeners) cb(version);
        return card;
      },
      (e: unknown) => {
        if (making.get(version)?.token === token) {
          making.delete(version);
          awaitedLate.delete(version);
          bounded(failedUntil, version, o.clock.now() + SITE_CARD_RETRY_MS);
        }
        if (!(e instanceof Gone)) o.log(`gateway: featured: the card of ${version} could not be made (${(e as Error).message}); tried again in ${SITE_CARD_RETRY_MS / 1000} s`);
        return null;
      },
    );
    making.set(version, { token, promise });
    return promise;
  }

  function get(version: string): Promise<SiteCard | null> {
    if (typeof version !== 'string' || !VERSION_RE.test(version)) return Promise.resolve(null);
    const hit = done.get(version);
    if (hit) {
      bounded(done, version, hit);
      return Promise.resolve(hit);
    }
    const inFlight = making.get(version);
    if (inFlight) return inFlight.promise;
    const until = failedUntil.get(version);
    if (until !== undefined) {
      if (o.clock.now() < until) return Promise.resolve(null);
      failedUntil.delete(version);
    }
    return start(version);
  }

  return {
    get,
    async getAll(versions, budgetMs) {
      const answer = new Map<string, SiteCard>();
      const unique = [...new Set(versions)];
      workingSet = Math.max(workingSet, unique.length);
      let expired = false;
      const settled = new Set<string>();
      const all = Promise.all(
        unique.map((v) =>
          get(v).then((card) => {
            settled.add(v);
            if (card && !expired) answer.set(v, card);
          }),
        ),
      );
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([all, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, budgetMs))))]);
      clearTimeout(timer);
      expired = true;
      for (const v of unique) if (!settled.has(v) && making.has(v)) awaitedLate.add(v);
      return answer;
    },
    onLate(cb) {
      lateListeners.add(cb);
      return () => void lateListeners.delete(cb);
    },
    forget(version) {
      done.delete(version);
      failedUntil.delete(version);
      making.delete(version);
      awaitedLate.delete(version);
    },
  };
}
