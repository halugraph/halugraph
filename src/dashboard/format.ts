/** Display helpers of the dashboard and the admin page. Pure (the current time is passed in). */
import type { CloudPublishInfo, CloudSite, CloudWorkspace } from '../shared/cloudApi';
import type { CloudUsage } from '../shared/types';
import { isValidSlug } from '../shared/cloudNames';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** Bytes with binary units ("GB" means GiB, as in cloud.yaml; spec §13.5). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < UNITS.length - 1) {
    v /= 1024;
    u++;
  }
  if (u === 0) return `${Math.round(v)} B`;
  const text = v < 100 ? (Math.round(v * 10) / 10).toFixed(1).replace(/\.0$/, '') : String(Math.round(v));
  return `${text} ${UNITS[u]}`;
}

const pct = (ratio: number) => `${Math.round(Math.max(0, ratio) * 100)} %`;

/** "12.5 GB of 50 GB used (25 %)"; names the files ratio when inodes are what fills up. */
export function usageSummary(u: CloudUsage): string {
  const bytes = `${formatBytes(u.usedBytes)} of ${formatBytes(u.quotaBytes)} used`;
  const byteRatio = u.quotaBytes > 0 ? u.usedBytes / u.quotaBytes : 0;
  const inodeRatio = u.inodesTotal && u.inodesUsed !== undefined ? u.inodesUsed / u.inodesTotal : 0;
  const files = inodeRatio > byteRatio ? ` · ${pct(inodeRatio)} of the files allowed` : '';
  return `${bytes}${files} (${pct(u.ratio)})`;
}

/** "5 min ago", "in 10 min", "—" for an unparsable time. */
export function formatRelative(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const diff = now - t;
  const abs = Math.abs(diff);
  if (abs < 45_000) return 'just now';
  let text: string;
  if (abs < 3_600_000) text = `${Math.round(abs / 60_000)} min`;
  else if (abs < 86_400_000) text = `${Math.round(abs / 3_600_000)} h`;
  else {
    const days = Math.round(abs / 86_400_000);
    text = `${days} ${days === 1 ? 'day' : 'days'}`;
  }
  return diff >= 0 ? `${text} ago` : `in ${text}`;
}

/** A full local date and time for tooltips. */
export function formatDateTime(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const STATUS_WORDS: Record<CloudWorkspace['status'], string> = {
  running: 'Running',
  starting: 'Starting…',
  stopping: 'Stopping…',
  stopped: 'Stopped',
  failed: 'Failed',
};

export function workspaceStatusLabel(w: CloudWorkspace): string {
  const word = STATUS_WORDS[w.status] ?? w.status;
  return (w.status === 'stopped' || w.status === 'failed') && w.reason ? `${word} (${w.reason})` : word;
}

/** A project slug from a GitHub repository name (import; the user may change it). */
export function slugFromRepo(repo: string): string {
  let s = repo
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  s = s.slice(0, 40).replace(/-+$/g, '');
  if (s === '') return 'project';
  if (!isValidSlug(s)) return `${s}-project`.slice(0, 40);
  return s;
}

/** `base`, else `base-2`, `base-3` … (cut to stay within 40 characters). */
export function uniqueSlug(base: string, taken: readonly string[]): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 40 - suffix.length).replace(/-+$/g, '')}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** A count with at most one decimal: exact below 10 000, then "12.3 k", "3.5 M", "1.3 G" (free inodes). */
export function formatCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 10_000) return String(Math.round(n));
  const [v, unit] = n < 1e6 ? [n / 1e3, 'k'] : n < 1e9 ? [n / 1e6, 'M'] : [n / 1e9, 'G'];
  const text = v < 100 ? (Math.round(v * 10) / 10).toFixed(1).replace(/\.0$/, '') : String(Math.round(v));
  return `${text} ${unit}`;
}

/**
 * *(spec §13.13)* A published site's URL as the gateway sent it, when it is an absolute http(s) URL — the only kind
 * the dashboard puts in an `href` or opens; anything else (a `javascript:` URL, a relative path) is null.
 */
export function safeSiteUrl(url: string | undefined): string | null {
  if (typeof url !== 'string' || !/^https?:\/\/[^/]/i.test(url)) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** "alice.halugraph.cc/neon-synth/" from "https://alice.halugraph.cc/neon-synth/" (the Projects card's link text). */
export function siteAddressText(url: string): string {
  return url.replace(/^https?:\/\//i, '');
}

/** The address `slug` has, or would have, under the user's host (`https://<login>.<domain>/<slug>/`); null without a host. */
export function siteAddressOf(publish: Pick<CloudPublishInfo, 'siteUrl'>, slug: string): string | null {
  const host = safeSiteUrl(publish.siteUrl);
  return host ? `${host.replace(/\/+$/, '')}/${slug}/` : null;
}

/** "Build <id> · published 5 min ago · 84 files, 12.4 MB" (+ " · 3 hidden files left out"). */
export function siteFactsText(site: Pick<CloudSite, 'compile' | 'publishedAt' | 'files' | 'bytes' | 'skipped'>, now: number): string {
  const files = `${site.files} ${site.files === 1 ? 'file' : 'files'}`;
  const skipped = site.skipped ? ` · ${site.skipped} hidden ${site.skipped === 1 ? 'file' : 'files'} left out` : '';
  return `Build ${site.compile} · published ${formatRelative(site.publishedAt, now)} · ${files}, ${formatBytes(site.bytes)}${skipped}`;
}
