import { makeRng } from '../../shared/testHelpers';
import { STORAGE_SCOPE_META, WS_CLOSE_ACCESS_REMOVED, WS_CLOSE_SIGNED_OUT, WS_CLOSE_WORKSPACE_STOPPING } from '../../shared/api';
import { reportSessionEnd, resetCloudSessionForTests, setSessionProbeForTests, useCloudSession } from '../cloud/session';
import { connectTerminal, inputFrames, isValidSize, MAX_INPUT_FRAME, MAX_QUEUED_INPUT, parseControlMessage, type TerminalLinkState, type TerminalWebSocketLike } from './connection';

class FakeSocket implements TerminalWebSocketLike {
  static all: FakeSocket[] = [];
  binaryType = 'blob';
  readyState = 0;
  onopen: ((ev: never) => void) | null = null;
  onclose: ((ev: never) => void) | null = null;
  onerror: ((ev: never) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  sent: Array<string | Uint8Array> = [];
  closed = false;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string | ArrayBufferLike | ArrayBufferView) {
    if (this.readyState !== 1) throw new Error('send on a socket that is not open');
    this.sent.push(typeof data === 'string' ? data : new Uint8Array(ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data));
  }
  close() {
    this.closed = true;
  }
  // test controls
  open() {
    this.readyState = 1;
    this.onopen?.(undefined as never);
  }
  drop(code?: number) {
    this.readyState = 3;
    this.onclose?.((code === undefined ? undefined : { code }) as never);
  }
  text(msg: unknown) {
    this.onmessage?.({ data: typeof msg === 'string' ? msg : JSON.stringify(msg) });
  }
  binary(bytes: number[] | string) {
    const u = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : new Uint8Array(bytes);
    this.onmessage?.({ data: u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) });
  }
  get texts(): string[] {
    return this.sent.filter((s): s is string => typeof s === 'string');
  }
  get bytes(): string {
    return this.sent
      .filter((s): s is Uint8Array => typeof s !== 'string')
      .map((b) => new TextDecoder().decode(b))
      .join('');
  }
}

const last = () => FakeSocket.all[FakeSocket.all.length - 1];

function connect(extra: Partial<Parameters<typeof connectTerminal>[0]> = {}) {
  const events: string[] = [];
  const states: TerminalLinkState[] = [];
  const data: string[] = [];
  let urlCalls = 0;
  const sock = connectTerminal(
    {
      id: 't1',
      url: () => `ws://h/ws/terminal/t1?token=k${++urlCalls}`,
      WebSocketImpl: FakeSocket,
      backoff: { initial: 100, max: 1000, factor: 2 },
      ...extra,
    },
    {
      onData: (b) => data.push(new TextDecoder().decode(b)),
      onReplay: (p) => events.push(`replay:${p}`),
      onExit: (c, s) => events.push(`exit:${c}:${s}`),
      onTitle: (t) => events.push(`title:${t}`),
      onState: (s) => states.push(s),
    },
  );
  return { sock, events, states, data };
}

beforeEach(() => {
  FakeSocket.all = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('connectTerminal — frames', () => {
  it('opens the URL with arraybuffer binaries and reports connecting → open', () => {
    const { states } = connect();
    expect(last().url).toBe('ws://h/ws/terminal/t1?token=k1');
    expect(last().binaryType).toBe('arraybuffer');
    last().open();
    expect(states).toEqual(['connecting', 'open']);
  });

  it('delivers binary output as bytes (unicode intact) and control frames as events', () => {
    const { events, data } = connect();
    last().open();
    last().text({ type: 'replay', phase: 'start' });
    last().binary('héllo ✨ 世界\r\n');
    last().text({ type: 'replay', phase: 'end' });
    last().text({ type: 'title', title: 'vim ~/x' });
    expect(data).toEqual(['héllo ✨ 世界\r\n']);
    expect(events).toEqual(['replay:start', 'replay:end', 'title:vim ~/x']);
  });

  it('accepts typed-array views as binary data', () => {
    const { data } = connect();
    last().open();
    const whole = new TextEncoder().encode('xxABCxx');
    last().onmessage?.({ data: whole.subarray(2, 5) });
    expect(data).toEqual(['ABC']);
  });

  it('ignores malformed, unknown and empty frames', () => {
    const { events, data } = connect();
    last().open();
    for (const junk of ['', 'not json', '[1,2]', 'null', '{"type":"nope"}', '{"type":"replay","phase":"middle"}', '{"type":"title","title":5}']) last().text(junk);
    last().onmessage?.({ data: 42 });
    last().binary([]);
    expect(events).toEqual([]);
    expect(data).toEqual([]);
  });

  it('exit reports code / signal and stops for good (no reconnect after the close that follows)', () => {
    const { events, states, sock } = connect();
    last().open();
    last().text({ type: 'exit', code: 3, signal: null });
    expect(events).toEqual(['exit:3:null']);
    expect(sock.state).toBe('closed');
    expect(states[states.length - 1]).toBe('closed');
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('a throwing handler does not break the stream', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const got: string[] = [];
    connectTerminal(
      { id: 't', url: () => 'ws://x', WebSocketImpl: FakeSocket },
      {
        onData: (b) => {
          got.push(new TextDecoder().decode(b));
          throw new Error('boom');
        },
      },
    );
    last().open();
    last().binary('a');
    last().binary('b');
    expect(got).toEqual(['a', 'b']);
    errors.mockRestore();
  });
});

describe('connectTerminal — input', () => {
  it('sends strings as UTF-8 binary frames and bytes as they are', () => {
    const { sock } = connect();
    last().open();
    sock.send('echo hello ✨\r');
    sock.send(new Uint8Array([0x1b, 0x5b, 0x41]));
    expect(last().sent.every((s) => typeof s !== 'string')).toBe(true);
    expect(last().bytes).toBe('echo hello ✨\r\x1b[A');
  });

  it('queues input typed before the socket opens and sends it on open, in order', () => {
    const { sock } = connect();
    sock.send('ab');
    sock.send('c');
    expect(last().sent).toEqual([]);
    last().open();
    sock.send('d');
    expect(last().bytes).toBe('abcd');
  });

  it('bounds the queue (oldest input dropped first)', () => {
    const { sock } = connect();
    const chunk = 'x'.repeat(1024);
    for (let i = 0; i < 70; i++) sock.send(chunk);
    sock.send('END');
    last().open();
    const got = last().bytes;
    expect(got.length).toBeLessThanOrEqual(MAX_QUEUED_INPUT);
    expect(got.endsWith('END')).toBe(true);
  });

  it('splits big input (a 2 MiB paste) into frames of at most MAX_INPUT_FRAME ≤ 1 MiB, never inside a character', () => {
    // the server drops a connection whose frame exceeds 1 MiB (TERMINAL_WS_MAX_PAYLOAD): the whole paste was lost
    expect(MAX_INPUT_FRAME).toBeLessThanOrEqual(1024 * 1024);
    const { sock } = connect();
    last().open();
    const line = `${'x'.repeat(97)}✨\n`; // 101 bytes: frame boundaries fall at every offset of the character
    const text = line.repeat(Math.ceil((2 * 1024 * 1024) / 101) + 3);
    sock.send(text);
    const frames = last().sent.filter((s): s is Uint8Array => typeof s !== 'string');
    expect(frames.length).toBeGreaterThan(2);
    for (const f of frames) {
      expect(f.length).toBeGreaterThan(0);
      expect(f.length).toBeLessThanOrEqual(MAX_INPUT_FRAME);
      expect(() => new TextDecoder('utf-8', { fatal: true }).decode(f)).not.toThrow(); // whole characters
    }
    expect(last().bytes).toBe(text);
    // raw bytes are split too (at the limit exactly)
    const raw = new Uint8Array(MAX_INPUT_FRAME * 2 + 5).fill(0x61);
    last().sent = [];
    sock.send(raw);
    expect(last().sent.map((f) => (f as Uint8Array).length)).toEqual([MAX_INPUT_FRAME, MAX_INPUT_FRAME, 5]);
  });

  it('property: inputFrames keeps every byte, respects the limit and cuts only between characters (seeded)', () => {
    const seed = 0x5eed7e;
    const rng = makeRng(seed);
    const alphabet = ['a', 'ä', '✨', '𝄞', '\r', '\x1b', 'Z'];
    for (let run = 0; run < 300; run++) {
      const max = 4 + rng.int(13);
      let s = '';
      const n = rng.int(60);
      for (let i = 0; i < n; i++) s += rng.pick(alphabet);
      const bytes = new TextEncoder().encode(s);
      const frames = inputFrames(bytes, max);
      const joined = new Uint8Array(frames.reduce((a, f) => a + f.length, 0));
      let at = 0;
      for (const f of frames) {
        expect(f.length, `seed ${seed} run ${run}`).toBeLessThanOrEqual(max);
        expect(f.length, `seed ${seed} run ${run}`).toBeGreaterThan(0);
        expect(() => new TextDecoder('utf-8', { fatal: true }).decode(f), `seed ${seed} run ${run}: ${JSON.stringify(s)}`).not.toThrow();
        joined.set(f, at);
        at += f.length;
      }
      expect(new TextDecoder().decode(joined), `seed ${seed} run ${run}`).toBe(s);
    }
    // not UTF-8 (only continuation bytes): cut at the limit anyway, nothing lost
    expect(inputFrames(new Uint8Array(10).fill(0x80), 4).map((f) => f.length)).toEqual([4, 4, 2]);
  });

  it('a big paste queued before the socket opens is split when it is sent', () => {
    const { sock } = connect();
    const text = 'y'.repeat(MAX_INPUT_FRAME + 10);
    sock.send(text.slice(0, 20));
    last().open();
    last().drop();
    vi.advanceTimersByTime(100);
    sock.send('z'.repeat(40)); // queued while reconnecting
    last().open();
    sock.send(text);
    const sizes = last().sent.map((f) => (f as Uint8Array).length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_INPUT_FRAME);
    expect(last().bytes).toBe('z'.repeat(40) + text);
  });

  it('ignores empty input and input after close', () => {
    const { sock } = connect();
    last().open();
    sock.send('');
    sock.close();
    sock.send('late');
    expect(last().sent).toEqual([]);
  });
});

describe('connectTerminal — resize', () => {
  const resizes = (s: FakeSocket) => s.texts.map((t) => JSON.parse(t) as { cols: number; rows: number }).map((m) => `${m.cols}x${m.rows}`);

  it('debounces: a burst of resizes sends only the last size, ~100 ms after the burst', () => {
    const { sock } = connect({ size: { cols: 80, rows: 24 } });
    last().open();
    for (let c = 81; c <= 120; c++) {
      sock.resize(c, 30);
      vi.advanceTimersByTime(20);
    }
    expect(resizes(last())).toEqual([]);
    vi.advanceTimersByTime(79); // 99 ms after the last resize
    expect(resizes(last())).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(resizes(last())).toEqual(['120x30']);
    expect(JSON.parse(last().texts[0])).toEqual({ type: 'resize', cols: 120, rows: 30 });
  });

  it('never sends the size the server already has (initial size, the last sent one, or a reported one)', () => {
    const { sock } = connect({ size: { cols: 80, rows: 24 } });
    last().open();
    sock.resize(80, 24);
    vi.advanceTimersByTime(200);
    expect(resizes(last())).toEqual([]);
    sock.resize(100, 24);
    vi.advanceTimersByTime(200);
    sock.resize(100, 24);
    vi.advanceTimersByTime(200);
    expect(resizes(last())).toEqual(['100x24']);
    sock.noteServerSize(90, 20);
    sock.resize(90, 20);
    vi.advanceTimersByTime(200);
    expect(resizes(last())).toEqual(['100x24']);
    // a burst that ends where it started sends nothing
    sock.resize(91, 20);
    sock.resize(90, 20);
    vi.advanceTimersByTime(200);
    expect(resizes(last())).toEqual(['100x24']);
  });

  it('ignores invalid sizes (0×0 of a hidden tab, NaN, fractions, huge)', () => {
    const { sock } = connect({ size: { cols: 80, rows: 24 } });
    last().open();
    for (const [c, r] of [
      [0, 0],
      [0, 10],
      [10, 0],
      [Number.NaN, 5],
      [10.5, 5],
      [-3, 4],
      [1001, 5],
    ]) sock.resize(c, r);
    vi.advanceTimersByTime(500);
    expect(last().texts).toEqual([]);
    expect(isValidSize(1, 1)).toBe(true);
    expect(isValidSize(1000, 1000)).toBe(true);
  });

  it('a resize wanted while disconnected is sent once the socket opens', () => {
    const { sock } = connect({ size: { cols: 80, rows: 24 } });
    sock.resize(132, 40);
    vi.advanceTimersByTime(500);
    expect(last().sent).toEqual([]);
    last().open();
    expect(resizes(last())).toEqual(['132x40']);
  });

  it('property: whatever the burst, at most one message per quiet period and never an equal size (seeded)', () => {
    for (let seed = 1; seed <= 200; seed++) {
      FakeSocket.all = [];
      const rng = makeRng(seed);
      const { sock } = connect({ size: { cols: 80, rows: 24 } });
      last().open();
      let serverCols = 80;
      let serverRows = 24;
      for (let burst = 0; burst < 5; burst++) {
        const n = 1 + Math.floor(rng.next() * 6);
        let wantCols = serverCols;
        let wantRows = serverRows;
        for (let i = 0; i < n; i++) {
          wantCols = 78 + Math.floor(rng.next() * 5);
          wantRows = 23 + Math.floor(rng.next() * 3);
          sock.resize(wantCols, wantRows);
          vi.advanceTimersByTime(Math.floor(rng.next() * 90));
        }
        const before = last().texts.length;
        vi.advanceTimersByTime(100);
        const sent = last().texts.slice(before).map((t) => JSON.parse(t) as { cols: number; rows: number });
        const changed = wantCols !== serverCols || wantRows !== serverRows;
        expect(sent.length, `seed ${seed}`).toBe(changed ? 1 : 0);
        if (changed) {
          expect(sent[0], `seed ${seed}`).toMatchObject({ cols: wantCols, rows: wantRows });
          serverCols = wantCols;
          serverRows = wantRows;
        }
      }
      sock.close();
    }
  });
});

describe('connectTerminal — reconnect', () => {
  it('reconnects with exponential backoff after drops, re-reading the URL (token) each time', () => {
    const { states } = connect();
    last().open();
    last().drop();
    expect(states).toEqual(['connecting', 'open', 'reconnecting']);
    vi.advanceTimersByTime(99);
    expect(FakeSocket.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(2);
    expect(last().url).toBe('ws://h/ws/terminal/t1?token=k2');
    last().drop(); // failed attempt: 200 ms next
    vi.advanceTimersByTime(199);
    expect(FakeSocket.all).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(3);
    last().drop(); // 400
    vi.advanceTimersByTime(400);
    last().drop(); // 800
    vi.advanceTimersByTime(800);
    last().drop(); // capped at 1000
    vi.advanceTimersByTime(999);
    const n = FakeSocket.all.length;
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(n + 1);
    last().open();
    expect(states[states.length - 1]).toBe('open');
    // backoff resets after a successful open
    last().drop();
    vi.advanceTimersByTime(100);
    expect(FakeSocket.all).toHaveLength(n + 2);
  });

  it('a constructor that throws is retried too', () => {
    let fail = true;
    class Flaky extends FakeSocket {
      constructor(url: string) {
        if (fail) throw new Error('bad url');
        super(url);
      }
    }
    const { states } = connect({ WebSocketImpl: Flaky });
    expect(states).toEqual(['connecting', 'reconnecting']);
    fail = false;
    vi.advanceTimersByTime(100);
    last().open();
    expect(states[states.length - 1]).toBe('open');
  });

  it('events of a stale socket are ignored', () => {
    const { data } = connect();
    const first = last();
    first.open();
    first.drop();
    vi.advanceTimersByTime(100);
    first.binary('stale');
    first.onopen?.(undefined as never);
    last().open();
    last().binary('fresh');
    expect(data).toEqual(['fresh']);
  });

  it('close() stops reconnecting, closes the socket and is idempotent', () => {
    const { sock, states } = connect();
    const s = last();
    s.open();
    sock.close();
    sock.close();
    expect(s.closed).toBe(true);
    expect(states).toEqual(['connecting', 'open', 'closed']);
    s.drop();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('close() during a pending retry cancels it', () => {
    const { sock } = connect();
    last().drop();
    sock.close();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });
});

describe('parseControlMessage', () => {
  it('parses every message of the protocol', () => {
    expect(parseControlMessage('{"type":"replay","phase":"start"}')).toEqual({ type: 'replay', phase: 'start' });
    expect(parseControlMessage('{"type":"exit","code":0,"signal":null}')).toEqual({ type: 'exit', code: 0, signal: null });
    expect(parseControlMessage('{"type":"exit","code":null,"signal":"SIGKILL"}')).toEqual({ type: 'exit', code: null, signal: 'SIGKILL' });
    expect(parseControlMessage('{"type":"exit"}')).toEqual({ type: 'exit', code: null, signal: null });
    expect(parseControlMessage('{"type":"title","title":""}')).toEqual({ type: 'title', title: '' });
    expect(parseControlMessage('{"type":"resize","cols":1,"rows":2}')).toEqual({ type: 'resize', cols: 1, rows: 2 });
  });
});

describe('the cloud gateway (M7, spec §13.6 item 3)', () => {
  beforeEach(() => {
    FakeSocket.all = [];
    resetCloudSessionForTests();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetCloudSessionForTests();
  });

  it.each([WS_CLOSE_SIGNED_OUT, WS_CLOSE_WORKSPACE_STOPPING])('close %i (confirmed by the gateway) ends the session and stops reconnecting', async (code) => {
    setSessionProbeForTests(async () => 401);
    const states: TerminalLinkState[] = [];
    connectTerminal({ id: 't1', WebSocketImpl: FakeSocket, url: () => 'ws://h/ws/terminal/t1' }, { onState: (st) => states.push(st) });
    last().open();
    last().drop(code);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(states[states.length - 1]).toBe('closed');
    expect(useCloudSession.getState().ended).toBe(code === WS_CLOSE_SIGNED_OUT ? 'signed-out' : 'workspace-stopped');
  });

  it('(finding 16) a 4401 / 4403 the gateway does not confirm: no sign-out, the terminal reconnects', async () => {
    setSessionProbeForTests(async () => 200);
    const sock = connectTerminal({ id: 't1', WebSocketImpl: FakeSocket, url: () => 'ws://h/t1', backoff: { initial: 100, max: 1000, factor: 2 } });
    last().open();
    last().drop(WS_CLOSE_ACCESS_REMOVED);
    await vi.advanceTimersByTimeAsync(150);
    expect(FakeSocket.all).toHaveLength(2);
    expect(useCloudSession.getState().ended).toBeNull();
    sock.close();
  });

  it('(finding 41) on a hosted page an attempt refused before it opened asks the gateway; a 401 there stops the retries', async () => {
    const meta = document.createElement('meta');
    meta.name = STORAGE_SCOPE_META;
    meta.content = 'u1.p1';
    document.head.appendChild(meta);
    try {
      let status = 200;
      const probe = vi.fn(async () => status);
      setSessionProbeForTests(probe);
      const sock = connectTerminal({ id: 't1', WebSocketImpl: FakeSocket, url: () => 'ws://h/t1', backoff: { initial: 100, max: 1000, factor: 2 } });
      last().open();
      last().drop(1006); // an ordinary drop of an open socket: no question
      await vi.advanceTimersByTimeAsync(150);
      expect(probe).not.toHaveBeenCalled();
      expect(FakeSocket.all).toHaveLength(2);
      last().drop(1006); // the reconnect is refused (the browser reports 1006): ask — the session is fine
      await vi.advanceTimersByTimeAsync(250);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(FakeSocket.all).toHaveLength(3);
      status = 401;
      last().drop(1006);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeSocket.all).toHaveLength(3);
      expect(sock.state).toBe('closed');
      expect(useCloudSession.getState().ended).toBe('signed-out');
    } finally {
      meta.remove();
    }
  });

  it('close() while the gateway is being asked: nothing reconnects afterwards', async () => {
    let answer!: (n: number) => void;
    setSessionProbeForTests(() => new Promise<number>((r) => (answer = r)));
    const sock = connectTerminal({ id: 't1', WebSocketImpl: FakeSocket, url: () => 'ws://h/t1', backoff: { initial: 100, max: 1000, factor: 2 } });
    last().open();
    last().drop(WS_CLOSE_SIGNED_OUT);
    sock.close();
    answer(200);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('a session that ended elsewhere (a 401) closes open terminal sockets and stops their retries', () => {
    const states: TerminalLinkState[] = [];
    const a = connectTerminal({ id: 'a', WebSocketImpl: FakeSocket, url: () => 'ws://h/a' }, { onState: (st) => states.push(st) });
    const first = last();
    first.open();
    const b = connectTerminal({ id: 'b', WebSocketImpl: FakeSocket, url: () => 'ws://h/b' });
    last().drop(); // b is waiting to retry
    reportSessionEnd('signed-out');
    expect(first.closed).toBe(true);
    expect(a.state).toBe('closed');
    expect(b.state).toBe('closed');
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('a socket opened after the session ended never connects', () => {
    reportSessionEnd('access-removed');
    const sock = connectTerminal({ id: 'c', WebSocketImpl: FakeSocket, url: () => 'ws://h/c' });
    expect(FakeSocket.all).toHaveLength(0);
    expect(sock.state).toBe('closed');
  });

  it('an ordinary drop still reconnects', () => {
    const sock = connectTerminal({ id: 'd', WebSocketImpl: FakeSocket, url: () => 'ws://h/d', backoff: { initial: 100, max: 1000, factor: 2 } });
    last().open();
    last().drop(1006);
    vi.advanceTimersByTime(150);
    expect(FakeSocket.all).toHaveLength(2);
    sock.close();
  });
});
