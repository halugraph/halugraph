/**
 * *(featured, spec §13.16 Pins)* The format of `data_dir/sites/featured.json` and the pure operations on its pin list.
 * The site store (`sites.ts`) owns the file: it reads it like `index.json` / `blocks.json`, writes it first and
 * atomically under `sites/.lock`, and checks every new text with `checkedFeaturedText` before writing it.
 *
 * `{schema: 1, pins: [{userId, projectId, version, compile, pinnedAt, pinnedBy, approvedAt?, approvedBy?, hiddenSince?,
 * hiddenAs?}, …]}` in page order. A problem names the file and the rule, never the content
 * (`cloud-featured-damaged`). Unknown keys are ignored and not written back.
 *
 * * **The rules** (`featuredTextProblem`, the first that fails, pins named by their 1-based position): JSON; an object;
 *   `schema` 1; `pins` a list of at most `FEATURED_FILE_MAX_PINS`; each pin an object with `userId` a positive safe
 *   integer, `projectId` 12 and `version` 24 lower-case hex (as `index.json`), `compile` a compile id
 *   (`isCompileIdText`), `pinnedAt` / `approvedAt` / `hiddenSince` ISO times (`YYYY-MM-DDTHH:MM:SS[.f](Z|±HH:MM)`, a
 *   real date), `pinnedBy` / `approvedBy` texts of 1…64 characters without control characters (the CLI prints them),
 *   `hiddenAs` one of `FEATURED_GRACED_STATES`, `approvedAt` / `approvedBy` and `hiddenSince` / `hiddenAs` both or
 *   neither; no `(userId, projectId)` twice.
 * * **Writes** (`checkedFeaturedText`): 2-space JSON with a final newline, the known keys in a fixed order — then the
 *   same check, so a bug fails its one write instead of leaving a file every later read calls damaged.
 * * **The list operations** (`findPin`, `insertPin`, `movePin`, `approvePin`, `removePins`, `setHidden`) never change
 *   their input; a bad position is `null` (the store's `bad-position`), a bad index for `approvePin` a `RangeError` (a
 *   bug: the caller found the pin). `removePins` and `setHidden` compare and act on `pinnedAt` when given, so a pin
 *   unpinned and pinned again between a look and a write is left alone.
 *
 * Pure (no Node APIs): the gateway's store, the host CLI, the fake store and the doctor share it.
 */
import type { FeaturedUnpinReason } from '../../shared/cloudApi';
import { isCompileIdText } from '../../shared/compileIds';
import type { FeaturedGracedState, FeaturedHiddenUpdate, FeaturedPin, SiteUnpublishReason } from '../contracts';

export const FEATURED_FILE = 'featured.json';
export const FEATURED_SCHEMA = 1;
/** A parse bound above `FEATURED_MAX_LIMIT`. */
export const FEATURED_FILE_MAX_PINS = 1000;
/** The states the sweep may record in `hiddenAs`. */
export const FEATURED_GRACED_STATES: readonly FeaturedGracedState[] = ['not-published', 'project-gone', 'access', 'not-allowed', 'login'];
/** `pinnedBy` / `approvedBy`: characters at most. */
export const FEATURED_BY_MAX = 64;

/**
 * The reason a takedown (`SiteStore.unpublish` / `unpublishAll`) unpins with (spec §13.16 What unpins a work); `block`
 * unpins with `blocked`.
 */
export const FEATURED_TAKEDOWN_REASON: Readonly<Record<SiteUnpublishReason, FeaturedUnpinReason>> = {
  user: 'unpublished',
  trash: 'trashed',
  admin: 'quarantined',
  cli: 'quarantined',
  retired: 'retired',
};

const HEX12 = /^[0-9a-f]{12}$/;
const HEX24 = /^[0-9a-f]{24}$/;
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const KEYS = ['userId', 'projectId', 'version', 'compile', 'pinnedAt', 'pinnedBy', 'approvedAt', 'approvedBy', 'hiddenSince', 'hiddenAs'] as const;

class Damaged extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  const m = ISO_TIME.exec(v);
  return m !== null && Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[3]) >= 1 && Number(m[3]) <= 31 && Number(m[4]) <= 23 && Number(m[5]) <= 59 && Number(m[6]) <= 59 && Number.isFinite(Date.parse(v));
};
const isBy = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= FEATURED_BY_MAX && !CONTROL.test(v);
const keyOf = (p: Pick<FeaturedPin, 'userId' | 'projectId'>) => `${p.userId}/${p.projectId}`;

function need(ok: boolean, what: string): void {
  if (!ok) throw new Damaged(`featured.json${what}`);
}

/** One checked pin, with only the known keys (in their order). */
function checkPin(raw: unknown, n: number): FeaturedPin {
  need(isObj(raw), `: pin ${n} is not an object`);
  const r = raw as Record<string, unknown>;
  const at = `: pin ${n}: `;
  need(typeof r.userId === 'number' && Number.isSafeInteger(r.userId) && r.userId >= 1, `${at}userId is not a positive whole number`);
  need(typeof r.projectId === 'string' && HEX12.test(r.projectId), `${at}projectId is not 12 lower-case hex digits`);
  need(typeof r.version === 'string' && HEX24.test(r.version), `${at}version is not 24 lower-case hex digits`);
  need(isCompileIdText(r.compile), `${at}compile is not a compile id`);
  need(isTime(r.pinnedAt), `${at}pinnedAt is not an ISO time`);
  need(isBy(r.pinnedBy), `${at}pinnedBy is not a text of 1 to ${FEATURED_BY_MAX} characters without control characters`);
  need((r.approvedAt === undefined) === (r.approvedBy === undefined), `${at}approvedAt and approvedBy go together`);
  if (r.approvedAt !== undefined) {
    need(isTime(r.approvedAt), `${at}approvedAt is not an ISO time`);
    need(isBy(r.approvedBy), `${at}approvedBy is not a text of 1 to ${FEATURED_BY_MAX} characters without control characters`);
  }
  need((r.hiddenSince === undefined) === (r.hiddenAs === undefined), `${at}hiddenSince and hiddenAs go together`);
  if (r.hiddenSince !== undefined) {
    need(isTime(r.hiddenSince), `${at}hiddenSince is not an ISO time`);
    need((FEATURED_GRACED_STATES as readonly unknown[]).includes(r.hiddenAs), `${at}hiddenAs is not one of ${FEATURED_GRACED_STATES.join(', ')}`);
  }
  return pick(r as unknown as FeaturedPin);
}

/** The known keys of a pin, in the file's order (absent optional keys left out). */
function pick(p: FeaturedPin): FeaturedPin {
  const out: Record<string, unknown> = {};
  for (const k of KEYS) if (p[k] !== undefined) out[k] = p[k];
  return out as unknown as FeaturedPin;
}

/** Check a parsed `featured.json` (throws `Damaged` naming the first problem). */
function check(raw: unknown): FeaturedPin[] {
  need(isObj(raw), ' is not a JSON object');
  const r = raw as Record<string, unknown>;
  need(r.schema === FEATURED_SCHEMA, typeof r.schema === 'number' && Number.isSafeInteger(r.schema) ? ` has schema ${r.schema}, not ${FEATURED_SCHEMA}` : ' has no schema number');
  need(Array.isArray(r.pins), ' has no list of pins');
  const list = r.pins as unknown[];
  need(list.length <= FEATURED_FILE_MAX_PINS, ` holds more than ${FEATURED_FILE_MAX_PINS} pins`);
  const seen = new Map<string, number>();
  return list.map((x, i) => {
    const p = checkPin(x, i + 1);
    const first = seen.get(keyOf(p));
    need(first === undefined, `: pins ${first} and ${i + 1} name the same work`);
    seen.set(keyOf(p), i + 1);
    return p;
  });
}

function parse(text: string): FeaturedPin[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Damaged('featured.json is not valid JSON');
  }
  return check(raw);
}

/** Why a `featured.json` text is not valid (the file and the rule, never the content), or null. */
export function featuredTextProblem(text: string): string | null {
  try {
    parse(text);
    return null;
  } catch (e) {
    return e instanceof Damaged ? e.message : 'featured.json cannot be checked';
  }
}

/** The pins of a valid text; throws `Error(featuredTextProblem(text))` otherwise. */
export function parseFeatured(text: string): FeaturedPin[] {
  try {
    return parse(text);
  } catch (e) {
    throw new Error(e instanceof Damaged ? e.message : 'featured.json cannot be checked');
  }
}

/** The text to write for `pins` (2-space JSON, a final newline); throws when it would not pass `featuredTextProblem`. */
export function checkedFeaturedText(pins: readonly FeaturedPin[]): string {
  const text = `${JSON.stringify({ schema: FEATURED_SCHEMA, pins: pins.map((p) => (isObj(p) ? pick(p) : p)) }, null, 2)}\n`;
  const problem = featuredTextProblem(text);
  if (problem !== null) throw new Error(`featured.json was not written: the store could not read it again (${problem})`);
  return text;
}

/** The index of the pin of `(userId, projectId)`, or -1. */
export function findPin(pins: readonly FeaturedPin[], userId: number, projectId: string): number {
  return pins.findIndex((p) => p.userId === userId && p.projectId === projectId);
}

const inRange = (at: number, max: number) => Number.isInteger(at) && at >= 1 && at <= max;

/** A new pin at `at` (1…n+1; default n+1) → the new list and its position; null for a bad position or a duplicate. */
export function insertPin(pins: readonly FeaturedPin[], pin: FeaturedPin, at?: number): { pins: FeaturedPin[]; position: number } | null {
  const position = at ?? pins.length + 1;
  if (!inRange(position, pins.length + 1) || findPin(pins, pin.userId, pin.projectId) >= 0) return null;
  const next = [...pins];
  next.splice(position - 1, 0, { ...pin });
  return { pins: next, position };
}

/** Move the pin at index `index` to position `at` (1…n) → the new list; null for a bad index or position. */
export function movePin(pins: readonly FeaturedPin[], index: number, at: number): { pins: FeaturedPin[]; from: number; position: number } | null {
  if (!Number.isInteger(index) || index < 0 || index >= pins.length || !inRange(at, pins.length)) return null;
  const next = [...pins];
  const [moved] = next.splice(index, 1);
  next.splice(at - 1, 0, moved);
  return { pins: next, from: index + 1, position: at };
}

/** The pin at `index` takes a new approved build (`hiddenSince` / `hiddenAs` cleared). */
export function approvePin(pins: readonly FeaturedPin[], index: number, build: { version: string; compile: string }, by: string, at: string): FeaturedPin[] {
  if (!Number.isInteger(index) || index < 0 || index >= pins.length) throw new RangeError(`approvePin: no pin at index ${index}`);
  const { hiddenSince: _since, hiddenAs: _as, ...rest } = pins[index];
  const next = [...pins];
  next[index] = { ...rest, version: build.version, compile: build.compile, approvedAt: at, approvedBy: by };
  return next;
}

/**
 * Remove the pin of `projectId`, or every pin of the user (`null`); with `pinnedAt`, only a pin pinned at that time
 * (compare and delete). → the new list and what was removed, with former 1-based positions.
 */
export function removePins(pins: readonly FeaturedPin[], userId: number, projectId: string | null, pinnedAt?: string): { pins: FeaturedPin[]; removed: { pin: FeaturedPin; position: number }[] } {
  const kept: FeaturedPin[] = [];
  const removed: { pin: FeaturedPin; position: number }[] = [];
  pins.forEach((p, i) => {
    const hit = p.userId === userId && (projectId === null || p.projectId === projectId) && (pinnedAt === undefined || p.pinnedAt === pinnedAt);
    if (hit) removed.push({ pin: p, position: i + 1 });
    else kept.push(p);
  });
  return { pins: kept, removed };
}

/** Apply the sweep's sightings; an update whose `pinnedAt` does not match is ignored. → the new list and whether it changed. */
export function setHidden(pins: readonly FeaturedPin[], updates: readonly FeaturedHiddenUpdate[]): { pins: FeaturedPin[]; changed: boolean } {
  const next = [...pins];
  let changed = false;
  for (const u of updates) {
    const i = findPin(next, u.userId, u.projectId);
    if (i < 0 || next[i].pinnedAt !== u.pinnedAt) continue;
    const cur = next[i];
    if (u.hidden === null) {
      if (cur.hiddenSince === undefined && cur.hiddenAs === undefined) continue;
      const { hiddenSince: _since, hiddenAs: _as, ...rest } = cur;
      next[i] = rest;
    } else {
      if (cur.hiddenSince === u.hidden.since && cur.hiddenAs === u.hidden.as) continue;
      next[i] = { ...cur, hiddenSince: u.hidden.since, hiddenAs: u.hidden.as };
    }
    changed = true;
  }
  return { pins: next, changed };
}
