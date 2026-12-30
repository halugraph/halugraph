/**
 * *(M7, spec §13.5, §13.6 item 3)* What the gateway says about the signed-in user (`GET /_/api/me`): disk usage
 * of the workspace and whether it runs an older halugraph than the gateway. Asked at load and every
 * {@link ME_POLL_MS} while the page runs in the cloud; never after the session ended. `CloudBanner` shows the
 * usage from 80 % on and the "Restart workspace" offer; a critical or full disk also gets a toast at every load.
 *
 * *(halugraph AI, spec §13.17 The launcher)* `me.ai` (today's use, the budget, a problem, the last refusal that
 * stopped OpenCode) is kept when well formed (`cloudAiInfoOf`) and dropped otherwise — the rest of the answer stays.
 * While a terminal runs OpenCode with halugraph AI (`TerminalInfo.ai`), `me` is asked every {@link AI_ME_POLL_MS} too
 * (`startAiMePolling`, part of `startMePolling`), so the editor sees a refusal within a minute; the Agent launcher
 * asks at most once a minute when it shows halugraph AI (`refreshMeIfStale`).
 */
import { create } from 'zustand';
import type { CloudMeResponse, CloudPublishInfo, CloudSite } from '../../shared/cloudApi';
import { usageLevel } from '../../shared/cloudNames';
import { cloudAiInfoOf } from '../../shared/halugraphAi';
import type { CloudUsage, ServerState } from '../../shared/types';
import { useStore } from '../state/store';
import { notify } from '../state/ui';
import { cloudApi, type CloudClient } from './client';
import { onSessionEnded, sessionEnded } from './session';

/** How often the usage is asked again (the gateway measures every 60 s). */
export const ME_POLL_MS = 5 * 60_000;
/** *(halugraph AI)* How often `me` is asked while OpenCode runs with halugraph AI. */
export const AI_ME_POLL_MS = 60_000;

export interface CloudMeState {
  me: CloudMeResponse | null;
  /** The last failure, cleared by the next success. */
  error: string | null;
  /** *(halugraph AI)* e2e only (`window.__halugraph.cloudMe.setState`): the halugraph AI poll's interval instead of {@link AI_ME_POLL_MS}. */
  aiPollMs?: number;
}

export const useCloudMe = create<CloudMeState>()(() => ({ me: null, error: null }));

/** Whether the critical-disk toast was shown on this page load. */
let warnedThisLoad = false;

const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const optional = (v: unknown, check: (x: unknown) => boolean): boolean => v === undefined || check(v);
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const NOT_SERVED = new Set(['project-gone', 'login', 'not-allowed', 'blocked']);
const PROBLEM_CODES = new Set(['login', 'not-allowed', 'blocked']);

/** A mark of `CloudSite.featured`: absent or exactly `true`. */
const mark = (x: unknown): boolean => x === undefined || x === true;

/** *(featured, spec §13.16)* A well-formed `CloudSite.featured`: the Featured page's address and the optional marks. */
function isCloudSiteFeatured(v: unknown): boolean {
  return obj(v) && typeof v.url === 'string' && mark(v.hero) && mark(v.waiting) && mark(v.textCard);
}

/**
 * *(Publishing, spec §13.13)* A well-formed `CloudSite` (the shape the Publish dialog and the status bar act on);
 * *(featured)* its `featured`, when present, too.
 */
export function isCloudSite(v: unknown): v is CloudSite {
  return (
    obj(v) &&
    typeof v.projectId === 'string' &&
    typeof v.slug === 'string' &&
    optional(v.url, (x) => typeof x === 'string') &&
    typeof v.compile === 'string' &&
    typeof v.publishedAt === 'string' &&
    num(v.bytes) &&
    num(v.files) &&
    optional(v.skipped, num) &&
    typeof v.isDefault === 'boolean' &&
    optional(v.shadowed, texts) &&
    optional(v.notServed, (x) => typeof x === 'string' && NOT_SERVED.has(x)) &&
    optional(v.featured, isCloudSiteFeatured)
  );
}

/** *(Publishing, spec §13.13)* A well-formed `CloudPublishInfo` (`me.publish`). */
export function isCloudPublishInfo(v: unknown): v is CloudPublishInfo {
  return (
    obj(v) &&
    typeof v.domain === 'string' &&
    optional(v.siteUrl, (x) => typeof x === 'string') &&
    optional(v.problem, (x) => obj(x) && typeof x.code === 'string' && PROBLEM_CODES.has(x.code) && typeof x.text === 'string') &&
    num(v.maxSites) &&
    num(v.maxSiteBytes) &&
    num(v.maxSiteFiles) &&
    num(v.usedBytes) &&
    optional(v.defaultProjectId, (x) => typeof x === 'string') &&
    optional(v.defaultTopNames, texts) &&
    Array.isArray(v.sites) &&
    v.sites.every(isCloudSite)
  );
}

/**
 * The parts of a `me` answer the UI relies on. *(Publishing)* `publish` and each project's `site`, when present, must
 * be well-formed: the Publish button, dialog and status item act on them (a malformed answer keeps the last good one).
 */
export function isCloudMe(v: unknown): v is CloudMeResponse {
  return (
    obj(v) &&
    obj(v.user) &&
    obj(v.workspace) &&
    typeof v.workspace.status === 'string' &&
    (v.usage === null || obj(v.usage)) &&
    optional(v.projects, (ps) => Array.isArray(ps) && ps.every((p) => obj(p) && optional(p.site, isCloudSite))) &&
    optional(v.publish, isCloudPublishInfo)
  );
}

/** Bytes as GB (GiB, like the configuration): "42", "4.3", "49.5". */
export function formatGb(bytes: number): string {
  const gb = Number.isFinite(bytes) && bytes > 0 ? bytes / 2 ** 30 : 0;
  if (gb === 0) return '0';
  const rounded = Math.round(gb * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export interface UsageNotice {
  level: 'warn' | 'critical' | 'full';
  text: string;
}

/** The banner text for a usage measurement, or null below 80 % (the ratio decides; spec §13.5). */
export function usageNotice(usage: CloudUsage | null | undefined): UsageNotice | null {
  if (!obj(usage) || typeof usage.ratio !== 'number' || !Number.isFinite(usage.ratio)) return null;
  const level = usageLevel(usage.ratio);
  if (level === 'ok') return null;
  const pct = Math.floor(usage.ratio * 100);
  const amounts = `${formatGb(Number(usage.usedBytes))} of ${formatGb(Number(usage.quotaBytes))} GB`;
  const howTo = 'Delete old compiles (Compiles panel) or projects (dashboard), or empty the trash.';
  if (level === 'warn') return { level, text: `Your workspace is ${pct} % full (${amounts}).` };
  if (level === 'critical') return { level, text: `Your workspace is almost full: ${pct} % (${amounts}). ${howTo}` };
  return { level, text: `Your workspace is full (${amounts}): uploads, compiles and pulls are refused. ${howTo}` };
}

/** *(halugraph AI)* The answer without a malformed `ai` (the rest of `me` is kept; the launcher then offers no halugraph AI), or without a malformed list of models alone. */
export function withWellFormedAi(me: CloudMeResponse): CloudMeResponse {
  if (me.ai === undefined) return me;
  const ai = cloudAiInfoOf(me.ai);
  if (ai === me.ai) return me;
  const { ai: _malformed, ...rest } = me;
  return ai ? { ...rest, ai } : rest;
}

/** `Date.now()` of the last ask (`refreshMeIfStale`), null before the first. */
let lastAskAt: number | null = null;

/** Ask the gateway again (failures keep the last answer). No-op once the session ended. */
export async function refreshMe(client: CloudClient = cloudApi): Promise<void> {
  if (sessionEnded()) return;
  lastAskAt = Date.now();
  try {
    const answer: unknown = await client.me();
    if (!isCloudMe(answer)) throw new Error('unexpected answer from the gateway');
    const me = withWellFormedAi(answer);
    useCloudMe.setState({ me, error: null });
    const notice = usageNotice(me.usage);
    if (!warnedThisLoad && notice && notice.level !== 'warn') {
      warnedThisLoad = true;
      notify(notice.text, notice.level === 'full' ? 'error' : 'warning', { title: notice.level === 'full' ? 'Workspace full' : 'Workspace almost full' });
    }
  } catch (e) {
    useCloudMe.setState({ error: e instanceof Error ? e.message : String(e) });
  }
}

/** *(halugraph AI)* Ask again unless an ask started less than `minAgeMs` ago (the launcher card: at most once a minute). */
export async function refreshMeIfStale(client: CloudClient = cloudApi, minAgeMs = AI_ME_POLL_MS): Promise<void> {
  if (lastAskAt !== null && Date.now() - lastAskAt < minAgeMs) return;
  await refreshMe(client);
}

/** *(halugraph AI)* Does a terminal run OpenCode with halugraph AI now? */
function halugraphAiRunning(server: ServerState | null): boolean {
  return (server?.terminals ?? []).some((t) => t.running && t.kind === 'agent' && t.ai === 'halugraph');
}

/** The halugraph AI poll's interval: {@link AI_ME_POLL_MS}, or the e2e hook's (at least 100 ms). */
function aiPollInterval(): number {
  const ms = useCloudMe.getState().aiPollMs;
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 100 ? ms : AI_ME_POLL_MS;
}

/**
 * *(halugraph AI)* Ask every {@link AI_ME_POLL_MS} while a terminal runs OpenCode with halugraph AI (the
 * first ask a minute after it started); nothing otherwise. Follows the server's state; ends with the session. Returns stop.
 */
export function startAiMePolling(client: CloudClient = cloudApi): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let offEnd: () => void = () => {};
  const halt = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const tick = async () => {
    timer = null;
    if (stopped || !halugraphAiRunning(useStore.getState().server)) return;
    await refreshMe(client);
    follow();
  };
  const follow = () => {
    if (stopped) return;
    if (!halugraphAiRunning(useStore.getState().server)) halt();
    else if (timer === null) timer = setTimeout(() => void tick(), aiPollInterval());
  };
  const offStore = useStore.subscribe((s, prev) => {
    if (s.server !== prev.server) follow();
  });
  const stop = () => {
    stopped = true;
    halt();
    offStore();
    offEnd();
  };
  offEnd = onSessionEnded(() => stop());
  if (sessionEnded()) stop();
  else follow();
  return stop;
}

/** Ask now and every {@link ME_POLL_MS} (*(halugraph AI)* and {@link startAiMePolling}) until stopped or the session ends. Returns stop. */
export function startMePolling(client: CloudClient = cloudApi): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let offEnd: () => void = () => {};
  const stopAi = startAiMePolling(client);
  const stop = () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    offEnd();
    stopAi();
  };
  offEnd = onSessionEnded(() => stop());
  const tick = async () => {
    timer = null;
    if (stopped) return;
    await refreshMe(client);
    if (!stopped) timer = setTimeout(() => void tick(), ME_POLL_MS);
  };
  if (!stopped) timer = setTimeout(() => void tick(), 0);
  return stop;
}

/** Test helper. */
export function resetCloudMeForTests(): void {
  warnedThisLoad = false;
  lastAskAt = null;
  useCloudMe.setState({ me: null, error: null, aiPollMs: undefined });
}
