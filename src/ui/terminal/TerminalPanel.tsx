/**
 * dockview glue for terminals (spec §11): the `terminal` panel component (a session's TerminalView, or
 * the placeholder that says why terminals are unavailable and shows the manual instructions) and the
 * `terminal` tab component (icon, title, exit state, ✕ that asks while the process runs).
 */
import { useEffect, useState, type MouseEvent } from 'react';
import { Box, Button, CircularProgress, Tooltip, Typography } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import TerminalIcon from '@mui/icons-material/Terminal';
import SmartToyOutlined from '@mui/icons-material/SmartToyOutlined';
import type { IDockviewPanelHeaderProps } from 'dockview-react';
import { BY_HAND } from '../brand';
import { AgentConnectCard } from '../components/AgentConnectCard';
import { useCloudSession } from '../cloud/session';
import { formatKeybinding } from '../commands/registry';
import { parseTerminalPanelId } from '../layout/panelIds';
import { useStore } from '../state/store';
import { newTerminal, closeTerminal, terminalAvailability, useTerminalUi } from './terminals';
import { TerminalView } from './TerminalView';

/** The content of a `terminal` panel: a session, or the placeholder. */
export function TerminalPanel({ sessionId }: { sessionId: string | null }) {
  if (sessionId) return <TerminalView id={sessionId} />;
  return <TerminalPlaceholder />;
}

/** No session: why terminals are unavailable (with the manual instructions), or a New terminal button. */
export function TerminalPlaceholder() {
  const server = useStore((s) => s.server);
  const creating = useTerminalUi((s) => s.creating);
  const ended = useCloudSession((s) => s.ended !== null);
  const { available, reason } = terminalAvailability(server);
  return (
    <Box data-tour="terminal" sx={{ height: '100%', overflow: 'auto', p: 2, display: 'flex', flexDirection: 'column', gap: 1.5, maxWidth: 760 }}>
      {available ? (
        <>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            No terminal is open. A terminal runs your shell in the project folder — start the agent there, run the project's tools, or use git.
          </Typography>
          <Box>
            <Button
              variant="contained"
              size="small"
              disabled={creating || ended}
              startIcon={creating ? <CircularProgress size={12} color="inherit" /> : <TerminalIcon />}
              onClick={() => void newTerminal()}
            >
              New terminal
            </Button>
            <Typography component="span" variant="caption" sx={{ ml: 1.5, color: 'text.secondary' }}>
              {formatKeybinding('Ctrl+Shift+`')}
            </Typography>
          </Box>
        </>
      ) : (
        <>
          <Typography variant="subtitle2" component="h2" sx={{ fontWeight: 600 }}>
            The terminal is not available
          </Typography>
          <Typography variant="body2" data-testid="terminal-unavailable-reason" sx={{ color: 'text.secondary' }}>
            {reason}
          </Typography>
          {BY_HAND.length > 0 && (
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>
              Start the agent in a terminal of your own instead:
            </Typography>
          )}
          <AgentConnectCard variant="compact" />
        </>
      )}
    </Box>
  );
}

function useTitle(api: IDockviewPanelHeaderProps['api']): string {
  const [title, setTitle] = useState(api.title ?? '');
  useEffect(() => {
    setTitle(api.title ?? '');
    const d = api.onDidTitleChange((e) => setTitle(e.title));
    return () => d.dispose();
  }, [api]);
  return title;
}

/** Tab of a terminal: icon (shell / agent), title, exit mark, close button (asks while running). */
export function TerminalTab({ api }: IDockviewPanelHeaderProps) {
  const title = useTitle(api);
  const id = parseTerminalPanelId(api.id);
  const info = useStore((s) => (id ? s.server?.terminals?.find((t) => t.id === id) : undefined));
  const ended = useTerminalUi((s) => (id ? s.ended[id] : undefined));
  const exited = info ? !info.running : !!ended;
  const Icon = info?.kind === 'agent' ? SmartToyOutlined : TerminalIcon;
  const close = () => {
    if (id) void closeTerminal(id);
    else api.close();
  };
  const full = info?.title || title; // the shell's own title (the tab may show it shortened)
  const tooltip = !id ? 'Terminal' : exited ? `${full} — ${ended ? 'ended' : info?.exitCode != null ? `exited with code ${info.exitCode}` : 'exited'}` : full;
  return (
    <Tooltip title={tooltip} placement="bottom-start" enterDelay={700}>
      <Box
        className="hlg-tab hlg-terminal-tab"
        data-exited={exited || undefined}
        onMouseUp={(e: MouseEvent) => {
          if (e.button === 1) {
            e.preventDefault();
            close();
          }
        }}
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          height: '100%',
          pl: 1.25,
          pr: 0.5,
          fontSize: 12,
          whiteSpace: 'nowrap',
          userSelect: 'none',
          '& .hlg-tab-close': { opacity: 0 },
          '.dv-active-tab & .hlg-tab-close, &:hover .hlg-tab-close, &:focus-within .hlg-tab-close': { opacity: 1 },
        }}
      >
        <Icon sx={{ fontSize: 14, color: exited ? 'text.disabled' : info?.kind === 'agent' ? 'primary.main' : 'text.secondary' }} />
        <Box component="span" className="hlg-tab-title" sx={{ color: exited ? 'text.secondary' : undefined, fontStyle: exited ? 'italic' : undefined, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {title}
        </Box>
        <Box
          component="button"
          className="hlg-tab-close"
          aria-label={`Close ${title}`}
          onClick={(e: MouseEvent) => {
            e.stopPropagation();
            close();
          }}
          onPointerDown={(e: MouseEvent) => e.stopPropagation()}
          sx={{
            width: 18,
            height: 18,
            flexShrink: 0,
            p: 0,
            border: 0,
            borderRadius: 1,
            bgcolor: 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            display: 'grid',
            placeItems: 'center',
            transition: 'opacity 0.1s',
            '&:hover': { bgcolor: 'action.hover' },
          }}
        >
          <CloseIcon sx={{ fontSize: 14 }} />
        </Box>
      </Box>
    </Tooltip>
  );
}
