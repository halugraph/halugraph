/**
 * The terminal WebSocket (spec §11, protocol in src/shared/api.ts): `/ws/terminal/<id>?token=…`,
 * binary frames for PTY bytes both ways, JSON text frames for control messages.
 *
 * - Reconnects with exponential backoff after a drop (a server restart, a sleeping laptop); the token
 *   and the URL are read again for every attempt. Stops for good after `exit` (nothing more can come)
 *   or `close()`.
 * - Input typed before the socket is open is queued (bounded) and sent on open, so the first keys of a
 *   new terminal are not lost.
 * - Big input (a pasted file) goes out in frames of at most `MAX_INPUT_FRAME` bytes, cut between UTF-8
 *   characters: the server drops a connection whose frame is bigger than 1 MiB (the paste was lost and
 *   the screen replayed).
 * - Resizes are debounced (`RESIZE_DEBOUNCE_MS`) and a size equal to the last one the server knows is
 *   never sent — on Windows, Git Bash under ConPTY can lose the first key typed after a resize.
 * - No xterm here: the view (TerminalView) owns the renderer and the replay gate (replayGate.ts).
 * - *(M7, spec §13.6)* After every close `sessionEndedByClose` (`cloud/session.ts`) decides whether the cloud
 *   session ended — 4503 at once; 4401 / 4403 and, on a hosted page, an attempt refused before it opened once the
 *   gateway's `GET /_/api/me` confirms — and then this socket stops for good (no retry while it is being decided);
 *   when the session ends any other way (a 401), every terminal socket closes and stops retrying.
 */
import type { TerminalControlMessage } from '../../shared/api';
import { backoffDelay, closeCodeOf, DEFAULT_BACKOFF, type BackoffOptions } from '../api/ws';
import { onSessionEnded, sessionEndedByClose } from '../cloud/session';
import { readTerminalToken, terminalSocketUrl } from './token';

/** Debounce of resize messages (ms). */
export const RESIZE_DEBOUNCE_MS = 100;
/** Most bytes of input queued while the socket is not open (older input is dropped first). */
export const MAX_QUEUED_INPUT = 64 * 1024;
/**
 * Largest input frame (bytes). The server refuses frames above 1 MiB (src/server/terminal/routes.ts
 * TERMINAL_WS_MAX_PAYLOAD) by closing the connection; smaller frames also let output interleave.
 */
export const MAX_INPUT_FRAME = 256 * 1024;

/** Split input into frames of 1…`max` bytes, never inside a UTF-8 character (when it is UTF-8); none for no input. */
export function inputFrames(bytes: Uint8Array, max: number = MAX_INPUT_FRAME): Uint8Array[] {
  if (bytes.length === 0) return [];
  if (bytes.length <= max) return [bytes];
  const out: Uint8Array[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + max, bytes.length);
    if (end < bytes.length) {
      // back off over continuation bytes (at most 3: a UTF-8 character has at most 4 bytes)
      let cut = end;
      while (cut > start && end - cut < 3 && (bytes[cut] & 0xc0) === 0x80) cut--;
      if ((bytes[cut] & 0xc0) !== 0x80 && cut > start) end = cut;
    }
    out.push(bytes.subarray(start, end));
    start = end;
  }
  return out;
}

/** The subset of the browser WebSocket used here (tests inject a fake). */
export interface TerminalWebSocketLike {
  binaryType: string;
  readyState: number;
  onopen: ((ev: never) => void) | null;
  onclose: ((ev: never) => void) | null;
  onerror: ((ev: never) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string | ArrayBufferLike | ArrayBufferView): void;
  close(): void;
}
export type TerminalWebSocketCtor = new (url: string) => TerminalWebSocketLike;

/** `connecting` (first attempt), `open`, `reconnecting` (after a drop / failed attempt), `closed` (for good). */
export type TerminalLinkState = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface TerminalSocketHandlers {
  /** PTY output (binary frames). */
  onData?(bytes: Uint8Array): void;
  onReplay?(phase: 'start' | 'end'): void;
  onExit?(code: number | null, signal: string | null): void;
  onTitle?(title: string): void;
  onState?(state: TerminalLinkState): void;
}

export interface TerminalSocketOptions {
  id: string;
  /** The size the server has now (TerminalInfo.cols / rows): resizes to it are not sent. */
  size?: { cols: number; rows: number };
  /** Default: `terminalSocketUrl(id, readTerminalToken())`, computed for every attempt. */
  url?: () => string;
  WebSocketImpl?: TerminalWebSocketCtor;
  backoff?: BackoffOptions;
  resizeDebounceMs?: number;
}

export interface TerminalSocket {
  readonly state: TerminalLinkState;
  /** Send input (keys, pastes): a string (UTF-8 encoded) or raw bytes. Queued while not open. */
  send(data: string | Uint8Array): void;
  /** Ask for a size (debounced; equal sizes are skipped). Invalid sizes are ignored. */
  resize(cols: number, rows: number): void;
  /** The size the server has now (from a state update); a pending equal resize is then not sent. */
  noteServerSize(cols: number, rows: number): void;
  /** Stop for good. Idempotent. */
  close(): void;
}

const OPEN = 1;
const encoder = new TextEncoder();

/** The largest size the server accepts (src/server/terminal/sessions.ts MAX_TERMINAL_SIZE). */
export const MAX_SIZE = 1000;

/** A usable terminal size: whole numbers in 1..MAX_SIZE. */
export function isValidSize(cols: number, rows: number): boolean {
  const ok = (n: number) => Number.isInteger(n) && n >= 1 && n <= MAX_SIZE;
  return ok(cols) && ok(rows);
}

/** Parse a control frame; null for anything malformed or unknown. */
export function parseControlMessage(data: string): TerminalControlMessage | null {
  let v: unknown;
  try {
    v = JSON.parse(data);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const m = v as Record<string, unknown>;
  switch (m.type) {
    case 'replay':
      return m.phase === 'start' || m.phase === 'end' ? { type: 'replay', phase: m.phase } : null;
    case 'exit': {
      const code = typeof m.code === 'number' && Number.isFinite(m.code) ? m.code : null;
      const signal = typeof m.signal === 'string' ? m.signal : null;
      return { type: 'exit', code, signal };
    }
    case 'title':
      return typeof m.title === 'string' ? { type: 'title', title: m.title } : null;
    case 'resize':
      return typeof m.cols === 'number' && typeof m.rows === 'number' ? { type: 'resize', cols: m.cols, rows: m.rows } : null;
    default:
      return null;
  }
}

function toBytes(data: unknown): Uint8Array | null {
  // Tag check, not instanceof: the buffer may come from another realm (workers, test environments).
  if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') return new Uint8Array(data as ArrayBuffer);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** Open a terminal socket (see the module header). */
export function connectTerminal(options: TerminalSocketOptions, handlers: TerminalSocketHandlers = {}): TerminalSocket {
  const urlFor = options.url ?? (() => terminalSocketUrl(options.id, readTerminalToken()));
  // The DOM WebSocket's handler types are narrower than TerminalWebSocketLike's.
  const Impl: TerminalWebSocketCtor = options.WebSocketImpl ?? (WebSocket as unknown as TerminalWebSocketCtor);
  const backoff = options.backoff ?? DEFAULT_BACKOFF;
  const debounceMs = options.resizeDebounceMs ?? RESIZE_DEBOUNCE_MS;

  let state: TerminalLinkState = 'connecting';
  let socket: TerminalWebSocketLike | null = null;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The size the server has (last sent, or reported). */
  let serverSize = options.size && isValidSize(options.size.cols, options.size.rows) ? { ...options.size } : null;
  /** The size we want; sent when the debounce fires and the socket is open. */
  let wanted: { cols: number; rows: number } | null = null;
  let queue: Uint8Array[] = [];
  let queued = 0;

  const call = <A extends unknown[]>(fn: ((...a: A) => void) | undefined, ...args: A) => {
    if (!fn) return;
    try {
      fn(...args);
    } catch (e) {
      console.error('halugraph terminal handler failed', e);
    }
  };

  const setState = (next: TerminalLinkState) => {
    if (state === next) return;
    state = next;
    call(handlers.onState, next);
  };

  const flushResize = () => {
    if (!wanted || !socket || socket.readyState !== OPEN) return;
    const w = wanted;
    wanted = null;
    if (serverSize && serverSize.cols === w.cols && serverSize.rows === w.rows) return;
    serverSize = w;
    socket.send(JSON.stringify({ type: 'resize', cols: w.cols, rows: w.rows } satisfies TerminalControlMessage));
  };

  const flushQueue = () => {
    if (!socket || socket.readyState !== OPEN || queue.length === 0) return;
    const pending = queue;
    queue = [];
    queued = 0;
    for (const chunk of pending) sendFrames(chunk);
  };

  const sendFrames = (bytes: Uint8Array) => {
    for (const frame of inputFrames(bytes)) socket!.send(frame);
  };

  const enqueue = (bytes: Uint8Array) => {
    queue.push(bytes);
    queued += bytes.length;
    while (queued > MAX_QUEUED_INPUT && queue.length > 0) queued -= queue.shift()!.length;
  };

  const scheduleRetry = () => {
    if (state === 'closed' || retryTimer !== null) return;
    setState('reconnecting');
    const delay = backoffDelay(attempt, backoff);
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      open();
    }, delay);
  };

  let offSessionEnd: (() => void) | null = null;
  const stop = () => {
    offSessionEnd?.();
    offSessionEnd = null;
    setState('closed');
    if (retryTimer !== null) clearTimeout(retryTimer);
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    retryTimer = resizeTimer = null;
    queue = [];
    queued = 0;
    const s = socket;
    socket = null;
    if (s) {
      s.onopen = s.onclose = s.onerror = s.onmessage = null;
      try {
        s.close();
      } catch {
        // already closed
      }
    }
  };

  function open() {
    if (state === 'closed') return;
    let s: TerminalWebSocketLike;
    try {
      s = new Impl(urlFor());
    } catch {
      scheduleRetry();
      return;
    }
    s.binaryType = 'arraybuffer';
    socket = s;
    let opened = false;
    s.onopen = () => {
      if (socket !== s) return;
      opened = true;
      attempt = 0;
      setState('open');
      flushQueue();
      flushResize();
    };
    s.onmessage = (ev) => {
      if (socket !== s) return;
      if (typeof ev.data === 'string') {
        const msg = parseControlMessage(ev.data);
        if (!msg) return;
        if (msg.type === 'replay') call(handlers.onReplay, msg.phase);
        else if (msg.type === 'title') call(handlers.onTitle, msg.title);
        else if (msg.type === 'exit') {
          call(handlers.onExit, msg.code, msg.signal);
          stop(); // an exited session sends nothing more
        }
        return;
      }
      const bytes = toBytes(ev.data);
      if (bytes && bytes.length) call(handlers.onData, bytes);
    };
    s.onerror = () => {
      // a close event follows
    };
    s.onclose = (ev: unknown) => {
      if (socket !== s) return;
      socket = null;
      // (M7) the cloud session ended (signed out / access removed / workspace stopping): no retry can help
      let verdict: boolean | Promise<boolean>;
      try {
        verdict = sessionEndedByClose(closeCodeOf(ev), opened);
      } catch {
        verdict = false;
      }
      if (typeof verdict === 'boolean') {
        if (verdict) stop();
        else scheduleRetry();
        return;
      }
      setState('reconnecting'); // asking the gateway first
      verdict.then(
        (ended) => {
          if (state === 'closed' || socket !== null) return;
          if (ended) stop();
          else scheduleRetry();
        },
        () => {
          if (state !== 'closed' && socket === null) scheduleRetry();
        },
      );
    };
  }

  call(handlers.onState, state);
  offSessionEnd = onSessionEnded(() => stop());
  open();

  return {
    get state() {
      return state;
    },
    send(data) {
      if (state === 'closed') return;
      const bytes = typeof data === 'string' ? encoder.encode(data) : data;
      if (bytes.length === 0) return;
      if (socket && socket.readyState === OPEN) {
        flushQueue();
        sendFrames(bytes);
      } else enqueue(bytes);
    },
    resize(cols, rows) {
      if (state === 'closed' || !isValidSize(cols, rows)) return;
      wanted = { cols, rows };
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        flushResize();
      }, debounceMs);
    },
    noteServerSize(cols, rows) {
      if (isValidSize(cols, rows)) serverSize = { cols, rows };
    },
    close: stop,
  };
}
