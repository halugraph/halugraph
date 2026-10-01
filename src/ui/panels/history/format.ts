/** Pure formatting helpers for the History panel. */
import type { CommitInfo } from '../../../shared/types';

/** [subject, body] of a commit message (subject = first non-empty line). */
export function splitMessage(message: string): [string, string] {
  const lines = message.replace(/\r\n?/g, '\n').split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first === -1) return ['(no message)', ''];
  return [lines[first].trim(), lines.slice(first + 1).join('\n').trim()];
}

/** Local calendar day of an ISO date ("2026-09-28"; '' when invalid). */
export function dayKey(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** "Today", "Yesterday", "Tue, Sep 22" (with the year when it is not the current year). */
export function dayLabel(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return 'Unknown date';
  const key = dayKey(iso);
  const today = new Date(now);
  if (key === dayKey(today.toISOString())) return 'Today';
  const y = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (key === dayKey(y.toISOString())) return 'Yesterday';
  const d = new Date(t);
  return d.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
  });
}

/** Up to two initials of an author name ("Ada Lovelace" → "AL"; "" → "?"). */
export function initials(author: string): string {
  const words = author.trim().split(/\s+/).filter((w) => w !== '');
  if (!words.length) return '?';
  const first = (w: string) => Array.from(w)[0].toUpperCase();
  return words.length === 1 ? first(words[0]) : first(words[0]) + first(words[words.length - 1]);
}

/** A stable hue (0–359) for an author's avatar. */
export function authorHue(author: string): number {
  let h = 0;
  for (const ch of author) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return h % 360;
}

export type CommitKind = 'save' | 'init' | 'other';

/** What kind of commit a message describes (UI saves, project init, anything else). */
export function commitKind(message: string): CommitKind {
  if (/^save\b/i.test(message.trim())) return 'save';
  if (/^halugraph: initialize project/i.test(message.trim())) return 'init';
  return 'other';
}

export interface DayGroup {
  /** dayKey of the commits ('' = unknown date). */
  key: string;
  commits: CommitInfo[];
}

/** Consecutive commits of the same local day (the log is newest first, so each day is one group). */
export function groupByDay(commits: readonly CommitInfo[]): DayGroup[] {
  const out: DayGroup[] = [];
  for (const c of commits) {
    const key = dayKey(c.date);
    const last = out[out.length - 1];
    if (last && last.key === key) last.commits.push(c);
    else out.push({ key, commits: [c] });
  }
  return out;
}
