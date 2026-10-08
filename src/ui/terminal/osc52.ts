/**
 * OSC 52 — "manipulate selection data" (spec §11): how a program in the terminal puts text on the
 * clipboard, `ESC ] 52 ; <targets> ; <base64> BEL` (or `ST`). Programs that take the mouse copy this way:
 * Claude Code's full-screen mode copies its own selection on select, OpenCode and tmux / vim plugins on a
 * key. xterm.js has no OSC 52 handler of its own; TerminalView registers one with `parseOsc52`.
 *
 * Only writes are honoured, and only while the terminal has the keyboard focus and is not replaying
 * (TerminalView). A query (`?`) is never answered — a program never reads the user's clipboard — and a
 * clear (empty or malformed data) never empties it.
 */

/** The longest base64 payload taken (≈ 6 MiB of text); xterm aborts an OSC beyond 10 MB anyway. */
export const OSC52_MAX_BASE64 = 8 * 1024 * 1024;

/** What an OSC 52 sequence asks for: a write of `text`, or something halugraph ignores (`null`). */
export type Osc52Request = { kind: 'write'; text: string } | null;

/** The selection targets: clipboard, primary, secondary, select, cut buffers 0–7 (all mean "the clipboard" here). */
const TARGETS = /^[cpqs0-7]*$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Parse an OSC 52 payload (`<targets>;<data>`, what xterm hands its OSC handler). */
export function parseOsc52(payload: string): Osc52Request {
  const semi = payload.indexOf(';');
  if (semi < 0) return null;
  const targets = payload.slice(0, semi);
  const data = payload.slice(semi + 1).replace(/[\t\n\f\r ]/g, '');
  if (!TARGETS.test(targets)) return null;
  if (data === '' || data === '?' || data.length > OSC52_MAX_BASE64 || data.length % 4 === 1 || !BASE64.test(data)) return null;
  let binary: string;
  try {
    binary = atob(data);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const text = new TextDecoder('utf-8').decode(bytes);
  return text === '' ? null : { kind: 'write', text };
}
