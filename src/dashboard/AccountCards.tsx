/**
 * The dashboard's side cards: workspace, storage, sessions, what the operator can see (spec §13.3–§13.5), and
 * *(spec §13.13)* the **Published sites** card (while the site has a publish domain). *(OpenCode, spec §13.4)* The
 * agents' sign-ins the operator can read include OpenCode's (`~/.local/share/opencode`); the stop dialog names
 * `opencode --continue` next to `claude --continue`. *(installers, spec §13.14 Downloads)* The Workspace card links
 * **Run halugraph on your computer** → `/_/download` while the release's desktop packages are installed (the gateway's
 * `#hlg-downloads` block is on the page; without it `/_/download` is the 404 page, so no link).
 * *(halugraph AI, spec §13.17 Dashboard and admin)* The **halugraph AI** card (`HalugraphAiCard`, while `me.ai` is sent): today's
 * use against the user's budget (UTC day) with a bar, when it resets, the problem that stops it (`me.ai.problem`, the
 * gateway's own text), and where to start it — the restart hint included. "halugraph AI" is always lower-case.
 */
import { useState } from 'react';
import { Alert, Box, Button, Chip, LinearProgress, Link, Stack, Tooltip, Typography } from '@mui/material';
import type { CloudAiInfo, CloudPublishInfo, CloudSessionInfo, CloudSite, CloudWorkspace } from '../shared/cloudApi';
import { formatUsd, geminiDisplayName, HALUGRAPH_AI } from '../shared/halugraphAi';
import type { CloudUsage } from '../shared/types';
import { ConfirmDialog, Section, UsageBar } from './components';
import { DOWNLOAD_LINK_TEXT, readDownloadsBlock } from './Downloads';
import { formatBytes, formatDateTime, formatRelative, safeSiteUrl, workspaceStatusLabel } from './format';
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
  // (installers) read once: the gateway's downloads of this release, if any
  const [downloads] = useState(() => readDownloadsBlock());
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
      {downloads ? (
        <Typography sx={{ fontSize: 12, mt: 0.75 }}>
          <Link href={downloads.all} underline="hover">
            {DOWNLOAD_LINK_TEXT}
          </Link>
        </Typography>
      ) : null}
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
          <Box component="code" sx={{ whiteSpace: 'nowrap' }}>
            claude --continue
          </Box>
          , OpenCode with{' '}
          <Box component="code" sx={{ whiteSpace: 'nowrap' }}>
            opencode --continue
          </Box>
          .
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
 * What the operator can see, and that Push or Download .zip is the backup (*(M7, zip)* the owner's sentence, spec
 * §13.9 Backups). *(auth: password)* `github` false: Push goes to a remote the user adds, with a git sign-in set up in
 * the workspace — which the operator can read too (spec §13.8).
 */
export function AboutCard({ host, github = true }: { host: string; github?: boolean }) {
  return (
    <Section title={DASH_LABELS.aboutData} testId="about">
      <Stack spacing={1}>
        <Typography sx={{ fontSize: 12.5 }}>
          <strong>{host} keeps no backups — Push or Download .zip is your backup.</strong>{' '}
          {github ? 'Connect each project to a GitHub repository and push often.' : 'Push asks each project for a git remote the first time — push often.'}
        </Typography>
        {github ? (
          <Typography sx={{ fontSize: 12.5 }} color="text.secondary">
            Your workspace is isolated from other people's, but the operator of {host} can technically read everything in it — including the sign-ins of
            Claude Code, Codex and OpenCode (<code>~/.claude</code>, <code>~/.codex</code>, <code>~/.local/share/opencode</code>). halugraph never gives
            your workspace a GitHub token.
          </Typography>
        ) : (
          <Typography sx={{ fontSize: 12.5 }} color="text.secondary">
            Your workspace is isolated from other people's, but the operator of {host} can technically read everything in it — including the sign-ins of
            Claude Code, Codex and OpenCode (<code>~/.claude</code>, <code>~/.codex</code>, <code>~/.local/share/opencode</code>) and the git sign-in you
            set up for Push (<code>~/.git-credentials</code>,{' '}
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

/** *(spec §13.13)* The Published sites card's sentences. */
export const SITES_CARD_TEXT = {
  summary: (n: number, max: number, bytes: number) => `${n} of ${max} sites · ${formatBytes(bytes)}`,
  defaultIs: (slug: string) => `Default: ${slug}`,
  noDefault: (host: string) => `No default: ${host} lists your published projects.`,
  nothing: 'Nothing published yet. Choose Published site… in a project\'s ⋮ menu, or Publish on its page.',
  orphan: (slug: string) => `${slug} — its project is gone (not served)`,
  unpublishOrphan: 'Its published copy is deleted. It is not served, but it counts toward your sites until you unpublish it.',
} as const;

/**
 * *(spec §13.13)* The user's published sites: their host (a new tab, no opener), "N of M sites · X MB" (orphans count),
 * the default, the problem that keeps them from publishing, and the orphans — sites whose project is gone, not served —
 * with **Unpublish…**. Each project's own site is on its Projects row.
 */
export function PublishedSitesCard({ publish, onUnpublish }: { publish: CloudPublishInfo; onUnpublish: (site: CloudSite) => Promise<void> }) {
  const [pending, setPending] = useState<CloudSite | null>(null);
  const host = safeSiteUrl(publish.siteUrl);
  const def = publish.sites.find((x) => x.isDefault);
  const orphans = publish.sites.filter((x) => x.notServed === 'project-gone');
  return (
    <Section title={DASH_LABELS.publishedSites} subtitle={SITES_CARD_TEXT.summary(publish.sites.length, publish.maxSites, publish.usedBytes)} testId="published-sites">
      <Stack spacing={1}>
        {publish.problem ? <Alert severity="warning">{publish.problem.text}</Alert> : null}
        {host ? (
          <Typography sx={{ fontSize: 13, overflowWrap: 'anywhere' }}>
            <Link href={host} target="_blank" rel="noopener noreferrer" underline="hover" sx={{ fontFamily: 'monospace', fontSize: 12.5 }}>
              {host}
            </Link>
          </Typography>
        ) : null}
        {publish.sites.length === 0 ? (
          <Typography color="text.secondary" sx={{ fontSize: 12.5 }}>
            {SITES_CARD_TEXT.nothing}
          </Typography>
        ) : def ? (
          <Typography color="text.secondary" sx={{ fontSize: 12.5 }}>
            {SITES_CARD_TEXT.defaultIs(def.slug)}
          </Typography>
        ) : host ? (
          <Typography color="text.secondary" sx={{ fontSize: 12.5 }}>
            {SITES_CARD_TEXT.noDefault(host)}
          </Typography>
        ) : null}
        {orphans.map((o) => (
          <Stack key={o.projectId} direction="row" spacing={1} sx={{ alignItems: 'center' }} data-testid="orphan-site">
            <Typography sx={{ fontSize: 12.5, flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{SITES_CARD_TEXT.orphan(o.slug)}</Typography>
            <Button size="small" color="error" aria-label={`Unpublish ${o.slug}`} onClick={() => setPending(o)} sx={{ whiteSpace: 'nowrap' }}>
              {DASH_LABELS.unpublish}
            </Button>
          </Stack>
        ))}
      </Stack>
      <ConfirmDialog
        open={pending !== null}
        title={`Unpublish ${pending?.slug ?? ''}?`}
        confirmLabel="Unpublish"
        danger
        onClose={() => setPending(null)}
        onConfirm={async () => {
          if (pending) await onUnpublish(pending);
        }}
      >
        <Typography sx={{ fontSize: 13 }}>{SITES_CARD_TEXT.unpublishOrphan}</Typography>
      </ConfirmDialog>
    </Section>
  );
}

/** *(halugraph AI, spec §13.17 Dashboard and admin)* The halugraph AI card's sentences. */
export const AI_CARD_TEXT = {
  barLabel: 'halugraph AI used today',
  /** "$0.42 of $5.00" (the bar's value text). */
  ofBudget: (usedMicroUsd: number, budgetMicroUsd: number) => `${formatUsd(usedMicroUsd)} of ${formatUsd(budgetMicroUsd)}`,
  about: (model: string, host: string) =>
    `${geminiDisplayName(model)} for OpenCode, paid for by ${host}. Start it from a project's Agent panel: OpenCode → halugraph AI (not there? restart your workspace). Everything OpenCode works with goes through ${host} to Google's Gemini API — see Privacy in the docs.`,
} as const;

/** The day's use in percent of the budget (0 … 100; the use, never the remainder). */
export function aiUsedPercent(usedMicroUsd: number, budgetMicroUsd: number): number {
  if (!(budgetMicroUsd > 0) || !(usedMicroUsd > 0)) return 0;
  return Math.min(100, (usedMicroUsd * 100) / budgetMicroUsd);
}

/**
 * *(halugraph AI, spec §13.17 Dashboard and admin)* "Today: **$0.42** of $5.00 — resets at 00:00 UTC (in 5 h)." with a bar,
 * the problem's text when there is one, and what halugraph AI is and where to start it. With a budget of 0 (the
 * gateway could not ask the service: then `problem` is `off` and the numbers are 0) only the problem is shown.
 */
export function HalugraphAiCard({ ai, host, now }: { ai: CloudAiInfo; host: string; now: number }) {
  const value = aiUsedPercent(ai.usedMicroUsd, ai.budgetMicroUsd);
  const resetsIn = formatRelative(ai.resetsAt, now);
  const level = ai.problem ? 'error' : value >= 80 ? 'warning' : 'primary';
  return (
    <Section title={HALUGRAPH_AI} testId="halugraph-ai" data-problem={ai.problem?.code}>
      <Stack spacing={1}>
        {ai.budgetMicroUsd > 0 ? (
          <Box>
            <Typography sx={{ fontSize: 13 }}>
              Today: <strong>{formatUsd(ai.usedMicroUsd)}</strong> of {formatUsd(ai.budgetMicroUsd)} — resets at 00:00 UTC
              {resetsIn !== '—' ? (
                <Tooltip title={formatDateTime(ai.resetsAt)}>
                  <span>{` (${resetsIn})`}</span>
                </Tooltip>
              ) : null}
              .
            </Typography>
            <LinearProgress
              variant="determinate"
              value={value}
              color={level}
              aria-label={AI_CARD_TEXT.barLabel}
              aria-valuetext={AI_CARD_TEXT.ofBudget(ai.usedMicroUsd, ai.budgetMicroUsd)}
              sx={{ mt: 0.75, height: 8, borderRadius: 4, bgcolor: (t) => t.palette.hlg.input }}
            />
          </Box>
        ) : null}
        {ai.problem ? (
          <Alert severity={ai.problem.code === 'off' ? 'warning' : 'error'} sx={{ '& .MuiAlert-message': { minWidth: 0, overflowWrap: 'anywhere' } }}>
            {ai.problem.text}
          </Alert>
        ) : null}
        <Typography color="text.secondary" sx={{ fontSize: 12.5 }}>
          {AI_CARD_TEXT.about(ai.model, host)}
        </Typography>
      </Stack>
    </Section>
  );
}
