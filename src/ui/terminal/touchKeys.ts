/** What the keys of the row below a terminal send (spec §11.1 *By touch*). */

export type RowKey = 'escape' | 'tab' | 'enter' | 'up' | 'down' | 'left' | 'right';

const ARROWS = { up: 'A', down: 'B', right: 'C', left: 'D' } as const;

/** `app`: the program asked for application cursor keys. */
export function keySequence(key: RowKey, o: { app: boolean; ctrl: boolean }): string {
  if (key === 'escape') return '\x1b';
  if (key === 'tab') return '\t';
  if (key === 'enter') return '\r';
  if (o.ctrl) return `\x1b[1;5${ARROWS[key]}`;
  return `\x1b${o.app ? 'O' : '['}${ARROWS[key]}`;
}

/** What one typed character is with Ctrl held; anything without such a form stays. */
export function withCtrl(data: string): string {
  if (data === ' ') return '\x00';
  if (data === '?') return '\x7f';
  return /^[@-_a-z]$/.test(data) ? String.fromCharCode(data.charCodeAt(0) & 0x1f) : data;
}
