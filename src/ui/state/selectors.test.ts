import type { Diagnostic } from '../../shared/types';
import { makeCompile, makeDialog, makeProject, makeServerState, makeStatus, makeTask } from '../test/fixtures';
import {
  activeCompiles,
  allProblems,
  currentCompile,
  busyStatuses,
  isBusy,
  latestPreviewUrl,
  previewBaseOf,
  resolvePreviewBase,
  safeHttpUrl,
  presenceLabel,
  presenceOf,
  problemCounts,
  splitDialogs,
  visibleStatuses,
  dialogKind,
  waitingDialogs,
  liveActiveGraph,
  openTasks,
  tasksLabel,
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
  it('(background tasks) is true while a task runs, not when it is blocked or ended', () => {
    expect(isBusy(makeServerState({ tasks: [makeTask('t', { state: 'running' })] }))).toBe(true);
    for (const state of ['blocked', 'done', 'failed', 'cancelled'] as const) expect(isBusy(makeServerState({ tasks: [makeTask('t', { state })] }))).toBe(false);
    expect(isBusy(makeServerState({ tasks: [] }))).toBe(false);
  });
  it('(background tasks) openTasks: running and blocked; none without the field (an older server) or a state', () => {
    const tasks = (['done', 'running', 'failed', 'blocked', 'cancelled'] as const).map((state) => makeTask(state, { state }));
    expect(openTasks(makeServerState({ tasks })).map((t) => t.id)).toEqual(['running', 'blocked']);
    expect(openTasks(makeServerState())).toEqual([]);
    expect(openTasks(null)).toEqual([]);
    expect([tasksLabel(1), tasksLabel(2)]).toEqual(['1 task', '2 tasks']);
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

describe('(Agent says) dialog kinds', () => {
  it('dialogKind: "say" only when the dialog says so; absent (an older server) or anything else is a question', () => {
    expect(dialogKind(makeDialog('a', { kind: 'say' }))).toBe('say');
    expect(dialogKind(makeDialog('a', { kind: 'ask' }))).toBe('ask');
    expect(dialogKind(makeDialog('a'))).toBe('ask');
    expect(dialogKind(makeDialog('a', { kind: 'tell' as never }))).toBe('ask');
  });

  it('waitingDialogs: counts questions and messages and names them ("1 question", "2 messages", "1 question · 1 message")', () => {
    const say = (id: string) => makeDialog(id, { kind: 'say' });
    const ask = (id: string) => makeDialog(id, { kind: 'ask' });
    expect(waitingDialogs([])).toEqual({ questions: 0, messages: 0, label: '' });
    expect(waitingDialogs([ask('a')])).toEqual({ questions: 1, messages: 0, label: '1 question' });
    expect(waitingDialogs([ask('a'), makeDialog('b')])).toEqual({ questions: 2, messages: 0, label: '2 questions' });
    expect(waitingDialogs([say('a')])).toEqual({ questions: 0, messages: 1, label: '1 message' });
    expect(waitingDialogs([say('a'), say('b')])).toEqual({ questions: 0, messages: 2, label: '2 messages' });
    expect(waitingDialogs([say('a'), ask('b')]).label).toBe('1 question · 1 message');
    expect(waitingDialogs([ask('a'), ask('b'), say('c'), say('d')]).label).toBe('2 questions · 2 messages');
  });
});

describe('liveActiveGraph — the focused graph, only while it exists', () => {
  it('a graph whose file was deleted outside halugraph keeps its tab focused, but is not a graph to message or compile', () => {
    const graphs = { main: {}, 'examples/hello-button': {} };
    expect(liveActiveGraph({ activeGraph: null, graphs })).toBeNull();
    expect(liveActiveGraph({ activeGraph: 'main', graphs })).toBe('main');
    expect(liveActiveGraph({ activeGraph: 'examples/hello-button', graphs })).toBe('examples/hello-button');
    // its file was deleted / renamed on disk: the tab stays ("Graph not found"), activeGraph still names it
    expect(liveActiveGraph({ activeGraph: 'examples/hello-button', graphs: { main: {} } })).toBeNull();
    expect(liveActiveGraph({ activeGraph: 'main', graphs: {} })).toBeNull();
    // inherited keys are not graphs
    expect(liveActiveGraph({ activeGraph: 'constructor', graphs: {} })).toBeNull();
    expect(liveActiveGraph({ activeGraph: '__proto__', graphs: {} })).toBeNull();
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

describe('preview URLs are http(s) only (M7: in the cloud they come from the workspace, which is untrusted)', () => {
  const evil = ['javascript:alert(1)//', ' JavaScript:alert(1)//', 'jav\tascript:alert(1)//', 'data:text/html,<script>alert(1)</script>/', 'vbscript:x/', 'blob:https://a/b/', 'file:///etc/'];
  it.each(evil)('previewBaseOf / latestPreviewUrl refuse %j', (url) => {
    const server = makeServerState({ project: makeProject({ previewBaseUrl: url }) });
    expect(previewBaseOf(server, 'halugraph.com')).toBeNull();
    expect(latestPreviewUrl(server, 'halugraph.com')).toBeNull();
  });
  it('keeps http and https preview origins (the hosted preview domain, a local port)', () => {
    const hosted = makeServerState({ project: makeProject({ previewBaseUrl: 'https://abcdefghijklmnop.halugraph-preview.com/preview/' }) });
    expect(latestPreviewUrl(hosted, 'halugraph.com')).toBe('https://abcdefghijklmnop.halugraph-preview.com/preview/latest/');
    const local = makeServerState({ project: makeProject({ previewBaseUrl: 'http://127.0.0.1:4748/preview/' }) });
    expect(latestPreviewUrl(local, '127.0.0.1')).toBe('http://127.0.0.1:4748/preview/latest/');
  });
  it('safeHttpUrl: relative URLs resolve against the page; anything not http(s) is null', () => {
    expect(safeHttpUrl('/u/p/preview/')).toBe('/u/p/preview/');
    expect(safeHttpUrl('https://x.test/a')).toBe('https://x.test/a');
    expect(safeHttpUrl('//x.test/a')).toBe('//x.test/a');
    for (const u of evil) expect(safeHttpUrl(u), u).toBeNull();
    expect(safeHttpUrl('http://[bad')).toBeNull();
  });
});
