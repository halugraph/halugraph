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
 * *(spec §13.3 Sign-up with a CD-Key)* The **Password** card (`PasswordCard`, while `me.passwordChange` is sent): the current
 * and a new password; this browser stays signed in, the others end.
 * *(assistants, spec §13.19)* Ending a session that approved assistants asks first and names them; **Sign out everywhere** and a new
 * password say that they disconnect assistants.
 */
import { Fragment, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Alert, Box, Button, Chip, CircularProgress, InputAdornment, LinearProgress, Link, Stack, TextField, Tooltip, Typography } from '@mui/material';
import { BRAND, mayName, say } from '../ui/brand';
import { SIGNUP_PASSWORD_MIN, type CloudAiInfo, type CloudAiLocal, type CloudAssistant, type CloudPublishInfo, type CloudSessionInfo, type CloudSite, type CloudWorkspace, type PasswordChangeRequest } from '../shared/cloudApi';
import { formatUsd, geminiDisplayName } from '../shared/halugraphAi';
import type { CloudUsage } from '../shared/types';
import { signupPasswordProblem } from '../shared/signupPassword';
import { CloudApiError } from './api';
import { ASSISTANTS_TEXT, namesOf } from './assistantsText';
import { ConfirmDialog, DialogError, Section, UsageBar } from './components';
import { DOWNLOAD_LINK_TEXT, readDownloadsBlock } from './Downloads';
import { formatBytes, formatDateTime, formatRelative, safeSiteUrl, workspaceStatusLabel } from './format';
import { DASH_LABELS } from './labels';
import { usePhone } from './phone/context';
import { errorText } from './toast';

/** *(brands, spec §13.18)* The agents that go on after a stop, and how; with a list of AIs only those of it. */
const CONTINUE = ([['claude', 'Claude Code', 'claude --continue'], ['opencode', 'OpenCode', 'opencode --continue']] as const).flatMap(([id, name, command]) =>
  mayName(id) ? [[name, command] as const] : [],
);
/** Whose sign-ins the workspace may hold: a user can start any agent by hand. */
const ANY_AGENT = BRAND.agents === null ? 'Claude Code, Codex and OpenCode' : 'any AI agent you use';

const STATUS_COLOR: Record<CloudWorkspace['status'], 'success' | 'info' | 'default' | 'error'> = {
  running: 'success',
  starting: 'info',
  stopping: 'info',
  stopped: 'default',
  failed: 'error',
};

export function WorkspaceCard({ workspace, now, busy, running, onStop, onRestart }: { workspace: CloudWorkspace; now: number; busy: boolean; running?: { label: string; progress?: string }; onStop: () => Promise<void>; onRestart: () => void }) {
  const { phone } = usePhone();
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
        {workspace.version && BRAND.version(workspace.version) !== null ? (
          <Typography color="text.secondary" sx={{ fontSize: 12 }}>
            {`· ${BRAND.version(workspace.version)}`}
          </Typography>
        ) : null}
      </Stack>
      {running ? (
        <Box role="status" data-testid="workspace-running-op" sx={{ mt: 1 }}>
          <Typography sx={{ fontSize: 13 }}>{running.progress ? `${running.label} — ${running.progress}` : running.label}</Typography>
          <LinearProgress aria-label={running.label} sx={{ mt: 0.5 }} />
        </Box>
      ) : null}
      <Typography color="text.secondary" sx={{ fontSize: 12, mt: 1 }}>
        Your own computer in the cloud: projects, terminals and agents run here. It starts when you open a project and stops after a while without activity.
      </Typography>
      {downloads ? (
        <Typography sx={{ fontSize: 12, mt: 0.75, ...(phone ? { fontSize: 14, my: 2.5 } : {}) }}>
          <Link href={downloads.all} underline="hover" data-thumb="">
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
          Its terminals and agents end, and open project pages say the workspace stopped. Your files stay.{' '}
          {CONTINUE.map(([name, command], i) => (
            <Fragment key={command}>
              {i === 0 ? `${name} continues later with ` : `, ${name} with `}
              <Box component="code" sx={{ whiteSpace: 'nowrap' }}>
                {command}
              </Box>
            </Fragment>
          ))}
          {CONTINUE.length > 0 ? '.' : ''}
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
  const browser = /Edg(?:A|iOS)?\//.test(ua) ? 'Edge' : /(?:Firefox|FxiOS)\//.test(ua) ? 'Firefox' : /(?:Chrome|CriOS)\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : null;
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux|X11/.test(ua) ? 'Linux' : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? ua.slice(0, 60);
}

export function SessionsCard({
  sessions,
  now,
  assistants,
  onEnd,
  onEndAll,
}: {
  sessions: CloudSessionInfo[] | null;
  now: number;
  /** The connected assistants; absent where the site has none. */
  assistants?: readonly CloudAssistant[];
  onEnd: (s: CloudSessionInfo) => Promise<void>;
  onEndAll: () => Promise<void>;
}) {
  const [confirm, setConfirm] = useState(false);
  const [ending, setEnding] = useState<{ session: CloudSessionInfo; assistants: readonly CloudAssistant[] } | null>(null);
  const [asking, setAsking] = useState(false);
  const end = (session: CloudSessionInfo) => {
    const approved = (assistants ?? []).filter((a) => a.approvedBy === session.id);
    if (approved.length === 0) return void onEnd(session);
    setEnding({ session, assistants: approved });
    setAsking(true);
  };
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
                  <Button size="small" aria-label={`End session on ${name}`} onClick={() => end(s)}>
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
        {assistants ? <Typography sx={{ fontSize: 13, mt: 1 }}>{ASSISTANTS_TEXT.endAll(namesOf(assistants))}</Typography> : null}
      </ConfirmDialog>
      <ConfirmDialog open={asking} title={ASSISTANTS_TEXT.endSessionTitle} confirmLabel={DASH_LABELS.endSession} danger onClose={() => setAsking(false)} onConfirm={() => (ending ? onEnd(ending.session) : undefined)}>
        {ending ? (
          <Typography sx={{ fontSize: 13 }}>
            {browserName(ending.session.userAgent)} is signed out. {(ending.assistants.length === 1 ? ASSISTANTS_TEXT.endSession : ASSISTANTS_TEXT.endSessionMany)(namesOf(ending.assistants))}
          </Typography>
        ) : null}
      </ConfirmDialog>
    </Section>
  );
}

/** *(spec §13.3 Sign-up with a CD-Key)* The Password card's sentences. */
export const PASSWORD_CARD_TEXT = {
  help: `At least ${SIGNUP_PASSWORD_MIN} characters.`,
  done: 'Changed. Your other browsers were signed out.',
  show: 'Show the new password',
  hide: 'Hide the new password',
} as const;

/**
 * *(spec §13.3 Sign-up with a CD-Key)* A new password for an account made with a CD-Key. Only the person who runs the site
 * can reset a lost one, so the new password can be shown before it is sent. A refusal keeps both texts; the one at fault gets
 * the message and the focus. While a request runs the fields are read-only, never `disabled` (that would drop the focus).
 */
export function PasswordCard({ login, assistants = false, onChange }: { login: string; assistants?: boolean; onChange: (r: PasswordChangeRequest) => Promise<void> }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<{ field: 'current' | 'next' | null; message: string; hint?: string } | null>(null);
  const inFlight = useRef(false);
  const currentRef = useRef<HTMLInputElement>(null);
  const nextRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);

  const refused = (field: 'current' | 'next' | null, message: string, hint?: string) => {
    setError({ field, message, hint });
    if (field) (field === 'current' ? currentRef : nextRef).current?.focus();
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (inFlight.current || current === '' || next === '') return;
    setDone(false);
    const weak = signupPasswordProblem(next, login); // the gateway's own rules and words, before a request
    if (weak !== null) return refused('next', weak);
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await onChange({ current, next });
      setCurrent('');
      setNext('');
      setShown(false);
      setDone(true);
    } catch (err) {
      const t = errorText(err);
      const code = err instanceof CloudApiError ? err.code : undefined;
      if (t) refused(code === 'cloud-password-wrong' ? 'current' : code === 'cloud-password-weak' ? 'next' : null, t.message, t.hint);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const edit = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    if (inFlight.current) return;
    set(e.target.value);
    setDone(false);
    setError(null);
  };
  const problem = (field: 'current' | 'next') => (error?.field === field ? error.message : null);

  return (
    <Section title={DASH_LABELS.password} testId="password">
      <Box component="form" noValidate onSubmit={(e) => void submit(e)} aria-label={DASH_LABELS.changePassword}>
        {/* for password managers: whose password this is */}
        <input type="text" name="username" autoComplete="username" value={login} readOnly hidden />
        <Stack spacing={1.75} sx={{ pt: 0.5 }}>
          <TextField
            id={`${id}-current`}
            label={DASH_LABELS.currentPassword}
            type="password"
            size="small"
            fullWidth
            value={current}
            onChange={edit(setCurrent)}
            inputRef={currentRef}
            error={problem('current') !== null}
            helperText={problem('current')}
            slotProps={{ inputLabel: { shrink: true }, htmlInput: { autoComplete: 'current-password', maxLength: 1024, readOnly: busy } }}
          />
          <TextField
            id={`${id}-next`}
            label={DASH_LABELS.newPassword}
            type={shown ? 'text' : 'password'}
            size="small"
            fullWidth
            value={next}
            onChange={edit(setNext)}
            inputRef={nextRef}
            error={problem('next') !== null}
            helperText={problem('next') ?? PASSWORD_CARD_TEXT.help}
            slotProps={{
              inputLabel: { shrink: true },
              htmlInput: { autoComplete: 'new-password', autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false, maxLength: 1024, readOnly: busy },
              input: {
                endAdornment: (
                  <InputAdornment position="end">
                    <Button size="small" color="inherit" aria-label={shown ? PASSWORD_CARD_TEXT.hide : PASSWORD_CARD_TEXT.show} onClick={() => setShown((v) => !v)} sx={{ minWidth: 0 }}>
                      {shown ? 'Hide' : 'Show'}
                    </Button>
                  </InputAdornment>
                ),
              },
            }}
          />
          {assistants ? (
            <Typography color="text.secondary" sx={{ fontSize: 12 }}>
              {ASSISTANTS_TEXT.password}
            </Typography>
          ) : null}
          <Box>
            <Button type="submit" variant="contained" size="small" disabled={current === '' || next === ''} startIcon={busy ? <CircularProgress size={14} color="inherit" aria-hidden="true" /> : null}>
              {DASH_LABELS.changePassword}
            </Button>
            <DialogError error={error !== null && error.field === null ? error : null} />
            {done ? (
              <Alert ref={doneRef} severity="success" role="status" tabIndex={-1} sx={{ mt: 1.5 }}>
                {PASSWORD_CARD_TEXT.done}
              </Alert>
            ) : null}
          </Box>
        </Stack>
      </Box>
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
            Your workspace is isolated from other people's, but the operator of {host} can technically read everything in it — including the sign-ins of{' '}
            {ANY_AGENT} (<code>~/.claude</code>, <code>~/.codex</code>, <code>~/.local/share/opencode</code>{say('). halugraph never gives your workspace a GitHub token.')}
          </Typography>
        ) : (
          <Typography sx={{ fontSize: 12.5 }} color="text.secondary">
            Your workspace is isolated from other people's, but the operator of {host} can technically read everything in it — including the sign-ins of{' '}
            {ANY_AGENT} (<code>~/.claude</code>, <code>~/.codex</code>, <code>~/.local/share/opencode</code>) and the git sign-in you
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
            <Link href={host} target="_blank" rel="noopener noreferrer" underline="hover" data-thumb="" sx={{ fontFamily: 'monospace', fontSize: 12.5 }}>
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

/** "Gemini Helium or Gemini 4 Carbon". */
function aiModelNames(models: string | readonly string[]): string {
  const names = (typeof models === 'string' ? [models] : models).map(geminiDisplayName);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}` : names.join('');
}

/** *(halugraph AI, spec §13.17 Dashboard and admin)* The halugraph AI card's sentences. */
export const AI_CARD_TEXT = {
  barLabel: say('halugraph AI used today'),
  /** "$0.42 of $5.00" (the bar's value text). */
  ofBudget: (usedMicroUsd: number, budgetMicroUsd: number) => `${formatUsd(usedMicroUsd)} of ${formatUsd(budgetMicroUsd)}`,
  /** `models`: what the user can choose from (`aiModelNames`); `local`: and a model that is not at Google. */
  about: (models: string | readonly string[], host: string, local = false) =>
    !mayName('opencode')
      ? `${aiModelNames(models)}, paid for by ${host}. Start it from a project's Agent panel (not there? restart your workspace). ${local ? 'With Gemini, everything' : 'Everything'} it works with goes through ${host} to Google's Gemini API — see Privacy in the docs.`
      : say`${aiModelNames(models)} for OpenCode, paid for by ${host}. Start it from a project's Agent panel: OpenCode → halugraph AI (not there? restart your workspace). ${local ? 'With Gemini, everything' : 'Everything'} OpenCode works with goes through ${host} to Google's Gemini API — see Privacy in the docs.`,
  /** *(the local model)* Its line: where it runs, and whether it can be reached. */
  local: (l: Pick<CloudAiLocal, 'name' | 'state'>, host: string) =>
    ({ ready: `${l.name}: ready`, starting: `${l.name}: starting`, off: `${l.name}: not reachable right now` })[l.state] + ` · free, on a computer of whoever runs ${host}, not at Google`,
} as const;

/** The day's use in percent of the budget (0 … 100; the use, never the remainder). */
export function aiUsedPercent(usedMicroUsd: number, budgetMicroUsd: number): number {
  if (!(budgetMicroUsd > 0) || !(usedMicroUsd > 0)) return 0;
  return Math.min(100, (usedMicroUsd * 100) / budgetMicroUsd);
}

/**
 * *(halugraph AI, spec §13.17 Dashboard and admin)* "Today: **$0.42** of $5.00 — resets at 00:00 UTC (in 5 h)." with a bar,
 * the problem's text when there is one (it is about Gemini alone), the local model's line where there is one, and what halugraph AI is and where to start it. With a budget of 0 (the
 * gateway could not ask the service: then `problem` is `off` and the numbers are 0) only the problem is shown.
 */
export function HalugraphAiCard({ ai, host, now }: { ai: CloudAiInfo; host: string; now: number }) {
  const value = aiUsedPercent(ai.usedMicroUsd, ai.budgetMicroUsd);
  const resetsIn = formatRelative(ai.resetsAt, now);
  const level = ai.problem ? 'error' : value >= 80 ? 'warning' : 'primary';
  return (
    <Section title={BRAND.aiName} testId="halugraph-ai" data-problem={ai.problem?.code}>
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
        {ai.local ? (
          <Typography data-testid="halugraph-ai-local" sx={{ fontSize: 13, overflowWrap: 'anywhere' }}>
            {AI_CARD_TEXT.local(ai.local, host)}
          </Typography>
        ) : null}
        <Typography color="text.secondary" sx={{ fontSize: 12.5 }}>
          {AI_CARD_TEXT.about(ai.models?.map((m) => m.model) ?? ai.model, host, ai.local !== undefined)}
        </Typography>
      </Stack>
    </Section>
  );
}
