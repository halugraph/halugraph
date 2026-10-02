/** The dashboard's side cards: workspace, storage, sessions, and what the operator can see (spec §13.3–§13.5). */
import { useState } from 'react';
import { Alert, Box, Button, Chip, Stack, Tooltip, Typography } from '@mui/material';
import type { CloudSessionInfo, CloudWorkspace } from '../shared/cloudApi';
import type { CloudUsage } from '../shared/types';
import { ConfirmDialog, Section, UsageBar } from './components';
import { formatBytes, formatDateTime, formatRelative, workspaceStatusLabel } from './format';
import { DASH_LABELS } from './labels';

const STATUS_COLOR: Record<CloudWorkspace['status'], 'success' | 'info' | 'default' | 'error'> = {
  running: 'success',
  starting: 'info',
  stopping: 'info',
  stopped: 'default',
  failed: 'error',
};

export function WorkspaceCard({ workspace, now, busy, onStop, onRestart }: { workspace: CloudWorkspace; now: number; busy: boolean; onStop: () => Promise<void>; onRestart: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const stopped = workspace.status === 'stopped' || workspace.status === 'failed';
  return (
    <Section title={DASH_LABELS.workspace} testId="workspace">
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <Chip label={workspaceStatusLabel(workspace)} color={STATUS_COLOR[workspace.status] ?? 'default'} variant={workspace.status === 'stopped' ? 'outlined' : 'filled'} />
        {workspace.since ? (
          <Tooltip title={formatDateTime(workspace.since)}>
            <Typography color="text.secondary" sx={{ fontSize: 12 }}>
              since {formatRelative(workspace.since, now)}
            </Typography>
          </Tooltip>
        ) : null}
        {workspace.version ? (
          <Typography color="text.secondary" sx={{ fontSize: 12 }}>
            · halugraph {workspace.version}
          </Typography>
        ) : null}
      </Stack>
      <Typography color="text.secondary" sx={{ fontSize: 12, mt: 1 }}>
        Your own computer in the cloud: projects, terminals and agents run here. It starts when you open a project and stops after a while without activity.
      </Typography>
      <Stack direction="row" spacing={1} sx={{ mt: 1.5 }}>
        <Button variant="outlined" size="small" disabled={busy || stopped || workspace.status === 'stopping'} onClick={() => setConfirm(true)}>
          {DASH_LABELS.stopWorkspace}
        </Button>
        <Button variant="outlined" size="small" disabled={busy || workspace.status === 'starting' || workspace.status === 'stopping'} onClick={onRestart}>
          {DASH_LABELS.restartWorkspace}
        </Button>
      </Stack>
      <ConfirmDialog open={confirm} title="Stop your workspace?" confirmLabel="Stop" danger onClose={() => setConfirm(false)} onConfirm={onStop}>
        <Typography sx={{ fontSize: 13 }}>
          Its terminals and agents end, and open project pages say the workspace stopped. Your files stay. Claude Code continues later with{' '}
          <code>claude --continue</code>.
        </Typography>
      </ConfirmDialog>
    </Section>
  );
}

const LEVEL_TEXT: Record<CloudUsage['level'], string | null> = {
  ok: null,
  warn: 'Your workspace is filling up. Delete old compiles (Compiles panel) or projects, or empty the trash.',
  critical: 'Your workspace is almost full. Delete old compiles (Compiles panel) or projects, or empty the trash.',
  full: 'Your workspace is full: uploads, compiles, new projects and pulls are refused until you free some space.',
};

export function StorageCard({ usage, trashBytes, onEmptyTrash }: { usage: CloudUsage | null; trashBytes: number; onEmptyTrash: () => Promise<void> }) {
  const [confirm, setConfirm] = useState(false);
  const levelText = usage ? LEVEL_TEXT[usage.level] : null;
  return (
    <Section title={DASH_LABELS.storage} testId="storage" data-level={usage?.level ?? 'unknown'}>
      {usage ? <UsageBar usage={usage} /> : <Typography sx={{ fontSize: 13 }} color="text.secondary">Your storage is not measured yet — it is, once your workspace has started.</Typography>}
      {levelText ? (
        <Alert severity={usage!.level === 'warn' ? 'warning' : 'error'} sx={{ mt: 1.5 }}>
          {levelText}
        </Alert>
      ) : null}
      <Stack direction="row" sx={{ mt: 1.5, alignItems: 'center', flexWrap: 'wrap', columnGap: 1 }}>
        <Typography sx={{ fontSize: 13, whiteSpace: 'nowrap' }}>Trash: {formatBytes(trashBytes)}</Typography>
        <Typography color="text.secondary" sx={{ fontSize: 12, whiteSpace: 'nowrap' }}>
          (emptied after 7 days)
        </Typography>
        <Box sx={{ flex: 1 }} />
        {trashBytes > 0 ? (
          <Button size="small" onClick={() => setConfirm(true)} sx={{ whiteSpace: 'nowrap' }}>
            {DASH_LABELS.emptyTrash}
          </Button>
        ) : null}
      </Stack>
      <ConfirmDialog open={confirm} title="Empty the trash?" confirmLabel={DASH_LABELS.emptyTrash} danger onClose={() => setConfirm(false)} onConfirm={onEmptyTrash}>
        <Typography sx={{ fontSize: 13 }}>Projects in the trash are deleted for good ({formatBytes(trashBytes)}).</Typography>
      </ConfirmDialog>
    </Section>
  );
}

/** "Chrome on Linux" from a user agent; the raw string when nothing matches. */
export function browserName(ua: string | undefined): string {
  if (!ua) return 'Unknown browser';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : null;
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux|X11/.test(ua) ? 'Linux' : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? ua.slice(0, 60);
}

export function SessionsCard({
  sessions,
  now,
  onEnd,
  onEndAll,
}: {
  sessions: CloudSessionInfo[] | null;
  now: number;
  onEnd: (s: CloudSessionInfo) => Promise<void>;
  onEndAll: () => Promise<void>;
}) {
  const [confirm, setConfirm] = useState(false);
  return (
    <Section
      title={DASH_LABELS.sessions}
      testId="sessions"
      actions={
        <Button size="small" color="error" onClick={() => setConfirm(true)} disabled={!sessions || sessions.length === 0}>
          {DASH_LABELS.signOutEverywhere}
        </Button>
      }
    >
      {sessions === null ? (
        <Typography color="text.secondary" sx={{ fontSize: 13 }}>
          Loading…
        </Typography>
      ) : (
        <Stack spacing={1}>
          {sessions.map((s) => {
            const name = browserName(s.userAgent);
            return (
              <Stack key={s.id} direction="row" spacing={1} sx={{ alignItems: 'center' }} data-testid="session-row">
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                    <Tooltip title={s.userAgent ?? ''}>
                      <Typography sx={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</Typography>
                    </Tooltip>
                    {s.current ? <Chip label="This browser" color="primary" variant="outlined" sx={{ height: 18, fontSize: 11 }} /> : null}
                  </Stack>
                  <Typography color="text.secondary" sx={{ fontSize: 12 }}>
                    {[s.ip, s.country].filter(Boolean).join(' · ') || 'unknown address'} · last used {formatRelative(s.lastUsedAt, now)}
                  </Typography>
                </Box>
                {s.current ? null : (
                  <Button size="small" aria-label={`End session on ${name}`} onClick={() => void onEnd(s)}>
                    {DASH_LABELS.endSession}
                  </Button>
                )}
              </Stack>
            );
          })}
        </Stack>
      )}
      <ConfirmDialog open={confirm} title="Sign out everywhere?" confirmLabel={DASH_LABELS.signOutEverywhere} danger onClose={() => setConfirm(false)} onConfirm={onEndAll}>
        <Typography sx={{ fontSize: 13 }}>Every browser signed in to your account is signed out, this one too. Your workspace keeps running.</Typography>
      </ConfirmDialog>
    </Section>
  );
}

/**
 * What the operator can see, and that Push is the backup. *(auth: password)* `github` false: Push goes to a remote the
 * user adds, with a git sign-in set up in the workspace — which the operator can read too (spec §13.8).
 */
export function AboutCard({ host, github = true }: { host: string; github?: boolean }) {
  return (
    <Section title={DASH_LABELS.aboutData} testId="about">
      <Stack spacing={1}>
        <Typography sx={{ fontSize: 12.5 }}>
          <strong>{host} keeps no backups — Push is your backup.</strong>{' '}
          {github ? 'Connect each project to a GitHub repository and push often.' : 'Push asks each project for a git remote the first time — push often.'}
        </Typography>
        {github ? (
          <Typography sx={{ fontSize: 12.5 }} color="text.secondary">
            Your workspace is isolated from other people's, but the operator of {host} can technically read everything in it — including the sign-ins of
            Claude Code and Codex (<code>~/.claude</code>, <code>~/.codex</code>). halugraph never gives your workspace a GitHub token.
          </Typography>
        ) : (
          <Typography sx={{ fontSize: 12.5 }} color="text.secondary">
            Your workspace is isolated from other people's, but the operator of {host} can technically read everything in it — including the sign-ins of
            Claude Code and Codex (<code>~/.claude</code>, <code>~/.codex</code>) and the git sign-in you set up for Push (<code>~/.git-credentials</code>,{' '}
            <code>~/.ssh</code>). Use a token that can reach only the repositories you push to.
          </Typography>
        )}
      </Stack>
    </Section>
  );
}

export function isNoBackupsNotice(text: string): boolean {
  return /no backups/i.test(text);
}
