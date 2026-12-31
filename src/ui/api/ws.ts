/**
 * WebSocket client for `/ws` (server → UI messages, see WsMessage in src/shared/api.ts).
 * Reconnects forever with exponential backoff; malformed or unknown messages are ignored.
 *
 * *(M7, spec §13.6)* The socket lives under the page's base path (`appBase`). After every close the caller's
 * `sessionCheck` decides whether the cloud session ended (`cloud/session.ts` `sessionEndedByClose`: 4503 at once;
 * 4401 / 4403 and, on a hosted page, an attempt that never opened once the gateway's `GET /_/api/me` confirms):
 * then the loop ends for good — reconnecting cannot help. Nothing reconnects while it is being decided.
 */
import { WS_CLOSE_ACCESS_REMOVED, WS_CLOSE_SIGNED_OUT, WS_CLOSE_WORKSPACE_STOPPING, type WsMessage } from '../../shared/api';
import { WS_PATH, appBase, wsOrigin, type LocationLike } from './base';

/** The subset of the browser WebSocket we use (lets tests inject a fake). */
export interface WebSocketLike {
  onopen: ((ev: never) => void) | null;
  onclose: ((ev: never) => void) | null;
  onerror: ((ev: never) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

export type WebSocketCtor = new (url: string) => WebSocketLike;

export interface BackoffOptions {
  /** First retry delay in ms. */
  initial: number;
  /** Upper bound in ms. */
  max: number;
  factor: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { initial: 500, max: 10_000, factor: 2 };

export type WsType = WsMessage['type'];
export type WsMessageOf<T extends WsType> = Extract<WsMessage, { type: T }>;

const KNOWN_TYPES: ReadonlySet<string> = new Set<WsType>(['state', 'files', 'notification', 'saved', 'compile', 'atto']);

export interface WsOptions {
  /** Default: derived from window.location (`ws(s)://<host>/ws`). */
  url?: string;
  WebSocketImpl?: WebSocketCtor;
  backoff?: BackoffOptions;
  /**
   * Called after every successful open that follows a gap — a reconnect, or a first open that only
   * succeeded after failed attempts — so the caller can resync what it may have missed. Not called
   * when the very first attempt connects.
   */
  onReconnect?: () => void;
  /**
   * *(M7)* Asked after every close (`code`: the close code or null; `opened`: whether this attempt had opened) before
   * the loop goes on: true — or a promise of true — means the cloud session ended and the loop stops for good; false
   * reconnects as usual (also when it throws or rejects). No reconnect happens while a promise is pending.
   * Default: none (every close reconnects).
   */
  sessionCheck?: (code: number | null, opened: boolean) => boolean | Promise<boolean>;
}

export interface WsConnection {
  readonly connected: boolean;
  /** Subscribe to one message type. Returns an unsubscribe function. */
  on<T extends WsType>(type: T, handler: (msg: WsMessageOf<T>) => void): () => void;
  /** Subscribe to every (valid) message. */
  onMessage(handler: (msg: WsMessage) => void): () => void;
  /** Connection status changes (true = open). */
  onStatus(handler: (connected: boolean) => void): () => void;
  /** Stop for good (no more reconnects). Idempotent. */
  close(): void;
}

/** Delay before reconnect attempt number `attempt` (0-based). */
export function backoffDelay(attempt: number, o: BackoffOptions): number {
  const a = Math.max(0, Math.floor(attempt) || 0);
  return Math.min(o.max, o.initial * Math.pow(o.factor, a));
}

/** `ws://host<base>/ws` for http pages, `wss://host<base>/ws` for https pages (base: `appBase`, '' locally). */
export function defaultWsUrl(loc: LocationLike = window.location): string {
  return `${wsOrigin(loc)}${appBase(loc)}${WS_PATH}`;
}

/** The close codes of the cloud gateway (spec §13.6): reconnecting cannot help after these. */
const GATEWAY_CLOSE_CODES: ReadonlySet<number> = new Set([WS_CLOSE_SIGNED_OUT, WS_CLOSE_ACCESS_REMOVED, WS_CLOSE_WORKSPACE_STOPPING]);

/** Whether `code` is one of the gateway's close codes (4401, 4403, 4503). */
export function isGatewayCloseCode(code: number | null): boolean {
  return code !== null && GATEWAY_CLOSE_CODES.has(code);
}

/** The `code` of a close event, or null (fakes and old browsers may send none). */
export function closeCodeOf(ev: unknown): number | null {
  const code = typeof ev === 'object' && ev !== null ? (ev as { code?: unknown }).code : undefined;
  return typeof code === 'number' && Number.isFinite(code) ? code : null;
}

function parseMessage(data: unknown): WsMessage | null {
  if (typeof data !== 'string') return null;
  let v: unknown;
  try {
    v = JSON.parse(data);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const type = (v as { type?: unknown }).type;
  if (typeof type !== 'string' || !KNOWN_TYPES.has(type)) return null;
  return v as WsMessage; // `type` was checked above; the payload shape is the server's contract
}

/** Open a reconnecting WebSocket connection. */
export function connectWs(options: WsOptions = {}): WsConnection {
  const url = options.url ?? defaultWsUrl();
  // The DOM WebSocket's handler types (Event, CloseEvent, …) are narrower than WebSocketLike's.
  const Impl: WebSocketCtor = options.WebSocketImpl ?? (WebSocket as unknown as WebSocketCtor);
  const backoff = options.backoff ?? DEFAULT_BACKOFF;

  const typed = new Map<string, Set<(msg: WsMessage) => void>>();
  const all = new Set<(msg: WsMessage) => void>();
  const statusHandlers = new Set<(connected: boolean) => void>();

  let socket: WebSocketLike | null = null;
  let connected = false;
  let stopped = false;
  let attempt = 0;
  /** True once the connection has been down (a failed attempt or a drop) — the next open resyncs. */
  let hadGap = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const safeCall = <A>(fn: (a: A) => void, arg: A) => {
    try {
      fn(arg);
    } catch (e) {
      console.error('halugraph ws handler failed', e);
    }
  };

  const setConnected = (value: boolean) => {
    if (connected === value) return;
    connected = value;
    for (const h of [...statusHandlers]) safeCall(h, value);
  };

  const scheduleReconnect = () => {
    hadGap = true;
    if (stopped || timer !== null) return;
    const delay = backoffDelay(attempt, backoff);
    attempt += 1;
    timer = setTimeout(() => {
      timer = null;
      open();
    }, delay);
  };

  const dispatch = (msg: WsMessage) => {
    for (const h of [...(typed.get(msg.type) ?? [])]) safeCall(h, msg);
    for (const h of [...all]) safeCall(h, msg);
  };

  /** Stop for good (the cloud session ended). */
  const stopForGood = () => {
    stopped = true;
    hadGap = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    setConnected(false);
  };

  /** After a close: ask `sessionCheck` (when given), then stop or reconnect. */
  const afterClose = (code: number | null, opened: boolean) => {
    let verdict: boolean | Promise<boolean> = false;
    try {
      verdict = options.sessionCheck ? options.sessionCheck(code, opened) : false;
    } catch (e) {
      console.error('halugraph ws sessionCheck failed', e);
    }
    if (typeof verdict === 'boolean') {
      if (verdict) stopForGood();
      else scheduleReconnect();
      return;
    }
    hadGap = true;
    verdict.then(
      (ended) => {
        if (stopped) return;
        if (ended) stopForGood();
        else scheduleReconnect();
      },
      (e: unknown) => {
        console.error('halugraph ws sessionCheck failed', e);
        if (!stopped) scheduleReconnect();
      },
    );
  };

  function open() {
    if (stopped) return;
    let s: WebSocketLike;
    try {
      s = new Impl(url);
    } catch {
      scheduleReconnect();
      return;
    }
    socket = s;
    let opened = false;
    s.onopen = () => {
      if (socket !== s) return;
      opened = true;
      attempt = 0;
      setConnected(true);
      if (hadGap && options.onReconnect) safeCall(options.onReconnect, undefined);
      hadGap = false;
    };
    s.onmessage = (ev) => {
      if (socket !== s) return;
      const msg = parseMessage(ev.data);
      if (msg) dispatch(msg);
    };
    s.onerror = () => {
      // A close event always follows an error; reconnect is handled there.
    };
    s.onclose = (ev: unknown) => {
      if (socket !== s) return;
      socket = null;
      setConnected(false);
      // (M7) signed out / access removed / workspace stopping → stop for good; else reconnect
      afterClose(closeCodeOf(ev), opened);
    };
  }

  open();

  return {
    get connected() {
      return connected;
    },
    on(type, handler) {
      let set = typed.get(type);
      if (!set) typed.set(type, (set = new Set()));
      const h = handler as (msg: WsMessage) => void;
      set.add(h);
      return () => {
        set.delete(h);
      };
    },
    onMessage(handler) {
      all.add(handler);
      return () => {
        all.delete(handler);
      };
    },
    onStatus(handler) {
      statusHandlers.add(handler);
      return () => {
        statusHandlers.delete(handler);
      };
    },
    close() {
      if (stopped) return;
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const s = socket;
      socket = null;
      s?.close();
      setConnected(false);
    },
  };
}
