/**
 * Status bar (spec §7.1): thin busy bar on top while anything is busy · agent presence · statuses
 * (spinner, text, %) · connection state | saving · pending questions · problem counts · git head ·
 * preview link. Purely informational — never blocks interaction.
 */
import { useMemo, type ReactNode } from 'react';
import { Box, ButtonBase, CircularProgress, LinearProgress, Tooltip } from '@mui/material';
import { alpha } from '@mui/material/styles';
import CheckCircleOutlined from '@mui/icons-material/CheckCircleOutlined';
import CloudOff from '@mui/icons-material/CloudOff';
import CommitOutlined from '@mui/icons-material/CommitOutlined';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import OpenInNew from '@mui/icons-material/OpenInNew';
import QuestionAnswerOutlined from '@mui/icons-material/QuestionAnswerOutlined';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import type { StatusEntry } from '../../shared/types';
import { allProblems, isBusy, latestPreviewUrl, presenceLabel, presenceOf, problemCounts, splitDialogs, visibleStatuses } from '../state/selectors';
import { useStore } from '../state/store';
import { useUi } from '../state/ui';
import { workbench } from '../state/workbench';

/**
 * Hover overlay for clickable status bar items: light on the dark bar and on the accent (busy)
 * bar, dark on the near-white light-theme bar (a white overlay would be invisible there).
 */
export function statusHoverColor(mode: 'dark' | 'light', busy: boolean): string {
  return busy || mode === 'dark' ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.07)';
}

interface ItemProps {
  children: ReactNode;
  tooltip?: string;
  onClick?: () => void;
  href?: string;
  testId?: string;
  ariaLabel?: string;
  color?: string;
}

function Item({ children, tooltip, onClick, href, testId, ariaLabel, color }: ItemProps) {
  const sx = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    height: '100%',
    px: 0.875,
    fontSize: 12,
    fontFamily: 'inherit',
    lineHeight: 1,
    whiteSpace: 'nowrap' as const,
    color: color ?? 'inherit',
    textDecoration: 'none',
    '& svg': { fontSize: 14 },
    '&:hover': onClick || href ? { bgcolor: 'var(--vg-status-hover)' } : undefined,
    '&.Mui-focusVisible': { outline: '1px solid currentColor', outlineOffset: -2 },
  };
  const content =
    onClick || href ? (
      <ButtonBase
        component={href ? 'a' : 'button'}
        {...(href ? { href, target: '_blank', rel: 'noopener noreferrer' } : { onClick })}
        data-testid={testId}
        aria-label={ariaLabel}
        sx={sx}
      >
        {children}
      </ButtonBase>
    ) : (
      <Box component="span" data-testid={testId} aria-label={ariaLabel} sx={sx}>
        {children}
      </Box>
    );
  return tooltip ? <Tooltip title={tooltip}>{content}</Tooltip> : content;
}

function StatusItem({ status }: { status: StatusEntry }) {
  const pct = typeof status.progress === 'number' && Number.isFinite(status.progress) ? Math.round(Math.min(1, Math.max(0, status.progress)) * 100) : null;
  return (
    <Item tooltip={`${status.key}: ${status.text}`} testId={`status-${status.key}`}>
      {status.state === 'busy' && <CircularProgress size={11} thickness={5} color="inherit" />}
      {status.state === 'error' && <ErrorOutlined />}
      {status.state === 'done' && <CheckCircleOutlined />}
      <Box component="span" sx={{ maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis' }}>
        {status.text}
      </Box>
      {pct !== null && (
        <>
          <LinearProgress
            variant="determinate"
            value={pct}
            color="inherit"
            aria-label={`${status.text} progress`}
            sx={{ width: 44, height: 3, borderRadius: 2, opacity: 0.85 }}
          />
          <span>{pct}%</span>
        </>
      )}
    </Item>
  );
}

export function StatusBar() {
  const server = useStore((s) => s.server);
  const validation = useStore((s) => s.validation);
  const ready = useStore((s) => s.ready);
  const loadError = useStore((s) => s.loadError);
  const wsConnected = useStore((s) => s.wsConnected);
  const saving = useStore((s) => s.saving);
  const hiddenIds = useUi((s) => s.hiddenDialogs);
  const unhide = useUi((s) => s.unhideDialogs);

  const busy = isBusy(server);
  const counts = useMemo(() => problemCounts(allProblems(validation, server)), [validation, server]);
  const hiddenCount = splitDialogs(server, hiddenIds).hidden.length;
  const statuses = visibleStatuses(server);
  const presence = presenceOf(server?.agent);
  const preview = latestPreviewUrl(server);
  const pending = server?.pendingEvents ?? 0;

  return (
    <Box
      component="footer"
      data-tour="statusbar"
      data-busy={busy ? 'true' : 'false'}
      sx={(t) => ({
        '--vg-status-hover': statusHoverColor(t.palette.mode, busy),
        position: 'relative',
        flexShrink: 0,
        height: 24,
        display: 'flex',
        alignItems: 'stretch',
        px: 0.5,
        bgcolor: busy ? t.palette.vg.statusBarBusy : t.palette.vg.statusBar,
        color: busy ? '#ffffff' : t.palette.vg.statusBarText,
        borderTop: `1px solid ${busy ? t.palette.vg.statusBarBusy : t.palette.vg.border}`,
        transition: 'background-color 200ms ease, color 200ms ease',
        userSelect: 'none',
        overflow: 'hidden',
      })}
    >
      {busy && (
        <LinearProgress
          data-testid="busy-bar"
          aria-label="Working"
          sx={(t) => ({
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: 2,
            bgcolor: 'transparent',
            '& .MuiLinearProgress-bar': { bgcolor: alpha(t.palette.common.white, 0.85) },
          })}
        />
      )}

      <Item
        testId="status-agent"
        onClick={() => workbench.showPanel('agent')}
        tooltip={pending ? `${pending} event${pending === 1 ? '' : 's'} queued for the agent` : 'Agent panel'}
      >
        <Box
          component="span"
          aria-hidden="true"
          sx={{ fontSize: 11, color: busy ? 'inherit' : presence === 'waiting' ? 'success.main' : presence === 'connected' ? 'info.main' : 'text.disabled' }}
        >
          {presence === 'none' ? '○' : '●'}
        </Box>
        {presenceLabel(server?.agent)}
      </Item>

      {loadError && (
        <Item color={busy ? undefined : 'error.main'} tooltip={loadError}>
          <CloudOff />
          Cannot reach the vibegraph server
        </Item>
      )}
      {ready && !wsConnected && !loadError && (
        <Item tooltip="Live updates are paused until the connection is back">
          <CloudOff />
          Reconnecting…
        </Item>
      )}

      {statuses.map((s) => (
        <StatusItem key={s.key} status={s} />
      ))}

      <Box sx={{ flex: 1 }} />

      {saving && (
        <Item>
          <CircularProgress size={11} thickness={5} color="inherit" />
          Saving…
        </Item>
      )}

      {hiddenCount > 0 && (
        <Item testId="status-questions" onClick={unhide} tooltip="The agent is waiting for your answer — click to show">
          <QuestionAnswerOutlined />
          {hiddenCount} {hiddenCount === 1 ? 'question' : 'questions'}
        </Item>
      )}

      <Item
        testId="status-problems"
        onClick={() => workbench.showPanel('problems')}
        ariaLabel={`Problems: ${counts.errors} error${counts.errors === 1 ? '' : 's'}, ${counts.warnings} warning${counts.warnings === 1 ? '' : 's'}`}
        tooltip="Problems"
      >
        <ErrorOutlined sx={{ color: !busy && counts.errors ? 'error.main' : 'inherit' }} />
        <span data-testid="count-errors">{counts.errors}</span>
        <WarningAmberOutlined sx={{ ml: 0.5, color: !busy && counts.warnings ? 'warning.main' : 'inherit' }} />
        <span data-testid="count-warnings">{counts.warnings}</span>
      </Item>

      {server?.head && (
        <Item tooltip="Git HEAD (every save is a commit)" testId="status-head">
          <CommitOutlined />
          {server.head}
        </Item>
      )}

      {preview && (
        <Item href={preview} tooltip={`Open the latest build: ${preview}`} ariaLabel="Open preview in a new tab" testId="status-preview">
          <OpenInNew />
          preview/latest
        </Item>
      )}
    </Box>
  );
}
