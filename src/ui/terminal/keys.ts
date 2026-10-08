/**
 * Keys inside a focused terminal (spec §11, §7.7). The terminal is a modal key scope: global bindings
 * never run there and every key goes to the shell, except these terminal keys:
 *
 * | keys (Linux / Windows)          | macOS            | action                                   |
 * |---------------------------------|------------------|------------------------------------------|
 * | Ctrl+Shift+C                    | Cmd+C            | copy the selection                       |
 * | Ctrl+Shift+V (Shift+Insert)     | Cmd+V            | paste (the browser's own paste event)    |
 * | Ctrl+C with a selection (Windows server) | —       | copy (without a selection: ^C, as usual) |
 * | Ctrl+V (Windows server)         | —                | paste                                    |
 * | Ctrl+Shift+F                    | Cmd+F            | find                                     |
 * | Ctrl+`                          | Cmd+` / Ctrl+`   | leave the terminal (back to the editor)  |
 * | Ctrl+Shift+`                    | Cmd+Shift+`      | new terminal                             |
 * | Cmd+A                           | —                | select all (macOS)                       |
 *
 * "Windows server" = `ProjectInfo.platform === 'win32'`: its shells (PowerShell, cmd, Git Bash in
 * Windows Terminal) use Ctrl+V / Ctrl+C-with-selection for the clipboard.
 *
 * "Copy" copies xterm's own selection. In a program that takes the mouse (Claude Code's full-screen view,
 * OpenCode, vim `mouse=a`) a plain drag selects in the program, not in xterm — there is then nothing for
 * Ctrl+Shift+C to copy; the program copies by itself through OSC 52 (TerminalView, osc52.ts). Shift+drag
 * (macOS: Option+drag) selects in xterm. Ctrl+Shift+C never reaches the program (it would be ^C).
 */
import type { KeyEventLike } from '../commands/registry';

export type TerminalKeyAction = 'copy' | 'paste' | 'find' | 'toggle' | 'new' | 'selectAll' | 'shell';

export interface TerminalKeyOptions {
  isMac: boolean;
  /** The server runs on Windows (ProjectInfo.platform === 'win32'). */
  windowsShell: boolean;
  hasSelection: boolean;
}

/** The typed letter, else the physical key's letter (non-Latin layouts). */
function letter(e: KeyEventLike): string {
  const k = (e.key ?? '').toLowerCase();
  if (/^[a-z]$/.test(k)) return k;
  const m = /^Key([A-Z])$/.exec(e.code ?? '');
  return m ? m[1].toLowerCase() : k;
}

const isBackquote = (e: KeyEventLike) => e.code === 'Backquote' || e.key === '`' || e.key === '~';

/** What a keydown inside the terminal does (see the module header). */
export function terminalKeyAction(e: KeyEventLike, o: TerminalKeyOptions): TerminalKeyAction {
  const l = letter(e);
  if (o.isMac) {
    if (e.metaKey && !e.ctrlKey && !e.altKey) {
      if (isBackquote(e)) return e.shiftKey ? 'new' : 'toggle';
      if (!e.shiftKey && l === 'c') return 'copy';
      if (!e.shiftKey && l === 'v') return 'paste';
      if (!e.shiftKey && l === 'f') return 'find';
      if (!e.shiftKey && l === 'a') return 'selectAll';
    }
    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && isBackquote(e)) return 'toggle';
    return 'shell';
  }
  if (e.metaKey) return 'shell';
  if (!e.ctrlKey && !e.altKey && e.shiftKey && e.key === 'Insert') return 'paste';
  if (!e.ctrlKey || e.altKey) return 'shell';
  if (isBackquote(e)) return e.shiftKey ? 'new' : 'toggle';
  if (e.shiftKey) {
    if (l === 'c') return 'copy';
    if (l === 'v') return 'paste';
    if (l === 'f') return 'find';
    return 'shell';
  }
  if (o.windowsShell && l === 'v') return 'paste';
  if (o.windowsShell && l === 'c' && o.hasSelection) return 'copy';
  return 'shell';
}
