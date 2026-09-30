/**
 * Which shell the copyable terminal commands are written for (M4, spec §10): the server's OS family
 * (`ProjectInfo.platform`, see `src/shared/shellCommands.ts` `osFamilyOf`) and, for a Windows server,
 * the user's choice of PowerShell / Command Prompt / Git Bash — remembered per browser
 * (localStorage `vibegraph.terminalShell.v1`), shared by the Agent connect card, Welcome and the
 * tutorial's connect step.
 */
import { create } from 'zustand';
import { WINDOWS_SHELLS, osFamilyOf, shellsFor, type OsFamily, type TerminalShell, type WindowsShell } from '../../shared/shellCommands';
import { useStore } from './store';

export const TERMINAL_SHELL_KEY = 'vibegraph.terminalShell.v1';

/** The Windows shell offered first: PowerShell is what Windows Terminal and the Start menu open. */
export const DEFAULT_WINDOWS_SHELL: WindowsShell = 'powershell';

const isWindowsShell = (v: unknown): v is WindowsShell => typeof v === 'string' && (WINDOWS_SHELLS as readonly string[]).includes(v);

/** The remembered Windows shell (the default for anything missing or malformed). */
export function loadWindowsShell(): WindowsShell {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(TERMINAL_SHELL_KEY) ?? 'null');
    const v = typeof parsed === 'object' && parsed !== null ? (parsed as { windows?: unknown }).windows : undefined; // shape checked next
    return isWindowsShell(v) ? v : DEFAULT_WINDOWS_SHELL;
  } catch {
    return DEFAULT_WINDOWS_SHELL;
  }
}

function saveWindowsShell(shell: WindowsShell): void {
  try {
    localStorage.setItem(TERMINAL_SHELL_KEY, JSON.stringify({ windows: shell }));
  } catch {
    // storage unavailable: the choice just isn't remembered
  }
}

interface TerminalShellState {
  windows: WindowsShell;
  /** Remember `shell` (ignored for `posix`, the only POSIX choice). */
  setShell(shell: TerminalShell): void;
}

export const useTerminalShellPref = create<TerminalShellState>()((set) => ({
  windows: loadWindowsShell(),
  setShell: (shell) => {
    if (!isWindowsShell(shell)) return;
    saveWindowsShell(shell);
    set({ windows: shell });
  },
}));

/** Tests: forget the choice and re-read storage. */
export function resetTerminalShellForTests(): void {
  useTerminalShellPref.setState({ windows: loadWindowsShell() });
}

/** The browser's platform string (a guess used only while the server has not said). */
export function browserPlatform(): string {
  if (typeof navigator === 'undefined') return '';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } }; // userAgentData is Chromium-only
  return nav.userAgentData?.platform || nav.platform || nav.userAgent || '';
}

/** The shell for an OS family and the remembered Windows choice. */
export function shellFor(family: OsFamily, windows: WindowsShell): TerminalShell {
  return family === 'windows' ? windows : 'posix';
}

/** Non-React: the shell the commands are written for right now. */
export function currentTerminalShell(): TerminalShell {
  const project = useStore.getState().server?.project;
  return shellFor(osFamilyOf(project, browserPlatform()), useTerminalShellPref.getState().windows);
}

export interface TerminalShellView {
  family: OsFamily;
  shell: TerminalShell;
  /** The shells to offer (one for POSIX: no chooser). */
  shells: readonly TerminalShell[];
  setShell(shell: TerminalShell): void;
}

/** The server's OS family, the chosen shell and the choices (re-renders when either changes). */
export function useTerminalShell(): TerminalShellView {
  const platform = useStore((s) => s.server?.project.platform);
  const root = useStore((s) => s.server?.project.root);
  const windows = useTerminalShellPref((s) => s.windows);
  const setShell = useTerminalShellPref((s) => s.setShell);
  const family = osFamilyOf({ platform, root }, browserPlatform());
  return { family, shell: shellFor(family, windows), shells: shellsFor(family), setShell };
}
