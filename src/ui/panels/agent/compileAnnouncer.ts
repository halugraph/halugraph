/**
 * Screen-reader announcements of compile updates (pure; spec §7.5). The compile cards are silent
 * (`aria-live="off"` inside the polite timeline); one hidden status region speaks "<graph> compile: <update>"
 * instead — at most once per 30 s: the first new update at once, then the newest one when the window ends
 * (updates in between are dropped). Only agent lines of live cards that arrived after the panel mounted are
 * spoken: never the lines present at mount, untagged lines, server lines or outcomes (toasts announce those).
 * An update held for the end of the window is dropped once it is no longer a candidate — its card ended — so a
 * stale "building the app now" never follows the outcome's toast.
 */
import type { TimelineItem } from './timeline';

/** At most one announcement per this window. */
export const ANNOUNCE_INTERVAL_MS = 30_000;

/** An update that may be spoken. */
export interface AnnounceCandidate {
  id: string;
  graph: string;
  text: string;
}

/** The clock and timers the announcer runs on (injected: tests drive a fake one). */
export interface AnnouncerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface CompileAnnouncer {
  /** Entries already there (at mount): never spoken. */
  prime(candidates: readonly AnnounceCandidate[]): void;
  /** The current candidates; the newest one not seen before is spoken (now or when the window ends). */
  update(candidates: readonly AnnounceCandidate[]): void;
  /** Drops a pending announcement. */
  dispose(): void;
}

/** "<graph> compile: <update>". */
export function announcementText(graph: string, text: string): string {
  return `${graph} compile: ${text}`;
}

/** The agent lines of live compile cards, oldest first per card. */
export function announceCandidates(items: readonly TimelineItem[]): AnnounceCandidate[] {
  const out: AnnounceCandidate[] = [];
  for (const item of items) {
    if (item.kind !== 'compile' || !item.live || !item.record) continue;
    for (const e of item.entries) if (e.source === 'agent') out.push({ id: e.id, graph: item.record.graph, text: e.text });
  }
  return out;
}

/** A throttled announcer: `speak` is called at most once per `intervalMs`. */
export function createCompileAnnouncer(speak: (text: string) => void, clock: AnnouncerClock, intervalMs = ANNOUNCE_INTERVAL_MS): CompileAnnouncer {
  const seen = new Set<string>();
  let lastSpokenAt: number | null = null;
  /** The update held for the end of the window (its id: dropped once it is no longer a candidate). */
  let pending: { id: string; text: string } | null = null;
  let timer: unknown = null;

  const say = (text: string) => {
    lastSpokenAt = clock.now();
    speak(text);
  };
  const flush = () => {
    timer = null;
    if (pending === null) return;
    const { text } = pending;
    pending = null;
    say(text);
  };
  const drop = () => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    pending = null;
  };

  return {
    prime(candidates) {
      for (const c of candidates) seen.add(c.id);
    },
    update(candidates) {
      // the held update's card ended (or the line left the log): it is no news any more
      if (pending !== null && !candidates.some((c) => c.id === pending!.id)) drop();
      let newest: AnnounceCandidate | null = null;
      for (const c of candidates) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        newest = c;
      }
      if (!newest) return;
      const text = announcementText(newest.graph, newest.text);
      const now = clock.now();
      if (lastSpokenAt === null || now - lastSpokenAt >= intervalMs) {
        drop();
        say(text);
        return;
      }
      pending = { id: newest.id, text };
      if (timer === null) timer = clock.setTimeout(flush, lastSpokenAt + intervalMs - now);
    },
    dispose: drop,
  };
}
