/**
 * One terminal tab (spec §11): xterm.js (lazy-loaded) attached to a server PTY session over
 * `/ws/terminal/<id>`, plus a status strip (shell or agent, running / exited / reconnecting / ended,
 * Find, Restart, Close) and a right-click menu (Copy, Paste, Select all, Clear, Find).
 *
 * - The whole tab is a **modal key scope** (`MODAL_KEYSCOPE_PROPS`): no global binding runs inside, and
 *   the browser defaults of global keys are blocked (F5 cannot reload, Ctrl+S cannot open "Save page");
 *   the terminal's own keys are in keys.ts.
 * - Replay: output replayed on attach is written, but xterm's answers to queries in it are dropped
 *   (replayGate.ts). A reconnect clears the screen first (the server replays its whole buffer).
 * - Fit: a ResizeObserver refits on every size change of the host; a hidden (0×0) tab is not fitted;
 *   the socket debounces the resize and never sends an unchanged size.
 * - Clipboard: Ctrl+Shift+C / the menu copy xterm's selection (a refused copy says so). A program that
 *   takes the mouse (Claude Code's full-screen mode, OpenCode, vim `mouse=a`) gets the drag and copies its own
 *   selection with OSC 52 (osc52.ts): honoured while this terminal has the keyboard, never from replayed
 *   output, never read. Shift+drag (macOS: Option+drag) still selects in xterm; in any-event mouse mode
 *   xterm would report the next mouse move to the program as user input and so clear that selection before
 *   it can be copied — while a selection stands, moves without a button are not reported.
 * - *(mobile first)* By touch (touchInput.ts): swipes are arrow keys, two fingers scroll, a hold opens the menu. In the phone
 *   form, and wherever the main pointer is a finger, the key row (KeyRow.tsx) is below, and nothing but a tap on
 *   the terminal opens the on-screen keyboard.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { Box, Button, CircularProgress, Divider, IconButton, InputBase, ListItemText, Menu, MenuItem, Tooltip, Typography, useMediaQuery } from '@mui/material';
import { useTheme, type Theme } from '@mui/material/styles';
import CheckIcon from '@mui/icons-material/Check';
import CloseIcon from '@mui/icons-material/Close';
import SearchIcon from '@mui/icons-material/Search';
import RestartAltIcon from '@mui/icons-material/RestartAlt';
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import TerminalIcon from '@mui/icons-material/Terminal';
import SmartToyOutlined from '@mui/icons-material/SmartToyOutlined';
import type { IDisposable, ILink, ILinkProvider, Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type { SearchAddon } from '@xterm/addon-search';
import type { TerminalInfo } from '../../shared/types';
import { findCommandForEvent, MODAL_KEYSCOPE_PROPS } from '../commands/keybindings';
import { formatKeybinding, IS_MAC } from '../commands/registry';
import { copyText } from '../components/CopyButton';
import { LOW } from '../layout/phone/look';
import { useMayRestart } from '../launcher/state';
import { useStore } from '../state/store';
import { notify } from '../state/ui';
import { useView } from '../state/view';
import { workbench } from '../state/workbench';
import { monoFont } from '../theme';
import { connectTerminal, type TerminalLinkState, type TerminalSocket } from './connection';
import { terminalKeyAction } from './keys';
import { columnMapper, findProjectLinks, type CellLike } from './links';
import { KeyRow, PasteDialog } from './KeyRow';
import { noteTyped, useLaunchTerminal } from './launchTerminal';
import { loadXterm } from './loadXterm';
import { parseOsc52 } from './osc52';
import { ReplayGate } from './replayGate';
import {
  AGENT_NAMES,
  STATUS_STRIP_HEIGHT,
  agentName,
  closeTerminal,
  newTerminal,
  noteTerminalFocused,
  noteTerminalSize,
  onTerminalFocusRequest,
  restartTerminal,
  setTerminalScreenReader,
  takePendingTerminalFocus,
  terminalInfo,
  toggleTerminal,
  useTerminalUi,
} from './terminals';
import { searchDecorations, terminalTheme, TERMINAL_MIN_CONTRAST } from './theme';
import { installTouch, useSwipeHint } from './touchInput';
import { keySequence, withCtrl, type RowKey } from './touchKeys';
import { say } from '../brand';

export interface TerminalViewProps {
  /** Session id. */
  id: string;
  /** Test seam: the socket factory. */
  connect?: typeof connectTerminal;
}

interface ExitInfo {
  code: number | null;
  signal: string | null;
}

/** xterm's `onBinary` strings carry one byte per character. */
function binaryStringToBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/** A copy the browser refused (the async Clipboard API and the legacy way). */
export const COPY_REFUSED = 'The browser did not allow copying to the clipboard. Check the clipboard permission of this site.';

/** A program's copy (OSC 52) the browser refused: how to copy it instead. */
export const PROGRAM_COPY_REFUSED = `A program in the terminal copied text, but the browser did not let it onto the clipboard. Select the text in the terminal with ${IS_MAC ? 'Option' : 'Shift'}+drag and press ${formatKeybinding(IS_MAC ? 'Ctrl+C' : 'Ctrl+Shift+C')}.`;

/** Human label of a session's shell / agent. */
export function sessionLabel(info: TerminalInfo | undefined): string {
  if (!info) return 'Terminal';
  // *(OpenCode)* an agent this UI does not know (a newer server) reads "Agent"
  if (info.kind === 'agent' && info.agent) return `${agentName(info.agent) ?? 'Agent'} · ${shellLabel(info.shell)}`;
  return shellLabel(info.shell);
}

const SHELL_LABELS: Record<string, string> = {
  default: 'Shell',
  bash: 'bash',
  zsh: 'zsh',
  sh: 'sh',
  gitbash: 'Git Bash',
  cmd: 'Command Prompt',
  powershell: 'PowerShell',
  pwsh: 'PowerShell 7',
};

function shellLabel(shell: string): string {
  return SHELL_LABELS[shell] ?? shell;
}

const NOTHING_HELD = { ctrl: false, scrolls: false };

const openWeb = (url: string) => void window.open(url, '_blank', 'noopener,noreferrer');

async function copyOut(text: string): Promise<boolean> {
  const copied = await copyText(text);
  if (!copied) notify(COPY_REFUSED, 'error', { title: 'Copy' });
  return copied;
}

/** The status text of a session. */
export function statusText(o: { exit: ExitInfo | null; running: boolean | undefined; link: TerminalLinkState; ended: string | undefined; loading: boolean; failed: string | null }): string {
  if (o.failed) return 'Could not load the terminal';
  if (o.ended === 'server-restarted') return say('Ended — the halugraph server restarted');
  if (o.ended) return 'Ended';
  if (o.exit || o.running === false) {
    const code = o.exit?.code ?? null;
    if (o.exit?.signal) return `Exited (${o.exit.signal})`;
    return code === null ? 'Exited' : `Exited with code ${code}`;
  }
  if (o.loading) return 'Starting…';
  if (o.link === 'reconnecting') return 'Reconnecting…';
  if (o.link === 'connecting') return 'Connecting…';
  // *(M7)* closed for good without an exit: the cloud session ended (the dialog says why)
  if (o.link === 'closed') return 'Disconnected';
  return 'Running';
}

/** A terminal session tab's content. */
export function TerminalView({ id, connect = connectTerminal }: TerminalViewProps) {
  const theme = useTheme();
  const info = useStore((s) => s.server?.terminals?.find((t) => t.id === id)) ?? terminalInfo(id);
  const windowsShell = useStore((s) => s.server?.project.platform === 'win32');
  const root = useStore((s) => s.server?.project.root ?? null);
  const ended = useTerminalUi((s) => s.ended[id]);
  const screenReader = useTerminalUi((s) => s.screenReader);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const sockRef = useRef<TerminalSocket | null>(null);
  const windowsShellRef = useRef(windowsShell);
  windowsShellRef.current = windowsShell;
  const rootRef = useRef(root);
  rootRef.current = root;

  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);
  const [link, setLink] = useState<TerminalLinkState>('connecting');
  const [exit, setExit] = useState<ExitInfo | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; link?: string | null } | null>(null);

  // ---- by touch: the key row
  const phone = useView((s) => s.form === 'phone');
  const coarse = useMediaQuery('(pointer: coarse)', { noSsr: true });
  const fingers = phone || coarse;
  const fingersRef = useRef(fingers);
  fingersRef.current = fingers;
  /** The main pointer is a finger, so the focus means the on-screen keyboard; a narrow window with a mouse has a real one. */
  const coarseRef = useRef(coarse);
  coarseRef.current = coarse;
  const phoneRef = useRef(false);
  phoneRef.current = phone && coarse;
  const hint = useSwipeHint((s) => !s.seen);
  const [pasting, setPasting] = useState(false);
  /** What holds until the next key: `Ctrl`, and one finger scrolling. */
  const [held, setHeld] = useState(NOTHING_HELD);
  const heldRef = useRef(held);
  const hold = useCallback((next: typeof NOTHING_HELD) => setHeld((heldRef.current = next)), []);
  const release = useCallback(() => {
    if (heldRef.current !== NOTHING_HELD) hold(NOTHING_HELD);
  }, [hold]);
  const pressKey = useCallback(
    (key: RowKey) => {
      const term = termRef.current;
      if (!term) return;
      const data = keySequence(key, { app: term.modes.applicationCursorKeysMode, ctrl: heldRef.current.ctrl });
      release();
      noteTyped(id);
      term.input(data, true);
    },
    [id, release],
  );

  const openSearch = useCallback(() => setSearchOpen(true), []);

  /**
   * Focus xterm once its tab is visible: a tab dockview just activated (or added) is laid out a frame
   * later, and focusing a hidden element does nothing. Retries for up to ~30 frames, and stops as soon
   * as the user put the focus somewhere else.
   */
  const focusWhenVisible = useCallback(() => {
    if (phoneRef.current) return; // the on-screen keyboard would cover what the program asks
    let tries = 0;
    const start = document.activeElement;
    const attempt = () => {
      const term = termRef.current;
      const host = hostRef.current;
      if (!term || !host) return;
      // The user went elsewhere meanwhile (not the page body or a terminal): leave the focus there.
      const active = document.activeElement;
      if (tries > 0 && active && active !== start && active !== document.body && !active.closest('[data-tour^="terminal"]')) return;
      if (host.clientWidth > 0 && host.clientHeight > 0) {
        term.focus();
        if (document.activeElement === term.textarea) return;
      }
      tries += 1;
      if (tries < 30) requestAnimationFrame(attempt);
    };
    attempt();
  }, []);

  const copySelection = useCallback(async () => {
    const term = termRef.current;
    const text = term?.getSelection() ?? '';
    if (!text) return;
    if (await copyOut(text)) term?.clearSelection();
  }, []);

  const paste = useCallback(
    (text: string) => {
      noteTyped(id);
      release();
      termRef.current?.paste(text);
    },
    [id, release],
  );

  const pasteFromClipboard = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!text && fingersRef.current) return setPasting(true);
      if (text) paste(text);
      if (!coarseRef.current) term.focus();
    } catch {
      if (fingersRef.current) return setPasting(true);
      notify(`The browser did not allow reading the clipboard. Press ${formatKeybinding(IS_MAC ? 'Ctrl+V' : 'Ctrl+Shift+V')} in the terminal to paste.`, 'info', { title: 'Paste' });
    }
  }, [paste]);

  // ---- create xterm + socket once per session
  useEffect(() => {
    let disposed = false;
    const disposables: IDisposable[] = [];
    let ro: ResizeObserver | null = null;
    let frame = 0;
    const gate = new ReplayGate();
    let hadOutput = false;

    loadXterm().then(
      (mod) => {
        if (disposed || !hostRef.current) return;
        const t = terminalTheme(theme);
        const term = new mod.Terminal({
          fontFamily: monoFont,
          fontSize: 13,
          lineHeight: 1.15,
          cursorBlink: true,
          scrollback: 10_000,
          allowProposedApi: true,
          minimumContrastRatio: TERMINAL_MIN_CONTRAST,
          rightClickSelectsWord: false,
          macOptionIsMeta: false,
          // in a program that takes the mouse, Option+drag selects in xterm on macOS (Shift+drag elsewhere)
          macOptionClickForcesSelection: true,
          screenReaderMode: useTerminalUi.getState().screenReader,
          theme: t,
          ...(windowsShellRef.current ? { windowsPty: { backend: 'conpty' as const } } : {}),
        });
        const fit = new mod.FitAddon();
        const search = new mod.SearchAddon({ highlightLimit: 2000 });
        term.loadAddon(fit);
        term.loadAddon(search);
        term.loadAddon(new mod.Unicode11Addon());
        term.unicode.activeVersion = '11';
        term.loadAddon(
          new mod.WebLinksAddon((event, uri) => {
            event.preventDefault();
            openWeb(uri);
          }),
        );
        termRef.current = term;
        fitRef.current = fit;
        searchRef.current = search;
        term.open(hostRef.current);

        // Project files named in the output open their graph / node type.
        const projectLinks: ILinkProvider = {
          provideLinks(y, callback) {
            const line = term.buffer.active.getLine(y - 1);
            if (!line) return callback(undefined);
            const text = line.translateToString(true);
            const s = useStore.getState();
            const found = findProjectLinks(text, { graphs: new Set(Object.keys(s.graphs)), nodeTypes: new Set(Object.keys(s.nodeTypes)), root: rootRef.current });
            if (found.length === 0) return callback(undefined);
            const cells: CellLike[] = [];
            for (let x = 0; x < line.length; x++) {
              const c = line.getCell(x);
              cells.push({ chars: c?.getChars() ?? '', width: c?.getWidth() ?? 1 });
            }
            const col = columnMapper(cells);
            const links: ILink[] = found.map((f) => ({
              range: { start: { x: col(f.start), y }, end: { x: col(f.end - 1), y } },
              text: f.text,
              decorations: { underline: true, pointerCursor: true },
              activate: () => (f.kind === 'graph' ? workbench.openGraph(f.name) : workbench.openNodeType(f.name)),
            }));
            callback(links);
          },
        };
        disposables.push(term.registerLinkProvider(projectLinks));

        term.attachCustomKeyEventHandler((ev) => {
          const action = terminalKeyAction(ev, { isMac: IS_MAC, windowsShell: windowsShellRef.current, hasSelection: term.hasSelection() });
          if (action === 'shell') return true;
          if (ev.type !== 'keydown') return false;
          switch (action) {
            case 'paste':
              return false; // the browser fires its paste event, which xterm handles
            case 'copy':
              ev.preventDefault();
              void copySelection();
              return false;
            case 'find':
              ev.preventDefault();
              openSearch();
              return false;
            case 'selectAll':
              ev.preventDefault();
              term.selectAll();
              return false;
            case 'toggle':
              ev.preventDefault();
              void toggleTerminal();
              return false;
            case 'new':
              ev.preventDefault();
              void newTerminal();
              return false;
          }
          return true;
        });

        // OSC 52: a program copies (Claude Code's full-screen mode: its own selection, on select). Taken only
        // while this terminal has the keyboard (not a background program, not another browser tab) and never
        // from replayed output; a query is never answered (a program never reads the clipboard).
        disposables.push(
          term.parser.registerOscHandler(52, (data) => {
            const request = parseOsc52(data);
            if (request && !gate.replaying && document.hasFocus() && document.activeElement === term.textarea) {
              void copyText(request.text).then((ok) => {
                if (!ok) notify(PROGRAM_COPY_REFUSED, 'info', { title: 'Copy' });
              });
            }
            return true;
          }),
        );

        // Keep a Shift+drag selection in a program that tracks every mouse move (any-event mode): xterm reports
        // a move as user input, which clears the selection before Ctrl+Shift+C can copy it. While a selection
        // stands, moves without a button do not reach xterm (capture phase, on the host around it).
        const host = hostRef.current;
        const keepSelection = (ev: MouseEvent) => {
          if (ev.buttons === 0 && term.modes.mouseTrackingMode === 'any' && term.hasSelection()) ev.stopPropagation();
        };
        host.addEventListener('mousemove', keepSelection, true);
        disposables.push({ dispose: () => host.removeEventListener('mousemove', keepSelection, true) });

        disposables.push({
          dispose: installTouch(host, term, {
            press: pressKey,
            scrolls: () => heldRef.current.scrolls,
            openLink: openWeb,
            otherLink: (col, line) => {
              const found: ILink[] = [];
              projectLinks.provideLinks(line, (links) => found.push(...(links ?? []).filter((l) => l.range.start.x <= col && col <= l.range.end.x)));
              return found.length > 0 ? () => found[0].activate(new MouseEvent('click'), found[0].text) : null;
            },
            held: (at, link) => setMenu({ ...at, link }),
          }),
        });

        const sock = connect(
          { id, ...(info ? { size: { cols: info.cols, rows: info.rows } } : {}) },
          {
            onData: (bytes) => {
              hadOutput = true;
              term.write(bytes);
            },
            onReplay: (phase) => {
              if (phase === 'start') {
                if (hadOutput) term.reset(); // a reconnect: the server replays its whole buffer
                gate.start();
              } else gate.end((done) => term.write('', done));
            },
            onExit: (code, signal) => setExit({ code, signal }),
            onState: (state) => {
              if (state !== 'open') gate.reset();
              setLink(state);
            },
          },
        );
        sockRef.current = sock;
        disposables.push(
          term.onData((d) => {
            if (!gate.allows()) return;
            // not typed: the answer to a program's question, or a key of the row, which has let go already
            const typed = !d.startsWith('\x1b');
            sock.send(typed && heldRef.current.ctrl ? withCtrl(d) : d);
            if (typed) release();
          }),
          term.onBinary((d) => {
            if (gate.allows()) sock.send(binaryStringToBytes(d));
          }),
        );
        const onFocus = () => noteTerminalFocused(id);
        term.textarea?.addEventListener('focus', onFocus);
        disposables.push({ dispose: () => term.textarea?.removeEventListener('focus', onFocus) });

        const refit = () => {
          frame = 0;
          const host = hostRef.current;
          if (!host || host.clientWidth === 0 || host.clientHeight === 0) return; // hidden tab
          const dims = fit.proposeDimensions();
          if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows) || dims.cols < 1 || dims.rows < 1) return;
          if (dims.cols !== term.cols || dims.rows !== term.rows) term.resize(dims.cols, dims.rows);
          sock.resize(term.cols, term.rows);
          noteTerminalSize(id, { cols: term.cols, rows: term.rows });
        };
        const scheduleFit = () => {
          if (frame === 0) frame = requestAnimationFrame(refit);
        };
        ro = new ResizeObserver(scheduleFit);
        ro.observe(hostRef.current);
        refit();
        setLoading(false);
        if (takePendingTerminalFocus(id)) focusWhenVisible();
      },
      (e: unknown) => {
        if (disposed) return;
        setLoading(false);
        setFailed(e instanceof Error ? e.message : String(e));
      },
    );

    return () => {
      disposed = true;
      if (frame) cancelAnimationFrame(frame);
      ro?.disconnect();
      for (const d of disposables) d.dispose();
      sockRef.current?.close();
      sockRef.current = null;
      termRef.current?.dispose();
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
      noteTerminalSize(id, null);
    };
    // One xterm + socket per session for the component's lifetime; the rest is read through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // ---- live theme
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = terminalTheme(theme);
  }, [theme, loading]);

  // ---- screen reader mode (live, from the menu or the command palette)
  useEffect(() => {
    if (termRef.current && termRef.current.options.screenReaderMode !== screenReader) termRef.current.options.screenReaderMode = screenReader;
  }, [screenReader, loading]);

  // ---- the server reports the size another client set (no echo resize to it)
  const serverCols = info?.cols;
  const serverRows = info?.rows;
  useEffect(() => {
    if (serverCols !== undefined && serverRows !== undefined) sockRef.current?.noteServerSize(serverCols, serverRows);
  }, [serverCols, serverRows]);

  // ---- an ended session: stop reconnecting (a restarted server may reuse the id)
  useEffect(() => {
    if (ended) sockRef.current?.close();
  }, [ended, loading]);

  // ---- focus requests (Ctrl+`, a new tab, the launcher)
  useEffect(
    () =>
      onTerminalFocusRequest(id, () => {
        if (termRef.current) {
          takePendingTerminalFocus(id);
          focusWhenVisible();
        }
      }),
    // focusWhenVisible only reads refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );

  const running = info?.running;
  const exited = exit !== null || running === false;
  const status = statusText({ exit, running, link, ended, loading, failed });
  const mayRestart = useMayRestart(info);
  const canRestart = mayRestart && (exited || !!ended || !!failed);
  const agent = info?.kind === 'agent';

  /** Block the browser defaults of global keys (the global listener does not run in a modal scope). */
  const onRootKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.defaultPrevented) return;
    if (findCommandForEvent(e, { isMac: IS_MAC, inTextInput: false })) e.preventDefault();
  };

  const onContextMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY });
  };

  const closeMenu = (then?: () => void) => {
    setMenu(null);
    then?.();
  };

  return (
    <Box
      {...MODAL_KEYSCOPE_PROPS}
      data-tour={`terminal:${id}`}
      onKeyDown={onRootKeyDown}
      sx={{ height: '100%', display: 'flex', flexDirection: 'column', bgcolor: 'hlg.sidebar', minHeight: 0 }}
    >
      {!exited && !ended && <LaunchNote id={id} />}
      <Box sx={{ position: 'relative', flex: 1, minHeight: 0 }}>
        <Box
          ref={hostRef}
          data-terminal-id={id}
          data-testid="terminal-host"
          onContextMenu={onContextMenu}
          sx={{
            position: 'absolute',
            inset: 0,
            pl: 1,
            pt: 0.5,
            overflow: 'hidden',
            opacity: ended ? 0.6 : 1,
            touchAction: 'none',
            '& .xterm': { height: '100%' },
            // iOS zooms into a smaller text field
            '& .xterm-helper-textarea': { fontSize: 16 },
            '& .xterm-viewport': { bgcolor: 'transparent !important' },
          }}
        />
        {loading && (
          <Box sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: 'text.secondary', pointerEvents: 'none' }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <CircularProgress size={14} />
              <Typography variant="body2">Starting the terminal…</Typography>
            </Box>
          </Box>
        )}
        {failed && (
          <Box role="alert" sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', p: 2, textAlign: 'center' }}>
            <Typography variant="body2" color="error">
              The terminal could not be loaded: {failed}. Check the connection and press Restart.
            </Typography>
          </Box>
        )}
        {link === 'reconnecting' && !exited && !ended && !loading && (
          <Box
            role="status"
            sx={(t) => ({
              position: 'absolute',
              top: 6,
              left: '50%',
              transform: 'translateX(-50%)',
              px: 1.25,
              py: 0.25,
              borderRadius: 1,
              fontSize: 12,
              bgcolor: t.palette.hlg.widget,
              border: `1px solid ${t.palette.hlg.widgetBorder}`,
              color: 'text.secondary',
              display: 'flex',
              alignItems: 'center',
              gap: 0.75,
            })}
          >
            <CircularProgress size={10} /> Reconnecting…
          </Box>
        )}
        {searchOpen && <SearchBox search={searchRef} term={termRef} theme={theme} fingers={fingers} coarse={coarse} onClose={() => setSearchOpen(false)} />}
      </Box>
      {fingers && !exited && !ended && !failed && (
        <KeyRow
          {...held}
          hint={hint}
          onKey={pressKey}
          onCtrl={() => hold({ ...held, ctrl: !held.ctrl })}
          onScrolls={() => hold({ ...held, scrolls: !held.scrolls })}
          onPaste={() => void pasteFromClipboard()}
        />
      )}
      {pasting && <PasteDialog onPaste={paste} onClose={() => setPasting(false)} />}
      <StatusStrip
        fingers={fingers}
        id={id}
        agent={agent}
        label={sessionLabel(info)}
        status={status}
        tone={failed || (exit?.code ?? 0) !== 0 || exit?.signal ? 'error' : exited || ended ? 'muted' : link === 'open' ? 'ok' : 'muted'}
        canRestart={canRestart}
        onFind={openSearch}
      />
      <Menu
        open={menu !== null}
        onClose={() => closeMenu()}
        anchorReference="anchorPosition"
        anchorPosition={menu ? { top: menu.y, left: menu.x } : undefined}
        slotProps={{ root: MODAL_KEYSCOPE_PROPS, list: { dense: !fingers, 'aria-label': 'Terminal', sx: fingers ? { '&& .MuiListItemText-primary': { fontSize: 'inherit' } } : undefined } }}
      >
        {menu?.link && <MenuItem onClick={() => closeMenu(() => openWeb(menu.link!))}>Open link</MenuItem>}
        {menu?.link && <MenuItem onClick={() => closeMenu(() => void copyOut(menu.link!))}>Copy link</MenuItem>}
        <MenuItem disabled={!termRef.current?.hasSelection()} onClick={() => closeMenu(() => void copySelection())}>
          <ListItemText>Copy</ListItemText>
          {!fingers && <Shortcut keys={IS_MAC ? 'Ctrl+C' : 'Ctrl+Shift+C'} />}
        </MenuItem>
        <MenuItem onClick={() => closeMenu(() => void pasteFromClipboard())}>
          <ListItemText>Paste</ListItemText>
          {!fingers && <Shortcut keys={IS_MAC ? 'Ctrl+V' : 'Ctrl+Shift+V'} />}
        </MenuItem>
        <MenuItem onClick={() => closeMenu(() => termRef.current?.selectAll())}>Select all</MenuItem>
        <MenuItem onClick={() => closeMenu(() => termRef.current?.clear())}>Clear</MenuItem>
        <MenuItem onClick={() => closeMenu(openSearch)}>
          <ListItemText>Find…</ListItemText>
          {!fingers && <Shortcut keys={IS_MAC ? 'Ctrl+F' : 'Ctrl+Shift+F'} />}
        </MenuItem>
        <MenuItem role="menuitemcheckbox" aria-checked={screenReader} onClick={() => closeMenu(() => setTerminalScreenReader(!screenReader))}>
          <ListItemText>Screen reader mode</ListItemText>
          <CheckIcon sx={{ fontSize: 16, ml: 2, visibility: screenReader ? 'visible' : 'hidden' }} />
        </MenuItem>
        <Divider />
        {canRestart && <MenuItem onClick={() => closeMenu(() => void restartTerminal(id))}>Restart</MenuItem>}
        <MenuItem onClick={() => closeMenu(() => void closeTerminal(id))}>Close terminal</MenuItem>
      </Menu>
    </Box>
  );
}

function Shortcut({ keys }: { keys: string }) {
  return (
    <Typography variant="caption" sx={{ ml: 2, color: 'text.secondary' }}>
      {formatKeybinding(keys)}
    </Typography>
  );
}

/** *(chat first)* Above the terminal of an agent started from the conversation: what it is for, and that it goes by itself. */
function LaunchNote({ id }: { id: string }) {
  const agent = useLaunchTerminal((s) => (s.id === id ? s.agent : null));
  if (!agent) return null;
  const name = AGENT_NAMES[agent];
  return (
    <Box role="note" data-testid="terminal-launch-note" data-hide-typing="" sx={(t) => ({ flexShrink: 0, px: 1.25, py: 0.5, fontSize: 12.5, lineHeight: 1.45, borderBottom: `1px solid ${t.palette.hlg.border}` })}>
      Answer {name}&rsquo;s questions here. It closes by itself once {name} is connected.
    </Box>
  );
}

function StatusStrip(props: { id: string; agent: boolean; label: string; status: string; tone: 'ok' | 'muted' | 'error'; canRestart: boolean; fingers: boolean; onFind: () => void }) {
  const { id, agent, label, status, tone, canRestart, fingers, onFind } = props;
  const Icon = agent ? SmartToyOutlined : TerminalIcon;
  return (
    <Box
      data-testid="terminal-status"
      data-hide-typing=""
      sx={(t) => ({
        height: fingers ? 44 : STATUS_STRIP_HEIGHT,
        '& .MuiButtonBase-root': fingers ? { minHeight: 44, minWidth: 44 } : {},
        // held sideways the rows are worth more; the menu has the same
        [LOW]: { 'html[data-phone] &': canRestart ? {} : { display: 'none' } },
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        px: 1,
        borderTop: `1px solid ${t.palette.hlg.border}`,
        fontSize: 12,
        color: 'text.secondary',
        userSelect: 'none',
      })}
    >
      <Icon sx={{ fontSize: 15 }} />
      <Typography component="span" sx={{ fontSize: 12, color: 'text.primary' }} noWrap>
        {label}
      </Typography>
      <Box
        component="span"
        data-testid="terminal-state"
        sx={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 0.5,
          minWidth: 0,
          color: tone === 'error' ? 'error.main' : 'text.secondary',
          '&::before': { content: '""', width: 7, height: 7, borderRadius: '50%', flexShrink: 0, bgcolor: tone === 'ok' ? 'success.main' : tone === 'error' ? 'error.main' : 'text.disabled' },
        }}
      >
        <Typography component="span" sx={{ fontSize: 12 }} noWrap>
          {status}
        </Typography>
      </Box>
      <Box sx={{ flex: 1 }} />
      <Tooltip title={`Find (${formatKeybinding(IS_MAC ? 'Ctrl+F' : 'Ctrl+Shift+F')})`}>
        <IconButton size="small" aria-label="Find in terminal" onClick={onFind} sx={{ p: 0.25 }}>
          <SearchIcon sx={{ fontSize: 16 }} />
        </IconButton>
      </Tooltip>
      {canRestart && (
        <Button size="small" startIcon={<RestartAltIcon sx={{ fontSize: 15 }} />} onClick={() => void restartTerminal(id)} sx={{ py: 0, minHeight: 20, fontSize: 12 }}>
          Restart
        </Button>
      )}
      <Button size="small" color="inherit" startIcon={<CloseIcon sx={{ fontSize: 15 }} />} onClick={() => void closeTerminal(id)} sx={{ py: 0, minHeight: 20, fontSize: 12 }}>
        Close
      </Button>
    </Box>
  );
}

function SearchBox(props: {
  search: React.RefObject<SearchAddon | null>;
  term: React.RefObject<Terminal | null>;
  theme: Theme;
  /** Larger. */
  fingers: boolean;
  /** The terminal does not get the keyboard when the box goes. */
  coarse: boolean;
  onClose: () => void;
}) {
  const { search, term, theme, fingers, coarse, onClose } = props;
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<{ index: number; count: number } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const labelId = useId();
  const decorations = useMemo(() => searchDecorations(theme), [theme]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    const addon = search.current;
    const sub = addon?.onDidChangeResults((e) => setResults({ index: e.resultIndex, count: e.resultCount }));
    return () => {
      sub?.dispose();
      addon?.clearDecorations();
    };
  }, [search]);

  const find = (dir: 'next' | 'previous', incremental = false) => {
    const addon = search.current;
    if (!addon) return;
    if (query === '') {
      addon.clearDecorations();
      setResults(null);
      return;
    }
    const opts = { decorations, incremental };
    if (dir === 'next') addon.findNext(query, opts);
    else addon.findPrevious(query, opts);
  };

  useEffect(() => {
    find('next', true);
    // re-run on query changes only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const close = () => {
    onClose();
    if (!coarse) term.current?.focus();
  };

  const counter = query === '' ? '' : !results || results.count === 0 ? 'No results' : results.index < 0 ? `${results.count}` : `${results.index + 1} of ${results.count}`;

  return (
    <Box
      role="search"
      aria-labelledby={labelId}
      sx={(t) => ({
        position: 'absolute',
        top: 6,
        right: 14,
        zIndex: 2,
        display: 'flex',
        alignItems: 'center',
        gap: 0.5,
        px: 0.75,
        py: 0.25,
        borderRadius: 1,
        bgcolor: t.palette.hlg.widget,
        border: `1px solid ${t.palette.hlg.widgetBorder}`,
        boxShadow: t.shadows[4],
        'html[data-phone] &': { left: 6, right: 6, '& .MuiInputBase-root': { flex: 1 } },
        '&& .MuiButtonBase-root, && .MuiInputBase-root': fingers ? { minHeight: 44, minWidth: 44 } : {},
        '&& input': fingers ? { fontSize: 16 } : {},
        ...(fingers && { maxWidth: 'calc(100% - 20px)', '& .MuiInputBase-root': { flexShrink: 1 }, '& .MuiButtonBase-root': { flexShrink: 0 } }),
      })}
    >
      <span id={labelId} hidden>
        Find in terminal
      </span>
      <InputBase
        inputRef={inputRef}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Find"
        inputProps={{ 'aria-label': 'Find in terminal', 'data-native-undo': true }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            find(e.shiftKey ? 'previous' : 'next');
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
        sx={{ fontSize: 12.5, width: 180, fontFamily: monoFont }}
      />
      <Typography aria-live="polite" sx={{ fontSize: 11.5, color: 'text.secondary', minWidth: 56, textAlign: 'right' }}>
        {counter}
      </Typography>
      <IconButton size="small" aria-label="Previous match" onClick={() => find('previous')} sx={{ p: 0.25 }}>
        <ArrowUpwardIcon sx={{ fontSize: 15 }} />
      </IconButton>
      <IconButton size="small" aria-label="Next match" onClick={() => find('next')} sx={{ p: 0.25 }}>
        <ArrowDownwardIcon sx={{ fontSize: 15 }} />
      </IconButton>
      <IconButton size="small" aria-label="Close find" onClick={close} sx={{ p: 0.25 }}>
        <CloseIcon sx={{ fontSize: 15 }} />
      </IconButton>
    </Box>
  );
}
