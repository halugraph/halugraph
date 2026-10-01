import type { ServerState } from '../../shared/types';
import { WS_CLOSE_ACCESS_REMOVED, WS_CLOSE_SIGNED_OUT, WS_CLOSE_WORKSPACE_STOPPING } from '../../shared/api';
import { backoffDelay, closeCodeOf, connectWs, defaultWsUrl, isGatewayCloseCode, type WebSocketLike } from './ws';

/** Controllable fake WebSocket. */
class FakeSocket implements WebSocketLike {
  static instances: FakeSocket[] = [];
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  drop(code?: number) {
    this.readyState = 3;
    this.onclose?.(code === undefined ? {} : { code });
  }
  send(data: unknown) {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }
}

const state = { head: 'abc' } as unknown as ServerState;

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('backoffDelay', () => {
  it('grows exponentially and caps', () => {
    const o = { initial: 500, max: 8000, factor: 2 };
    expect([0, 1, 2, 3, 4, 5, 10].map((a) => backoffDelay(a, o))).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000]);
  });
  it('never returns negative or NaN for odd input', () => {
    expect(backoffDelay(-3, { initial: 100, max: 1000, factor: 2 })).toBe(100);
  });
});

describe('defaultWsUrl', () => {
  it('derives ws:// and wss:// from the page location', () => {
    expect(defaultWsUrl({ protocol: 'http:', host: '127.0.0.1:4747' })).toBe('ws://127.0.0.1:4747/ws');
    expect(defaultWsUrl({ protocol: 'https:', host: 'example.test' })).toBe('wss://example.test/ws');
  });
  it('(M7) lives under the page base path: /<login>/<slug>/ws in the cloud', () => {
    expect(defaultWsUrl({ protocol: 'https:', host: 'halugraph.com', pathname: '/skmp/my-synth/' })).toBe('wss://halugraph.com/skmp/my-synth/ws');
    expect(defaultWsUrl({ protocol: 'http:', host: 'hlg.localhost:4000', pathname: '/u/p/' })).toBe('ws://hlg.localhost:4000/u/p/ws');
    expect(defaultWsUrl({ protocol: 'http:', host: '127.0.0.1:4747', pathname: '/' })).toBe('ws://127.0.0.1:4747/ws');
  });
});

describe('gateway close codes (M7, spec §13.6)', () => {
  it('reads the close code of an event, tolerating anything', () => {
    expect(closeCodeOf({ code: 4401 })).toBe(4401);
    expect(closeCodeOf({})).toBeNull();
    expect(closeCodeOf(null)).toBeNull();
    expect(closeCodeOf({ code: '4401' })).toBeNull();
  });
  it('knows the three gateway codes', () => {
    expect([WS_CLOSE_SIGNED_OUT, WS_CLOSE_ACCESS_REMOVED, WS_CLOSE_WORKSPACE_STOPPING].every(isGatewayCloseCode)).toBe(true);
    expect([1000, 1006, 1011, 4000, 4404].some(isGatewayCloseCode)).toBe(false);
  });
});

describe('sessionCheck (M7, spec §13.6 item 3: is the cloud session over?)', () => {
  it('is asked after every close with the code and whether the attempt had opened', () => {
    const sessionCheck = vi.fn(() => false);
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, sessionCheck });
    FakeSocket.instances[0].drop(1006); // never opened
    expect(sessionCheck).toHaveBeenLastCalledWith(1006, false);
    vi.advanceTimersByTime(600);
    FakeSocket.instances[1].open();
    FakeSocket.instances[1].drop(WS_CLOSE_SIGNED_OUT);
    expect(sessionCheck).toHaveBeenLastCalledWith(WS_CLOSE_SIGNED_OUT, true);
    conn.close();
  });

  it('true (at once) stops the reconnect loop for good', () => {
    const onStatus = vi.fn();
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, sessionCheck: () => true });
    conn.onStatus(onStatus);
    FakeSocket.instances[0].open();
    FakeSocket.instances[0].drop(WS_CLOSE_WORKSPACE_STOPPING);
    expect(onStatus).toHaveBeenLastCalledWith(false);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(conn.connected).toBe(false);
  });

  it('(finding 16) a pending answer holds the reconnect; false then reconnects as usual', async () => {
    let answer!: (v: boolean) => void;
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, sessionCheck: () => new Promise<boolean>((r) => (answer = r)) });
    FakeSocket.instances[0].open();
    FakeSocket.instances[0].drop(WS_CLOSE_SIGNED_OUT);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1); // asking the gateway: no reconnect yet
    answer(false); // the gateway says the session is fine: the workspace sent that code
    await vi.advanceTimersByTimeAsync(600);
    expect(FakeSocket.instances).toHaveLength(2);
    conn.close();
  });

  it('a pending answer of true stops the loop', async () => {
    let answer!: (v: boolean) => void;
    connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, sessionCheck: () => new Promise<boolean>((r) => (answer = r)) });
    FakeSocket.instances[0].drop(1006);
    answer(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('close() while the answer is pending: nothing reconnects afterwards', async () => {
    let answer!: (v: boolean) => void;
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, sessionCheck: () => new Promise<boolean>((r) => (answer = r)) });
    FakeSocket.instances[0].drop(1006);
    conn.close();
    answer(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('a throwing or rejecting check reconnects (the session is not known to be over)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const conn = connectWs({
      url: 'ws://x/ws',
      WebSocketImpl: FakeSocket,
      sessionCheck: () => {
        throw new Error('boom');
      },
    });
    FakeSocket.instances[0].drop(WS_CLOSE_ACCESS_REMOVED);
    await vi.advanceTimersByTimeAsync(600);
    expect(FakeSocket.instances).toHaveLength(2);
    conn.close();
    const conn2 = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, sessionCheck: () => Promise.reject(new Error('boom')) });
    FakeSocket.instances[2].drop(1006);
    await vi.advanceTimersByTimeAsync(600);
    expect(FakeSocket.instances).toHaveLength(4);
    conn2.close();
    err.mockRestore();
  });

  it('without a check every close reconnects (local tooling)', () => {
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket });
    FakeSocket.instances[0].open();
    FakeSocket.instances[0].drop(WS_CLOSE_SIGNED_OUT);
    vi.advanceTimersByTime(600);
    expect(FakeSocket.instances).toHaveLength(2);
    conn.close();
  });
});

describe('connectWs', () => {
  it('dispatches typed messages to type handlers and catch-all handlers', () => {
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket });
    const onState = vi.fn();
    const onFiles = vi.fn();
    const any = vi.fn();
    conn.on('state', onState);
    conn.on('files', onFiles);
    conn.onMessage(any);
    const s = FakeSocket.instances[0];
    s.open();
    s.send({ type: 'state', state });
    s.send({ type: 'files', changes: [{ kind: 'graph', name: 'main', event: 'change' }] });
    expect(onState).toHaveBeenCalledWith({ type: 'state', state });
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(onFiles.mock.calls[0][0].changes[0].name).toBe('main');
    expect(any).toHaveBeenCalledTimes(2);
    conn.close();
  });

  it('ignores malformed and unknown messages without throwing', () => {
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket });
    const any = vi.fn();
    conn.onMessage(any);
    const s = FakeSocket.instances[0];
    s.open();
    s.onmessage?.({ data: '{not json' });
    s.onmessage?.({ data: JSON.stringify({ nope: 1 }) });
    s.onmessage?.({ data: JSON.stringify(null) });
    s.onmessage?.({ data: JSON.stringify({ type: 'mystery' }) });
    s.onmessage?.({ data: new ArrayBuffer(2) });
    expect(any).not.toHaveBeenCalled();
    conn.close();
  });

  it('a throwing handler does not break other handlers', () => {
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket });
    const good = vi.fn();
    conn.on('saved', () => {
      throw new Error('handler bug');
    });
    conn.on('saved', good);
    const s = FakeSocket.instances[0];
    s.open();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    s.send({ type: 'saved', commit: 'c', message: 'm' });
    spy.mockRestore();
    expect(good).toHaveBeenCalledTimes(1);
    conn.close();
  });

  it('unsubscribe removes a handler', () => {
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket });
    const h = vi.fn();
    const off = conn.on('state', h);
    off();
    FakeSocket.instances[0].open();
    FakeSocket.instances[0].send({ type: 'state', state });
    expect(h).not.toHaveBeenCalled();
    conn.close();
  });

  it('reports connection status changes', () => {
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket });
    const status = vi.fn();
    conn.onStatus(status);
    expect(conn.connected).toBe(false);
    FakeSocket.instances[0].open();
    expect(conn.connected).toBe(true);
    FakeSocket.instances[0].drop();
    expect(conn.connected).toBe(false);
    expect(status.mock.calls.map((c) => c[0])).toEqual([true, false]);
    conn.close();
  });

  it('reconnects with exponential backoff and resets after a successful open', () => {
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, backoff: { initial: 100, max: 1000, factor: 2 } });
    expect(FakeSocket.instances).toHaveLength(1);
    FakeSocket.instances[0].drop(); // attempt 0 → 100 ms
    vi.advanceTimersByTime(99);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1].drop(); // attempt 1 → 200 ms
    vi.advanceTimersByTime(199);
    expect(FakeSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);
    FakeSocket.instances[2].drop(); // attempt 2 → 400 ms
    vi.advanceTimersByTime(400);
    expect(FakeSocket.instances).toHaveLength(4);
    FakeSocket.instances[3].open(); // success resets the attempt counter
    FakeSocket.instances[3].drop();
    vi.advanceTimersByTime(100);
    expect(FakeSocket.instances).toHaveLength(5);
    conn.close();
  });

  it('caps the backoff delay', () => {
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, backoff: { initial: 100, max: 300, factor: 10 } });
    FakeSocket.instances[0].drop();
    vi.advanceTimersByTime(100);
    FakeSocket.instances[1].drop();
    vi.advanceTimersByTime(299);
    expect(FakeSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);
    conn.close();
  });

  it('error followed by close schedules exactly one reconnect', () => {
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, backoff: { initial: 100, max: 1000, factor: 2 } });
    const s = FakeSocket.instances[0];
    s.onerror?.({});
    s.drop();
    vi.advanceTimersByTime(5000);
    // 0 dropped → 1 reconnect (pending, never opened/dropped) — no duplicates
    expect(FakeSocket.instances).toHaveLength(2);
    conn.close();
  });

  it('calls onReconnect only for reconnects, not the first open', () => {
    const onReconnect = vi.fn();
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, backoff: { initial: 10, max: 10, factor: 1 }, onReconnect });
    FakeSocket.instances[0].open();
    expect(onReconnect).not.toHaveBeenCalled();
    FakeSocket.instances[0].drop();
    vi.advanceTimersByTime(10);
    FakeSocket.instances[1].open();
    expect(onReconnect).toHaveBeenCalledTimes(1);
    conn.close();
  });

  it('calls onReconnect when the first open only succeeds after failed attempts (messages may have been missed)', () => {
    const onReconnect = vi.fn();
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, backoff: { initial: 10, max: 10, factor: 1 }, onReconnect });
    FakeSocket.instances[0].drop(); // never opened (server busy / proxy hiccup)
    vi.advanceTimersByTime(10);
    FakeSocket.instances[1].open();
    expect(onReconnect).toHaveBeenCalledTimes(1);
    conn.close();
  });

  it('a throwing onReconnect does not break the connection', () => {
    const conn = connectWs({
      url: 'ws://x/ws',
      WebSocketImpl: FakeSocket,
      backoff: { initial: 10, max: 10, factor: 1 },
      onReconnect: () => {
        throw new Error('resync bug');
      },
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    FakeSocket.instances[0].open();
    FakeSocket.instances[0].drop();
    vi.advanceTimersByTime(10);
    FakeSocket.instances[1].open();
    spy.mockRestore();
    expect(conn.connected).toBe(true);
    const any = vi.fn();
    conn.onMessage(any);
    FakeSocket.instances[1].send({ type: 'saved', commit: null, message: '' });
    expect(any).toHaveBeenCalledTimes(1);
    conn.close();
  });

  it('close() stops reconnecting and closes the socket; idempotent', () => {
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, backoff: { initial: 10, max: 10, factor: 1 } });
    const s = FakeSocket.instances[0];
    s.open();
    conn.close();
    conn.close();
    expect(s.closed).toBe(true);
    s.drop();
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('close() while a reconnect is pending cancels it', () => {
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: FakeSocket, backoff: { initial: 50, max: 50, factor: 1 } });
    FakeSocket.instances[0].drop();
    conn.close();
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('survives a constructor that throws (e.g. invalid URL) by retrying', () => {
    let fail = true;
    class Throwing extends FakeSocket {
      constructor(url: string) {
        if (fail) throw new Error('bad');
        super(url);
      }
    }
    const conn = connectWs({ url: 'ws://x/ws', WebSocketImpl: Throwing, backoff: { initial: 10, max: 10, factor: 1 } });
    expect(FakeSocket.instances).toHaveLength(0);
    fail = false;
    vi.advanceTimersByTime(10);
    expect(FakeSocket.instances).toHaveLength(1);
    conn.close();
  });
});
