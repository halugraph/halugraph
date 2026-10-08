import type { CompileRecord } from '../../../shared/types';
import { makeCompile } from '../../test/fixtures';
import {
  COMPILE_FILTERS,
  COMPILE_STATE_META,
  compileDurationMs,
  compileFolder,
  compilePreviewUrl,
  KEEP_SUCCEEDED_DEFAULT,
  countByFilter,
  deleteBlockReason,
  filterCompiles,
  formatDuration,
  isActiveCompile,
  isPreparingCompile,
  latestBuildStamp,
  latestServedCompile,
  oldCompilesToDelete,
  parseKeepCount,
  progressPercent,
  agentRequestLines,
  succeededCompiles,
} from './model';

const BASE = 'http://127.0.0.1:4747/preview/';

describe('compilePreviewUrl', () => {
  it('resolves the record previewUrl against the preview base', () => {
    const rec = makeCompile('20260928-120000', { state: 'succeeded', previewUrl: '/preview/20260928-120000/' });
    expect(compilePreviewUrl(rec, BASE)).toBe('http://127.0.0.1:4747/preview/20260928-120000/');
  });

  it('follows previews to another origin (separate preview port)', () => {
    const rec = makeCompile('a', { state: 'succeeded', previewUrl: '/a/' });
    expect(compilePreviewUrl(rec, 'http://127.0.0.1:4800/')).toBe('http://127.0.0.1:4800/a/');
  });

  it('keeps an absolute previewUrl', () => {
    const rec = makeCompile('a', { state: 'succeeded', previewUrl: 'http://localhost:9999/x/' });
    expect(compilePreviewUrl(rec, BASE)).toBe('http://localhost:9999/x/');
  });

  it('(M7) never yields a non-http(s) URL — a record or a base from an untrusted workspace', () => {
    const js = makeCompile('a', { state: 'succeeded', previewUrl: 'javascript:alert(document.domain)' });
    expect(compilePreviewUrl(js, BASE)).toBeNull();
    const ok = makeCompile('a', { state: 'succeeded', previewUrl: '/preview/a/' });
    expect(compilePreviewUrl(ok, 'javascript:alert(1)//')).toBeNull();
    expect(compilePreviewUrl(makeCompile('a', { state: 'succeeded' }), 'data:text/html,x/')).toBeNull();
    // the relative fallback base (no server state yet) still works
    expect(compilePreviewUrl(makeCompile('b', { state: 'succeeded' }), '/u/p/preview/')).toBe('/u/p/preview/b/');
  });

  it('resolves a relative previewUrl under the base', () => {
    const rec = makeCompile('a', { state: 'succeeded', previewUrl: 'a/' });
    expect(compilePreviewUrl(rec, BASE)).toBe('http://127.0.0.1:4747/preview/a/');
  });

  it('derives <base><id>/ when the record has no previewUrl', () => {
    const rec = makeCompile('20260928-120000-2', { state: 'succeeded' });
    expect(compilePreviewUrl(rec, BASE)).toBe('http://127.0.0.1:4747/preview/20260928-120000-2/');
    expect(compilePreviewUrl(rec, 'http://127.0.0.1:4747/preview')).toBe('http://127.0.0.1:4747/preview/20260928-120000-2/');
  });

  it('is null for builds that did not succeed', () => {
    for (const state of ['queued', 'running', 'failed', 'cancelled'] as const) {
      expect(compilePreviewUrl(makeCompile('a', { state, previewUrl: '/preview/a/' }), BASE)).toBeNull();
    }
  });

  it('falls back to the raw previewUrl when the base is not a URL', () => {
    const rec = makeCompile('a', { state: 'succeeded', previewUrl: '/preview/a/' });
    expect(compilePreviewUrl(rec, 'not a url')).toBe('/preview/a/');
  });
});

describe('formatDuration', () => {
  it.each([
    [0, '0 s'],
    [400, '0 s'],
    [999, '0 s'],
    [1000, '1 s'],
    [59_400, '59 s'],
    [60_000, '1 min'],
    [65_000, '1 min 5 s'],
    [3_599_000, '59 min 59 s'],
    [3_600_000, '1 h'],
    [3_660_000, '1 h 1 min'],
    [90_061_000, '25 h 1 min'],
  ])('%d ms → %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });

  it('treats negative / non-finite input as nothing', () => {
    expect(formatDuration(-5)).toBe('0 s');
    expect(formatDuration(Number.NaN)).toBe('');
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('');
  });
});

describe('compileDurationMs', () => {
  const t = (s: number) => new Date(Date.UTC(2026, 8, 28, 12, 0, s)).toISOString();
  const now = Date.parse(t(50));

  it('running: from start until now', () => {
    expect(compileDurationMs(makeCompile('a', { state: 'running', requestedAt: t(0), startedAt: t(10) }), now)).toBe(40_000);
  });

  it('queued: waiting since the request', () => {
    expect(compileDurationMs(makeCompile('a', { state: 'queued', requestedAt: t(20) }), now)).toBe(30_000);
  });

  it('finished: start → finish (request → finish when it never started)', () => {
    expect(compileDurationMs(makeCompile('a', { state: 'succeeded', requestedAt: t(0), startedAt: t(5), finishedAt: t(25) }), now)).toBe(20_000);
    expect(compileDurationMs(makeCompile('a', { state: 'cancelled', requestedAt: t(0), finishedAt: t(3) }), now)).toBe(3_000);
  });

  it('null when a finished record has no finish time or dates are malformed', () => {
    expect(compileDurationMs(makeCompile('a', { state: 'failed', requestedAt: t(0) }), now)).toBeNull();
    expect(compileDurationMs(makeCompile('a', { state: 'running', requestedAt: 'garbage' }), now)).toBeNull();
  });

  it('never negative (clock skew between server and browser)', () => {
    expect(compileDurationMs(makeCompile('a', { state: 'running', requestedAt: t(0), startedAt: t(55) }), now)).toBe(0);
  });
});

describe('compileFolder', () => {
  it('joins the root with agents/compiles/<id>', () => {
    expect(compileFolder('/home/ada/my synth', '20260928-120000')).toBe('/home/ada/my synth/agents/compiles/20260928-120000');
    expect(compileFolder('/home/ada/p/', 'x')).toBe('/home/ada/p/agents/compiles/x');
  });

  it('uses backslashes for Windows roots', () => {
    expect(compileFolder('C:\\Users\\Ada\\synth', 'x')).toBe('C:\\Users\\Ada\\synth\\agents\\compiles\\x');
  });

  it('uses the server platform when known (ProjectInfo.platform)', () => {
    expect(compileFolder('C:/Users/Ada/synth', 'x', 'win32')).toBe('C:\\Users\\Ada\\synth\\agents\\compiles\\x');
    expect(compileFolder('C:\\', 'x', 'win32')).toBe('C:\\agents\\compiles\\x');
    expect(compileFolder('\\\\nas\\share\\synth', 'x', 'win32')).toBe('\\\\nas\\share\\synth\\agents\\compiles\\x');
    expect(compileFolder('/home/ada/synth', 'x', 'linux')).toBe('/home/ada/synth/agents/compiles/x');
    expect(compileFolder('/', 'x', 'darwin')).toBe('/agents/compiles/x');
    // an older server without platform: guessed from the root
    expect(compileFolder('D:/art/synth', 'x')).toBe('D:\\art\\synth\\agents\\compiles\\x');
  });

  it('is project-relative without a root', () => {
    expect(compileFolder(undefined, 'x', 'win32')).toBe('agents/compiles/x');
    expect(compileFolder(undefined, 'x')).toBe('agents/compiles/x');
    expect(compileFolder('', 'x')).toBe('agents/compiles/x');
  });
});

describe('filters and counts', () => {
  const list: CompileRecord[] = [
    makeCompile('6', { state: 'queued' }),
    makeCompile('5', { state: 'running' }),
    makeCompile('4', { state: 'succeeded' }),
    makeCompile('3', { state: 'failed' }),
    makeCompile('2', { state: 'cancelled' }),
    makeCompile('1', { state: 'succeeded' }),
  ];

  it('filters by state group, keeping order', () => {
    expect(filterCompiles(list, 'all').map((c) => c.id)).toEqual(['6', '5', '4', '3', '2', '1']);
    expect(filterCompiles(list, 'active').map((c) => c.id)).toEqual(['6', '5']);
    expect(filterCompiles(list, 'succeeded').map((c) => c.id)).toEqual(['4', '1']);
    expect(filterCompiles(list, 'failed').map((c) => c.id)).toEqual(['3']);
    expect(filterCompiles(list, 'cancelled').map((c) => c.id)).toEqual(['2']);
  });

  it('counts per filter', () => {
    expect(countByFilter(list)).toEqual({ all: 6, active: 2, succeeded: 2, failed: 1, cancelled: 1 });
    expect(countByFilter([])).toEqual({ all: 0, active: 0, succeeded: 0, failed: 0, cancelled: 0 });
    expect(COMPILE_FILTERS.map((f) => f.id)).toEqual(['all', 'active', 'succeeded', 'failed', 'cancelled']);
  });

  it('succeededCompiles / isActiveCompile', () => {
    expect(succeededCompiles(list).map((c) => c.id)).toEqual(['4', '1']);
    expect(isActiveCompile(list[0])).toBe(true);
    expect(isActiveCompile(list[1])).toBe(true);
    expect(isActiveCompile(list[2])).toBe(false);
  });

  it('has a label and color for every state', () => {
    for (const state of ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const) {
      expect(COMPILE_STATE_META[state].label).toBeTruthy();
      expect(COMPILE_STATE_META[state].color).toBeTruthy();
    }
  });
});

describe('progressPercent', () => {
  it('clamps and rounds', () => {
    expect(progressPercent(makeCompile('a', { progress: { text: 'x', value: 0.426 } }))).toBe(43);
    expect(progressPercent(makeCompile('a', { progress: { text: 'x', value: 2 } }))).toBe(100);
    expect(progressPercent(makeCompile('a', { progress: { text: 'x', value: -1 } }))).toBe(0);
  });

  it('null when indeterminate', () => {
    expect(progressPercent(makeCompile('a'))).toBeNull();
    expect(progressPercent(makeCompile('a', { progress: { text: 'x' } }))).toBeNull();
    expect(progressPercent(makeCompile('a', { progress: { text: 'x', value: Number.NaN } }))).toBeNull();
  });
});

describe('latestServedCompile (what /preview/latest/ serves: the succeeded compile that FINISHED last)', () => {
  it('is not simply the newest id', () => {
    const list = [
      makeCompile('20260928-120500', { state: 'succeeded', finishedAt: '2026-09-28T12:05:10.000Z' }),
      makeCompile('20260928-120000', { state: 'succeeded', finishedAt: '2026-09-28T12:09:00.000Z' }),
      makeCompile('20260928-121000', { state: 'failed', finishedAt: '2026-09-28T12:10:30.000Z' }),
    ];
    expect(latestServedCompile(list)?.id).toBe('20260928-120000');
  });
  it('ties on finishedAt → the later id (like the server); none → null', () => {
    const at = '2026-09-28T12:05:10.000Z';
    expect(latestServedCompile([makeCompile('20260928-120000', { state: 'succeeded', finishedAt: at }), makeCompile('20260928-120000-2', { state: 'succeeded', finishedAt: at })])?.id).toBe(
      '20260928-120000-2',
    );
    expect(latestServedCompile([makeCompile('20260928-120000-10', { state: 'succeeded', finishedAt: at }), makeCompile('20260928-120000-9', { state: 'succeeded', finishedAt: at })])?.id).toBe(
      '20260928-120000-10',
    );
    expect(latestServedCompile([makeCompile('a', { state: 'running' })])).toBeNull();
    expect(latestServedCompile([])).toBeNull();
  });
});

describe('latestBuildStamp', () => {
  it('changes when a build succeeds (not on other transitions)', () => {
    const a = [makeCompile('2', { state: 'running' }), makeCompile('1', { state: 'succeeded', finishedAt: '2026-09-28T12:00:10.000Z' })];
    const b = [makeCompile('2', { state: 'failed', finishedAt: '2026-09-28T12:01:00.000Z' }), a[1]];
    const c = [makeCompile('2', { state: 'succeeded', finishedAt: '2026-09-28T12:01:00.000Z' }), a[1]];
    expect(latestBuildStamp(a)).toBe(latestBuildStamp(b));
    expect(latestBuildStamp(c)).not.toBe(latestBuildStamp(a));
    expect(latestBuildStamp([])).toBe('');
  });

  it('picks the build that finished last, not the one requested last', () => {
    const list = [
      makeCompile('2', { state: 'succeeded', finishedAt: '2026-09-28T12:00:10.000Z' }),
      makeCompile('1', { state: 'succeeded', finishedAt: '2026-09-28T12:05:00.000Z' }),
    ];
    expect(latestBuildStamp(list)).toContain('1');
  });
});

describe('seeded / deletable compiles', () => {
  const T = (m: number) => new Date(Date.UTC(2026, 8, 28, 12, m, 0)).toISOString();
  const ok = (id: string, finished: number) => makeCompile(id, { state: 'succeeded', finishedAt: T(finished) });

  it('isPreparingCompile: queued with preparingFrom only', () => {
    expect(isPreparingCompile(makeCompile('a', { state: 'queued', preparingFrom: 'p' }))).toBe(true);
    expect(isPreparingCompile(makeCompile('a', { state: 'queued' }))).toBe(false);
    expect(isPreparingCompile(makeCompile('a', { state: 'queued', preparingFrom: '' }))).toBe(false);
    expect(isPreparingCompile(makeCompile('a', { state: 'cancelled', preparingFrom: 'p' }))).toBe(false);
  });

  it('deleteBlockReason mirrors the server 409s', () => {
    const list: CompileRecord[] = [
      makeCompile('20260928-120500', { state: 'queued', preparingFrom: '20260928-120100' }),
      makeCompile('20260928-120400', { state: 'running' }),
      makeCompile('20260928-120300', { state: 'queued' }),
      ok('20260928-120200', 5),
      ok('20260928-120100', 1),
      makeCompile('20260928-120000', { state: 'failed' }),
      ok('20260928-115900', 9), // finished last → latest
    ];
    const reason = (id: string) => deleteBlockReason(list.find((c) => c.id === id)!, list);
    expect(reason('20260928-120500')).toMatch(/being prepared/);
    expect(reason('20260928-120400')).toMatch(/Still running/);
    expect(reason('20260928-120300')).toMatch(/Still queued/);
    expect(reason('20260928-115900')).toMatch(/latest build/);
    expect(reason('20260928-120100')).toMatch(/being copied into compile 20260928-120500/);
    expect(reason('20260928-120200')).toBeNull();
    expect(reason('20260928-120000')).toBeNull();
  });

  it('deleteBlockReason: the app a still-active compile was seeded from (its agent compares against it)', () => {
    const list: CompileRecord[] = [
      makeCompile('20260928-120500', { state: 'running', seededFrom: '20260928-120100' }),
      makeCompile('20260928-120400', { state: 'failed', seededFrom: '20260928-120200' }), // finished: no hold
      ok('20260928-120200', 5),
      ok('20260928-120100', 1),
      ok('20260928-115900', 9), // latest
    ];
    const reason = (id: string) => deleteBlockReason(list.find((c) => c.id === id)!, list);
    expect(reason('20260928-120100')).toMatch(/Compile 20260928-120500 builds on it/);
    expect(reason('20260928-120200')).toBeNull();
    expect(oldCompilesToDelete(list, 0).map((c) => c.id)).toEqual(['20260928-120400', '20260928-120200']);
  });

  it('oldCompilesToDelete keeps the newest N succeeded, never the latest build or active ones; newest first', () => {
    const list: CompileRecord[] = [
      makeCompile('20260928-121000', { state: 'running' }),
      ok('20260928-120900', 20),
      makeCompile('20260928-120800', { state: 'cancelled' }),
      ok('20260928-120700', 18),
      makeCompile('20260928-120600', { state: 'failed' }),
      ok('20260928-120500', 16),
      ok('20260928-120400', 30), // finished last: latest, always kept
      ok('20260928-120300', 12),
    ];
    expect(oldCompilesToDelete(list, 2).map((c) => c.id)).toEqual(['20260928-120800', '20260928-120600', '20260928-120500', '20260928-120300']);
    expect(oldCompilesToDelete(list, 0).map((c) => c.id)).toEqual(['20260928-120900', '20260928-120800', '20260928-120700', '20260928-120600', '20260928-120500', '20260928-120300']);
    expect(oldCompilesToDelete(list).map((c) => c.id)).toEqual(['20260928-120800', '20260928-120600']);
    expect(oldCompilesToDelete([], 5)).toEqual([]);
    // numeric suffix order (-10 is newer than -2)
    const suffixes = [ok('20260928-120000-2', 1), ok('20260928-120000-10', 2), ok('20260928-120000', 3)];
    expect(oldCompilesToDelete(suffixes, 1).map((c) => c.id)).toEqual(['20260928-120000-2']);
  });

  it('parseKeepCount', () => {
    expect(parseKeepCount('3')).toBe(3);
    expect(parseKeepCount(' 0 ')).toBe(0);
    expect(parseKeepCount('')).toBe(KEEP_SUCCEEDED_DEFAULT);
    expect(parseKeepCount(undefined)).toBe(KEEP_SUCCEEDED_DEFAULT);
    for (const bad of ['-1', '2.5', 'five', '1e3', '99999']) expect(parseKeepCount(bad), bad).toBeNull();
  });
});

describe('(agent compiles) agentRequestLines — the Agent chip\'s tooltip (spec §7.5)', () => {
  it('only for a compile the agent requested', () => {
    expect(agentRequestLines(makeCompile('c1'))).toBeNull();
    expect(agentRequestLines(makeCompile('c1', { requestReason: 'x' }))).toBeNull();
  });

  it('"Requested by the agent: <reason>", then "For: <requestMessage>"; each part only when there is one', () => {
    const rec = makeCompile('c1', { requestedBy: 'agent', requestReason: 'Made the title pink', requestMessage: 'make the title pink and compile' });
    expect(agentRequestLines(rec)).toEqual(['Requested by the agent: Made the title pink', 'For: make the title pink and compile']);
    expect(agentRequestLines({ ...rec, requestReason: undefined })).toEqual(['Requested by the agent', 'For: make the title pink and compile']);
    expect(agentRequestLines({ ...rec, requestMessage: undefined })).toEqual(['Requested by the agent: Made the title pink']);
    expect(agentRequestLines({ ...rec, requestReason: '', requestMessage: '' })).toEqual(['Requested by the agent']);
  });
});
