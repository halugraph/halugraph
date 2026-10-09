import { FEATURED_BY_HOST } from '../../shared/featured';
import { deepFreeze, makeRng } from '../../shared/testHelpers';
import type { FeaturedGracedState, FeaturedPin, SiteUnpublishReason } from '../contracts';
import {
  approvePin,
  checkedFeaturedText,
  FEATURED_FILE,
  FEATURED_FILE_MAX_PINS,
  FEATURED_GRACED_STATES,
  FEATURED_SCHEMA,
  FEATURED_TAKEDOWN_REASON,
  featuredTextProblem,
  findPin,
  insertPin,
  movePin,
  parseFeatured,
  removePins,
  setHidden,
} from './featuredFile';

// Pure: runs on every OS (spec §10).

const hex = (n: number, len: number) => n.toString(16).padStart(len, '0').slice(-len);
const time = (s: number) => new Date(Date.UTC(2026, 9, 9, 12, 0, 0) + s * 1000).toISOString();
/** A valid pin number `n` (user n, project n, version n). */
const pin = (n: number, over: Partial<FeaturedPin> = {}): FeaturedPin => ({
  userId: n,
  projectId: hex(n, 12),
  version: hex(n, 24),
  compile: '20261009-120000',
  pinnedAt: time(n),
  pinnedBy: 'alice',
  ...over,
});
const full = (n: number): FeaturedPin => pin(n, { approvedAt: time(1000 + n), approvedBy: FEATURED_BY_HOST, hiddenSince: time(2000 + n), hiddenAs: 'project-gone' });
const fileText = (pins: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ schema: 1, pins, ...extra });
const keys = (pins: readonly FeaturedPin[]) => pins.map((p) => `${p.userId}/${p.projectId}`);

describe('the format (spec §13.16 Pins)', () => {
  it('names the file, the schema and the bounds; the graced states are the five the sweep waits on', () => {
    expect(FEATURED_FILE).toBe('featured.json');
    expect(FEATURED_SCHEMA).toBe(1);
    expect(FEATURED_FILE_MAX_PINS).toBe(1000);
    expect([...FEATURED_GRACED_STATES].sort()).toEqual(['access', 'login', 'not-allowed', 'not-published', 'project-gone']);
  });

  it('round trip: every field, the optional ones absent or present, in page order', () => {
    for (const pins of [[], [pin(1)], [full(1)], [pin(3), full(2), pin(1, { approvedAt: time(9), approvedBy: 'bob' }), pin(4, { hiddenSince: time(9), hiddenAs: 'not-published' })]]) {
      const text = checkedFeaturedText(pins);
      expect(featuredTextProblem(text)).toBeNull();
      expect(parseFeatured(text)).toEqual(pins);
    }
  });

  it('writes 2-space JSON with a final newline and the keys in a fixed order', () => {
    expect(checkedFeaturedText([])).toBe('{\n  "schema": 1,\n  "pins": []\n}\n');
    const shuffled = Object.fromEntries(Object.entries(full(1)).reverse()) as unknown as FeaturedPin;
    const text = checkedFeaturedText([shuffled]);
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.startsWith('{\n  "schema": 1,\n  "pins": [\n    {\n      "userId": 1,\n')).toBe(true);
    expect(Object.keys(JSON.parse(text).pins[0])).toEqual(['userId', 'projectId', 'version', 'compile', 'pinnedAt', 'pinnedBy', 'approvedAt', 'approvedBy', 'hiddenSince', 'hiddenAs']);
    expect(checkedFeaturedText([shuffled])).toBe(checkedFeaturedText([full(1)]));
  });

  it('ignores unknown keys (top level and per pin) and never writes them back', () => {
    const text = fileText([{ ...pin(1), note: 'x', approved: true }], { comment: 'hand edit', schemaVersion: 7 });
    expect(featuredTextProblem(text)).toBeNull();
    const pins = parseFeatured(text);
    expect(pins).toEqual([pin(1)]);
    expect(Object.keys(pins[0])).not.toContain('note');
    // also when a caller hands over an object with more fields
    const written = checkedFeaturedText([{ ...pin(2), note: 'x', site: { version: 'y' } } as unknown as FeaturedPin]);
    expect(written).not.toMatch(/note|site|comment/);
    expect(parseFeatured(written)).toEqual([pin(2)]);
  });

  it('a __proto__ key in a pin is an unknown key: no prototype is changed', () => {
    const text = `{"schema":1,"pins":[{"__proto__":{"polluted":1},"userId":1,"projectId":"${hex(1, 12)}","version":"${hex(1, 24)}","compile":"20261009-120000","pinnedAt":"${time(1)}","pinnedBy":"alice"}]}`;
    const pins = parseFeatured(text);
    expect(Object.getPrototypeOf(pins[0])).toBe(Object.prototype);
    expect((pins[0] as unknown as { polluted?: number }).polluted).toBeUndefined();
    expect(({} as { polluted?: number }).polluted).toBeUndefined();
  });

  it.each([
    ['not JSON', '{"schema":1,', 'featured.json is not valid JSON'],
    ['empty', '', 'featured.json is not valid JSON'],
    ['a byte order mark (as index.json)', `\uFEFF${fileText([])}`, 'featured.json is not valid JSON'],
    ['an array', '[]', 'featured.json is not a JSON object'],
    ['null', 'null', 'featured.json is not a JSON object'],
    ['a number', '1', 'featured.json is not a JSON object'],
    ['schema 2 (a newer gateway)', '{"schema":2,"pins":[]}', 'featured.json has schema 2, not 1'],
    ['schema 0', '{"schema":0,"pins":[]}', 'featured.json has schema 0, not 1'],
    ['no schema', '{"pins":[]}', 'featured.json has no schema number'],
    ['schema as text', '{"schema":"1","pins":[]}', 'featured.json has no schema number'],
    ['schema 1.5', '{"schema":1.5,"pins":[]}', 'featured.json has no schema number'],
    ['no pins', '{"schema":1}', 'featured.json has no list of pins'],
    ['pins an object', '{"schema":1,"pins":{}}', 'featured.json has no list of pins'],
    ['pins null', '{"schema":1,"pins":null}', 'featured.json has no list of pins'],
  ])('refuses %s', (_name, text, problem) => {
    expect(featuredTextProblem(text)).toBe(problem);
    expect(() => parseFeatured(text)).toThrow(new Error(problem));
  });

  it('holds at most 1000 pins (a parse bound above publishing.max_featured)', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => pin(i + 1));
    expect(featuredTextProblem(fileText(many(1000)))).toBeNull();
    expect(parseFeatured(checkedFeaturedText(many(1000)))).toHaveLength(1000);
    expect(featuredTextProblem(fileText(many(1001)))).toBe('featured.json holds more than 1000 pins');
    expect(() => checkedFeaturedText(many(1001))).toThrow(/^featured\.json was not written: .*more than 1000 pins/);
  });

  it('no (userId, projectId) twice; the same project id of another user, or the same version, is no duplicate', () => {
    expect(featuredTextProblem(fileText([pin(1), pin(2), pin(1, { pinnedAt: time(50), version: hex(9, 24) })]))).toBe('featured.json: pins 1 and 3 name the same work');
    expect(featuredTextProblem(fileText([pin(1), pin(2, { projectId: hex(1, 12) })]))).toBeNull();
    expect(featuredTextProblem(fileText([pin(1), pin(2, { version: hex(1, 24) })]))).toBeNull();
    expect(() => checkedFeaturedText([pin(1), pin(1)])).toThrow(/^featured\.json was not written: .*pins 1 and 2 name the same work/);
  });

  const BAD: [string, Partial<Record<keyof FeaturedPin, unknown>> | 'drop', string][] = [
    ['userId 0', { userId: 0 }, 'pin 1: userId is not a positive whole number'],
    ['userId -1', { userId: -1 }, 'pin 1: userId is not a positive whole number'],
    ['userId 1.5', { userId: 1.5 }, 'pin 1: userId is not a positive whole number'],
    ['userId as text', { userId: '1' }, 'pin 1: userId is not a positive whole number'],
    ['userId 2^53', { userId: 2 ** 53 }, 'pin 1: userId is not a positive whole number'],
    ['userId null', { userId: null }, 'pin 1: userId is not a positive whole number'],
    ['projectId upper case', { projectId: 'ABCDEF012345' }, 'pin 1: projectId is not 12 lower-case hex digits'],
    ['projectId 11 hex', { projectId: hex(1, 11) }, 'pin 1: projectId is not 12 lower-case hex digits'],
    ['projectId 13 hex', { projectId: hex(1, 13) }, 'pin 1: projectId is not 12 lower-case hex digits'],
    ['projectId not hex', { projectId: 'g'.repeat(12) }, 'pin 1: projectId is not 12 lower-case hex digits'],
    ['projectId a number', { projectId: 123456789012 }, 'pin 1: projectId is not 12 lower-case hex digits'],
    ['projectId with a newline', { projectId: `${hex(1, 12)}\n` }, 'pin 1: projectId is not 12 lower-case hex digits'],
    ['version 23 hex', { version: hex(1, 23) }, 'pin 1: version is not 24 lower-case hex digits'],
    ['version 25 hex', { version: hex(1, 25) }, 'pin 1: version is not 24 lower-case hex digits'],
    ['version upper case', { version: 'A'.repeat(24) }, 'pin 1: version is not 24 lower-case hex digits'],
    ['version path-like', { version: `../${hex(1, 21)}` }, 'pin 1: version is not 24 lower-case hex digits'],
    ['compile "latest"', { compile: 'latest' }, 'pin 1: compile is not a compile id'],
    ['compile with a -1 suffix', { compile: '20261009-120000-1' }, 'pin 1: compile is not a compile id'],
    ['compile with a 7-digit suffix', { compile: '20261009-120000-1000000' }, 'pin 1: compile is not a compile id'],
    ['compile empty', { compile: '' }, 'pin 1: compile is not a compile id'],
    ['compile a number', { compile: 20261009 }, 'pin 1: compile is not a compile id'],
    ['pinnedAt not a time', { pinnedAt: 'yesterday' }, 'pin 1: pinnedAt is not an ISO time'],
    ['pinnedAt a date only', { pinnedAt: '2026-10-09' }, 'pin 1: pinnedAt is not an ISO time'],
    ['pinnedAt month 13', { pinnedAt: '2026-13-09T12:00:00.000Z' }, 'pin 1: pinnedAt is not an ISO time'],
    ['pinnedAt in ms', { pinnedAt: 1_760_000_000_000 }, 'pin 1: pinnedAt is not an ISO time'],
    ['pinnedAt empty', { pinnedAt: '' }, 'pin 1: pinnedAt is not an ISO time'],
    ['pinnedBy empty', { pinnedBy: '' }, 'pin 1: pinnedBy is not a text of 1 to 64 characters without control characters'],
    ['pinnedBy 65 characters', { pinnedBy: 'a'.repeat(65) }, 'pin 1: pinnedBy is not a text of 1 to 64 characters without control characters'],
    ['pinnedBy with an escape', { pinnedBy: 'alice\u001b[2J' }, 'pin 1: pinnedBy is not a text of 1 to 64 characters without control characters'],
    ['pinnedBy with a C1 control', { pinnedBy: 'alice\u009b' }, 'pin 1: pinnedBy is not a text of 1 to 64 characters without control characters'],
    ['pinnedBy a number', { pinnedBy: 7 }, 'pin 1: pinnedBy is not a text of 1 to 64 characters without control characters'],
    ['approvedAt without approvedBy', { approvedAt: time(5) }, 'pin 1: approvedAt and approvedBy go together'],
    ['approvedBy without approvedAt', { approvedBy: 'bob' }, 'pin 1: approvedAt and approvedBy go together'],
    ['approvedAt not a time', { approvedAt: 'now', approvedBy: 'bob' }, 'pin 1: approvedAt is not an ISO time'],
    ['approvedBy 65 characters', { approvedAt: time(5), approvedBy: 'b'.repeat(65) }, 'pin 1: approvedBy is not a text of 1 to 64 characters without control characters'],
    ['approvedAt null', { approvedAt: null, approvedBy: 'bob' }, 'pin 1: approvedAt is not an ISO time'],
    ['hiddenSince without hiddenAs', { hiddenSince: time(5) }, 'pin 1: hiddenSince and hiddenAs go together'],
    ['hiddenAs without hiddenSince', { hiddenAs: 'access' }, 'pin 1: hiddenSince and hiddenAs go together'],
    ['hiddenSince not a time', { hiddenSince: 'soon', hiddenAs: 'access' }, 'pin 1: hiddenSince is not an ISO time'],
    ['hiddenAs blocked (no grace)', { hiddenSince: time(5), hiddenAs: 'blocked' }, 'pin 1: hiddenAs is not one of not-published, project-gone, access, not-allowed, login'],
    ['hiddenAs opted-out (no grace)', { hiddenSince: time(5), hiddenAs: 'opted-out' }, 'pin 1: hiddenAs is not one of not-published, project-gone, access, not-allowed, login'],
    ['hiddenAs changed', { hiddenSince: time(5), hiddenAs: 'changed' }, 'pin 1: hiddenAs is not one of not-published, project-gone, access, not-allowed, login'],
    ['hiddenAs unknown', { hiddenSince: time(5), hiddenAs: 'unknown' }, 'pin 1: hiddenAs is not one of not-published, project-gone, access, not-allowed, login'],
    ['hiddenAs a number', { hiddenSince: time(5), hiddenAs: 1 }, 'pin 1: hiddenAs is not one of not-published, project-gone, access, not-allowed, login'],
  ];
  it.each(BAD)('refuses a pin with %s', (_name, over, problem) => {
    const text = fileText([{ ...pin(1), ...(over as object) }]);
    expect(featuredTextProblem(text)).toBe(`featured.json: ${problem}`);
    expect(() => parseFeatured(text)).toThrow(new Error(`featured.json: ${problem}`));
  });

  it.each(['userId', 'projectId', 'version', 'compile', 'pinnedAt', 'pinnedBy'] as const)('refuses a pin without %s', (key) => {
    const p: Record<string, unknown> = { ...pin(1) };
    delete p[key];
    expect(featuredTextProblem(fileText([pin(2), p]))).toMatch(new RegExp(`^featured\\.json: pin 2: ${key} is`));
  });

  it.each([null, [], 'x', 1, true])('refuses a pin that is not an object: %j', (p) => {
    expect(featuredTextProblem(fileText([pin(1), p]))).toBe('featured.json: pin 2 is not an object');
  });

  it('accepts the edges: userId 1 and 2^53 − 1, a 64-character name, the host CLI, every graced state, other ISO forms', () => {
    const ok = [
      pin(1, { userId: 1 }),
      pin(2, { userId: Number.MAX_SAFE_INTEGER }),
      pin(3, { pinnedBy: 'a'.repeat(64), approvedAt: time(1), approvedBy: 'ü'.repeat(64) }),
      pin(4, { pinnedBy: FEATURED_BY_HOST }),
      pin(5, { compile: '20261009-120000-999999' }),
      pin(6, { pinnedAt: '2026-10-09T12:00:00Z' }),
      pin(7, { pinnedAt: '2026-10-09T14:00:00.5+02:00' }),
      ...FEATURED_GRACED_STATES.map((as: FeaturedGracedState, i) => pin(10 + i, { hiddenSince: time(i), hiddenAs: as })),
    ];
    expect(featuredTextProblem(fileText(ok))).toBeNull();
    expect(parseFeatured(checkedFeaturedText(ok))).toEqual(ok);
  });

  it('names the first problem by its 1-based position', () => {
    expect(featuredTextProblem(fileText([pin(1), pin(2), pin(3, { version: 'x' }), pin(4, { compile: 'x' })]))).toBe('featured.json: pin 3: version is not 24 lower-case hex digits');
  });

  it('a problem names the file and the rule, never the content (2000 seeded mutations)', () => {
    const MARK = 'Q7zMARK';
    const values: unknown[] = [MARK, `<script>${MARK}</script>`, `${MARK}\u001b[31m`, `${hex(7, 12)}${MARK}`, `2026-10-09T12:00:00.000Z${MARK}`, { [MARK]: MARK }, [MARK], -1, 0, 1.5, 2 ** 60, null, true, '', 'a'.repeat(65), 'blocked', ...FEATURED_GRACED_STATES];
    const fields = ['userId', 'projectId', 'version', 'compile', 'pinnedAt', 'pinnedBy', 'approvedAt', 'approvedBy', 'hiddenSince', 'hiddenAs', MARK];
    for (let seed = 1; seed <= 2000; seed++) {
      const rng = makeRng(seed);
      const pins: Record<string, unknown>[] = Array.from({ length: 1 + rng.int(4) }, (_, i) => ({ ...(rng.chance(0.5) ? full(i + 1) : pin(i + 1)) }));
      for (let k = rng.int(3); k >= 0; k--) {
        const target = rng.pick(pins);
        const field = rng.pick(fields);
        if (rng.chance(0.15)) delete target[field];
        else target[field] = rng.pick(values);
      }
      if (rng.chance(0.1)) pins.push({ ...pins[0] });
      const text = rng.chance(0.05) ? `${fileText(pins)}${MARK}` : fileText(pins, rng.chance(0.2) ? { [MARK]: MARK } : {});
      const problem = featuredTextProblem(text);
      if (problem !== null) {
        expect(problem, `seed ${seed}`).toMatch(/^featured\.json[ :]/);
        expect(problem, `seed ${seed}`).not.toContain(MARK);
        expect(problem, `seed ${seed}`).not.toMatch(/[<>\u001b]/);
        expect(() => parseFeatured(text), `seed ${seed}`).toThrow(new Error(problem));
      } else {
        for (const p of parseFeatured(text)) expect(Object.keys(p), `seed ${seed}`).not.toContain(MARK);
      }
      // checkedFeaturedText refuses exactly what parseFeatured refuses (unknown keys apart: they are dropped)
      if (!text.endsWith(MARK)) {
        let thrown: Error | null = null;
        try {
          checkedFeaturedText(pins as unknown as FeaturedPin[]);
        } catch (e) {
          thrown = e as Error;
        }
        const dropped = pins.map((p) => Object.fromEntries(Object.entries(p).filter(([key]) => key !== MARK)));
        const own = featuredTextProblem(fileText(dropped));
        expect(thrown === null, `seed ${seed}: ${own}`).toBe(own === null);
        if (thrown) {
          expect(thrown.message, `seed ${seed}`).toBe(`featured.json was not written: the store could not read it again (${own})`);
          expect(thrown.message, `seed ${seed}`).not.toContain(MARK);
        }
      }
    }
  });
});

describe('the list operations (pure; never change their input)', () => {
  const list = () => deepFreeze([pin(1), pin(2), pin(3)]);

  it('findPin: by user and project', () => {
    expect(findPin(list(), 2, hex(2, 12))).toBe(1);
    expect(findPin(list(), 3, hex(2, 12))).toBe(-1);
    expect(findPin(list(), 2, hex(3, 12))).toBe(-1);
    expect(findPin([], 1, hex(1, 12))).toBe(-1);
  });

  it('insertPin: at 1, in the middle, at n + 1 and by default last', () => {
    expect(insertPin(list(), pin(9), 1)).toEqual({ pins: [pin(9), pin(1), pin(2), pin(3)], position: 1 });
    expect(insertPin(list(), pin(9), 2)).toEqual({ pins: [pin(1), pin(9), pin(2), pin(3)], position: 2 });
    expect(insertPin(list(), pin(9), 4)).toEqual({ pins: [pin(1), pin(2), pin(3), pin(9)], position: 4 });
    expect(insertPin(list(), pin(9))).toEqual({ pins: [pin(1), pin(2), pin(3), pin(9)], position: 4 });
    expect(insertPin([], pin(9))).toEqual({ pins: [pin(9)], position: 1 });
    expect(insertPin([], pin(9), 1)).toEqual({ pins: [pin(9)], position: 1 });
  });

  it.each([0, 5, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('insertPin: position %s of 3 → null', (at) => {
    expect(insertPin(list(), pin(9), at)).toBeNull();
  });

  it('insertPin: a work already pinned → null; an empty list takes only 1', () => {
    expect(insertPin(list(), pin(2, { pinnedAt: time(99) }))).toBeNull();
    expect(insertPin(list(), pin(2), 1)).toBeNull();
    expect(insertPin([], pin(9), 2)).toBeNull();
    expect(insertPin([], pin(9), 0)).toBeNull();
  });

  it('movePin: to the front, to the end, one step, and to the same place', () => {
    expect(movePin(list(), 2, 1)).toEqual({ pins: [pin(3), pin(1), pin(2)], from: 3, position: 1 });
    expect(movePin(list(), 0, 3)).toEqual({ pins: [pin(2), pin(3), pin(1)], from: 1, position: 3 });
    expect(movePin(list(), 1, 1)).toEqual({ pins: [pin(2), pin(1), pin(3)], from: 2, position: 1 });
    expect(movePin(list(), 1, 2)).toEqual({ pins: [pin(1), pin(2), pin(3)], from: 2, position: 2 });
    expect(movePin([pin(1)], 0, 1)).toEqual({ pins: [pin(1)], from: 1, position: 1 });
  });

  it.each([
    [0, 0],
    [0, 4],
    [0, -1],
    [0, 1.5],
    [0, Number.NaN],
    [-1, 1],
    [3, 1],
    [1.5, 1],
  ])('movePin: index %s to position %s of 3 → null', (index, at) => {
    expect(movePin(list(), index, at)).toBeNull();
  });

  it('movePin: an empty list has no position', () => {
    expect(movePin([], 0, 1)).toBeNull();
  });

  it('approvePin: takes the build, records who and when, clears the sighting, keeps the place and pinnedAt', () => {
    const pins = deepFreeze([pin(1), pin(2, { hiddenSince: time(7), hiddenAs: 'not-published', approvedAt: time(3), approvedBy: 'carol' }), pin(3)]);
    const next = approvePin(pins, 1, { version: hex(77, 24), compile: '20261010-080000-2' }, 'bob', time(100));
    expect(next).toEqual([pin(1), { ...pin(2), version: hex(77, 24), compile: '20261010-080000-2', approvedAt: time(100), approvedBy: 'bob' }, pin(3)]);
    expect(next[1]).not.toHaveProperty('hiddenSince');
    expect(next[1]).not.toHaveProperty('hiddenAs');
    expect(featuredTextProblem(checkedFeaturedText(next))).toBeNull();
  });

  it.each([-1, 3, 1.5])('approvePin: index %s of 3 is a bug (RangeError)', (index) => {
    expect(() => approvePin(list(), index, { version: hex(7, 24), compile: '20261009-120000' }, 'bob', time(1))).toThrow(RangeError);
  });

  it('removePins: one work, with its former position', () => {
    expect(removePins(list(), 2, hex(2, 12))).toEqual({ pins: [pin(1), pin(3)], removed: [{ pin: pin(2), position: 2 }] });
    expect(removePins(list(), 3, hex(3, 12))).toEqual({ pins: [pin(1), pin(2)], removed: [{ pin: pin(3), position: 3 }] });
  });

  it('removePins: every work of a user (null), at their former positions; other users untouched', () => {
    const pins = deepFreeze([pin(1), pin(2, { userId: 5 }), pin(3), pin(4, { userId: 5 })]);
    expect(removePins(pins, 5, null)).toEqual({ pins: [pin(1), pin(3)], removed: [{ pin: pin(2, { userId: 5 }), position: 2 }, { pin: pin(4, { userId: 5 }), position: 4 }] });
    expect(removePins(pins, 6, null)).toEqual({ pins, removed: [] });
  });

  it('removePins: nothing pinned → nothing removed; another user with the same project id is not the work', () => {
    expect(removePins(list(), 9, hex(9, 12))).toEqual({ pins: list(), removed: [] });
    expect(removePins(list(), 1, hex(2, 12))).toEqual({ pins: list(), removed: [] });
    expect(removePins([], 1, hex(1, 12))).toEqual({ pins: [], removed: [] });
  });

  it('removePins: compare and delete — a stale pinnedAt removes nothing, the current one removes the pin', () => {
    expect(removePins(list(), 2, hex(2, 12), time(99))).toEqual({ pins: list(), removed: [] });
    expect(removePins(list(), 2, hex(2, 12), time(2))).toEqual({ pins: [pin(1), pin(3)], removed: [{ pin: pin(2), position: 2 }] });
    // every pin of a user, only those pinned at that time
    const pins = deepFreeze([pin(1, { userId: 5 }), pin(2, { userId: 5, pinnedAt: time(1) })]);
    expect(removePins(pins, 5, null, time(1))).toEqual({ pins: [], removed: [{ pin: pin(1, { userId: 5 }), position: 1 }, { pin: pin(2, { userId: 5, pinnedAt: time(1) }), position: 2 }] });
    expect(removePins(pins, 5, null, time(2))).toEqual({ pins, removed: [] });
  });

  it('setHidden: records and clears a sighting; changed only when something changed', () => {
    const seen = setHidden(list(), [{ userId: 2, projectId: hex(2, 12), pinnedAt: time(2), hidden: { since: time(50), as: 'access' } }]);
    expect(seen).toEqual({ pins: [pin(1), pin(2, { hiddenSince: time(50), hiddenAs: 'access' }), pin(3)], changed: true });
    // the same sighting again: no change
    expect(setHidden(deepFreeze(seen.pins), [{ userId: 2, projectId: hex(2, 12), pinnedAt: time(2), hidden: { since: time(50), as: 'access' } }])).toEqual({ pins: seen.pins, changed: false });
    // another state, a new time
    expect(setHidden(deepFreeze(seen.pins), [{ userId: 2, projectId: hex(2, 12), pinnedAt: time(2), hidden: { since: time(60), as: 'login' } }]).pins[1]).toEqual(pin(2, { hiddenSince: time(60), hiddenAs: 'login' }));
    // cleared
    const cleared = setHidden(deepFreeze(seen.pins), [{ userId: 2, projectId: hex(2, 12), pinnedAt: time(2), hidden: null }]);
    expect(cleared).toEqual({ pins: list(), changed: true });
    expect(cleared.pins[1]).not.toHaveProperty('hiddenSince');
    expect(setHidden(list(), [{ userId: 2, projectId: hex(2, 12), pinnedAt: time(2), hidden: null }])).toEqual({ pins: list(), changed: false });
  });

  it('setHidden: a stale pinnedAt, or a work not pinned, changes nothing; several updates at once', () => {
    expect(setHidden(list(), [{ userId: 2, projectId: hex(2, 12), pinnedAt: time(99), hidden: { since: time(50), as: 'access' } }])).toEqual({ pins: list(), changed: false });
    expect(setHidden(list(), [{ userId: 9, projectId: hex(9, 12), pinnedAt: time(9), hidden: { since: time(50), as: 'access' } }])).toEqual({ pins: list(), changed: false });
    expect(setHidden(list(), [])).toEqual({ pins: list(), changed: false });
    const both = setHidden(list(), [
      { userId: 1, projectId: hex(1, 12), pinnedAt: time(1), hidden: { since: time(50), as: 'not-published' } },
      { userId: 3, projectId: hex(3, 12), pinnedAt: time(99), hidden: { since: time(50), as: 'login' } },
      { userId: 3, projectId: hex(3, 12), pinnedAt: time(3), hidden: { since: time(51), as: 'not-allowed' } },
    ]);
    expect(both).toEqual({ pins: [pin(1, { hiddenSince: time(50), hiddenAs: 'not-published' }), pin(2), pin(3, { hiddenSince: time(51), hiddenAs: 'not-allowed' })], changed: true });
  });

  it('250 seeded sequences keep the invariants: no work twice, positions in range, every list writable', () => {
    for (let seed = 1; seed <= 250; seed++) {
      const rng = makeRng(seed);
      let pins: FeaturedPin[] = [];
      for (let step = 0; step < 40; step++) {
        const before = deepFreeze(structuredClone(pins));
        const n = 1 + rng.int(8);
        const user = 1 + rng.int(3);
        const target = pin(n, { userId: user, pinnedAt: time(step) });
        const op = rng.int(5);
        if (op === 0) {
          const at = rng.chance(0.3) ? undefined : rng.int(pins.length + 3);
          const r = insertPin(before, target, at);
          const valid = (at === undefined || (at >= 1 && at <= pins.length + 1)) && findPin(pins, user, target.projectId) < 0;
          expect(r === null, `seed ${seed} step ${step}`).toBe(!valid);
          if (r) {
            expect(r.pins[r.position - 1], `seed ${seed}`).toEqual(target);
            pins = r.pins;
          }
        } else if (op === 1) {
          const index = rng.int(pins.length + 1);
          const at = rng.int(pins.length + 2);
          const r = movePin(before, index, at);
          expect(r === null, `seed ${seed} step ${step}`).toBe(!(index < pins.length && at >= 1 && at <= pins.length));
          if (r) {
            expect(r.pins[r.position - 1], `seed ${seed}`).toEqual(before[r.from - 1]);
            pins = r.pins;
          }
        } else if (op === 2 && pins.length) {
          const i = rng.int(pins.length);
          pins = approvePin(before, i, { version: hex(100 + step, 24), compile: '20261009-120000' }, 'bob', time(step));
          expect(pins[i].version, `seed ${seed}`).toBe(hex(100 + step, 24));
        } else if (op === 3) {
          const r = removePins(before, user, rng.chance(0.5) ? null : target.projectId, rng.chance(0.5) ? undefined : time(rng.int(step + 1)));
          expect(r.pins.length + r.removed.length, `seed ${seed}`).toBe(before.length);
          for (const x of r.removed) expect(before[x.position - 1], `seed ${seed}`).toEqual(x.pin);
          pins = r.pins;
        } else if (pins.length) {
          const p = rng.pick(pins);
          pins = setHidden(before, [{ userId: p.userId, projectId: p.projectId, pinnedAt: p.pinnedAt, hidden: rng.chance(0.5) ? null : { since: time(step), as: rng.pick(FEATURED_GRACED_STATES) } }]).pins;
        }
        expect(new Set(keys(pins)).size, `seed ${seed} step ${step}`).toBe(pins.length);
        expect(parseFeatured(checkedFeaturedText(pins)), `seed ${seed} step ${step}`).toEqual(pins);
      }
    }
  });
});

describe('FEATURED_TAKEDOWN_REASON (the reason a takedown unpins with, spec §13.16 What unpins a work)', () => {
  it('user → unpublished, trash → trashed, admin and cli → quarantined, retired → retired', () => {
    const all: Record<SiteUnpublishReason, string> = { user: 'unpublished', trash: 'trashed', admin: 'quarantined', cli: 'quarantined', retired: 'retired' };
    expect(FEATURED_TAKEDOWN_REASON).toEqual(all);
  });
});
