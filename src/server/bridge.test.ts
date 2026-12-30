import type { AgentEvent, AnswerEvent, DialogEntry } from '../shared/types';
import { makeRng } from '../shared/testHelpers';
import { AgentBridge, MAX_TURN_REQUESTS, type NewAgentEvent } from './bridge';
import { isStoreError } from './paths';

const bridges: AgentBridge[] = [];
function make(opts: ConstructorParameters<typeof AgentBridge>[0] = {}): AgentBridge {
  const b = new AgentBridge(opts);
  bridges.push(b);
  return b;
}
afterEach(() => {
  for (const b of bridges.splice(0)) b.dispose();
  vi.useRealTimers();
});

function message(text: string): NewAgentEvent {
  return { type: 'message', text, instructions: `do ${text}` };
}

/** Resolve to 'pending' if the promise has not settled after the microtask queue drained. */
async function state<T>(p: Promise<T>): Promise<T | 'pending'> {
  return Promise.race([p, new Promise<'pending'>((r) => setImmediate(() => r('pending')))]);
}

function expectStoreError(fn: () => unknown, status: number, match?: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(isStoreError(caught), `expected StoreError ${status}, got ${String(caught)}`).toBe(true);
  expect((caught as { status: number }).status).toBe(status);
  if (match) expect((caught as Error).message).toMatch(match);
  expect(typeof (caught as { hint?: string }).hint).toBe('string');
}

describe('event queue', () => {
  it('enqueue assigns id + createdAt and peek returns copies in FIFO order', () => {
    const b = make();
    const a = b.enqueue(message('a'));
    const c = b.enqueue(message('c'));
    expect(a.id).toBeTruthy();
    expect(a.id).not.toBe(c.id);
    expect(Number.isNaN(Date.parse(a.createdAt))).toBe(false);
    const peeked = b.peek();
    expect(peeked.map((e) => (e as { text: string }).text)).toEqual(['a', 'c']);
    (peeked[0] as { text: string }).text = 'mutated';
    expect((b.peek()[0] as { text: string }).text).toBe('a');
    expect(b.pendingEvents).toBe(2);
  });

  it('wait returns the oldest queued event immediately and removes it', async () => {
    const b = make();
    b.enqueue(message('first'));
    b.enqueue(message('second'));
    const w = b.wait(1000);
    expect(await w.promise).toMatchObject({ type: 'message', text: 'first' });
    expect(b.pendingEvents).toBe(1);
    expect(await b.wait(1000).promise).toMatchObject({ text: 'second' });
    expect(b.pendingEvents).toBe(0);
  });

  it('a blocked wait receives an event queued later (event not left in the queue)', async () => {
    const b = make();
    const w = b.wait(60_000);
    expect(await state(w.promise)).toBe('pending');
    expect(b.presence().waiting).toBe(true);
    b.enqueue(message('late'));
    expect(await w.promise).toMatchObject({ text: 'late' });
    expect(b.pendingEvents).toBe(0);
    expect(b.presence().waiting).toBe(false);
  });

  it('serves concurrent waiters FIFO, one event each', async () => {
    const b = make();
    const w1 = b.wait(60_000);
    const w2 = b.wait(60_000);
    const w3 = b.wait(60_000);
    expect(b.waiting).toBe(3);
    b.enqueue(message('1'));
    b.enqueue(message('2'));
    expect(await w1.promise).toMatchObject({ text: '1' });
    expect(await w2.promise).toMatchObject({ text: '2' });
    expect(await state(w3.promise)).toBe('pending');
    expect(b.waiting).toBe(1);
    w3.cancel();
  });

  it('a cancelled waiter (connection closed) is dropped and the event stays queued for the next wait', async () => {
    const b = make();
    const w1 = b.wait(60_000);
    w1.cancel();
    expect(b.waiting).toBe(0);
    b.enqueue(message('kept'));
    expect(b.pendingEvents).toBe(1);
    expect(await state(w1.promise)).toBe('pending'); // never settles; nobody listens
    expect(await b.wait(10).promise).toMatchObject({ text: 'kept' });
  });

  it('skips waiters whose connection is no longer alive at delivery time', async () => {
    const b = make();
    let alive = true;
    const dead = b.wait(60_000, { alive: () => alive });
    const live = b.wait(60_000);
    alive = false;
    b.enqueue(message('x'));
    expect(await live.promise).toMatchObject({ text: 'x' });
    expect(await state(dead.promise)).toBe('pending');
    expect(b.waiting).toBe(0);
  });

  it('keeps the event queued when every waiter is dead', () => {
    const b = make();
    b.wait(60_000, { alive: () => false });
    b.enqueue(message('x'));
    expect(b.pendingEvents).toBe(1);
    expect(b.waiting).toBe(0);
  });

  it('cancel after delivery is a no-op', async () => {
    const b = make();
    const w = b.wait(60_000);
    b.enqueue(message('x'));
    await w.promise;
    w.cancel();
    expect(b.pendingEvents).toBe(0);
  });

  it('a graph change belongs to the last message the agent got; a message that did not arrive does not count', async () => {
    const b = make();
    expect(b.changeContext()).toEqual({ leftOut: false });
    const [one, two] = ['one', 'two'].map((text) => b.enqueue({ type: 'message', text, instructions: text }));
    expect(b.changeContext()).toEqual({ leftOut: false });
    await b.wait(60_000).promise;
    expect(b.changeContext()).toEqual({ messageId: one.id, leftOut: false });
    const got = await b.wait(60_000).promise;
    expect(b.changeContext().messageId).toBe(two.id);
    b.requeue(got);
    expect(b.changeContext().messageId).toBe(one.id);
  });

  it('requeue puts an undelivered event back at the front and hands it to a waiter', async () => {
    const b = make();
    b.enqueue(message('second'));
    const first = b.enqueue(message('first'));
    b.removeEvents((e) => e.id === first.id);
    b.requeue(first);
    expect(b.peek().map((e) => (e as { text: string }).text)).toEqual(['first', 'second']);
    b.removeEvents(() => true);
    const w = b.wait(60_000);
    b.requeue(first);
    expect(await w.promise).toMatchObject({ id: first.id });
  });

  it('removeEvents removes matching queued events and returns them', () => {
    const b = make();
    b.enqueue(message('a'));
    b.enqueue({ type: 'cancel', compileId: '20260101-000000', instructions: 'stop' });
    b.enqueue(message('b'));
    const removed = b.removeEvents((e) => e.type === 'message');
    expect(removed).toHaveLength(2);
    expect(b.peek().map((e) => e.type)).toEqual(['cancel']);
    expect(b.removeEvents(() => false)).toEqual([]);
  });

  it('wait(0) with an empty queue returns a timeout event without blocking', async () => {
    const b = make();
    const ev = await b.wait(0).promise;
    expect(ev.type).toBe('timeout');
    expect(ev.instructions).toMatch(/wait/);
    expect(b.waiting).toBe(0);
  });

  it('negative / NaN timeouts behave like 0', async () => {
    const b = make();
    expect((await b.wait(-5).promise).type).toBe('timeout');
    expect((await b.wait(Number.NaN).promise).type).toBe('timeout');
  });

  it('times out with a timeout event (fake timers)', async () => {
    vi.useFakeTimers();
    const b = make();
    const w = b.wait(5_000);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(await Promise.race([w.promise, Promise.resolve('pending')])).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    const ev = await w.promise;
    expect(ev.type).toBe('timeout');
    expect(b.waiting).toBe(0);
    // a later event is queued, not lost
    b.enqueue(message('after'));
    expect(b.pendingEvents).toBe(1);
  });

  it('shutdown resolves every waiter with a shutdown event and later waits return immediately', async () => {
    const b = make({ root: '/p/my proj' });
    const w1 = b.wait(60_000);
    const w2 = b.wait(60_000);
    b.shutdown();
    const [e1, e2] = await Promise.all([w1.promise, w2.promise]);
    expect(e1.type).toBe('shutdown');
    expect(e2.type).toBe('shutdown');
    expect(e1.id).not.toBe(e2.id);
    expect(e1.instructions).toContain('halugraph');
    expect((await b.wait(60_000).promise).type).toBe('shutdown');
    expect(b.closed).toBe(true);
    b.shutdown(); // idempotent
  });

  it('emits change for queue changes', () => {
    const b = make();
    const onChange = vi.fn();
    b.on('change', onChange);
    b.enqueue(message('x'));
    expect(onChange).toHaveBeenCalled();
    onChange.mockClear();
    b.removeEvents(() => true);
    expect(onChange).toHaveBeenCalled();
  });

  it('delivers exactly once under a burst of enqueues and waits', async () => {
    const b = make();
    const waits = Array.from({ length: 20 }, () => b.wait(60_000));
    for (let i = 0; i < 30; i++) b.enqueue(message(String(i)));
    const got = await Promise.all(waits.map((w) => w.promise));
    expect(got.map((e) => (e as { text: string }).text)).toEqual(Array.from({ length: 20 }, (_, i) => String(i)));
    expect(b.pendingEvents).toBe(10);
    const rest = await Promise.all(Array.from({ length: 10 }, () => b.wait(0).promise));
    expect(rest.map((e) => (e as { text: string }).text)).toEqual(Array.from({ length: 10 }, (_, i) => String(i + 20)));
  });
});

describe('presence', () => {
  it('starts disconnected', () => {
    const p = make().presence();
    expect(p).toMatchObject({ connected: false, waiting: false });
    expect(p.lastSeen).toBeUndefined();
  });

  it('hello sets the name and connects; touch keeps it connected for 90 s', async () => {
    vi.useFakeTimers();
    const b = make();
    b.hello('Claude ✨');
    expect(b.presence()).toMatchObject({ connected: true, waiting: false, name: 'Claude ✨' });
    await vi.advanceTimersByTimeAsync(89_000);
    expect(b.presence().connected).toBe(true);
    b.touch();
    await vi.advanceTimersByTimeAsync(89_000);
    expect(b.presence().connected).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(b.presence().connected).toBe(false);
    expect(b.presence().name).toBe('Claude ✨');
  });

  it('before any hello or wait, agent requests do not count (a stray ping / list is not an agent)', async () => {
    vi.useFakeTimers();
    const b = make();
    const onChange = vi.fn();
    b.on('change', onChange);
    b.touch();
    b.touch();
    expect(b.presence()).toEqual({ connected: false, waiting: false });
    expect(onChange).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    b.touch();
    expect(b.presence()).toEqual({ connected: false, waiting: false });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('after hello, agent activity keeps counting, also once the 90 s window lapsed', async () => {
    vi.useFakeTimers();
    const b = make();
    b.hello('A');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(b.presence().connected).toBe(false);
    b.touch();
    expect(b.presence()).toMatchObject({ connected: true, waiting: false, name: 'A' });
  });

  it.each([
    ['a blocking wait', (b: AgentBridge) => b.wait(60_000).cancel()],
    ['a wait with timeout 0', (b: AgentBridge) => void b.wait(0)],
    ['a wait that returns a queued event', (b: AgentBridge) => (b.enqueue(message('x')), void b.wait(60_000))],
  ])('%s counts like a hello (an agent resuming its loop after a server restart)', async (_label, doWait) => {
    vi.useFakeTimers();
    const b = make();
    b.touch();
    expect(b.presence().connected).toBe(false);
    doWait(b);
    expect(b.presence()).toMatchObject({ connected: true, waiting: false });
    expect(b.presence().lastSeen).toBeDefined();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(b.presence().connected).toBe(false);
    b.touch();
    expect(b.presence().connected).toBe(true);
  });

  it('hello without a name keeps a previous name; blank names are ignored', () => {
    const b = make();
    b.hello('A');
    b.hello();
    b.hello('   ');
    expect(b.presence().name).toBe('A');
  });

  it('a wait in progress keeps the agent connected beyond 90 s', async () => {
    vi.useFakeTimers();
    const b = make();
    b.touch();
    const w = b.wait(600_000);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(b.presence()).toMatchObject({ connected: true, waiting: true });
    w.cancel();
    // the end of a wait counts as agent activity (no flicker between two waits)
    expect(b.presence()).toMatchObject({ connected: true, waiting: false });
  });

  it('re-evaluates every 10 s and emits change when the agent drops', async () => {
    vi.useFakeTimers();
    const b = make();
    b.hello();
    const onChange = vi.fn();
    b.on('change', onChange);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(onChange).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(b.presence().connected).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('touch emits change when presence flips, not for every request', async () => {
    vi.useFakeTimers();
    const b = make();
    b.hello();
    await vi.advanceTimersByTimeAsync(100_000); // dropped (90 s window)
    expect(b.presence().connected).toBe(false);
    const onChange = vi.fn();
    b.on('change', onChange);
    b.touch();
    expect(b.presence().connected).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    b.touch();
    b.touch();
    expect(onChange).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(11_000); // lastSeen refresh is broadcast now and then
    b.touch();
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('dispose clears the re-evaluation timer (no timers left behind)', () => {
    vi.useFakeTimers();
    const b = make();
    expect(vi.getTimerCount()).toBe(1);
    b.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the re-evaluation timer does not keep the process alive', () => {
    const b = make();
    expect((b as unknown as { presenceTimer: NodeJS.Timeout }).presenceTimer.hasRef()).toBe(false);
  });
});

describe('statuses', () => {
  it('upserts by key keeping the original position, defaults to busy', () => {
    const b = make();
    const s = b.setStatus({ key: 'build', text: 'Bundling…' });
    expect(s).toMatchObject({ key: 'build', text: 'Bundling…', state: 'busy' });
    expect(s.progress).toBeUndefined();
    b.setStatus({ key: 'agent', text: 'Ready', state: 'idle' });
    b.setStatus({ key: 'build', text: 'Done', state: 'done', progress: 1 });
    expect(b.getState().statuses.map((x) => `${x.key}:${x.state}`)).toEqual(['build:done', 'agent:idle']);
  });

  it('clamps progress to 0..1 and drops a null progress', () => {
    const b = make();
    expect(b.setStatus({ key: 'a', text: 't', progress: 7 }).progress).toBe(1);
    expect(b.setStatus({ key: 'a', text: 't', progress: -1 }).progress).toBe(0);
    expect(b.setStatus({ key: 'a', text: 't', progress: null as unknown as number }).progress).toBeUndefined();
  });

  it('rejects invalid input with 400', () => {
    const b = make();
    expectStoreError(() => b.setStatus({ key: '', text: 't' }), 400, /key/);
    expectStoreError(() => b.setStatus({ key: 'k', text: 5 as unknown as string }), 400, /text/);
    expectStoreError(() => b.setStatus({ key: 'k', text: 't', state: 'sleepy' as never }), 400, /state/);
    expectStoreError(() => b.setStatus({ key: 'k', text: 't', progress: Number.NaN }), 400, /progress/);
    expectStoreError(() => b.setStatus({ key: 'k', text: 't', progress: '0.5' as unknown as number }), 400, /progress/);
    expectStoreError(() => b.setStatus(null as never), 400);
  });

  it('removeStatus reports whether something was removed', () => {
    const b = make();
    b.setStatus({ key: 'my key/x ✨', text: 't' });
    expect(b.removeStatus('my key/x ✨')).toBe(true);
    expect(b.removeStatus('my key/x ✨')).toBe(false);
    expect(b.getState().statuses).toEqual([]);
  });
});

describe('notifications and log', () => {
  it('notify stores the entry, emits notification + change, keeps the newest 50 (newest last)', () => {
    const b = make();
    const seen: unknown[] = [];
    b.on('notification', (n) => seen.push(n));
    for (let i = 0; i < 55; i++) b.notify({ message: `m${i}` });
    const list = b.getState().notifications;
    expect(list).toHaveLength(50);
    expect(list[0].message).toBe('m5');
    expect(list[49].message).toBe('m54');
    expect(seen).toHaveLength(55);
    expect(list[0]).toMatchObject({ level: 'info', source: 'agent' });
  });

  it('notify validates level and message; keeps title; server source', () => {
    const b = make();
    const n = b.notify({ message: 'Build ready 🎉', level: 'success', title: 'Compile', source: 'server' });
    expect(n).toMatchObject({ message: 'Build ready 🎉', level: 'success', title: 'Compile', source: 'server' });
    expectStoreError(() => b.notify({ message: '' }), 400, /message/);
    expectStoreError(() => b.notify({ message: '   ' }), 400, /message/);
    expectStoreError(() => b.notify({ message: 'x', level: 'loud' as never }), 400, /level/);
    expectStoreError(() => b.notify({ message: 'x', title: 3 as unknown as string }), 400, /title/);
  });

  it('log keeps the newest 500 oldest first; sources and levels', () => {
    const b = make();
    for (let i = 0; i < 510; i++) b.log({ text: `l${i}` });
    const log = b.getState().log;
    expect(log).toHaveLength(500);
    expect(log[0].text).toBe('l10');
    expect(log[499].text).toBe('l509');
    expect(b.log({ text: 'hi', level: 'debug', source: 'user' })).toMatchObject({ level: 'debug', source: 'user' });
    expectStoreError(() => b.log({ text: '' }), 400, /text/);
    expectStoreError(() => b.log({ text: 'x', level: 'verbose' as never }), 400, /level/);
  });
});

describe('diagnostics', () => {
  it('adds agent diagnostics with generated ids and defaults', () => {
    const b = make();
    const [d] = b.addDiagnostics([{ message: 'Cutoff too high', graph: 'main', node: 'app', compileId: 'c-test' }]);
    expect(d).toMatchObject({ message: 'Cutoff too high', severity: 'error', source: 'agent', code: 'agent-report', graph: 'main', node: 'app', compileId: 'c-test' });
    expect(d.id).toMatch(/^agent:/);
    expect(Number.isNaN(Date.parse(d.createdAt!))).toBe(false);
    const [e] = b.addDiagnostics([{ message: 'x', severity: 'warning', code: 'bad-cutoff' }], 'server');
    expect(e).toMatchObject({ severity: 'warning', code: 'bad-cutoff', source: 'server' });
    expect(e.id).not.toBe(d.id);
    expect(b.diagnostics()).toHaveLength(2);
  });

  it('keeps optional location fields and port by name or index', () => {
    const b = make();
    const [d] = b.addDiagnostics([
      { message: 'm', port: { side: 'output', index: 2, name: 'signal' }, nodeType: 'audio/osc', file: 'nodes/audio/osc.yaml', line: 3, column: 4 },
    ]);
    expect(d).toMatchObject({ port: { side: 'output', index: 2, name: 'signal' }, nodeType: 'audio/osc', file: 'nodes/audio/osc.yaml', line: 3, column: 4 });
    const [e] = b.addDiagnostics([{ message: 'm', port: { name: 'content' } as never }]);
    expect(e.port).toEqual({ side: 'input', index: -1, name: 'content' });
  });

  it('rejects invalid diagnostics atomically (nothing added)', () => {
    const b = make();
    expectStoreError(() => b.addDiagnostics([{ message: 'ok' }, { message: '' }]), 400, /message/);
    expectStoreError(() => b.addDiagnostics([{ message: 'x', severity: 'fatal' as never }]), 400, /severity/);
    expectStoreError(() => b.addDiagnostics([{ message: 'x', line: 0 }]), 400, /line/);
    expectStoreError(() => b.addDiagnostics([{ message: 'x', port: { side: 'left' } as never }]), 400, /port/);
    expectStoreError(() => b.addDiagnostics([{ message: 'x', port: { side: 'input' } as never }]), 400, /port/);
    expectStoreError(() => b.addDiagnostics([{ message: 'x', graph: 5 as never }]), 400, /graph/);
    expectStoreError(() => b.addDiagnostics('nope' as never), 400);
    expectStoreError(() => b.addDiagnostics([]), 400);
    expect(b.diagnostics()).toEqual([]);
  });

  it('clears all or by compile id, and dismisses by id', () => {
    const b = make();
    b.addDiagnostics([{ message: 'a', compileId: 'c1' }, { message: 'b', compileId: 'c2' }, { message: 'c' }]);
    expect(b.clearDiagnostics('c1').map((d) => d.message)).toEqual(['a']);
    expect(b.diagnostics().map((d) => d.message)).toEqual(['b', 'c']);
    const id = b.diagnostics()[0].id;
    expect(b.dismissDiagnostic(id)).toBe(true);
    expect(b.dismissDiagnostic(id)).toBe(false);
    expect(b.clearDiagnostics().map((d) => d.message)).toEqual(['c']);
    expect(b.clearDiagnostics()).toEqual([]);
  });

  it('caps stored diagnostics (oldest dropped)', () => {
    const b = make();
    for (let i = 0; i < 1005; i++) b.addDiagnostics([{ message: `d${i}` }]);
    const all = b.diagnostics();
    expect(all).toHaveLength(1000);
    expect(all[0].message).toBe('d5');
  });
});

describe('dialogs', () => {
  function ask(b: AgentBridge, extra: Partial<Parameters<AgentBridge['createDialog']>[0]> = {}): DialogEntry {
    return b.createDialog({ title: 'Question', markdown: 'Which colour?', actions: ['Red', 'Blue'], ...extra });
  }

  it('creates an open agent dialog with defaults', () => {
    const b = make();
    const d = b.createDialog({ title: 'Hi', markdown: '**bold**' });
    expect(d).toMatchObject({ title: 'Hi', markdown: '**bold**', actions: ['OK'], input: null, source: 'agent', state: 'open' });
    expect(b.getState().dialogs.map((x) => x.id)).toEqual([d.id]);
    expect(b.dialog(d.id)).toEqual(d);
  });

  it('keeps an input spec and validates the request', () => {
    const b = make();
    expect(b.createDialog({ title: 't', markdown: '', input: { placeholder: 'name', multiline: true, default: 'x' } }).input).toEqual({
      placeholder: 'name',
      multiline: true,
      default: 'x',
    });
    expect(b.createDialog({ title: 't', markdown: '', input: {} }).input).toEqual({});
    expectStoreError(() => b.createDialog({ title: '', markdown: '' }), 400, /title/);
    expectStoreError(() => b.createDialog({ title: 't', markdown: 5 as never }), 400, /markdown/);
    expectStoreError(() => b.createDialog({ title: 't', markdown: '', actions: [] }), 400, /action/);
    expectStoreError(() => b.createDialog({ title: 't', markdown: '', actions: ['ok', ''] }), 400, /action/);
    expectStoreError(() => b.createDialog({ title: 't', markdown: '', actions: 'ok' as never }), 400, /action/);
    expectStoreError(() => b.createDialog({ title: 't', markdown: '', input: 'yes' as never }), 400, /input/);
    expectStoreError(() => b.createDialog({ title: 't', markdown: '', input: { multiline: 'y' } as never }), 400, /input/);
  });

  it('dedupes action labels', () => {
    const b = make();
    expect(b.createDialog({ title: 't', markdown: '', actions: ['A', 'B', 'A'] }).actions).toEqual(['A', 'B']);
  });

  // *(Agent says)* spec §6.3: `kind` says how the UI presents the dialog — a question ("Agent asks") or a
  // message to read ("Agent says"). Without one, the server decides from the shape (older clients send none).
  it('kind: explicit "ask" / "say" is kept; without one, a dialog the artist can only acknowledge is a "say"', () => {
    const b = make();
    expect(b.createDialog({ title: 't', markdown: '', kind: 'say', actions: ['Yes', 'No'], input: {} }).kind).toBe('say');
    expect(b.createDialog({ title: 't', markdown: '', kind: 'ask' }).kind).toBe('ask');
    expect(b.createDialog({ title: 't', markdown: '', kind: null as never }).kind).toBe('say');
    // no kind: one button and no text field → nothing to decide → "say" (an older client's `dialog` / `ask --no-input`)
    expect(b.createDialog({ title: 't', markdown: '' }).kind).toBe('say');
    expect(b.createDialog({ title: 't', markdown: '', actions: ['OK'], input: null }).kind).toBe('say');
    expect(b.createDialog({ title: 't', markdown: '', actions: ['Got it ✨'] }).kind).toBe('say');
    expect(b.createDialog({ title: 't', markdown: '', actions: ['OK', 'OK'] }).kind).toBe('say'); // deduplicated first
    // a choice or a text field → a question
    expect(b.createDialog({ title: 't', markdown: '', actions: ['Yes', 'No'] }).kind).toBe('ask');
    expect(b.createDialog({ title: 't', markdown: '', actions: ['Submit'], input: {} }).kind).toBe('ask');
    expect(b.createDialog({ title: 't', markdown: '', input: { placeholder: 'name' } }).kind).toBe('ask');
  });

  it('kind: anything but "ask" / "say" is refused (400) with a hint, and creates nothing', () => {
    const b = make();
    for (const bad of ['Say', 'tell', '', 1, true, {}, ['say']]) {
      expectStoreError(() => b.createDialog({ title: 't', markdown: '', kind: bad as never }), 400, /kind/);
    }
    expect(b.openDialogs()).toEqual([]);
    let caught: unknown;
    try {
      b.createDialog({ title: 't', markdown: '', kind: 'tell' as never });
    } catch (e) {
      caught = e;
    }
    expect((caught as { hint?: string }).hint).toMatch(/"say".*"ask"/);
  });

  it('kind travels with the dialog: listed, read back, in the state and in its answer event', async () => {
    const b = make();
    const said = b.createDialog({ title: 'What I changed', markdown: 'x' });
    const asked = ask(b, { title: 'Pick' });
    expect(b.openDialogs().map((d) => d.kind)).toEqual(['say', 'ask']);
    expect(b.dialog(said.id)?.kind).toBe('say');
    expect(b.getState().dialogs.map((d) => d.kind)).toEqual(['say', 'ask']);
    b.answerDialog(said.id, 'OK');
    b.answerDialog(asked.id, 'Red');
    const [readEvent, answerEvent] = b.peek() as AnswerEvent[];
    expect(readEvent).toMatchObject({ type: 'answer', dialogId: said.id, kind: 'say', action: 'OK' });
    expect(answerEvent).toMatchObject({ type: 'answer', dialogId: asked.id, kind: 'ask', action: 'Red' });
    // a message that was read is no answer to continue with
    expect(readEvent.instructions).toContain('read your message "What I changed"');
    expect(b.inDialect(readEvent, 'mcp').instructions).toContain('read your message "What I changed"');
    expect(b.inDialect(readEvent, 'mcp').instructions).not.toContain('tools/cmd/halugraph-client');
    expect(answerEvent.instructions).toContain('answered your dialog "Pick"');
  });

  it('answer validates the action (400), unknown ids (404), closed dialogs (409)', () => {
    const b = make();
    const d = ask(b);
    expectStoreError(() => b.answerDialog(d.id, 'Green'), 400, /Green/);
    expectStoreError(() => b.answerDialog(d.id, 'Red', 5 as never), 400, /text/);
    expectStoreError(() => b.answerDialog('nope', 'Red'), 404);
    const answered = b.answerDialog(d.id, 'Red', 'crimson');
    expect(answered).toMatchObject({ state: 'answered', answer: { action: 'Red', text: 'crimson' } });
    expect(answered.answer!.answeredAt).toBeTruthy();
    expectStoreError(() => b.answerDialog(d.id, 'Blue'), 409);
    expect(b.getState().dialogs).toEqual([]);
    expect(b.dialog(d.id)?.state).toBe('answered');
  });

  it('delivers the answer to a blocked waiter and queues no event', async () => {
    const b = make();
    const d = ask(b);
    const w = b.waitDialog(d.id, 60_000);
    expect(await state(w.promise)).toBe('pending');
    b.answerDialog(d.id, 'Blue');
    expect(await w.promise).toMatchObject({ id: d.id, state: 'answered', answer: { action: 'Blue' } });
    expect(b.pendingEvents).toBe(0);
  });

  it('delivers to every blocked waiter of the dialog', async () => {
    const b = make();
    const d = ask(b);
    const w1 = b.waitDialog(d.id, 60_000);
    const w2 = b.waitDialog(d.id, 60_000);
    b.answerDialog(d.id, 'Red');
    expect((await w1.promise).state).toBe('answered');
    expect((await w2.promise).state).toBe('answered');
    expect(b.pendingEvents).toBe(0);
  });

  it('queues an answer event when nobody is waiting (e.g. the ask timed out)', async () => {
    const b = make();
    const d = ask(b, { title: 'Pick' });
    const w = b.waitDialog(d.id, 60_000);
    w.cancel(); // the client gave up
    b.answerDialog(d.id, 'Blue', 'navy');
    const [ev] = b.peek() as AnswerEvent[];
    expect(ev).toMatchObject({ type: 'answer', dialogId: d.id, title: 'Pick', action: 'Blue', text: 'navy' });
    expect(ev.instructions).toContain('Blue');
    const delivered = await b.wait(0).promise;
    expect(delivered.id).toBe(ev.id);
  });

  it('queues an answer event when every waiter is dead at delivery time', () => {
    const b = make();
    const d = ask(b);
    b.waitDialog(d.id, 60_000, { alive: () => false });
    b.answerDialog(d.id, 'Red');
    expect(b.peek().map((e) => e.type)).toEqual(['answer']);
  });

  it('waitDialog on a closed dialog resolves immediately; 404 for unknown ids', async () => {
    const b = make();
    const d = ask(b);
    b.answerDialog(d.id, 'Red');
    expect((await b.waitDialog(d.id, 60_000).promise).state).toBe('answered');
    expectStoreError(() => b.waitDialog('missing', 10), 404);
  });

  it('waitDialog times out returning the still-open dialog (fake timers)', async () => {
    vi.useFakeTimers();
    const b = make();
    const d = ask(b);
    const w = b.waitDialog(d.id, 2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await w.promise).state).toBe('open');
    // nobody waits any more → the answer becomes an event
    b.answerDialog(d.id, 'Red');
    expect(b.pendingEvents).toBe(1);
  });

  it('waitDialog(0) returns the current dialog at once', async () => {
    const b = make();
    const d = ask(b);
    expect((await b.waitDialog(d.id, 0).promise).state).toBe('open');
  });

  it('cancel closes the dialog, releases waiters and queues nothing; idempotent', async () => {
    const b = make();
    const d = ask(b);
    const w = b.waitDialog(d.id, 60_000);
    expect(b.cancelDialog(d.id).state).toBe('cancelled');
    expect((await w.promise).state).toBe('cancelled');
    expect(b.cancelDialog(d.id).state).toBe('cancelled');
    expect(b.pendingEvents).toBe(0);
    expect(b.getState().dialogs).toEqual([]);
    expectStoreError(() => b.cancelDialog('missing'), 404);
    const answered = ask(b);
    b.answerDialog(answered.id, 'Red');
    expect(b.cancelDialog(answered.id).state).toBe('answered');
  });

  it('shutdown releases dialog waiters with the dialog as it is', async () => {
    const b = make();
    const d = ask(b);
    const w = b.waitDialog(d.id, 60_000);
    b.shutdown();
    expect((await w.promise).state).toBe('open');
    expect((await b.waitDialog(d.id, 60_000).promise).state).toBe('open');
  });

  it('lists open dialogs oldest first and forgets old closed ones beyond the cap', () => {
    const b = make();
    const first = ask(b);
    const second = ask(b);
    expect(b.getState().dialogs.map((d) => d.id)).toEqual([first.id, second.id]);
    const closed: string[] = [];
    for (let i = 0; i < 205; i++) {
      const d = ask(b);
      b.cancelDialog(d.id);
      closed.push(d.id);
    }
    expect(b.dialog(closed[0])).toBeUndefined();
    expect(b.dialog(closed[204])).toBeDefined();
    expect(b.dialog(first.id)).toBeDefined(); // open dialogs are never forgotten
  });
});

describe('getState', () => {
  it('returns the bridge part of ServerState as copies', () => {
    const b = make();
    b.enqueue(message('x'));
    b.setStatus({ key: 'k', text: 't' });
    const s = b.getState();
    expect(Object.keys(s).sort()).toEqual(['agent', 'diagnostics', 'dialogs', 'log', 'notifications', 'pendingEvents', 'statuses', 'tasks']);
    expect(s.pendingEvents).toBe(1);
    s.statuses[0].text = 'mutated';
    expect(b.getState().statuses[0].text).toBe('t');
  });

  it('every mutation emits change', () => {
    const b = make();
    const onChange = vi.fn();
    b.on('change', onChange);
    const d = b.createDialog({ title: 't', markdown: '' });
    b.answerDialog(d.id, 'OK');
    b.setStatus({ key: 'k', text: 't' });
    b.removeStatus('k');
    b.notify({ message: 'm' });
    b.log({ text: 'l' });
    b.addDiagnostics([{ message: 'x' }]);
    b.clearDiagnostics();
    expect(onChange.mock.calls.length).toBeGreaterThanOrEqual(9);
  });
});

describe('typing of queued events', () => {
  it('keeps the event-specific fields', () => {
    const b = make();
    const ev: AgentEvent = b.enqueue({
      type: 'compile',
      compileId: '20260928-120000',
      graph: 'main',
      paths: { root: 'r', input: 'i', app: 'a', build: 'b', latest: 'l', plan: 'p', log: 'g' },
      diagnostics: [],
      previewUrl: '/preview/20260928-120000/',
      instructions: 'compile!',
    });
    expect(ev).toMatchObject({ type: 'compile', compileId: '20260928-120000', graph: 'main' });
  });
});

describe('(M6) presence over MCP: transport, the open pipe, a cancel that is no activity', () => {
  it('transport: absent until the first hello / wait, then the transport of the last one (touch keeps it)', () => {
    const b = make();
    expect(b.presence().transport).toBeUndefined();
    b.touch();
    expect(b.presence().transport).toBeUndefined();
    b.hello('Claude Code');
    expect(b.presence().transport).toBe('cli');
    b.hello('Claude Code', 'mcp');
    expect(b.presence().transport).toBe('mcp');
    b.touch();
    expect(b.presence().transport).toBe('mcp');
    void b.wait(0);
    expect(b.presence().transport).toBe('cli');
    void b.wait(0, { transport: 'mcp' });
    expect(b.presence().transport).toBe('mcp');
  });

  it('wait({ name }) names an unnamed agent (an MCP client resuming without hello); a known name is kept; blanks are ignored', async () => {
    const b = make();
    void b.wait(0, { transport: 'mcp', name: '  ' });
    expect(b.presence().name).toBeUndefined();
    const onChange = vi.fn();
    b.on('change', onChange);
    void b.wait(0, { transport: 'mcp', name: ' Claude Code ' });
    expect(b.presence().name).toBe('Claude Code');
    expect(onChange).toHaveBeenCalled();
    void b.wait(0, { transport: 'mcp', name: 'Other' });
    expect(b.presence().name).toBe('Claude Code');
    const c = make();
    c.enqueue(message('queued'));
    expect((await c.wait(0, { name: 'Codex' }).promise).type).toBe('message'); // named on the "event at once" path too
    expect(c.presence().name).toBe('Codex');
  });

  it('two agents at once: a known client that waits names the presence, and each keeps its own timeout text', async () => {
    const b = make();
    b.hello('Claude Code', 'mcp', 'mcp:1');
    b.hello('Codex');
    const codexText = (await b.wait(0).promise).instructions;
    expect(codexText).toContain('wait --timeout 280');
    void b.wait(0, { transport: 'mcp', consumer: 'mcp:1', name: 'Claude Code', known: true });
    expect(b.presence()).toMatchObject({ name: 'Claude Code', transport: 'mcp' });
    expect((await b.wait(0).promise).instructions).toBe(codexText);
    expect(b.presence()).toMatchObject({ name: 'Codex', transport: 'cli' });
    // the same for a wait that blocks while the other one waits
    vi.useFakeTimers();
    const blocked = b.wait(1000);
    void b.wait(0, { transport: 'mcp', consumer: 'mcp:1', name: 'Claude Code', known: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await blocked.promise).instructions).toBe(codexText);
  });

  it('a change of transport is broadcast', () => {
    const b = make();
    b.hello('A');
    const onChange = vi.fn();
    b.on('change', onChange);
    b.touch(); // nothing new
    expect(onChange).not.toHaveBeenCalled();
    b.hello(undefined, 'mcp');
    expect(onChange).toHaveBeenCalled();
  });

  it('a presence hold (an MCP pipe that greeted) keeps the agent connected past 90 s; releasing falls back to the 90 s rule', async () => {
    vi.useFakeTimers();
    const b = make();
    b.hello('A', 'mcp');
    const release = b.holdPresence();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(b.presence()).toMatchObject({ connected: true, waiting: false, transport: 'mcp' });
    const onChange = vi.fn();
    b.on('change', onChange);
    release();
    release(); // idempotent
    expect(b.presence().connected).toBe(false); // the last request is long ago: gone at once
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('two holds: connected until both are released; the last release drops an MCP agent at once, even right after activity', async () => {
    vi.useFakeTimers();
    const b = make();
    b.hello('A', 'mcp');
    const r1 = b.holdPresence();
    const r2 = b.holdPresence();
    await vi.advanceTimersByTimeAsync(200_000);
    r1();
    expect(b.presence().connected).toBe(true);
    b.touch(); // a tool call a moment before the pipe closed
    const onChange = vi.fn();
    b.on('change', onChange);
    r2();
    // the agent's last pipe closed: it is gone — no 90 s of "ready" for an agent that quit (spec §6.5)
    expect(b.presence()).toMatchObject({ connected: false, waiting: false, name: 'A', transport: 'mcp' });
    expect(onChange).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000); // the 10 s timer does not bring it back
    expect(b.presence().connected).toBe(false);
  });

  it('after that drop the agent\'s next request connects it again (touch, hello, wait)', () => {
    for (const next of [(b: AgentBridge) => b.touch(), (b: AgentBridge) => b.hello(undefined, 'mcp'), (b: AgentBridge) => void b.wait(0, { transport: 'mcp' })]) {
      const b = make();
      b.hello('A', 'mcp');
      b.holdPresence()();
      expect(b.presence().connected).toBe(false);
      next(b);
      expect(b.presence().connected, String(next)).toBe(true);
    }
  });

  it('a CLI hello or wait after the MCP greeting: the release falls back to the 90 s window (that agent talks over HTTP)', async () => {
    vi.useFakeTimers();
    for (const cli of [(b: AgentBridge) => b.hello('A'), (b: AgentBridge) => void b.wait(0)]) {
      const b = make();
      b.hello('A', 'mcp');
      const release = b.holdPresence();
      cli(b);
      release();
      expect(b.presence()).toMatchObject({ connected: true, transport: 'cli' });
      await vi.advanceTimersByTimeAsync(91_000);
      expect(b.presence().connected).toBe(false);
    }
  });

  it('a CLI wait still blocked when the last MCP pipe closes keeps the agent connected (it is waiting); its end is activity', async () => {
    vi.useFakeTimers();
    const b = make();
    const cliWait = b.wait(60_000); // started before the MCP greeting
    b.hello('A', 'mcp');
    b.holdPresence()();
    expect(b.presence()).toMatchObject({ connected: true, waiting: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await cliWait.promise).type).toBe('timeout');
    expect(b.presence()).toMatchObject({ connected: true, waiting: false });
  });

  it('a hold re-evaluated by the 10 s timer: dropping only after the release', async () => {
    vi.useFakeTimers();
    const b = make();
    b.hello('A', 'mcp');
    const release = b.holdPresence();
    const onChange = vi.fn();
    b.on('change', onChange);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(onChange).not.toHaveBeenCalled();
    release();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('cancel({ activity: false }) withdraws a wait without counting as agent activity (the pipe closed)', async () => {
    vi.useFakeTimers();
    const b = make();
    const w = b.wait(600_000, { transport: 'mcp' });
    await vi.advanceTimersByTimeAsync(200_000);
    w.cancel({ activity: false });
    expect(b.presence()).toMatchObject({ connected: false, waiting: false });
    const w2 = b.wait(600_000);
    await vi.advanceTimersByTimeAsync(200_000);
    w2.cancel();
    expect(b.presence().connected).toBe(true); // a plain cancel is activity, as before
  });
});

describe('(M6) event texts per dialect', () => {
  it('enqueue with an mcp text: inDialect gives a copy with it; the cli text stays the event\'s own', async () => {
    const b = make();
    const e = b.enqueue(message('x'), { mcpInstructions: 'mcp: do x' });
    expect(e.instructions).toBe('do x');
    expect(b.inDialect(e, 'mcp').instructions).toBe('mcp: do x');
    expect(b.inDialect(e, 'cli').instructions).toBe('do x');
    expect(b.inDialect(e, 'mcp')).not.toBe(e);
    const got = await b.wait(0).promise;
    expect(got.instructions).toBe('do x');
    expect(b.inDialect(got, 'mcp').instructions).toBe('mcp: do x');
  });

  it('an event without an mcp text keeps its cli text; peek is unchanged', () => {
    const b = make();
    const e = b.enqueue(message('y'));
    expect(b.inDialect(e, 'mcp').instructions).toBe('do y');
    expect(b.peek()[0].instructions).toBe('do y');
  });

  it('timeout and shutdown events are written for the dialect; answer events get both texts', async () => {
    const b = make({ root: '/home/a b' });
    b.hello('Codex');
    const timeout = await b.wait(0).promise;
    expect(timeout.instructions).toContain('tools/cmd/halugraph-client wait --timeout 280');
    expect(b.inDialect(timeout, 'mcp').instructions).toMatch(/^Nothing happened\. Call wait_for_event again/);
    const d = b.createDialog({ title: 'Q', markdown: '' });
    b.answerDialog(d.id, 'OK', 'fine');
    const answer = b.peek()[0];
    expect(answer.instructions).toContain('tools/cmd/halugraph-client');
    expect(b.inDialect(answer, 'mcp').instructions).toContain('wait_for_event');
    expect(b.inDialect(answer, 'mcp').instructions).not.toContain('tools/cmd/halugraph-client');
    b.shutdown();
    const shutdown = await b.wait(10).promise;
    expect(b.inDialect(shutdown, 'mcp').instructions).toContain('do not call wait_for_event again');
    expect(b.inDialect(shutdown, 'mcp').instructions).toContain("'/home/a b'");
  });

  it('(OpenCode) a CLI hello --name OpenCode: the timeout event tells it to wait with its bash tool timeout (600000 ms); a blank hello keeps it', async () => {
    const b = make();
    b.hello('OpenCode');
    const timeout = await b.wait(0).promise;
    expect(timeout.instructions).toBe('Nothing happened. Call tools/cmd/halugraph-client wait again right now (bash tool timeout 600000 ms). Do not change your status and do not log anything.');
    expect(b.inDialect(timeout, 'mcp').instructions).toMatch(/^Nothing happened\. Call wait_for_event again/);
    b.hello();
    expect((await b.wait(0).promise).instructions).toContain('(bash tool timeout 600000 ms)');
    b.hello('Codex');
    expect((await b.wait(0).promise).instructions).toContain('tools/cmd/halugraph-client wait --timeout 280');
    b.hello('Fake OpenCode'); // the e2e fake's name
    expect((await b.wait(0).promise).instructions).toContain('(bash tool timeout 600000 ms)');
  });

  it('noEvent(): what a wait that ends without an event returns — a fresh timeout event (shutdown once shut down) — touching neither the queue nor the presence', async () => {
    const b = make();
    b.hello('Codex');
    b.enqueue(message('stays'));
    const presence = b.presence();
    const changes: unknown[] = [];
    b.on('change', () => changes.push(1));
    const a = b.noEvent();
    const c = b.noEvent();
    expect(a).toMatchObject({ type: 'timeout', id: expect.stringMatching(/^ev-/), createdAt: expect.any(String) });
    expect(a.id).not.toBe(c.id);
    expect(b.peek()).toEqual([expect.objectContaining({ text: 'stays' })]);
    expect(b.presence()).toEqual(presence);
    expect(changes).toEqual([]);
    b.removeEvents(() => true);
    const real = await b.wait(0).promise; // what a wait that found nothing returns
    expect(real.type).toBe('timeout');
    expect(a.instructions).toBe(real.instructions);
    expect(b.inDialect(a, 'mcp').instructions).toMatch(/^Nothing happened\. Call wait_for_event again/);
    b.shutdown();
    expect(b.noEvent().type).toBe('shutdown');
    expect(b.inDialect(b.noEvent(), 'mcp').instructions).toContain('do not call wait_for_event again');
  });

  it('a requeued event keeps its mcp text; removed events forget it', async () => {
    const b = make();
    const e = b.enqueue(message('z'), { mcpInstructions: 'mcp z' });
    const got = await b.wait(0).promise;
    b.requeue(got);
    expect(b.inDialect(b.peek()[0], 'mcp').instructions).toBe('mcp z');
    b.removeEvents((x) => x.id === e.id);
    expect(b.inDialect(e, 'mcp').instructions).toBe('do z');
  });

  it('the mcp texts kept are bounded (oldest forgotten first)', () => {
    const b = make();
    const first = b.enqueue(message('0'), { mcpInstructions: 'mcp 0' });
    for (let i = 1; i <= 1000; i++) b.enqueue(message(String(i)), { mcpInstructions: `mcp ${i}` });
    expect(b.inDialect(first, 'mcp').instructions).toBe('do 0');
    expect(b.inDialect(b.peek()[1000], 'mcp').instructions).toBe('mcp 1000');
  });
});

describe('(M6) log entries are announced', () => {
  it("'log' carries a copy of each new entry", () => {
    const b = make();
    const seen: unknown[] = [];
    b.on('log', (e) => seen.push(e));
    const entry = b.log({ text: 'hello', source: 'server' });
    expect(seen).toEqual([entry]);
    (seen[0] as { text: string }).text = 'changed';
    expect(b.getState().log[0].text).toBe('hello');
  });
});

describe('(M6) an answer that could not be delivered becomes an answer event — exactly once', () => {
  it('a read of a dialog that was already answered (its answer event queued or taken) is no delivery: its failure queues nothing', async () => {
    const b = make();
    const d = b.createDialog({ title: 'Q', markdown: '' });
    b.answerDialog(d.id, 'OK'); // nobody waits: the answer event is queued
    expect((await b.wait(0).promise).type).toBe('answer'); // … and the agent took it
    const read = b.waitDialog(d.id, 5000); // a later dialog_wait sees the closed dialog at once
    expect((await read.promise).state).toBe('answered');
    expect(b.answerUndelivered(d.id)).toBe(false); // that read's call was cancelled: the answer was delivered already
    expect(b.pendingEvents).toBe(0);
    const e = b.createDialog({ title: 'Q2', markdown: '' });
    b.answerDialog(e.id, 'OK'); // queued, not yet taken
    expect(b.answerUndelivered(e.id)).toBe(false);
    expect(b.peek().filter((x) => x.type === 'answer' && x.dialogId === e.id)).toHaveLength(1);
  });

  it('two waiters got the answer: one failing delivery queues nothing (the other delivered it); both failing queue one event', async () => {
    const b = make();
    const d = b.createDialog({ title: 'Q', markdown: '' });
    const w1 = b.waitDialog(d.id, 5000);
    const w2 = b.waitDialog(d.id, 5000);
    b.answerDialog(d.id, 'OK', 'x');
    await Promise.all([w1.promise, w2.promise]);
    expect(b.answerUndelivered(d.id)).toBe(false);
    expect(b.pendingEvents).toBe(0);
    expect(b.answerUndelivered(d.id)).toBe(true);
    expect(b.answerUndelivered(d.id)).toBe(false);
    expect(b.peek()).toEqual([expect.objectContaining({ type: 'answer', dialogId: d.id, text: 'x' })]);
  });
});

describe('(M6) an answer that could not be delivered becomes an answer event', () => {
  it('answerUndelivered queues the answer event (both dialects) once; nothing for open or cancelled dialogs', async () => {
    const b = make();
    const d = b.createDialog({ title: 'Q', markdown: '', input: {} });
    expect(b.answerUndelivered(d.id)).toBe(false); // still open
    const w = b.waitDialog(d.id, 5000);
    b.answerDialog(d.id, 'OK', 'blue'); // a live waiter got it: no event
    expect((await w.promise).state).toBe('answered');
    expect(b.pendingEvents).toBe(0);
    expect(b.answerUndelivered(d.id)).toBe(true); // … but that waiter's call could not deliver it
    expect(b.answerUndelivered(d.id)).toBe(false); // once
    const [event] = b.peek();
    expect(event).toMatchObject({ type: 'answer', dialogId: d.id, action: 'OK', text: 'blue' });
    expect(b.inDialect(event, 'mcp').instructions).toContain('wait_for_event');
    const c = b.createDialog({ title: 'C', markdown: '' });
    b.cancelDialog(c.id);
    expect(b.answerUndelivered(c.id)).toBe(false);
    expect(b.answerUndelivered('dlg-unknown')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// *(compile updates, spec §6.4)* the agent's log lines are tied to the compile it is working on
// ---------------------------------------------------------------------------

describe('compile updates (spec §6.4)', () => {
  const X = '20261002-101500';
  const Y = '20261002-103000';
  const compileEvent = (id: string): NewAgentEvent => ({
    type: 'compile',
    compileId: id,
    graph: 'examples/synth',
    paths: { root: `agents/compiles/${id}`, input: `agents/compiles/${id}/input`, app: `agents/compiles/${id}/app`, build: `agents/compiles/build/${id}`, latest: 'agents/compiles/build/latest', plan: `agents/compiles/${id}/plan.md`, log: `agents/compiles/${id}/build.log` },
    diagnostics: [],
    previewUrl: `/preview/${id}/`,
    instructions: `compile ${id}`,
  });
  const cancelEvent = (id: string): NewAgentEvent => ({ type: 'cancel', compileId: id, instructions: `stop ${id}` });
  /** The compile an agent line written now is tied to (undefined: none). */
  const tagOf = (b: AgentBridge): string | undefined => b.log({ text: 'an update', source: 'agent' }).compileId;

  it('setAgentCompile: agent lines carry compileId — in the entry, getState().log and the log event; none without; a later id wins', () => {
    const b = make();
    const seen: { compileId?: string }[] = [];
    b.on('log', (e) => seen.push(e));
    expect(b.log({ text: 'before', source: 'agent' })).not.toHaveProperty('compileId');
    b.setAgentCompile(X);
    const entry = b.log({ text: 'Planned 9 nodes — 7 reused, 2 new; writing the 2 new ones next', source: 'agent' });
    expect(entry).toMatchObject({ source: 'agent', compileId: X });
    expect(b.getState().log.at(-1)).toEqual(entry);
    expect(seen.at(-1)).toEqual(entry);
    expect(b.log({ text: 'default source' }).compileId).toBe(X); // an input without a source is the agent's
    b.setAgentCompile(Y);
    expect(tagOf(b)).toBe(Y);
  });

  it('delivery sets it: a compile event taken from the queue (wait finds it queued)', async () => {
    const b = make();
    b.enqueue(compileEvent(X));
    expect(tagOf(b)).toBeUndefined(); // queued, not delivered
    expect(await b.wait(1000).promise).toMatchObject({ type: 'compile', compileId: X });
    expect(tagOf(b)).toBe(X);
  });

  it('delivery sets it: a blocked wait that receives a compile event (dispatch)', async () => {
    const b = make();
    const w = b.wait(60_000);
    expect(tagOf(b)).toBeUndefined();
    b.enqueue(compileEvent(X));
    expect(await w.promise).toMatchObject({ compileId: X });
    expect(tagOf(b)).toBe(X);
  });

  it('delivery of a cancel event does not tie, on either path: its compile has ended, so the agent’s “stopped” line is an ordinary line', async () => {
    const b = make();
    b.setAgentCompile(X);
    b.enqueue(cancelEvent(X));
    expect((await b.wait(1000).promise).type).toBe('cancel');
    expect(tagOf(b)).toBeUndefined();
    const w = b.wait(60_000);
    b.enqueue(cancelEvent(Y));
    expect((await w.promise).type).toBe('cancel');
    expect(tagOf(b)).toBeUndefined();
  });

  it('compileEnded(X) unties the agent’s lines from X (done, cancelled); another compile’s tie stays; idempotent', async () => {
    const b = make();
    b.setAgentCompile(X);
    b.compileEnded(Y);
    expect(tagOf(b)).toBe(X);
    b.compileEnded(X);
    expect(tagOf(b)).toBeUndefined();
    b.compileEnded(X);
    expect(tagOf(b)).toBeUndefined();
    // a tie set by the delivery of X's compile event ends the same way
    b.enqueue(compileEvent(X));
    const got = await b.wait(1000).promise;
    expect(tagOf(b)).toBe(X);
    b.compileEnded(X);
    expect(tagOf(b)).toBeUndefined();
    b.requeue(got); // a requeue after the end changes nothing
    expect(tagOf(b)).toBeUndefined();
  });

  it('delivering anything else leaves it cleared: message, answer, timeout (0 ms and timer), shutdown', async () => {
    vi.useFakeTimers();
    const b = make();
    b.setAgentCompile(X);
    b.enqueue(message('hi'));
    expect((await b.wait(1000).promise).type).toBe('message');
    expect(tagOf(b)).toBeUndefined();
    const d = b.createDialog({ title: 'Q', markdown: '' });
    b.answerDialog(d.id, 'OK'); // nobody waits: an answer event
    b.setAgentCompile(X);
    expect((await b.wait(1000).promise).type).toBe('answer');
    expect(tagOf(b)).toBeUndefined();
    b.setAgentCompile(X);
    expect((await b.wait(0).promise).type).toBe('timeout');
    expect(tagOf(b)).toBeUndefined();
    b.setAgentCompile(X);
    const timed = b.wait(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await timed.promise).type).toBe('timeout');
    expect(tagOf(b)).toBeUndefined();
    b.setAgentCompile(X);
    const blocked = b.wait(60_000);
    b.shutdown();
    expect((await blocked.promise).type).toBe('shutdown');
    expect(tagOf(b)).toBeUndefined();
    b.setAgentCompile(X);
    expect((await b.wait(1000).promise).type).toBe('shutdown'); // a wait after shutdown begins too
    expect(tagOf(b)).toBeUndefined();
  });

  it('a wait that begins clears it — also one that then blocks and is withdrawn; hello clears it', async () => {
    const b = make();
    b.setAgentCompile(X);
    const w = b.wait(60_000);
    expect(tagOf(b)).toBeUndefined();
    w.cancel();
    expect(tagOf(b)).toBeUndefined();
    b.setAgentCompile(X);
    b.hello('Claude Code');
    expect(tagOf(b)).toBeUndefined();
    b.enqueue(compileEvent(X));
    await b.wait(1000).promise;
    b.hello();
    expect(tagOf(b)).toBeUndefined();
  });

  it('requeue of the delivered event clears it (the agent never got it); the next delivery sets it again', async () => {
    const b = make();
    b.enqueue(compileEvent(X));
    const got = await b.wait(1000).promise;
    expect(tagOf(b)).toBe(X);
    b.requeue(got);
    expect(tagOf(b)).toBeUndefined();
    expect(b.peek().map((e) => e.id)).toEqual([got.id]);
    const again = b.wait(60_000);
    expect(await again.promise).toMatchObject({ id: got.id });
    expect(tagOf(b)).toBe(X);
  });

  it('requeue into a newer blocked wait (an MCP call superseded at that moment): delivered again, set again', async () => {
    const b = make();
    b.enqueue(compileEvent(X));
    const got = await b.wait(1000).promise;
    const w = b.wait(60_000); // the newer call began: cleared
    expect(tagOf(b)).toBeUndefined();
    b.requeue(got); // the older call could not deliver it: straight into the blocked wait
    expect((await w.promise).id).toBe(got.id);
    expect(tagOf(b)).toBe(X);
  });

  it('requeue of another event, or after start / progress replaced the association, leaves it', async () => {
    const b = make();
    b.enqueue(compileEvent(X));
    const got = await b.wait(1000).promise;
    b.enqueue(message('other'));
    const other = b.removeEvents((e) => e.type === 'message')[0];
    b.requeue(other);
    expect(tagOf(b)).toBe(X);
    b.removeEvents(() => true);
    b.setAgentCompile(X); // compile start of X after the delivery: no longer tied to the event
    b.requeue(got);
    expect(tagOf(b)).toBe(X);
    b.removeEvents(() => true);
    b.setAgentCompile(Y);
    b.enqueue(compileEvent(X));
    const second = await b.wait(1000).promise;
    expect(tagOf(b)).toBe(X);
    b.setAgentCompile(Y);
    b.requeue(second);
    expect(tagOf(b)).toBe(Y);
  });

  it('sources: user lines never carry it, server lines only when the caller names the compile, an agent cannot set it', () => {
    const b = make();
    b.setAgentCompile(X);
    expect(b.log({ text: 'make it blue', source: 'user' })).not.toHaveProperty('compileId');
    expect(b.log({ text: 'Compile requested', source: 'user', compileId: Y } as never)).not.toHaveProperty('compileId');
    expect(b.log({ text: 'Agent connected', source: 'server' })).not.toHaveProperty('compileId');
    expect(b.log({ text: `Compile ${Y} of main requested`, source: 'server', compileId: Y })).toMatchObject({ source: 'server', compileId: Y });
    expect(b.log({ text: 'blank id', source: 'server', compileId: '' })).not.toHaveProperty('compileId');
    // an agent's own compileId is ignored: the association (or nothing) wins
    expect(b.log({ text: 'mine', source: 'agent', compileId: Y } as never).compileId).toBe(X);
    b.hello();
    expect(b.log({ text: 'mine', source: 'agent', compileId: Y } as never)).not.toHaveProperty('compileId');
  });

  it('the text is stored unchanged (unicode, an em dash, a line break, 5 000 characters) and nothing is merged', () => {
    const b = make();
    b.setAgentCompile(X);
    const texts = ['Planned 9 nodes — 7 reused, 2 new; the drums 🥁 next ✨', 'line one\nline two', 'x'.repeat(5000)];
    for (const text of texts) expect(b.log({ text, source: 'agent' })).toMatchObject({ text, compileId: X });
    b.log({ text: 'same line', source: 'agent' });
    b.log({ text: 'same line', source: 'agent' });
    const log = b.getState().log;
    expect(log.map((e) => e.text)).toEqual([...texts, 'same line', 'same line']);
    expect(new Set(log.map((e) => e.id)).size).toBe(log.length);
  });
});

describe('(agent compiles) turns per consumer (spec §5.6 “Compiles the agent requests”)', () => {
  const X = '20261003-101500';
  const Y = '20261003-103000';
  const compileEvent = (id: string): NewAgentEvent => ({
    type: 'compile',
    compileId: id,
    graph: 'main',
    paths: { root: `agents/compiles/${id}`, input: `agents/compiles/${id}/input`, app: `agents/compiles/${id}/app`, build: `agents/compiles/build/${id}`, latest: 'agents/compiles/build/latest', plan: `agents/compiles/${id}/plan.md`, log: `agents/compiles/${id}/build.log` },
    diagnostics: [],
    previewUrl: `/preview/${id}/`,
    instructions: `compile ${id}`,
  });
  const typed = (text: string): NewAgentEvent => ({ type: 'message', text, instructions: `do ${text}` });
  const generated = (text: string, origin: 'problems' | 'review'): NewAgentEvent => ({ type: 'message', text, origin, instructions: `do ${text}` });
  /** The turn's message id, or null. */
  const turnOf = (b: AgentBridge, consumer?: string) => b.turn(consumer)?.messageId ?? null;

  it('the default consumer is the command line ("cli"); nothing before any delivery, after hello or at start', () => {
    const b = make();
    expect(b.turn()).toBeNull();
    expect(b.turn('cli')).toBeNull();
    expect(b.turn('mcp:1')).toBeNull();
    expect(b.workingOn()).toBeNull();
    b.hello('Claude Code');
    expect(b.turn()).toBeNull();
  });

  it('a typed message taken from the queue opens the turn of the consumer that waited (its id, origin none, first line, no requests)', async () => {
    const b = make();
    const ev = b.enqueue(typed('make the title pink and compile\nthanks ✨'));
    expect(turnOf(b)).toBeNull(); // queued, not delivered
    await b.wait(1000).promise;
    expect(b.turn()).toEqual({ messageId: ev.id, firstLine: 'make the title pink and compile', requested: [], userCompiles: [] });
    expect(b.turn('mcp:1')).toBeNull();
  });

  it('a typed message dispatched to a blocked wait opens the turn of that waiter’s consumer (an MCP session)', async () => {
    const b = make();
    const w = b.wait(60_000, { transport: 'mcp', consumer: 'mcp:7' });
    const ev = b.enqueue(typed('build it'));
    expect((await w.promise).id).toBe(ev.id);
    expect(turnOf(b, 'mcp:7')).toBe(ev.id);
    expect(turnOf(b, 'cli')).toBeNull();
  });

  it('a generated message (origin) records the origin: the turn says so (the server refuses its requests)', async () => {
    const b = make();
    for (const origin of ['problems', 'review'] as const) {
      const ev = b.enqueue(generated(`fix ${origin}`, origin));
      await b.wait(1000).promise;
      expect(b.turn()).toMatchObject({ messageId: ev.id, origin });
    }
  });

  it('the first line: the first non-blank line, trimmed, control characters removed, at most 120 characters (119 + …)', async () => {
    const b = make();
    const cases: [string, string][] = [
      ['\n\n   make it pink  \nand compile', 'make it pink'],
      ['tab\there\u0007bell  and   more', 'tab herebell and more'],
      ['x'.repeat(120), 'x'.repeat(120)],
      ['y'.repeat(121), `${'y'.repeat(119)}…`],
      [`${'🎛️'.repeat(70)}`, `${[...'🎛️'.repeat(70)].slice(0, 119).join('')}…`],
    ];
    for (const [text, firstLine] of cases) {
      b.enqueue(typed(text));
      await b.wait(1000).promise;
      expect(b.turn()?.firstLine, JSON.stringify(text)).toBe(firstLine);
    }
  });

  it('the turn ends when that consumer begins a wait (a poll with timeout 0 too, one that blocks too), says hello, or the event is requeued', async () => {
    const b = make();
    const deliver = async (consumer = 'cli') => {
      const ev = b.enqueue(typed('go'));
      const got = await b.wait(1000, { consumer }).promise;
      expect(got.id).toBe(ev.id);
      expect(turnOf(b, consumer)).toBe(ev.id);
      return got;
    };
    await deliver();
    await b.wait(0).promise; // a poll
    expect(turnOf(b)).toBeNull();
    await deliver();
    const blocked = b.wait(60_000);
    expect(turnOf(b)).toBeNull();
    blocked.cancel();
    await deliver();
    b.hello();
    expect(turnOf(b)).toBeNull();
    await deliver('mcp:3');
    b.hello('Claude Code', 'mcp', 'mcp:3');
    expect(turnOf(b, 'mcp:3')).toBeNull();
    const got = await deliver();
    b.requeue(got);
    expect(turnOf(b)).toBeNull();
  });

  it('requeue of ANOTHER event leaves the turn; requeue into a newer blocked wait opens it again there', async () => {
    const b = make();
    const ev = b.enqueue(typed('one'));
    await b.wait(1000).promise;
    const other = b.enqueue(typed('two'));
    b.removeEvents((e) => e.id === other.id);
    b.requeue(other);
    expect(turnOf(b)).toBe(ev.id);
    const w = b.wait(60_000, { consumer: 'mcp:1' }); // another consumer: no effect on cli
    expect(turnOf(b)).toBe(ev.id);
    expect((await w.promise).id).toBe(other.id);
    expect(turnOf(b, 'mcp:1')).toBe(other.id);
  });

  it('another consumer’s wait, hello or requeue leaves a turn open (two connected agents do not end each other’s turn)', async () => {
    const b = make();
    const a = b.enqueue(typed('for A'));
    await b.wait(1000, { consumer: 'mcp:1', transport: 'mcp' }).promise;
    const c = b.enqueue(typed('for cli'));
    await b.wait(1000).promise;
    expect(turnOf(b, 'mcp:1')).toBe(a.id);
    expect(turnOf(b)).toBe(c.id);
    const w = b.wait(60_000, { consumer: 'mcp:2', transport: 'mcp' });
    b.hello('Codex', 'mcp', 'mcp:2');
    expect(turnOf(b, 'mcp:1')).toBe(a.id);
    expect(turnOf(b)).toBe(c.id);
    w.cancel();
    await b.wait(0, { consumer: 'mcp:1' }).promise;
    expect(turnOf(b, 'mcp:1')).toBeNull();
    expect(turnOf(b)).toBe(c.id);
  });

  it('the next delivery replaces the turn: a compile, cancel, timeout or answer event (from outside a turn) is no turn', async () => {
    vi.useFakeTimers();
    const b = make();
    // two concurrent command-line waits: the second hands over a compile event after the first handed over the message
    const w1 = b.wait(60_000);
    const w2 = b.wait(60_000);
    b.enqueue(typed('go'));
    await w1.promise;
    expect(turnOf(b)).not.toBeNull();
    b.enqueue(compileEvent(X));
    await w2.promise;
    expect(turnOf(b)).toBeNull();
    expect(b.workingOn()).toBe(X);
    for (const next of [{ type: 'cancel', compileId: X, instructions: 'stop' } as NewAgentEvent]) {
      b.enqueue(typed('again'));
      const w = b.wait(60_000);
      await w.promise;
      const w3 = b.wait(60_000);
      b.enqueue(next);
      await w3.promise;
      expect(turnOf(b)).toBeNull();
    }
    const d = b.createDialog({ title: 'Q', markdown: '' }); // created outside a turn
    b.answerDialog(d.id, 'OK');
    expect((await b.wait(1000).promise).type).toBe('answer');
    expect(turnOf(b)).toBeNull();
    const timed = b.wait(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await timed.promise).type).toBe('timeout');
    expect(turnOf(b)).toBeNull();
  });

  it('a dialog opened during the turn belongs to it: its later answer event reopens the turn with the same requests (also for another consumer)', async () => {
    const b = make();
    const ev = b.enqueue(typed('make it pink and compile'));
    await b.wait(1000, { consumer: 'mcp:1', transport: 'mcp' }).promise;
    const done = b.reserveTurnRequest(ev.id)!;
    done(X);
    const d = b.createDialog({ title: 'Which pink?', markdown: '', actions: ['Hot', 'Pale'] }, 'agent', { consumer: 'mcp:1' });
    // ask_user returned "pending": the agent waits (the turn ends), the artist answers 2 minutes later
    const w = b.wait(60_000, { consumer: 'mcp:1', transport: 'mcp' });
    expect(turnOf(b, 'mcp:1')).toBeNull();
    b.answerDialog(d.id, 'Hot');
    const answer = await w.promise;
    expect(answer.type).toBe('answer');
    expect(b.turn('mcp:1')).toEqual({ messageId: ev.id, firstLine: 'make it pink and compile', requested: [X], userCompiles: [] });
    // its next wait ends it again; a requeue of the answer event ends the reopened turn too
    b.requeue(answer);
    expect(turnOf(b, 'mcp:1')).toBeNull();
    // the relay reconnected: a new session receives the answer event — the turn is reopened there
    await b.wait(1000, { consumer: 'mcp:2', transport: 'mcp' }).promise;
    expect(turnOf(b, 'mcp:2')).toBe(ev.id);
    expect(b.turn('mcp:2')?.requested).toEqual([X]);
  });

  it('a dialog answered while the agent still blocks on it queues nothing and changes nothing (the turn never closed)', async () => {
    const b = make();
    const ev = b.enqueue(typed('go'));
    await b.wait(1000).promise;
    const d = b.createDialog({ title: 'Q', markdown: '', actions: ['A', 'B'] });
    const w = b.waitDialog(d.id, 60_000);
    b.answerDialog(d.id, 'A');
    expect((await w.promise).state).toBe('answered');
    expect(b.pendingEvents).toBe(0);
    expect(turnOf(b)).toBe(ev.id);
  });

  it('a dialog of a generated message reopens a generated turn (still refused); a dialog from another consumer’s turn records that turn', async () => {
    const b = make();
    const gen = b.enqueue(generated('fix these', 'problems'));
    await b.wait(1000).promise;
    const d = b.createDialog({ title: 'Q', markdown: '', actions: ['A', 'B'] }); // cli
    await b.wait(0).promise;
    b.answerDialog(d.id, 'A');
    await b.wait(1000).promise;
    expect(b.turn()).toMatchObject({ messageId: gen.id, origin: 'problems' });
    const own = b.enqueue(typed('for mcp:1'));
    await b.wait(1000, { consumer: 'mcp:1' }).promise;
    const d2 = b.createDialog({ title: 'Q2', markdown: '', actions: ['A', 'B'] }, 'agent', { consumer: 'mcp:2' }); // mcp:2 has no turn
    b.answerDialog(d2.id, 'B');
    await b.wait(1000, { consumer: 'mcp:1' }).promise;
    expect(turnOf(b, 'mcp:1')).toBeNull(); // the answer belongs to no turn
    expect(own.id).toBeTruthy();
  });

  it('“working on a compile” per consumer: a delivered compile event (both paths), compile start / progress (setAgentCompile) since its last wait', async () => {
    const b = make();
    b.enqueue(compileEvent(X));
    await b.wait(1000, { consumer: 'mcp:1' }).promise;
    expect(b.workingOn('mcp:1')).toBe(X);
    expect(b.workingOn()).toBeNull();
    const w = b.wait(60_000);
    expect(b.workingOn('mcp:1')).toBe(X); // another consumer's wait
    b.enqueue(compileEvent(Y));
    await w.promise;
    expect(b.workingOn()).toBe(Y);
    await b.wait(0).promise;
    expect(b.workingOn()).toBeNull();
    b.setAgentCompile(X); // a compile start over HTTP
    expect(b.workingOn()).toBe(X);
    b.setAgentCompile(Y, 'mcp:2');
    expect(b.workingOn('mcp:2')).toBe(Y);
    expect(b.workingOn()).toBe(X);
    b.hello();
    expect(b.workingOn()).toBeNull();
    // compile done (compileEnded) unties the log lines but the consumer's last event is still that compile
    b.compileEnded(Y);
    expect(b.workingOn('mcp:2')).toBe(Y);
    // a requeue of the compile event it got clears it
    b.enqueue(compileEvent(X));
    const got = await b.wait(1000, { consumer: 'mcp:3' }).promise;
    expect(b.workingOn('mcp:3')).toBe(X);
    b.requeue(got);
    expect(b.workingOn('mcp:3')).toBeNull();
  });

  it('a delivered message during work on a compile replaces it (the last event is the message); working on a compile then counts again only with start / progress', async () => {
    const b = make();
    b.enqueue(compileEvent(X));
    await b.wait(1000).promise;
    expect(b.workingOn()).toBe(X);
    const w = b.wait(60_000);
    b.enqueue(typed('go'));
    await w.promise;
    expect(b.workingOn()).toBeNull();
    expect(turnOf(b)).not.toBeNull();
    b.setAgentCompile(X);
    expect(b.workingOn()).toBe(X);
    expect(turnOf(b)).not.toBeNull(); // both: the server refuses with the "working" text
  });

  it(`at most ${MAX_TURN_REQUESTS} requests per turn: a reservation counts until it ends; a refused one is given back; requests are recorded`, async () => {
    const b = make();
    const ev = b.enqueue(typed('go'));
    await b.wait(1000).promise;
    const r1 = b.reserveTurnRequest(ev.id)!;
    const r2 = b.reserveTurnRequest(ev.id)!;
    const r3 = b.reserveTurnRequest(ev.id)!;
    const r4 = b.reserveTurnRequest(ev.id)!;
    expect([r1, r2, r3, r4].every((r) => typeof r === 'function')).toBe(true);
    expect(b.reserveTurnRequest(ev.id)).toBeNull(); // 4 in flight
    r2(null); // refused: does not count
    const r5 = b.reserveTurnRequest(ev.id)!;
    expect(r5).not.toBeNull();
    r1(X);
    r3(Y);
    r4('20261003-110000');
    r5('20261003-110100');
    r5('20261003-999999'); // a finisher works once
    expect(b.turn()?.requested).toEqual([X, Y, '20261003-110000', '20261003-110100']);
    expect(b.reserveTurnRequest(ev.id)).toBeNull();
    expect(b.reserveTurnRequest('ev-unknown')).toBeNull();
  });

  it('the artist’s compiles requested while a turn is open are recorded in every open turn; none before or after it', async () => {
    const b = make();
    b.noteUserCompile('20261003-090000'); // before any turn
    const ev = b.enqueue(typed('go'));
    await b.wait(1000).promise;
    const other = b.enqueue(typed('mcp'));
    await b.wait(1000, { consumer: 'mcp:1' }).promise;
    b.noteUserCompile(X);
    b.noteUserCompile(X);
    expect(b.turn()?.userCompiles).toEqual([X]);
    expect(b.turn('mcp:1')).toMatchObject({ messageId: other.id, userCompiles: [X] });
    await b.wait(0).promise;
    b.noteUserCompile(Y); // the cli turn ended
    expect(b.turn('mcp:1')?.userCompiles).toEqual([X, Y]);
    expect(b.turn()).toBeNull();
    expect(ev.id).toBeTruthy();
  });

  it('compileDelivered: a compile event handed over (either path) until it is requeued; never for a queued or withdrawn one', async () => {
    const b = make();
    expect(b.compileDelivered(X)).toBe(false);
    b.enqueue(compileEvent(X));
    expect(b.compileDelivered(X)).toBe(false);
    const got = await b.wait(1000).promise;
    expect(b.compileDelivered(X)).toBe(true);
    b.requeue(got);
    expect(b.compileDelivered(X)).toBe(false);
    const w = b.wait(60_000, { consumer: 'mcp:1' });
    expect((await w.promise).id).toBe(got.id);
    expect(b.compileDelivered(X)).toBe(true);
    b.enqueue(compileEvent(Y));
    b.removeEvents((e) => e.type === 'compile' && e.compileId === Y);
    expect(b.compileDelivered(Y)).toBe(false);
  });

  it('requeue(event, {drop: true}) (a stale compile event, http.ts requeueUndelivered): undoes what its delivery set, queues nothing, forgets its mcp text', async () => {
    const b = make();
    const changes: number[] = [];
    b.on('change', () => void changes.push(1));
    const ev = b.enqueue(compileEvent(X), { mcpInstructions: 'mcp X' });
    const got = await b.wait(1000, { consumer: 'mcp:1' }).promise;
    expect(got.id).toBe(ev.id);
    expect(b.compileDelivered(X)).toBe(true);
    expect(b.workingOn('mcp:1')).toBe(X);
    b.log({ source: 'agent', text: 'tied' });
    expect(b.getState().log.at(-1)?.compileId).toBe(X);
    changes.length = 0;
    b.requeue(got, { drop: true });
    expect(b.peek()).toEqual([]);
    expect(b.compileDelivered(X)).toBe(false);
    expect(b.workingOn('mcp:1')).toBeNull();
    b.log({ source: 'agent', text: 'untied' });
    expect(b.getState().log.at(-1)?.compileId).toBeUndefined();
    expect(b.inDialect(got, 'mcp').instructions).toBe(got.instructions); // the mcp text is forgotten
    expect(changes.length).toBeGreaterThan(0);
    // a later wait gets nothing of it
    expect((await b.wait(0).promise).type).toBe('timeout');
  });

  it('turn() returns copies; forgetConsumer drops a closed session’s state', async () => {
    const b = make();
    const ev = b.enqueue(typed('go'));
    await b.wait(1000, { consumer: 'mcp:9' }).promise;
    const t = b.turn('mcp:9')!;
    t.requested.push('mutated');
    expect(b.turn('mcp:9')?.requested).toEqual([]);
    b.forgetConsumer('mcp:9');
    expect(b.turn('mcp:9')).toBeNull();
    expect(ev.id).toBeTruthy();
  });

  it('randomized interleavings of the delivery points keep each consumer’s turn equal to a simple model (seeded)', async () => {
    for (const seed of [1, 2, 3, 42, 4711]) {
      const rng = makeRng(seed);
      const b = make();
      const consumers = ['cli', 'mcp:1', 'mcp:2'];
      /** model: consumer → message id of the open turn (null: none) */
      const model = new Map<string, string | null>(consumers.map((c) => [c, null]));
      const lastDelivered = new Map<string, AgentEvent | null>(consumers.map((c) => [c, null]));
      for (let step = 0; step < 200; step++) {
        const c = rng.pick(consumers);
        const op = rng.int(5);
        if (op === 0) {
          b.enqueue(rng.chance(0.5) ? typed(`m${step}`) : compileEvent(`20261003-1${String(step).padStart(5, '0')}`));
        } else if (op === 1) {
          const got = await b.wait(0, { consumer: c }).promise;
          model.set(c, got.type === 'message' ? got.id : null);
          lastDelivered.set(c, got.type === 'timeout' ? null : got);
        } else if (op === 2) {
          b.hello(undefined, c === 'cli' ? 'cli' : 'mcp', c);
          model.set(c, null);
        } else if (op === 3) {
          const ev = lastDelivered.get(c);
          if (ev) {
            b.requeue(ev);
            for (const k of consumers) if (model.get(k) === ev.id) model.set(k, null);
            lastDelivered.set(c, null);
          }
        } else {
          b.noteUserCompile(`u${step}`);
        }
        for (const k of consumers) expect(turnOf(b, k), `seed ${seed}, step ${step}, consumer ${k}`).toBe(model.get(k));
      }
    }
  });
});

describe('(background tasks, spec §6.6) the hold, task events, turns', () => {
  const X = '20261003-101500';
  const compileEvent = (id: string): NewAgentEvent => ({
    type: 'compile',
    compileId: id,
    graph: 'main',
    paths: { root: 'r', input: 'i', app: 'a', build: 'b', latest: 'l', plan: 'p', log: 'g' },
    diagnostics: [],
    previewUrl: `/preview/${id}/`,
    instructions: `compile ${id}`,
  });
  const name = (e: AgentEvent): string => (e.type === 'message' ? e.text : e.type === 'compile' || e.type === 'cancel' ? `${e.type} ${e.compileId}` : e.type === 'task' ? `task ${e.state}` : e.type);
  const names = (b: AgentBridge) => b.peek().map(name);
  const poll = async (b: AgentBridge): Promise<AgentEvent> => b.wait(0).promise;
  const compileTask = (b: AgentBridge) => b.startTask({ title: 'Compile main', compileId: X }).id;

  it('a queued compile event is held while a compile task is open: every other event passes it; the counts still have it', async () => {
    const b = make();
    const id = compileTask(b);
    b.enqueue(compileEvent('next'));
    expect((await poll(b)).type).toBe('timeout');
    expect(b.pendingEvents).toBe(1);
    expect(b.getState().pendingEvents).toBe(1);
    b.enqueue(message('hi'));
    b.enqueue({ type: 'cancel', compileId: 'other', instructions: 'c' });
    const dialog = b.createDialog({ title: 'Q', markdown: '' });
    b.answerDialog(dialog.id, 'OK');
    b.updateTask(id, { text: 'q?', state: 'blocked' });
    expect(names(b)).toEqual(['task blocked', 'compile next', 'hi', 'cancel other', 'answer']);
    const got: string[] = [];
    for (let i = 0; i < 5; i++) got.push(name(await poll(b)));
    expect(got).toEqual(['task blocked', 'hi', 'cancel other', 'answer', 'timeout']);
    expect(names(b)).toEqual(['compile next']); // blocked is still open
    b.endTask(id, 'done', 'built', { event: true });
    expect([name(await poll(b)), name(await poll(b))]).toEqual(['task done', 'compile next']);
  });

  it('a blocked wait does not get a held compile; a message wakes it; the end of the task serves blocked waits at once, in order', async () => {
    const b = make();
    const id = compileTask(b);
    const first = b.wait(60_000).promise;
    b.enqueue(compileEvent('next'));
    expect(await state(first)).toBe('pending');
    b.enqueue(message('hi'));
    expect(name(await first)).toBe('hi');
    const second = b.wait(60_000, { consumer: 'mcp:1' }).promise;
    const third = b.wait(60_000, { consumer: 'mcp:2' }).promise;
    b.endTask(id, 'failed', undefined, { event: true });
    expect([name(await second), name(await third)]).toEqual(['task failed', 'compile next']);
  });

  it('dropping a task, or ending it without an event, releases the held compile to a blocked wait too', async () => {
    for (const end of [(b: AgentBridge, id: string) => b.dropTask(id), (b: AgentBridge, id: string) => b.endTask(id, 'cancelled', undefined, { event: false })]) {
      const b = make();
      const id = compileTask(b);
      const waiting = b.wait(60_000).promise;
      b.enqueue(compileEvent('next'));
      end(b, id);
      expect(name(await waiting)).toBe('compile next');
    }
  });

  it('a dead waiter never takes an event while a compile is held', async () => {
    const b = make();
    compileTask(b);
    const dead = b.wait(60_000, { alive: () => false }).promise;
    b.enqueue(compileEvent('next'));
    b.enqueue(message('hi'));
    expect(await state(dead)).toBe('pending');
    expect(names(b)).toEqual(['compile next', 'hi']);
  });

  it('beforeCompiles places an event before the first queued compile, behind everything older', () => {
    const b = make();
    b.enqueue(message('a'));
    b.enqueue(compileEvent('1'));
    b.enqueue(message('b'));
    b.enqueue(compileEvent('2'));
    b.enqueue({ type: 'cancel', compileId: X, instructions: 'c' }, { beforeCompiles: true });
    expect(names(b)).toEqual(['a', `cancel ${X}`, 'compile 1', 'b', 'compile 2']);
    const empty = make();
    empty.enqueue(message('a'));
    empty.enqueue(message('b'), { beforeCompiles: true });
    expect(names(empty)).toEqual(['a', 'b']);
  });

  it('a random run (seeded) with compile tasks opening and ending delivers every event exactly once, compiles in order; without tasks the order is that of a plain array', async () => {
    for (let seed = 1; seed <= 40; seed++) {
      for (const withTasks of [true, false]) {
        const rng = makeRng(seed);
        const b = make();
        const sent: string[] = [];
        const got: string[] = [];
        let task: string | null = null;
        const note = (e: AgentEvent) => {
          if (e.type === 'timeout' || e.type === 'task') return;
          if (e.type === 'compile') expect(task, `seed ${seed}: a compile while a task is open`).toBeNull();
          got.push(name(e));
        };
        for (let i = 0; i < 60; i++) {
          const roll = rng.next();
          if (roll < 0.25) sent.push(name(b.enqueue(message(`m${i}`))));
          else if (roll < 0.5) sent.push(name(b.enqueue(compileEvent(`c${i}`))));
          else if (withTasks && roll < 0.65) {
            if (task) {
              const ending: string = task;
              task = null;
              b.endTask(ending, 'done', 'x', { event: rng.next() < 0.5 });
            } else task = b.startTask({ title: 't', compileId: `t${i}` }).id;
          } else note(await poll(b));
        }
        if (task) {
          const ending = task;
          task = null;
          b.endTask(ending, 'done', 'x', { event: true });
        }
        while (b.pendingEvents) note(await poll(b));
        const label = `seed ${seed}, tasks ${withTasks}`;
        if (!withTasks) expect(got, label).toEqual(sent);
        else {
          expect([...got].sort(), label).toEqual([...sent].sort());
          for (const kind of ['m', 'compile']) expect(got.filter((n) => n.startsWith(kind)), label).toEqual(sent.filter((n) => n.startsWith(kind)));
        }
      }
    }
  });

  it('one undelivered event per task: a new question replaces it, a resume withdraws it, the end replaces it; the same question queues none', async () => {
    const b = make();
    const { id } = b.startTask({ title: 'Reverb' });
    b.updateTask(id, { text: 'one?', state: 'blocked' });
    b.updateTask(id, { text: 'one?', state: 'blocked' });
    expect(b.peek()).toHaveLength(1);
    b.updateTask(id, { text: 'two?', state: 'blocked' });
    expect(b.peek()).toMatchObject([{ type: 'task', taskId: id, title: 'Reverb', state: 'blocked', text: 'two?' }]);
    b.updateTask(id, { text: 'Going on: two' });
    expect(b.peek()).toEqual([]);
    b.updateTask(id, { text: 'three?', state: 'blocked' });
    b.updateTask(id, { text: 'finished', state: 'done' });
    expect(names(b)).toEqual(['task done']);
    b.updateTask(id, { text: 'finished', state: 'done' });
    expect(b.pendingEvents).toBe(1);
    // the text in both dialects
    const ev = await poll(b);
    expect(ev.instructions).toContain('tools/cmd/halugraph-client wait');
    expect(b.inDialect(ev, 'mcp').instructions).toContain('wait_for_event');
  });

  it('the agent’s own cancelled queues nothing and withdraws a queued question; the user’s cancel queues one event', () => {
    const b = make();
    const own = b.startTask({ title: 'a' }).id;
    b.updateTask(own, { text: 'q?', state: 'blocked' });
    b.updateTask(own, { text: 'not needed', state: 'cancelled' });
    expect(b.peek()).toEqual([]);
    const theirs = b.startTask({ title: 'b' }).id;
    expect(b.cancelTask(theirs)).toBe(true);
    expect(b.cancelTask(theirs)).toBe(false);
    expect(b.peek()).toMatchObject([{ type: 'task', taskId: theirs, state: 'cancelled' }]);
    expectStoreError(() => b.updateTask(theirs, { text: 'x' }), 409, /was cancelled/);
    expect(b.tasks().map((t) => t.state)).toEqual(['cancelled', 'cancelled']);
  });

  it('isCurrentTaskEvent: only the task’s newest event may go back to the queue', async () => {
    const b = make();
    const { id } = b.startTask({ title: 'a' });
    b.updateTask(id, { text: 'q?', state: 'blocked' });
    const question = (await poll(b)) as Extract<AgentEvent, { type: 'task' }>;
    expect(b.isCurrentTaskEvent(question)).toBe(true);
    b.updateTask(id, { text: 'going on' });
    expect(b.isCurrentTaskEvent(question)).toBe(false);
    b.updateTask(id, { text: 'r', state: 'done' });
    const done = (await poll(b)) as typeof question;
    expect(b.isCurrentTaskEvent(done)).toBe(true);
    expect(b.isCurrentTaskEvent(question)).toBe(false);
    expect(b.isCurrentTaskEvent({ ...done, taskId: 'task-00000000' })).toBe(false);
  });

  it('a task started in a turn reopens it with the same count, for whoever receives its event; one with a compile, or started outside a turn, does not', async () => {
    const b = make();
    const outside = b.startTask({ title: 'outside' }).id;
    const ev = b.enqueue(message('add a reverb and compile'));
    await poll(b);
    b.reserveTurnRequest(ev.id)!('20261003-111111');
    const inTurn = b.startTask({ title: 'reverb' }).id;
    const compiling = compileTask(b);
    expect((await poll(b)).type).toBe('timeout');
    expect(b.turn()).toBeNull();
    b.updateTask(inTurn, { text: 'done', state: 'done' });
    await b.wait(0, { consumer: 'mcp:9' }).promise;
    expect(b.turn('mcp:9')).toMatchObject({ messageId: ev.id, requested: ['20261003-111111'] });
    expect(b.turn()).toBeNull();
    for (const finish of [() => b.endTask(compiling, 'done', 'x', { event: true }), () => void b.updateTask(outside, { text: 'x', state: 'done' })]) {
      finish();
      expect((await poll(b)).type).toBe('task');
      expect(b.turn()).toBeNull();
    }
  });

  it('an update is a log line with the ids of its task, whatever the lead works on; nothing changed → no line; ends → no line', async () => {
    const b = make();
    const id = compileTask(b);
    const plain = b.startTask({ title: 'x' }).id;
    b.setAgentCompile('another');
    b.updateTask(id, { text: 'Read main' });
    b.updateTask(id, { text: 'Read main' });
    b.updateTask(id, { text: 'q?', state: 'blocked' });
    b.updateTask(plain, { text: 'working' });
    b.updateTask(plain, { text: 'finished', state: 'done' });
    b.log({ text: 'mine' });
    expect(b.getState().log.map(({ text, level, source, compileId, taskId }) => ({ text, level, source, compileId, taskId }))).toEqual([
      { text: 'Read main', level: 'info', source: 'agent', compileId: X, taskId: id },
      { text: 'q?', level: 'warning', source: 'agent', compileId: X, taskId: id },
      { text: 'working', level: 'info', source: 'agent', compileId: undefined, taskId: plain },
      { text: 'mine', level: 'info', source: 'agent', compileId: 'another', taskId: undefined },
    ]);
  });

  it('releaseCompile unties the lines and every consumer from that compile only', () => {
    const b = make();
    b.setAgentCompile('other', 'mcp:1');
    b.setAgentCompile(X, 'cli');
    b.releaseCompile(X);
    expect([b.workingOn('cli'), b.workingOn('mcp:1')]).toEqual([null, 'other']);
    expect(b.log({ text: 'x' }).compileId).toBeUndefined();
  });

  it('every change of a task is broadcast; shutdown answers waits with shutdown and queues no task event', async () => {
    const b = make();
    let changes = 0;
    b.on('change', () => changes++);
    const changed = (fn: () => unknown) => {
      const before = changes;
      fn();
      expect(changes).toBeGreaterThan(before);
    };
    let id = '';
    changed(() => (id = b.startTask({ title: 'a' }).id));
    changed(() => b.updateTask(id, { text: 'x' }));
    changed(() => b.cancelTask(id));
    changed(() => (id = b.startTask({ title: 'b' }).id));
    changed(() => b.dropTask(id));
    await poll(b);
    b.startTask({ title: 'c' });
    b.shutdown();
    expect((await poll(b)).type).toBe('shutdown');
    expect(b.pendingEvents).toBe(0);
  });
});
