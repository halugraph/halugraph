import type { Diagnostic } from '../../shared/types';
import { makeCompile, makeDialog, makeProject, makeServerState, makeStatus } from '../test/fixtures';
import {
  activeCompiles,
  allProblems,
  currentCompile,
  busyStatuses,
  isBusy,
  latestPreviewUrl,
  previewBaseOf,
  resolvePreviewBase,
  presenceLabel,
  presenceOf,
  problemCounts,
  splitDialogs,
  visibleStatuses,
} from './selectors';

const d = (id: string, severity: Diagnostic['severity'], source: Diagnostic['source'] = 'validator'): Diagnostic => ({
  id,
  severity,
  code: 'c',
  message: id,
  source,
});

describe('busy', () => {
  it('is false without server state or when idle', () => {
    expect(isBusy(null)).toBe(false);
    expect(isBusy(makeServerState({ statuses: [makeStatus('a', { state: 'idle' }), makeStatus('b', { state: 'done' })] }))).toBe(false);
  });
  it('is true when any status is busy', () => {
    expect(isBusy(makeServerState({ statuses: [makeStatus('a', { state: 'busy' })] }))).toBe(true);
  });
  it('is true when a compile is queued or running, not when finished', () => {
    expect(isBusy(makeServerState({ compiles: [makeCompile('1', { state: 'queued' })] }))).toBe(true);
    expect(isBusy(makeServerState({ compiles: [makeCompile('1', { state: 'running' })] }))).toBe(true);
    for (const state of ['succeeded', 'failed', 'cancelled'] as const) {
      expect(isBusy(makeServerState({ compiles: [makeCompile('1', { state })] }))).toBe(false);
    }
  });
  it('lists busy statuses and active compiles', () => {
    const s = makeServerState({
      statuses: [makeStatus('a'), makeStatus('b', { state: 'idle' })],
      compiles: [makeCompile('2', { state: 'running' }), makeCompile('1', { state: 'succeeded' })],
    });
    expect(busyStatuses(s).map((x) => x.key)).toEqual(['a']);
    expect(activeCompiles(s).map((x) => x.id)).toEqual(['2']);
    expect(busyStatuses(null)).toEqual([]);
    expect(activeCompiles(null)).toEqual([]);
  });
  it('visibleStatuses hides idle ones', () => {
    const s = makeServerState({ statuses: [makeStatus('a', { state: 'error' }), makeStatus('b', { state: 'idle' }), makeStatus('c', { state: 'done' })] });
    expect(visibleStatuses(s).map((x) => x.key)).toEqual(['a', 'c']);
  });
});

describe('problems', () => {
  it('unions validation and server diagnostics, de-duplicated by id', () => {
    const v = [d('1', 'error'), d('2', 'warning')];
    const srv = [d('2', 'warning', 'agent'), d('3', 'info', 'agent')];
    expect(allProblems(v, makeServerState({ diagnostics: srv })).map((x) => x.id)).toEqual(['1', '2', '3']);
    expect(allProblems(v, null).map((x) => x.id)).toEqual(['1', '2']);
  });
  it('counts by severity', () => {
    expect(problemCounts([d('1', 'error'), d('2', 'error'), d('3', 'warning'), d('4', 'info')])).toEqual({ errors: 2, warnings: 1, infos: 1 });
    expect(problemCounts([])).toEqual({ errors: 0, warnings: 0, infos: 0 });
  });
});

describe('dialogs', () => {
  it('splits open dialogs into visible / hidden, oldest first, ignoring non-open ones', () => {
    const s = makeServerState({
      dialogs: [
        makeDialog('b', { createdAt: '2026-01-02T00:00:00Z' }),
        makeDialog('a', { createdAt: '2026-01-01T00:00:00Z' }),
        makeDialog('c', { state: 'answered' }),
      ],
    });
    const r = splitDialogs(s, ['b', 'zzz']);
    expect(r.visible.map((x) => x.id)).toEqual(['a']);
    expect(r.hidden.map((x) => x.id)).toEqual(['b']);
    expect(splitDialogs(null, [])).toEqual({ visible: [], hidden: [] });
  });
});

describe('resolvePreviewBase (UI opened from another machine, server on --host 0.0.0.0)', () => {
  it.each([
    ['http://127.0.0.1:4748/preview/', '127.0.0.1', 'http://127.0.0.1:4748/preview/'],
    ['http://127.0.0.1:4748/preview/', 'localhost', 'http://127.0.0.1:4748/preview/'], // both loopback: keep
    ['http://127.0.0.1:4748/preview/', '192.168.1.5', 'http://192.168.1.5:4748/preview/'],
    ['http://localhost:4748/preview/', 'box.lan', 'http://box.lan:4748/preview/'],
    ['http://[::1]:4748/preview/', '10.0.0.7', 'http://10.0.0.7:4748/preview/'],
    ['http://127.0.0.1:4748/preview/', '[fe80::1]', 'http://[fe80::1]:4748/preview/'],
    ['http://10.0.0.2:4748/preview/', 'other.lan', 'http://10.0.0.2:4748/preview/'], // not loopback: the server knows best
    ['/preview/', '192.168.1.5', '/preview/'],
    ['not a url', '192.168.1.5', 'not a url'],
    ['http://127.0.0.1:4748/preview/', '', 'http://127.0.0.1:4748/preview/'],
  ])('%s seen from %j → %s', (base, host, out) => {
    expect(resolvePreviewBase(base, host)).toBe(out);
  });

  it('latestPreviewUrl / previewBaseOf use it', () => {
    const server = makeServerState({ project: makeProject({ previewBaseUrl: 'http://127.0.0.1:4748/preview/' }) });
    expect(latestPreviewUrl(server, '192.168.1.5')).toBe('http://192.168.1.5:4748/preview/latest/');
    expect(previewBaseOf(server, '192.168.1.5')).toBe('http://192.168.1.5:4748/preview/');
    expect(previewBaseOf(null)).toBeNull();
  });
});

describe('latestPreviewUrl', () => {
  it('builds <previewBaseUrl>latest/', () => {
    expect(latestPreviewUrl(makeServerState())).toBe('http://127.0.0.1:4747/preview/latest/');
    expect(latestPreviewUrl(makeServerState({ project: makeProject({ previewBaseUrl: 'http://h:1/preview' }) }))).toBe('http://h:1/preview/latest/');
    expect(latestPreviewUrl(null)).toBeNull();
  });
});

describe('presence', () => {
  it('classifies presence', () => {
    expect(presenceOf(undefined)).toBe('none');
    expect(presenceOf({ connected: false, waiting: false })).toBe('none');
    expect(presenceOf({ connected: true, waiting: false })).toBe('connected');
    expect(presenceOf({ connected: true, waiting: true })).toBe('waiting');
  });
  it('labels presence with the agent name', () => {
    expect(presenceLabel(null)).toBe('No agent');
    expect(presenceLabel({ connected: true, waiting: true })).toBe('Agent waiting');
    expect(presenceLabel({ connected: true, waiting: false, name: 'claude' })).toBe('claude connected');
    expect(presenceLabel({ connected: true, waiting: false, name: '  ' })).toBe('Agent connected');
  });
});

describe('currentCompile', () => {
  it('is the running compile, else the newest queued one, else null', () => {
    const running = makeCompile('c1', { state: 'running' });
    expect(currentCompile(makeServerState({ compiles: [makeCompile('c2'), running] }))).toBe(running);
    const newest = makeCompile('c4');
    expect(currentCompile(makeServerState({ compiles: [newest, makeCompile('c3')] }))).toBe(newest);
    expect(currentCompile(makeServerState({ compiles: [makeCompile('c0', { state: 'failed' })] }))).toBeNull();
    expect(currentCompile(null)).toBeNull();
  });
});
