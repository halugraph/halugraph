import type { AgentEvent, AnswerEvent, DialogEntry } from '../shared/types';
import { AgentBridge, type NewAgentEvent } from './bridge';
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
    expect(Object.keys(s).sort()).toEqual(['agent', 'diagnostics', 'dialogs', 'log', 'notifications', 'pendingEvents', 'statuses']);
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
