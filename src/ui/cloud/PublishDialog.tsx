/**
 * *(Publishing, spec §13.13 "UI: the hosted project page")* The Publish dialog (`publish-dialog`), opened by the
 * toolbar's Publish button or the command `cloud.publish`. Everything it shows about publishing comes from the
 * gateway's `GET /_/api/me` (`publish.ts` `usePublishView`); the builds are the project's succeeded compiles.
 *
 * - **Not published** — "Publish <slug>": what publishing does, the shared-origin sentence, the address
 *   (`publish-address`), the build (`publish-build`, newest first, the newest marked "(latest)"; the id shown is the
 *   id sent), **Make this my default site** (`publish-default`) with its helper text, the shadowing warning, the
 *   limits; **Cancel** / **Publish** (`publish-submit`, off without a succeeded build).
 * - **Publishing** — the operation's progress; closing keeps the toast polling. A failure's message and hint in an
 *   alert, with **Restart workspace** (`outdated`) or **Rotate preview link** (`preview-link`).
 * - **Published** — "Published: <slug>": the URL with **Copy link** (`publish-copy`) and **Open** (`publish-open`,
 *   `safeHttpUrl`, `noopener`), the facts, the default switch (applied at once, errors inline), the shadowed paths,
 *   the build and **Republish** / **Republish latest build**, **Unpublish…** (`publish-unpublish`, confirmed).
 *   *(featured, spec §13.16)* A featured work: the chip next to the address (`publish-featured`, **Featured at <d>** or,
 *   while its new build waits, **Awaiting review at <d>**; it opens the Featured page through `safeHttpUrl`) and, while
 *   shown, "Republishing takes it off <d> until an administrator approves the new build." (`publish-featured-republish`)
 *   above **Republish** — `FEATURED_TEXT`, so `PUBLISH_TEXT` is unchanged.
 *
 * Nothing here comes from the workspace's `HostedInfo`; URLs are shown as text and opened only through
 * `safeHttpUrl`.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  FormHelperText,
  LinearProgress,
  Switch,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import Check from '@mui/icons-material/Check';
import ContentCopy from '@mui/icons-material/ContentCopy';
import OpenInNew from '@mui/icons-material/OpenInNew';
import StarBorder from '@mui/icons-material/StarBorder';
import type { CloudSiteFeatured } from '../../shared/cloudApi';
import { compareCompileIdTexts } from '../../shared/compileIds';
import { FEATURED_TEXT, featuredLabel, featuredWaitingLabel } from '../../shared/featured';
import { formatBytes } from '../attachments/model';
import { COPIED_MS, copyText } from '../components/CopyButton';
import { timeAgo } from '../components/time';
import { safeHttpUrl } from '../state/safeUrl';
import { useStore } from '../state/store';
import { notify } from '../state/ui';
import { monoFont } from '../theme';
import type { CloudClient } from './client';
import {
  PUBLISH_TEXT,
  PUBLISH_TITLE,
  closePublishDialog,
  failureActions,
  publishProject,
  publishableBuilds,
  setDefaultSite,
  setPublishBuild,
  setPublishMakeDefault,
  unpublishSite,
  usePublish,
  usePublishView,
  type PublishDeps,
  type PublishView,
} from './publish';

export interface PublishDialogProps {
  /** The gateway client (tests inject one). */
  client?: CloudClient;
  /** Open a URL in a new tab (tests inject it; default `window.open(url, '_blank', 'noopener')`). */
  openUrl?: (url: string) => void;
  /** Copy text (tests inject it). */
  copy?: (text: string) => Promise<boolean>;
  /** **Restart workspace** (tests inject it). */
  restart?: () => Promise<void>;
  /** The wait between two polls of the operation (tests inject a short one). */
  sleep?: (ms: number) => Promise<void>;
}

const MIB = 2 ** 20;
const mono = { fontFamily: monoFont, fontSize: 12.5 };

/** A read-only, monospace URL field. */
function UrlField({ label, value, testId }: { label: string; value: string; testId: string }) {
  return (
    <TextField
      label={label}
      value={value}
      size="small"
      fullWidth
      slotProps={{
        htmlInput: {
          readOnly: true,
          'data-testid': testId,
          'aria-label': label,
          style: mono,
          onFocus: (e: React.FocusEvent<HTMLInputElement>) => e.target.select(),
        } as React.InputHTMLAttributes<HTMLInputElement>,
      }}
    />
  );
}

/** **Copy link**: copies, then says "Copied" for a moment; a refused clipboard says how to copy by hand. */
function CopyLinkButton({ url, copy }: { url: string; copy: (text: string) => Promise<boolean> }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <Button
      size="small"
      data-testid="publish-copy"
      startIcon={copied ? <Check sx={{ fontSize: 16 }} /> : <ContentCopy sx={{ fontSize: 15 }} />}
      color={copied ? 'success' : 'inherit'}
      onClick={async () => {
        if (!(await copy(url))) {
          notify(PUBLISH_TEXT.copyFailed, 'error', { title: PUBLISH_TITLE });
          return;
        }
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), COPIED_MS);
      }}
    >
      {copied ? 'Copied' : PUBLISH_TEXT.copyLink}
    </Button>
  );
}

/** The build select (`publish-build`): succeeded builds, newest first, the newest marked "(latest)". */
function BuildSelect({ builds, value, disabled }: { builds: ReturnType<typeof publishableBuilds>; value: string | null; disabled: boolean }) {
  return (
    <TextField
      select
      label={PUBLISH_TEXT.build}
      value={value ?? ''}
      size="small"
      fullWidth
      disabled={disabled || builds.length === 0}
      onChange={(e) => setPublishBuild(e.target.value)}
      helperText={builds.length === 0 ? PUBLISH_TEXT.noBuild : undefined}
      slotProps={{
        select: { native: true },
        htmlInput: { 'data-testid': 'publish-build', 'aria-label': PUBLISH_TEXT.build, style: mono } as React.SelectHTMLAttributes<HTMLSelectElement>,
        inputLabel: { shrink: true },
      }}
    >
      {builds.length === 0 && <option value="">—</option>}
      {builds.map((c, i) => (
        <option key={c.id} value={c.id}>
          {PUBLISH_TEXT.buildOption(c.id, timeAgo(c.finishedAt ?? c.requestedAt), i === 0)}
        </option>
      ))}
    </TextField>
  );
}

/** The operation's progress, or the last failure with its actions. */
function RunState({ view, deps }: { view: PublishView; deps: PublishDeps }) {
  const running = usePublish((s) => s.running);
  const failure = usePublish((s) => s.failure);
  if (view.running && running) {
    return (
      <Box data-testid="publish-progress" sx={{ display: 'grid', gap: 0.75 }}>
        <LinearProgress aria-label={PUBLISH_TEXT.running} />
        <Typography sx={{ fontSize: 12.5, color: 'text.secondary' }}>{running.progress ?? PUBLISH_TEXT.progressToast(view.slug)}</Typography>
      </Box>
    );
  }
  if (!failure) return null;
  const actions = failureActions(failure.code, deps);
  return (
    <Alert severity="error" data-testid="publish-failure" data-code={failure.code} sx={{ fontSize: 13 }}>
      <Box component="span" sx={{ display: 'block', wordBreak: 'break-word' }}>
        {failure.message}
      </Box>
      {failure.hint && (
        <Box component="span" sx={{ display: 'block', mt: 0.5, opacity: 0.85 }}>
          {failure.hint}
        </Box>
      )}
      {actions.length > 0 && (
        <Box sx={{ display: 'flex', gap: 1, mt: 1 }}>
          {actions.map((a) => (
            <Button key={a.label} color="inherit" variant="outlined" size="small" onClick={a.run} sx={{ py: 0.25 }}>
              {a.label}
            </Button>
          ))}
        </Box>
      )}
    </Alert>
  );
}

/**
 * *(featured, spec §13.16)* **Featured at <d>** (or **Awaiting review at <d>**): opens the Featured page in a new tab, only
 * through `safeHttpUrl`.
 */
function FeaturedChip({ featured, domain, open }: { featured: CloudSiteFeatured; domain: string; open: (url: string) => void }) {
  const safe = safeHttpUrl(featured.url);
  return (
    <Chip
      data-testid="publish-featured"
      icon={<StarBorder sx={{ fontSize: 15 }} />}
      label={featured.waiting ? featuredWaitingLabel(domain) : featuredLabel(domain)}
      color={featured.waiting ? 'warning' : 'secondary'}
      variant="outlined"
      size="small"
      onClick={() => {
        if (safe) open(safe);
      }}
      sx={{ alignSelf: 'center', maxWidth: '100%' }}
    />
  );
}

function Para({ children, secondary }: { children: ReactNode; secondary?: boolean }) {
  return <Typography sx={{ fontSize: secondary ? 12.5 : 13.5, color: secondary ? 'text.secondary' : 'text.primary', lineHeight: 1.5 }}>{children}</Typography>;
}

export function PublishDialog({ client, openUrl, copy = copyText, restart, sleep }: PublishDialogProps) {
  const view = usePublishView();
  const open = usePublish((s) => s.open);
  const chosen = usePublish((s) => s.build);
  const makeDefault = usePublish((s) => s.makeDefault);
  const pending = usePublish((s) => s.pending);
  const inlineError = usePublish((s) => s.inlineError);
  const compiles = useStore((s) => s.server?.compiles);
  const builds = useMemo(() => publishableBuilds(compiles), [compiles]);
  const titleId = useId();
  if (!view || !open) return null;

  const deps: PublishDeps = { client, restart, copy, sleep, ...(openUrl ? { open: openUrl } : {}) };
  const { info, site, slug, siteUrl } = view;
  const selected = chosen !== null && builds.some((b) => b.id === chosen) ? chosen : (builds[0]?.id ?? null);
  const newest = builds[0] ?? null;
  const ended = view.blocker !== null && !view.running && view.problem === null;
  const locked = ended || view.problem !== null;
  const canSubmit = selected !== null && view.blocker === null;
  const submit = (asDefault: boolean) => {
    if (selected) void publishProject(selected, asDefault, deps);
  };

  let body: ReactNode;
  let actions: ReactNode;
  if (!site) {
    const defaultSite = info.defaultProjectId ? info.sites.find((s) => s.projectId === info.defaultProjectId) : undefined;
    const otherDefault = defaultSite && defaultSite.projectId !== view.project?.id ? defaultSite : undefined;
    const shadows = !makeDefault && otherDefault !== undefined && (info.defaultTopNames ?? []).includes(slug);
    body = (
      <>
        <Para>{PUBLISH_TEXT.intro}</Para>
        {view.host && <Para secondary>{PUBLISH_TEXT.shared(view.host)}</Para>}
        <UrlField label={PUBLISH_TEXT.address} value={view.address ?? ''} testId="publish-address" />
        <BuildSelect builds={builds} value={selected} disabled={view.running} />
        <Box>
          <FormControlLabel
            control={
              <Switch
                size="small"
                checked={makeDefault}
                disabled={view.running}
                onChange={(_e, on) => setPublishMakeDefault(on)}
                slotProps={{ input: { 'data-testid': 'publish-default' } as React.InputHTMLAttributes<HTMLInputElement> }}
              />
            }
            label={<Typography sx={{ fontSize: 13 }}>{PUBLISH_TEXT.makeDefault}</Typography>}
            sx={{ ml: 0, gap: 1 }}
          />
          {siteUrl && <FormHelperText sx={{ mt: 0, ml: 5.25 }}>{otherDefault ? PUBLISH_TEXT.defaultReplaces(otherDefault.slug, siteUrl) : PUBLISH_TEXT.defaultAlso(siteUrl)}</FormHelperText>}
        </Box>
        {shadows && siteUrl && otherDefault && (
          <Alert severity="warning" data-testid="publish-shadow-warning" sx={{ fontSize: 13 }}>
            {PUBLISH_TEXT.shadowWarning(slug, siteUrl, otherDefault.slug)}
          </Alert>
        )}
        <Para secondary>{PUBLISH_TEXT.limits(Math.floor(info.maxSiteBytes / MIB), info.maxSiteFiles)}</Para>
        <RunState view={view} deps={deps} />
      </>
    );
    actions = (
      <>
        <Button onClick={closePublishDialog} sx={{ color: 'text.secondary' }}>
          {view.running ? PUBLISH_TEXT.close : PUBLISH_TEXT.cancel}
        </Button>
        <Tooltip title={selected === null ? PUBLISH_TEXT.noBuild : view.blocker && !view.running ? view.blocker : ''}>
          <span>
            <Button variant="contained" data-testid="publish-submit" disabled={!canSubmit} onClick={() => submit(makeDefault)}>
              {PUBLISH_TEXT.submit}
            </Button>
          </span>
        </Tooltip>
      </>
    );
  } else {
    const url = site.url ?? view.address ?? '';
    const safe = url ? safeHttpUrl(url) : null;
    const at = builds.findIndex((b) => b.id === site.compile);
    const newerExists = newest !== null && newest.id !== site.compile && (at === -1 ? compareCompileIdTexts(newest.id, site.compile) > 0 : at > 0);
    const latestLabel = newerExists && selected === newest?.id;
    const openSite = deps.open ?? ((u: string) => void window.open(u, '_blank', 'noopener'));
    body = (
      <>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
          <UrlField label={PUBLISH_TEXT.address} value={url} testId="publish-address" />
        </Box>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: -1 }}>
          {url && <CopyLinkButton url={url} copy={copy} />}
          <Button size="small" color="inherit" data-testid="publish-open" disabled={!safe} startIcon={<OpenInNew sx={{ fontSize: 15 }} />} onClick={() => safe && openSite(safe)}>
            {PUBLISH_TEXT.open}
          </Button>
          {site.featured && <FeaturedChip featured={site.featured} domain={info.domain} open={openSite} />}
        </Box>
        {site.isDefault && siteUrl && <Para secondary>{PUBLISH_TEXT.defaultAlso(siteUrl)}</Para>}
        <Typography data-testid="publish-facts" sx={{ fontSize: 12.5, color: 'text.secondary' }}>
          {PUBLISH_TEXT.facts(site.compile, timeAgo(site.publishedAt), site.files, formatBytes(site.bytes), site.skipped ?? 0)}
        </Typography>
        <Box>
          <FormControlLabel
            control={
              <Switch
                size="small"
                checked={site.isDefault}
                disabled={locked || pending !== null || site.url === undefined}
                onChange={(_e, on) => void setDefaultSite(on, deps)}
                slotProps={{ input: { 'data-testid': 'publish-default' } as React.InputHTMLAttributes<HTMLInputElement> }}
              />
            }
            label={<Typography sx={{ fontSize: 13 }}>{PUBLISH_TEXT.makeDefault}</Typography>}
            sx={{ ml: 0, gap: 1 }}
          />
        </Box>
        {inlineError && (
          <Alert severity="error" data-testid="publish-inline-error" sx={{ fontSize: 13 }}>
            {inlineError}
          </Alert>
        )}
        {site.shadowed && site.shadowed.length > 0 && siteUrl && (
          <Alert severity="info" data-testid="publish-shadowed" sx={{ fontSize: 13 }}>
            {PUBLISH_TEXT.shadowed(siteUrl, site.shadowed, slug)}
          </Alert>
        )}
        <BuildSelect builds={builds} value={selected} disabled={view.running} />
        {newerExists && newest && <Para secondary>{PUBLISH_TEXT.newer(newest.id)}</Para>}
        {site.featured && !site.featured.waiting && (
          <Typography data-testid="publish-featured-republish" sx={{ fontSize: 12.5, color: 'text.secondary', lineHeight: 1.5 }}>
            {FEATURED_TEXT.republish(info.domain)}
          </Typography>
        )}
        <RunState view={view} deps={deps} />
      </>
    );
    actions = (
      <>
        <Button data-testid="publish-unpublish" color="error" variant="outlined" disabled={locked || pending !== null} onClick={() => void unpublishSite(deps)} sx={{ mr: 'auto' }}>
          {PUBLISH_TEXT.unpublish}
        </Button>
        <Button onClick={closePublishDialog} sx={{ color: 'text.secondary' }}>
          {PUBLISH_TEXT.close}
        </Button>
        <Tooltip title={selected === null ? PUBLISH_TEXT.noBuild : view.blocker && !view.running ? view.blocker : ''}>
          <span>
            <Button variant="contained" data-testid="publish-submit" disabled={!canSubmit} onClick={() => submit(site.isDefault)}>
              {latestLabel ? PUBLISH_TEXT.republishLatest : PUBLISH_TEXT.republish}
            </Button>
          </span>
        </Tooltip>
      </>
    );
  }

  return (
    <Dialog
      open
      onClose={closePublishDialog}
      aria-labelledby={titleId}
      data-testid="publish-dialog"
      data-state={view.running ? 'publishing' : site ? 'published' : 'not-published'}
      slotProps={{ paper: { sx: { width: 520, maxWidth: 'calc(100vw - 32px)' } } }}
    >
      <DialogTitle id={titleId} sx={{ fontSize: 16, pb: 1 }}>
        {site ? PUBLISH_TEXT.titlePublished(slug) : PUBLISH_TEXT.title(slug)}
      </DialogTitle>
      <DialogContent sx={{ display: 'grid', gap: 1.75, pt: '8px !important' }}>{body}</DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>{actions}</DialogActions>
    </Dialog>
  );
}
