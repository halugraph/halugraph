/**
 * A terminal used with fingers (spec §11.1 *By touch*), in every layout; mouse, wheel and trackpad never come here. A swipe
 * presses the arrow keys, two fingers scroll, a tap opens a link or gives the terminal the keyboard, a hold marks the word
 * or finds the link under it. What the fingers mean is decided in gesture.ts, what lies under them in screenText.ts.
 */
import type { Terminal } from '@xterm/xterm';
import { create } from 'zustand';
import { HOLD_MS, TerminalGesture, stepFor, type GestureAction, type Pt } from './gesture';
import { webLinkAt, wordAt, type ScreenRow } from './screenText';

/** Whether somebody has swiped in a terminal of this browser: then the hint below it is not needed. */
export const SWIPE_HINT_KEY = 'halugraph.terminal.swipeHint.v1';

function hintSeen(): boolean {
  try {
    return localStorage.getItem(SWIPE_HINT_KEY) === '1';
  } catch {
    return false;
  }
}
export const useSwipeHint = create<{ seen: boolean }>()(() => ({ seen: hintSeen() }));

export function noteSwiped(): void {
  if (useSwipeHint.getState().seen) return;
  useSwipeHint.setState({ seen: true });
  try {
    localStorage.setItem(SWIPE_HINT_KEY, '1');
  } catch {
    // blocked: the hint comes back with the next page
  }
}

export interface TouchHandlers {
  press(key: 'up' | 'down'): void;
  /** The `Scroll` switch of the key row. */
  scrolls(): boolean;
  openLink(url: string): void;
  /** What a tap on this cell (1-based, as xterm's links) does besides, or null. */
  otherLink(col: number, line: number): (() => void) | null;
  /** A finger rested at `at`, on `link` or on a word that is selected now. */
  held(at: Pt, link: string | null): void;
}

/** Rows to look at above and below the finger for an address that goes over several. */
const AROUND = 40;

function cellAt(term: Terminal, at: Pt): { col: number; line: number } | null {
  const box = term.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
  if (!box || box.width === 0 || box.height === 0) return null;
  const col = Math.floor(((at.x - box.left) / box.width) * term.cols);
  const row = Math.floor(((at.y - box.top) / box.height) * term.rows);
  return col < 0 || col >= term.cols || row < 0 || row >= term.rows ? null : { col, line: term.buffer.active.viewportY + row };
}

function rowText(term: Terminal, line: number): ScreenRow | null {
  const l = term.buffer.active.getLine(line);
  if (!l) return null;
  let text = '';
  for (let x = 0; x < l.length; x++) text += l.getCell(x)?.getChars()[0] ?? ' ';
  return { text: text.trimEnd(), wrapped: l.isWrapped };
}

function linkAt(term: Terminal, cell: { col: number; line: number }): string | null {
  const first = Math.max(0, cell.line - AROUND);
  const rows: ScreenRow[] = [];
  for (let line = first; line <= cell.line + AROUND; line++) {
    const row = rowText(term, line);
    if (!row) break;
    rows.push(row);
  }
  return webLinkAt(rows, cell.line - first, cell.col, term.cols);
}

/** Listen to the fingers on `host`, the element around the terminal. Returns "stop". */
export function installTouch(host: HTMLElement, term: Terminal, on: TouchHandlers): () => void {
  const rowHeight = () => (term.element?.querySelector('.xterm-screen')?.clientHeight ?? 0) / term.rows || 17;
  const gesture = new TerminalGesture({ step: () => stepFor(rowHeight()), scrolls: on.scrolls });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let swiped = false;
  /** Pixels scrolled that do not make a row yet. */
  let rest = 0;
  const points = (list: TouchList): Pt[] => Array.from(list, (t) => ({ x: t.clientX, y: t.clientY }));

  const scroll = (by: number, at: Pt) => {
    rest += by;
    const lines = Math.trunc(rest / rowHeight());
    if (lines === 0) return;
    rest -= lines * rowHeight();
    // a full-screen program has no older output here; one that takes the mouse scrolls its own
    if (term.buffer.active.type === 'alternate') {
      if (term.modes.mouseTrackingMode === 'none') return;
      for (let k = 0; k < Math.abs(lines); k++)
        term.element?.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: -Math.sign(lines) }));
    } else term.scrollLines(-lines);
  };
  const act = (a: GestureAction, at: Pt) => {
    if (a.type === 'key') {
      swiped = true;
      on.press(a.key);
    } else if (a.type === 'scroll') scroll(a.by, at);
  };
  const hold = () => {
    clearTimeout(timer);
    const at = gesture.hold();
    if (!at) return;
    const cell = cellAt(term, at);
    const link = cell && linkAt(term, cell);
    const word = cell && !link ? wordAt(rowText(term, cell.line)?.text ?? '', cell.col) : null;
    if (cell && word) term.select(word.start, cell.line, word.length);
    on.held(at, link);
  };

  const onStart = (e: TouchEvent) => {
    clearTimeout(timer);
    gesture.start(points(e.touches), e.timeStamp);
    rest = 0;
    if (e.touches.length === 1) timer = setTimeout(hold, HOLD_MS);
  };
  const onMove = (e: TouchEvent) => {
    if (e.cancelable) e.preventDefault(); // older Safari: `touch-action` alone does not keep the page from being pulled
    const at = points(e.touches);
    for (const a of gesture.move(at, e.timeStamp)) act(a, at[0]);
  };
  const onEnd = (e: TouchEvent) => {
    clearTimeout(timer);
    const a = gesture.end(e.touches.length);
    if (e.touches.length === 0 && swiped) {
      swiped = false;
      noteSwiped(); // only now: the hint's place changes the size of the terminal
    }
    if (a?.type !== 'tap') {
      if (e.cancelable) e.preventDefault(); // no click of a finger that did something else
      return;
    }
    const cell = cellAt(term, a.at);
    if (!cell) return;
    const url = linkAt(term, cell);
    const open = url ? () => on.openLink(url) : on.otherLink(cell.col + 1, cell.line + 1);
    if (!open) return; // the click that follows gives the terminal the keyboard
    if (e.cancelable) e.preventDefault();
    open();
  };
  const onCancel = () => {
    clearTimeout(timer);
    gesture.cancel();
    swiped = false;
  };
  /** Android's own long press, sooner or later than {@link HOLD_MS}. */
  const onMenu = (e: Event) => {
    if ((e as PointerEvent).pointerType !== 'touch') return;
    e.preventDefault();
    e.stopPropagation();
    hold();
  };
  host.addEventListener('touchstart', onStart, { passive: true });
  host.addEventListener('touchmove', onMove, { passive: false });
  host.addEventListener('touchend', onEnd, { passive: false });
  host.addEventListener('touchcancel', onCancel);
  host.addEventListener('contextmenu', onMenu);
  return () => {
    clearTimeout(timer);
    host.removeEventListener('touchstart', onStart);
    host.removeEventListener('touchmove', onMove);
    host.removeEventListener('touchend', onEnd);
    host.removeEventListener('touchcancel', onCancel);
    host.removeEventListener('contextmenu', onMenu);
  };
}
