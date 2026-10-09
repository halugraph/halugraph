/**
 * *(featured, spec §13.16 What unpins a work)* The featured sweep: every 60 s, in the background (as the site sweep),
 * it removes the pins whose state removes a pin — by the state the featured view sees — and records the sightings of
 * the graced states in the pins themselves.
 *
 * | state the sweep sees | the sweep |
 * |---|---|
 * | `blocked`, `opted-out` | removes the pin (reason: the state), no grace |
 * | `not-published`, `project-gone`, `access`, `not-allowed`, `login` | writes the sighting (`hiddenSince`, `hiddenAs`); removes the pin once the same state has been seen for `graceMs` (reason: the state) |
 * | anything, after a `not-published` sighting, with the live site's `publishedAt` later than `hiddenSince` | removes the pin at once, reason `unpublished` (a republish never brings a removed pin back) |
 * | `shown`, `changed`, `over-limit` | clears a sighting; never removes |
 * | `unknown` (a pin, or the whole view) | nothing about the pin changes |
 *
 * * **Persisted sightings** (`SiteStore.markHidden`): a gateway restart does not restart the grace, and time while the
 *   view (or the pin) is `unknown` counts only if the same state is seen again after it — another state starts anew.
 *   A `damaged` or `unknown` view changes nothing.
 * * **Compare and delete**: every removal and sighting carries the `pinnedAt` the sweep saw (`SiteStore.unpin(…,
 *   {pinnedAt})`), so a pin unpinned and pinned again meanwhile is left alone.
 * * **Lines**: `featured-unpin` with `actor: null`, target `<login>/<slug>`, written after the removal through
 *   `audit.write(…).catch(log)` (as `startSiteSweeps`): a failed line goes to the journal and the unpin stays. A store
 *   that refuses one removal is logged and the others go on.
 * * Each run also calls `markHidden` (possibly with nothing to record): the store's chance to write removals a takedown
 *   could not write (`FeaturedRemoved.pending`). The view is invalidated after the run's writes.
 * * `startFeaturedSweeps`: once now (after the gateway listens), then every `intervalMs` (default 60 s), never two runs
 *   at once; its timers never keep the process alive; `stop()` ends it.
 */
import type { FeaturedState, FeaturedUnpinReason } from '../../shared/cloudApi';
import { FEATURED_UNPIN_GRACE_MS } from '../../shared/featured';
import type { AuditLog, Clock, FeaturedGracedState, FeaturedHiddenUpdate, FeaturedPin, FeaturedViewSource, SiteRecord, SiteStore } from '../contracts';
import { FEATURED_GRACED_STATES } from './featuredFile';

/** The featured sweep's default interval. */
export const FEATURED_SWEEP_INTERVAL_MS = 60_000;

export interface FeaturedSweepOptions {
  view: FeaturedViewSource;
  sites: Pick<SiteStore, 'unpin' | 'markHidden'>;
  audit: Pick<AuditLog, 'write'>;
  clock: Clock;
  log: (line: string) => void;
  /** Default `FEATURED_UNPIN_GRACE_MS` (10 minutes). */
  graceMs?: number;
}

export interface FeaturedSweepResult {
  /** The pins removed in this run. */
  unpinned: { userId: number; projectId: string; reason: FeaturedUnpinReason }[];
  /** Sightings written (a graced state seen first, or another one). */
  marked: number;
  /** Sightings cleared (shown again, or a state that is not graced). */
  cleared: number;
}

const GRACED: ReadonlySet<string> = new Set<string>(FEATURED_GRACED_STATES);

/** One run of the featured sweep (see the module header). Never rejects. */
export async function sweepFeatured(o: FeaturedSweepOptions): Promise<FeaturedSweepResult> {
  const result: FeaturedSweepResult = { unpinned: [], marked: 0, cleared: 0 };
  const grace = o.graceMs ?? FEATURED_UNPIN_GRACE_MS;
  o.view.invalidate();
  const view = await o.view.current();
  if (view.state !== 'ok') return result;
  const now = o.clock.now();
  const iso = new Date(now).toISOString();
  const seen: { pin: FeaturedPin; state: 'shown' | FeaturedState; site?: SiteRecord; target: string }[] = [
    ...view.items.map((i) => ({ pin: i.pin, state: 'shown' as const, site: i.site, target: `${i.login}/${i.slug}` })),
    ...view.hidden.map((h) => ({ pin: h.pin, state: h.state, ...(h.site ? { site: h.site } : {}), target: `${h.login ?? h.pin.userId}/${h.slug ?? h.pin.projectId}` })),
  ];
  const removals: { pin: FeaturedPin; reason: FeaturedUnpinReason; target: string }[] = [];
  const updates: FeaturedHiddenUpdate[] = [];
  for (const e of seen) {
    const p = e.pin;
    if (e.state === 'unknown') continue;
    if (e.state === 'blocked' || e.state === 'opted-out') {
      removals.push({ pin: p, reason: e.state, target: e.target });
      continue;
    }
    const since = p.hiddenSince !== undefined ? Date.parse(p.hiddenSince) : NaN;
    // the site came back after the sweep saw it gone: a republish never brings a removed pin back
    if (p.hiddenAs === 'not-published' && e.state !== 'not-published' && e.site && Date.parse(e.site.publishedAt) > since) {
      removals.push({ pin: p, reason: 'unpublished', target: e.target });
      continue;
    }
    if (GRACED.has(e.state)) {
      const state = e.state as FeaturedGracedState;
      if (p.hiddenAs === state && Number.isFinite(since)) {
        if (now - since >= grace) removals.push({ pin: p, reason: state, target: e.target });
      } else {
        updates.push({ userId: p.userId, projectId: p.projectId, pinnedAt: p.pinnedAt, hidden: { since: iso, as: state } });
        result.marked++;
      }
      continue;
    }
    // shown, changed, over-limit: no sighting
    if (p.hiddenSince !== undefined || p.hiddenAs !== undefined) {
      updates.push({ userId: p.userId, projectId: p.projectId, pinnedAt: p.pinnedAt, hidden: null });
      result.cleared++;
    }
  }
  let wrote = false;
  for (const r of removals) {
    let removed;
    try {
      removed = (await o.sites.unpin?.(r.pin.userId, r.pin.projectId, r.reason, { pinnedAt: r.pin.pinnedAt })) ?? [];
    } catch (e) {
      o.log(`gateway: featured: the sweep could not unpin ${r.target} (${r.reason}): ${(e as Error).message}`);
      continue;
    }
    if (removed.length === 0) continue; // unpinned (and maybe pinned again) meanwhile
    wrote = true;
    result.unpinned.push({ userId: r.pin.userId, projectId: r.pin.projectId, reason: r.reason });
    await o.audit
      .write({ event: 'featured-unpin', actor: null, target: r.target, result: 'ok', reason: r.reason })
      .catch((e: Error) => o.log(`gateway: the audit log could not be written (featured-unpin ${r.target} ${r.reason}); the pin was removed: ${e.message}`));
  }
  try {
    // also the store's chance to write the removals a takedown could not write (pending)
    await o.sites.markHidden?.(updates);
    if (updates.length > 0) wrote = true;
  } catch (e) {
    o.log(`gateway: featured: the sweep could not record ${updates.length} sighting(s): ${(e as Error).message}`);
    result.marked = 0;
    result.cleared = 0;
  }
  if (wrote) o.view.invalidate();
  return result;
}

/** The featured sweep in the background: once now, then every `intervalMs`; never two runs at once. → stop. */
export function startFeaturedSweeps(o: FeaturedSweepOptions & { intervalMs?: number }): { stop(): void; runs(): number } {
  let running = false;
  let stopped = false;
  let runs = 0;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await sweepFeatured(o);
    } catch (e) {
      o.log(`gateway: featured: the sweep failed: ${(e as Error).message}`);
    } finally {
      running = false;
      runs++;
    }
  };
  const first = setTimeout(() => void run(), 0);
  first.unref();
  const every = setInterval(() => void run(), o.intervalMs ?? FEATURED_SWEEP_INTERVAL_MS);
  every.unref();
  return {
    stop() {
      stopped = true;
      clearTimeout(first);
      clearInterval(every);
    },
    runs: () => runs,
  };
}
