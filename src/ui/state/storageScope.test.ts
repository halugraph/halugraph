import { STORAGE_SCOPE_META } from '../../shared/api';
import { makeRng } from '../../shared/testHelpers';
import {
  MAX_PROJECT_SCOPES,
  SCOPES_INDEX_KEY,
  STORAGE_KEY_SCOPES,
  readStorageScope,
  scopedKey,
  touchStorageScope,
  userOfScope,
} from './storageScope';

function setMeta(content: string | null): void {
  document.head.querySelectorAll(`meta[name="${STORAGE_SCOPE_META}"]`).forEach((m) => m.remove());
  if (content === null) return;
  const meta = document.createElement('meta');
  meta.setAttribute('name', STORAGE_SCOPE_META);
  meta.setAttribute('content', content);
  document.head.appendChild(meta);
}

afterEach(() => setMeta(null));

describe('readStorageScope', () => {
  it('is null without the meta (local mode)', () => {
    expect(readStorageScope()).toBeNull();
  });
  it('reads and trims the meta synchronously', () => {
    setMeta(' 1234567.p_9f2 ');
    expect(readStorageScope()).toBe('1234567.p_9f2');
  });
  it('treats an empty meta as absent', () => {
    setMeta('   ');
    expect(readStorageScope()).toBeNull();
  });
  it('reads another document', () => {
    const doc = new DOMParser().parseFromString(`<html><head><meta name="${STORAGE_SCOPE_META}" content="7.x"></head></html>`, 'text/html');
    expect(readStorageScope(doc)).toBe('7.x');
    expect(readStorageScope(undefined)).toBeNull();
  });
});

describe('scopedKey (spec §13.6 item 2)', () => {
  it('leaves every key as it is in local mode (no migration)', () => {
    for (const key of Object.keys(STORAGE_KEY_SCOPES)) expect(scopedKey(key, null)).toBe(key);
    expect(scopedKey('halugraph.layout.v1')).toBe('halugraph.layout.v1');
  });
  it('project keys get the user and project, user keys the user only, browser keys nothing', () => {
    const scope = '1234567.proj-1';
    expect(scopedKey('halugraph.layout.v1', scope)).toBe('halugraph.layout.v1@1234567.proj-1');
    expect(scopedKey('halugraph.explorer.v1', scope)).toBe('halugraph.explorer.v1@1234567.proj-1');
    expect(scopedKey('halugraph.library.recent.v1', scope)).toBe('halugraph.library.recent.v1@1234567.proj-1');
    expect(scopedKey('halugraph.agent.draft', scope)).toBe('halugraph.agent.draft@1234567.proj-1');
    expect(scopedKey('halugraph.preview.enabled', scope)).toBe('halugraph.preview.enabled@1234567.proj-1');
    expect(scopedKey('halugraph.tutorial.v1', scope)).toBe('halugraph.tutorial.v1@1234567');
    expect(scopedKey('halugraph.launcher.v1', scope)).toBe('halugraph.launcher.v1@1234567');
    expect(scopedKey('halugraph.theme', scope)).toBe('halugraph.theme');
    expect(scopedKey('halugraph.bottomPanel.autoCollapse.v1', scope)).toBe('halugraph.bottomPanel.autoCollapse.v1');
    expect(scopedKey(SCOPES_INDEX_KEY, scope)).toBe(SCOPES_INDEX_KEY);
  });
  it('reads the meta by default', () => {
    setMeta('42.abc');
    expect(scopedKey('halugraph.layout.v1')).toBe('halugraph.layout.v1@42.abc');
    expect(scopedKey('halugraph.tutorial.v1')).toBe('halugraph.tutorial.v1@42');
  });
  it('the spec table: exactly these project and user keys', () => {
    const of = (kind: string) => Object.entries(STORAGE_KEY_SCOPES).filter(([, k]) => k === kind).map(([key]) => key).sort();
    expect(of('project')).toEqual(['halugraph.agent.draft', 'halugraph.agent.draft.keep', 'halugraph.explorer.v1', 'halugraph.launcher.auto.v1', 'halugraph.layout.v1', 'halugraph.library.recent.v1', 'halugraph.preview.enabled', 'halugraph.push.conversation']);
    expect(of('user')).toEqual(['halugraph.launcher.ai.v1', 'halugraph.launcher.aiLocal.v1', 'halugraph.launcher.aiModel.v1', 'halugraph.launcher.v1', 'halugraph.tutorial.v1', 'halugraph.view.v1']);
  });
  it('a scope without a project part keeps users apart anyway', () => {
    expect(userOfScope('99')).toBe('99');
    expect(userOfScope('99.a.b')).toBe('99');
    expect(scopedKey('halugraph.tutorial.v1', '99')).toBe('halugraph.tutorial.v1@99');
  });
});

/** A Storage over a Map (jsdom's localStorage works too; this one also lets a test make it throw). */
function memoryStorage(seed: Record<string, string> = {}): Storage & { map: Map<string, string> } {
  const map = new Map(Object.entries(seed));
  return {
    map,
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
  };
}

describe('touchStorageScope — the 30-project cap', () => {
  it('does nothing in local mode', () => {
    const s = memoryStorage();
    expect(touchStorageScope(null, s)).toEqual([]);
    expect(s.map.size).toBe(0);
  });

  it('puts the current scope first in the index', () => {
    const s = memoryStorage({ [SCOPES_INDEX_KEY]: JSON.stringify(['1.a', '1.b']) });
    touchStorageScope('1.b', s);
    expect(JSON.parse(s.getItem(SCOPES_INDEX_KEY)!)).toEqual(['1.b', '1.a']);
    touchStorageScope('2.c', s);
    expect(JSON.parse(s.getItem(SCOPES_INDEX_KEY)!)).toEqual(['2.c', '1.b', '1.a']);
  });

  it('drops the least recently used project scopes beyond 30 with all their keys, never user or browser keys', () => {
    const scopes = Array.from({ length: MAX_PROJECT_SCOPES }, (_, i) => `7.p${i}`);
    const seed: Record<string, string> = { [SCOPES_INDEX_KEY]: JSON.stringify(scopes), 'halugraph.theme': 'light', 'halugraph.tutorial.v1@7': 'done' };
    for (const sc of scopes) {
      seed[`halugraph.layout.v1@${sc}`] = '{}';
      seed[`halugraph.agent.draft@${sc}`] = 'hi';
    }
    const s = memoryStorage(seed);
    const evicted = touchStorageScope('7.new', s);
    expect(evicted).toEqual([`7.p${MAX_PROJECT_SCOPES - 1}`]);
    const index = JSON.parse(s.getItem(SCOPES_INDEX_KEY)!) as string[];
    expect(index).toHaveLength(MAX_PROJECT_SCOPES);
    expect(index[0]).toBe('7.new');
    expect(s.getItem(`halugraph.layout.v1@7.p${MAX_PROJECT_SCOPES - 1}`)).toBeNull();
    expect(s.getItem(`halugraph.agent.draft@7.p${MAX_PROJECT_SCOPES - 1}`)).toBeNull();
    expect(s.getItem('halugraph.layout.v1@7.p0')).toBe('{}');
    expect(s.getItem('halugraph.theme')).toBe('light');
    expect(s.getItem('halugraph.tutorial.v1@7')).toBe('done');
  });

  it('an evicted scope never takes a scope that merely ends the same way', () => {
    const scopes = Array.from({ length: MAX_PROJECT_SCOPES }, (_, i) => `1.p${i}`);
    const last = scopes[MAX_PROJECT_SCOPES - 1];
    const s = memoryStorage({
      [SCOPES_INDEX_KEY]: JSON.stringify(scopes),
      [`halugraph.layout.v1@${last}`]: 'x',
      [`halugraph.layout.v1@1${last}`]: 'other user',
      [`halugraph.layout.v1@x.${last}`]: 'other',
    });
    touchStorageScope('1.fresh', s);
    expect(s.getItem(`halugraph.layout.v1@${last}`)).toBeNull();
    expect(s.getItem(`halugraph.layout.v1@1${last}`)).toBe('other user');
    expect(s.getItem(`halugraph.layout.v1@x.${last}`)).toBe('other');
  });

  it('survives a malformed index (not JSON, not an array, non-strings, duplicates)', () => {
    for (const raw of ['nope', '{"a":1}', '[1,2,null,"1.a","1.a"]', '']) {
      const s = memoryStorage({ [SCOPES_INDEX_KEY]: raw });
      touchStorageScope('1.b', s);
      const index = JSON.parse(s.getItem(SCOPES_INDEX_KEY)!) as string[];
      expect(index[0]).toBe('1.b');
      expect(new Set(index).size).toBe(index.length);
      expect(index.every((x) => typeof x === 'string')).toBe(true);
    }
  });

  it('survives a storage that throws', () => {
    const s = memoryStorage();
    s.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    expect(() => touchStorageScope('1.a', s)).not.toThrow();
    expect(() => touchStorageScope('1.a', null)).not.toThrow();
  });

  it('keeps at most 30 scopes over many random visits (seeded)', () => {
    const rng = makeRng(20261001);
    const s = memoryStorage();
    const visited: string[] = [];
    for (let i = 0; i < 400; i++) {
      const scope = `u${rng.int(3)}.p${rng.int(60)}`;
      s.setItem(scopedKey('halugraph.layout.v1', scope), 'L');
      touchStorageScope(scope, s);
      visited.unshift(scope);
      const index = JSON.parse(s.getItem(SCOPES_INDEX_KEY)!) as string[];
      expect(index.length, `seed 20261001, step ${i}`).toBeLessThanOrEqual(MAX_PROJECT_SCOPES);
      expect(index[0]).toBe(scope);
    }
    const index = JSON.parse(s.getItem(SCOPES_INDEX_KEY)!) as string[];
    // exactly the 30 most recently used distinct scopes remain, each with its layout
    const expected = [...new Set(visited)].slice(0, MAX_PROJECT_SCOPES);
    expect(index).toEqual(expected);
    const layouts = [...s.map.keys()].filter((k) => k.startsWith('halugraph.layout.v1@'));
    expect(layouts.sort()).toEqual(expected.map((sc) => `halugraph.layout.v1@${sc}`).sort());
  });
});
