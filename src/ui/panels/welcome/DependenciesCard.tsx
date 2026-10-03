/**
 * *(installers, spec §7.5, §14.2)* Welcome's **Missing on this computer** card: what halugraph needs on this computer
 * and does not find (`GET /api/dependencies`, the server's dependency report). One row per missing item — the label,
 * why it is needed (or what was found: too old, Git Bash missing), a **Get …** link to the official page in a new tab —
 * and **Check again** (`?refresh=1`). Shown only when a required row or the agent row is not ok (`missingRows`), never
 * in cloud mode (`ProjectInfo.hosted` or the gateway's page meta: `useHostedPage`), never before the project loaded.
 *
 * The report is asked for once per page (a remount of the Welcome tab reuses it, `useDependencies`); a failed request
 * (an older server answers 404) shows nothing and never throws; a failed Check again keeps the last report.
 */
import { useEffect } from 'react';
import { Box, Button, CircularProgress, Link, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import OpenInNew from '@mui/icons-material/OpenInNew';
import Refresh from '@mui/icons-material/Refresh';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import { create } from 'zustand';
import type { DependencyReport } from '../../../shared/api';
import { DESKTOP_TEXT } from '../../../shared/desktop';
import { api } from '../../api/client';
import { useHostedPage } from '../../cloud/hosted';
import { useStore } from '../../state/store';
import { missingDetail, missingLinks, missingRows } from './model';

interface DependenciesState {
  /** The last report (null: none yet, or the server has none). */
  report: DependencyReport | null;
  /** A request is running. */
  checking: boolean;
  /** The first request was made (once per page). */
  asked: boolean;
}

const initialState = (): DependenciesState => ({ report: null, checking: false, asked: false });

/** The page's dependency report (spec §14.2). */
export const useDependencies = create<DependenciesState>(initialState);

type FetchReport = (refresh: boolean) => Promise<DependencyReport>;
const defaultFetch: FetchReport = (refresh) => api.dependencies(refresh);
let fetchReport: FetchReport = defaultFetch;

/** Tests: replace the request (null = the real one). */
export function setDependenciesFetchForTests(fn: FetchReport | null): void {
  fetchReport = fn ?? defaultFetch;
}

/** Tests: forget the report. */
export function resetDependenciesForTests(): void {
  useDependencies.setState(initialState(), true);
}

/** Ask the server for the report (`refresh`: check again). One request at a time; never rejects. */
export async function loadDependencies(refresh: boolean): Promise<void> {
  if (useDependencies.getState().checking) return;
  useDependencies.setState({ checking: true, asked: true });
  try {
    const report = await fetchReport(refresh);
    useDependencies.setState({ report });
  } catch {
    // an older server (404), the network: keep what we have — the card is a hint, never an error
  } finally {
    useDependencies.setState({ checking: false });
  }
}

export function DependenciesCard({ className }: { className?: string }) {
  const loaded = useStore((s) => s.server !== null);
  const hostedPage = useHostedPage();
  const local = loaded && !hostedPage;
  const report = useDependencies((s) => s.report);
  const checking = useDependencies((s) => s.checking);
  const asked = useDependencies((s) => s.asked);

  useEffect(() => {
    if (local && !asked) void loadDependencies(false);
  }, [local, asked]);

  const rows = missingRows(report);
  if (!local || rows.length === 0) return null;
  return (
    <Box
      component="section"
      role="region"
      aria-label={DESKTOP_TEXT.missingCardTitle}
      data-testid="welcome-missing"
      className={className}
      sx={(t) => ({
        display: 'flex',
        flexDirection: 'column',
        gap: 1.25,
        p: 1.5,
        borderRadius: 1.5,
        border: `1px solid ${alpha(t.palette.warning.main, 0.45)}`,
        bgcolor: alpha(t.palette.warning.main, t.palette.mode === 'dark' ? 0.07 : 0.06),
      })}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 1, rowGap: 0.5 }}>
        <WarningAmberOutlined sx={{ fontSize: 18, color: 'warning.main' }} />
        <Typography variant="subtitle1" component="h2" sx={{ flex: '1 1 8em', fontWeight: 600, minWidth: 0 }}>
          {DESKTOP_TEXT.missingCardTitle}
        </Typography>
        <Button
          size="small"
          onClick={() => void loadDependencies(true)}
          disabled={checking}
          startIcon={checking ? <CircularProgress size={12} thickness={5} color="inherit" /> : <Refresh sx={{ fontSize: 16 }} />}
          sx={{ flexShrink: 0, minHeight: 24, py: 0 }}
        >
          {DESKTOP_TEXT.checkAgain}
        </Button>
      </Box>
      <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
        {rows.map((row) => (
          <Box component="li" key={row.id} data-row={row.id} sx={{ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }}>
            <Typography variant="body1" sx={{ fontWeight: 600, lineHeight: 1.35 }}>
              {row.label}
            </Typography>
            <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.4 }}>
              {missingDetail(row)}
            </Typography>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', columnGap: 1.5, rowGap: 0.25, mt: 0.25 }}>
              {missingLinks(row).map((l) => (
                <Link
                  key={l.href}
                  href={l.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  underline="hover"
                  sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.375, fontSize: 13 }}
                >
                  {l.label}
                  <OpenInNew sx={{ fontSize: 12 }} aria-hidden="true" />
                </Link>
              ))}
            </Box>
          </Box>
        ))}
      </Box>
    </Box>
  );
}
