/**
 * Project dialogs of the dashboard: new project (with the **Template** choice of spec §13.8 New project from a
 * template), rename, move to the trash, preview link (spec §13.1, §13.7 — a preview opens only for its owner, Preview
 * access), and *(spec §13.13)* the published site (`SiteDialog`).
 *
 * New project: **Empty project** (always first, the default) answers 202 and the dialog closes at once — the Projects
 * card follows the operation. A template is a clone in the workspace that takes seconds and can fail for reasons the
 * user should read where they chose it, so the dialog follows that operation itself: a status line with the gateway's
 * progress, **Hide** (or Escape) hands the operation to the Projects card, done closes it with "Created <slug>", and a
 * failure shows the gateway's message and hint with the fields kept, so **Create** tries again.
 *
 * Published site… (`SiteDialog`, spec §13.13 UI: the dashboard): published — the address with **Copy link** and
 * **Open** (a new tab, no opener), the facts, the shadowed paths, **Make this my default site** applied at once,
 * **Republish latest build** (sends `latest`) and **Unpublish…** (confirmed); not published — the address it would
 * have, the switch (sent as `makeDefault`) and **Publish latest build**. A publish is followed in the dialog like a
 * template create (progress, **Hide** hands it to the Projects card, the build it published, or the gateway's message
 * and hint; `outdated` offers **Restart workspace**, `preview-link` the **Preview link…** dialog). With
 * `me.publish.problem` its text replaces the publishing controls (**Unpublish…** stays: it is always allowed).
 */
import { useEffect, useId, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  FormControl,
  FormControlLabel,
  FormHelperText,
  FormLabel,
  LinearProgress,
  Radio,
  RadioGroup,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import type { CloudOperation, CloudProject, CloudProjectCreateRequest, CloudProjectTemplate, CloudPublishInfo, CloudSite } from '../shared/cloudApi';
import { slugProblem } from '../shared/cloudNames';
import { CloudApiError } from './api';
import { ConfirmDialog, DialogError } from './components';
import { useDashEnv } from './env';
import { formatBytes, safeSiteUrl, siteAddressOf, siteFactsText } from './format';
import { DASH_LABELS } from './labels';
import { pollOperation } from './operations';
import { errorText, useToast } from './toast';

/** Why `slug` cannot be a new project name, or null. */
export function newSlugProblem(slug: string, taken: readonly string[]): string | null {
  const p = slugProblem(slug);
  if (p) return slug === '' ? null : p;
  if (taken.includes(slug)) return `you already have a project named ${slug}`;
  return null;
}

const mono = { fontFamily: "'JetBrains Mono', 'Cascadia Code', Menlo, Consolas, monospace" } as const;

/** What **Empty project** says under its title (the built-in choice: `halugraph init`). */
export const EMPTY_PROJECT_TEXT = "A fresh project with halugraph's starter files.";
/** Under the Template choice while a template is chosen (spec §13.8: a clone without a remote). */
export const TEMPLATE_COPY_TEXT = "Your copy keeps the template's history and has no remote: the first Push asks where to send it.";
const DESCRIPTION_HELP = 'What the app should become — the agent reads it.';
/** The description's help while a template is chosen: an empty description keeps the template's. */
export const TEMPLATE_DESCRIPTION_HELP = `${DESCRIPTION_HELP} Leave it empty to keep the template's.`;

/** Empty project + the offered templates as radios: each named by its title and described by its description. */
function TemplateChoice({ templates, value, disabled, onChange }: { templates: readonly CloudProjectTemplate[]; value: string; disabled: boolean; onChange: (id: string) => void }) {
  const id = useId();
  const options = [{ id: '', title: DASH_LABELS.emptyProject, description: EMPTY_PROJECT_TEXT }, ...templates];
  return (
    <FormControl disabled={disabled}>
      <FormLabel id={`${id}-label`} sx={{ fontSize: 12, mb: 0.5 }}>
        {DASH_LABELS.template}
      </FormLabel>
      <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, maxHeight: 272, overflow: 'auto', px: 1.25, py: 0.5, bgcolor: (t) => t.palette.hlg.input }}>
        <RadioGroup aria-labelledby={`${id}-label`} name={`${id}-template`} value={value} onChange={(e) => onChange(e.target.value)}>
          {options.map((t, i) => (
            <FormControlLabel
              key={t.id === '' ? '(empty)' : t.id}
              value={t.id}
              data-testid="template-option"
              control={<Radio size="small" sx={{ mt: '-3px' }} slotProps={{ input: { 'aria-labelledby': `${id}-t${i}`, 'aria-describedby': `${id}-d${i}` } }} />}
              label={
                <Box sx={{ py: 0.75, minWidth: 0 }}>
                  <Typography id={`${id}-t${i}`} sx={{ fontSize: 13, fontWeight: 600, lineHeight: 1.4, overflowWrap: 'anywhere' }}>
                    {t.title}
                  </Typography>
                  <Typography id={`${id}-d${i}`} color="text.secondary" sx={{ fontSize: 12, lineHeight: 1.45, overflowWrap: 'anywhere' }}>
                    {t.description}
                  </Typography>
                </Box>
              }
              sx={{ alignItems: 'flex-start', mx: 0, '&:not(:last-of-type)': { borderBottom: 1, borderColor: 'divider' } }}
            />
          ))}
        </RadioGroup>
      </Box>
      {value !== '' ? <FormHelperText sx={{ mx: 0 }}>{TEMPLATE_COPY_TEXT}</FormHelperText> : null}
    </FormControl>
  );
}

export function NewProjectDialog({
  open,
  taken,
  login,
  templates = [],
  onClose,
  onStarted,
  onCreated,
}: {
  open: boolean;
  taken: string[];
  login: string;
  /** The offered templates (`me.projectTemplates`); none: no Template choice. */
  templates?: readonly CloudProjectTemplate[];
  onClose: () => void;
  /** An operation the page should follow (Empty project at once; a template after Hide). */
  onStarted: (op: CloudOperation, slug: string) => void;
  /** A create from a template ended while the dialog followed it (without: handed to `onStarted` as it ended). */
  onCreated?: (project: CloudProject | undefined, slug: string) => void;
}) {
  const { api, location, pollIntervalMs } = useDashEnv();
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  /** The chosen template's id; '' = Empty project. */
  const [choice, setChoice] = useState('');
  const [busy, setBusy] = useState(false);
  /** A create from a template the dialog follows. */
  const [running, setRunning] = useState<{ slug: string; progress?: string } | null>(null);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const poll = useRef<{ ctl: AbortController; op: CloudOperation; slug: string } | null>(null);
  const slugField = useRef<HTMLInputElement>(null);
  const hideButton = useRef<HTMLButtonElement>(null);
  const progressBox = useRef<HTMLDivElement>(null);
  const errorBox = useRef<HTMLDivElement>(null);
  const progressId = useId();
  // a template that left the list (the page reloaded /me) is no longer chosen: what is checked is what is sent
  const chosen = templates.find((t) => t.id === choice) ?? null;
  const template = chosen?.id ?? '';
  const locked = busy || running !== null;
  const problem = running ? null : newSlugProblem(slug, taken);

  useEffect(() => () => poll.current?.ctl.abort(), []);
  // the keyboard follows the state: Hide once a template is being copied, the name after a refusal or a failure —
  // without scrolling away from what changed (on a phone the progress and the error are below the fields)
  const isRunning = running !== null;
  useEffect(() => {
    if (!isRunning) return;
    hideButton.current?.focus();
    progressBox.current?.scrollIntoView?.({ block: 'nearest' });
  }, [isRunning]);
  useEffect(() => {
    if (!error || locked) return;
    slugField.current?.focus({ preventScroll: true });
    errorBox.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error, locked]);

  const reset = () => {
    setSlug('');
    setName('');
    setDescription('');
    setChoice('');
    setError(null);
    setRunning(null);
  };
  const close = () => {
    reset();
    onClose();
  };
  /** Hide (or Escape) while a template is copied: the Projects card follows the operation from here. */
  const hide = () => {
    const cur = poll.current;
    if (!cur) return;
    poll.current = null;
    cur.ctl.abort();
    close();
    onStarted(cur.op, cur.slug);
  };

  const follow = async (first: CloudOperation, s: string) => {
    const mine = { ctl: new AbortController(), op: first, slug: s };
    poll.current = mine;
    setRunning({ slug: s, progress: first.progress });
    try {
      const end = await pollOperation((id) => api.operation(id), first, {
        intervalMs: pollIntervalMs,
        signal: mine.ctl.signal,
        onUpdate: (o) => {
          mine.op = o;
          setRunning((r) => (r && r.progress !== o.progress ? { ...r, progress: o.progress } : r));
        },
      });
      if (poll.current !== mine) return;
      poll.current = null;
      if (end.state === 'done') {
        close();
        if (onCreated) onCreated(end.project, s);
        else onStarted(end, s);
        return;
      }
      setRunning(null);
      setError(end.error ? { message: end.error.message, hint: end.error.hint } : { message: 'The project could not be created.' });
    } catch (e) {
      if (poll.current !== mine) return; // hidden, or the page went away
      poll.current = null;
      setRunning(null);
      setError(errorText(e));
    }
  };

  const submit = async () => {
    if (problem || slug === '' || locked) return;
    setBusy(true);
    setError(null);
    try {
      const req: CloudProjectCreateRequest = { slug };
      if (name.trim() !== '') req.name = name.trim();
      if (description.trim() !== '') req.description = description.trim();
      if (template !== '') req.template = template;
      const op = await api.createProject(req);
      if (template === '') {
        onStarted(op, slug);
        close();
      } else {
        void follow(op, slug);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={busy ? undefined : running ? hide : close} aria-labelledby="new-project-title" maxWidth="sm" fullWidth>
      <DialogTitle id="new-project-title">{DASH_LABELS.newProject}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <TextField
            label="Project name"
            value={slug}
            autoFocus
            required
            disabled={locked}
            inputRef={slugField}
            onChange={(e) => setSlug(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submit();
            }}
            error={problem !== null}
            helperText={problem ?? `Lower-case letters, digits and hyphens. The project opens at ${location.host}/${login}/${slug || '<name>'}/`}
            slotProps={{ htmlInput: { 'aria-label': 'Project name', spellCheck: false, autoCapitalize: 'none', maxLength: 60, style: mono } }}
          />
          {templates.length > 0 ? <TemplateChoice templates={templates} value={template} disabled={locked} onChange={setChoice} /> : null}
          <TextField label="Title (optional)" value={name} disabled={locked} onChange={(e) => setName(e.target.value)} slotProps={{ htmlInput: { 'aria-label': 'Title (optional)', maxLength: 200 } }} />
          <TextField
            label="Description (optional)"
            value={description}
            multiline
            minRows={2}
            disabled={locked}
            onChange={(e) => setDescription(e.target.value)}
            helperText={chosen ? TEMPLATE_DESCRIPTION_HELP : DESCRIPTION_HELP}
            slotProps={{ htmlInput: { 'aria-label': 'Description (optional)', maxLength: 2000 } }}
          />
        </Stack>
        {running ? (
          <Box ref={progressBox} role="status" data-testid="new-project-progress" sx={{ mt: 2 }}>
            <Typography id={progressId} sx={{ fontSize: 13 }}>
              {running.progress ?? 'Working…'}
            </Typography>
            <LinearProgress aria-label={`Creating ${running.slug}`} sx={{ mt: 0.75 }} />
          </Box>
        ) : null}
        <Box ref={errorBox}>
          <DialogError error={error} />
        </Box>
      </DialogContent>
      <DialogActions>
        {running ? (
          <Button ref={hideButton} onClick={hide} aria-describedby={progressId}>
            {DASH_LABELS.hide}
          </Button>
        ) : (
          <Button onClick={close} disabled={busy}>
            Cancel
          </Button>
        )}
        <Button variant="contained" onClick={submit} disabled={locked || slug === '' || problem !== null}>
          {DASH_LABELS.create}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** *(spec §13.13)* What a rename does to a published site (the new address is the one typed, once it is a valid name). */
export function renameSiteText(newUrl: string): string {
  return `Its published site moves to ${newUrl}; the old address stops working, and links baked into the build keep the old one until you publish again.`;
}

/** *(spec §13.13)* What the trash does to a published site. */
export function trashSiteText(url: string): string {
  return `Its published site ${url} is taken down.`;
}

type RenameProps = { project: CloudProject | null; taken: string[]; publish?: CloudPublishInfo; onClose: () => void; onRenamed: (p: CloudProject | null) => void };

export function RenameDialog({ project, ...rest }: RenameProps) {
  return project ? <RenameDialogOpen key={project.slug} project={project} {...rest} /> : null;
}

function RenameDialogOpen({ project, taken, publish, onClose, onRenamed }: Omit<RenameProps, 'project'> & { project: CloudProject }) {
  const { api } = useDashEnv();
  const [to, setTo] = useState(project.slug);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const problem = to === project.slug ? null : newSlugProblem(to, taken);
  const unchanged = to === project.slug;
  // a published project's site follows its slug (spec §13.13 Paths follow the project)
  const newSiteUrl = publish && project.site ? siteAddressOf(publish, !unchanged && to !== '' && !problem ? to : '<new name>') : null;
  const submit = async () => {
    if (problem || unchanged || to === '' || busy) return;
    setBusy(true);
    setError(null);
    try {
      onRenamed(await api.renameProject(project.slug, to));
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={busy ? undefined : onClose} aria-labelledby="rename-title" maxWidth="sm" fullWidth>
      <DialogTitle id="rename-title">Rename {project.slug}</DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ fontSize: 13, mb: 2 }}>
          The project moves to a new address; open pages of it stop working and links to it change. Its preview link and push target stay.
          {newSiteUrl ? ` ${renameSiteText(newSiteUrl)}` : ''}
        </DialogContentText>
        <TextField
          label="New name"
          value={to}
          autoFocus
          fullWidth
          onChange={(e) => setTo(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submit();
          }}
          error={problem !== null}
          helperText={problem ?? ' '}
          slotProps={{ htmlInput: { 'aria-label': 'New name', spellCheck: false, autoCapitalize: 'none', maxLength: 60, style: mono } }}
        />
        <DialogError error={error} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" onClick={submit} disabled={busy || unchanged || to === '' || problem !== null}>
          Rename
        </Button>
      </DialogActions>
    </Dialog>
  );
}

type TrashProps = { project: CloudProject | null; publish?: CloudPublishInfo; onClose: () => void; onTrashed: (slug: string) => void };

export function TrashDialog({ project, ...rest }: TrashProps) {
  return project ? <TrashDialogOpen key={project.slug} project={project} {...rest} /> : null;
}

function TrashDialogOpen({ project, publish, onClose, onTrashed }: Omit<TrashProps, 'project'> & { project: CloudProject }) {
  const { api } = useDashEnv();
  // the trash unpublishes the project's site (spec §13.13 Access and takedown)
  const siteUrl = publish && project.site ? (safeSiteUrl(project.site.url) ?? siteAddressOf(publish, project.slug)) : null;
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const label = `Type ${project.slug} to confirm`;
  const ok = typed === project.slug;
  const submit = async () => {
    if (!ok || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.trashProject(project.slug, typed);
      onTrashed(project.slug);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={busy ? undefined : onClose} aria-labelledby="trash-title" maxWidth="sm" fullWidth>
      <DialogTitle id="trash-title">Move {project.slug} to the trash</DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ fontSize: 13, mb: 2 }}>
          The project stops and its folder moves to the trash, which is emptied after 7 days (or with Empty trash). Push it first if you want to keep a copy.
          {siteUrl ? ` ${trashSiteText(siteUrl)}` : ''}
        </DialogContentText>
        <TextField
          label={label}
          value={typed}
          autoFocus
          fullWidth
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submit();
          }}
          slotProps={{ htmlInput: { 'aria-label': label, spellCheck: false, autoCapitalize: 'none', autoComplete: 'off', style: mono } }}
        />
        <DialogError error={error} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" color="error" onClick={submit} disabled={!ok || busy}>
          Move to trash
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/**
 * *(spec §13.7 Preview access)* The Preview link dialog's text: a preview opens only in its owner's signed-in browser.
 * While the site has a publish domain (`me.publish`), `PUBLISH_INSTEAD_TEXT` follows it.
 */
export const PREVIEW_LINK_TEXT =
  "Only you can open this link — in a browser where you are signed in to halugraph (on a phone, sign in there first). It shows the project's builds while the project is running.";
/** *(spec §13.7 Dashboard and documentation)* Added to `PREVIEW_LINK_TEXT` only while the site has a publish domain. */
export const PUBLISH_INSTEAD_TEXT = 'To show an app to other people, publish it.';
/** What rotating does (spec §13.7): the old address stops at once, open tabs included; a running project restarts. */
export const ROTATE_PREVIEW_TEXT = 'The current link stops working at once, also in tabs that have it open. If the project is running it restarts, so the Preview panel uses the new link.';

export function PreviewDialog({
  project,
  publishing = false,
  onClose,
  onRotated,
}: {
  project: CloudProject | null;
  /** The site has a publish domain (`me.publish`). */
  publishing?: boolean;
  onClose: () => void;
  onRotated: (p: CloudProject | null) => void;
}) {
  const { api, copy } = useDashEnv();
  const { toast, toastError } = useToast();
  const [confirm, setConfirm] = useState(false);
  if (!project) return null;
  const url = project.previewBaseUrl;
  return (
    <Dialog open onClose={onClose} aria-labelledby="preview-title" maxWidth="sm" fullWidth>
      <DialogTitle id="preview-title">Preview link of {project.slug}</DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ fontSize: 13, mb: 2 }}>{publishing ? `${PREVIEW_LINK_TEXT} ${PUBLISH_INSTEAD_TEXT}` : PREVIEW_LINK_TEXT}</DialogContentText>
        <TextField label="Preview link" value={url} fullWidth slotProps={{ htmlInput: { 'aria-label': 'Preview link', readOnly: true, style: mono, onFocus: (e: React.FocusEvent<HTMLInputElement>) => e.target.select() } }} />
        {!project.running ? (
          <Alert severity="info" sx={{ mt: 1.5 }}>
            The project is not running: the link answers “this preview is asleep” until you open the project.
          </Alert>
        ) : null}
        <Stack direction="row" spacing={1} sx={{ mt: 2 }}>
          <Button
            variant="outlined"
            onClick={async () => {
              toast((await copy(url)) ? 'Preview link copied' : 'Could not copy — select the link and copy it yourself', 'info');
            }}
          >
            {DASH_LABELS.copyLink}
          </Button>
          <Button variant="outlined" href={url} target="_blank" rel="noopener noreferrer">
            Open
          </Button>
          <Box sx={{ flex: 1 }} />
          <Button color="warning" onClick={() => setConfirm(true)}>
            {DASH_LABELS.rotateLink}
          </Button>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
      <ConfirmDialog
        open={confirm}
        title="Rotate the preview link?"
        confirmLabel="Rotate"
        danger
        onClose={() => setConfirm(false)}
        onConfirm={async () => {
          try {
            onRotated(await api.rotatePreview(project.slug));
            toast('New preview link — the old one stopped working', 'success');
          } catch (e) {
            toastError(e, 'Could not rotate the link');
          }
        }}
      >
        <Typography sx={{ fontSize: 13 }}>{ROTATE_PREVIEW_TEXT}</Typography>
      </ConfirmDialog>
    </Dialog>
  );
}

/** *(spec §13.13 UI)* The site dialog's sentences; the project page's Publish dialog says the same (src/ui/cloud). */
export const SITE_TEXT = {
  intro: 'Publishing copies a build of this project to a public address, where anyone can open it. It stays up while your workspace sleeps, until you unpublish it.',
  origin: (origin: string) =>
    `All your published projects share ${origin}: a script in one can read what the others keep in visitors' browsers. They are listed at that address unless you choose a default. Published sites keep no cookies.`,
  latest: 'This publishes the newest successful build of the project; your workspace starts if it is stopped.',
  limits: (size: string, files: number) => `Up to ${size} and ${files} files. Files and folders whose names start with “.” are left out. Use relative paths in the build, as the preview does.`,
  defaultAlso: (host: string) => `Also at ${host}`,
  defaultReplaces: (other: string, host: string) => `Replaces ${other} at ${host}`,
  shadowing: (slug: string, host: string, def: string) => `Publishing ${slug} hides /${slug}/ of your default site at ${host} (it stays at /${def}/${slug}/).`,
  shadowed: (host: string, names: readonly string[], slug: string) =>
    `On ${host} these paths of this site are hidden by your other published projects: ${names.map((n) => `/${n}/`).join(', ')}. They still work under /${slug}/.`,
  tooMany: (n: number, max: number) => `You have published ${n} projects (the most is ${max}) — unpublish one first.`,
  offline: 'This site is not served right now.',
  running: 'A publish of this project is running — the Projects card shows its progress.',
  restarted: 'halugraph restarted during the publish — publish again.',
  published: (compile: string, url: string) => (compile ? `Published build ${compile} at ${url}.` : `Published at ${url}.`),
  unpublish: (url: string) => `${url} stops working at once. Your project and its builds are not changed.`,
  unpublishOffline: 'Its published copy is deleted. Your project and its builds are not changed.',
} as const;

/** The origin of a user's sites ("https://alice.halugraph.cc") from their host URL ("https://alice.halugraph.cc/"). */
const originOf = (host: string) => host.replace(/\/+$/, '');

type SiteError = { message: string; hint?: string; code?: string };

function siteErrorOf(e: unknown): SiteError | null {
  const t = errorText(e);
  return t ? { ...t, ...(e instanceof CloudApiError && e.code ? { code: e.code } : {}) } : null;
}

export interface SiteDialogProps {
  project: CloudProject | null;
  publish: CloudPublishInfo;
  /** A publish of this project the Projects card follows (after **Hide**). */
  running?: boolean;
  onClose(): void;
  /** The user's publishing info changed (`info`, when the gateway sent it) or a publish ended: the page reloads `/me`. */
  onChanged(info?: CloudPublishInfo): void;
  /** Unpublished: the page updates, says so and closes the dialog. */
  onUnpublished(info: CloudPublishInfo, slug: string): void;
  /** **Hide** (or Escape) while a publish runs: the page follows the operation from here. */
  onHide(op: CloudOperation, slug: string): void;
  /** `outdated`: the workspace's restart (the page's own flow). */
  onRestart?(): void;
  /** `preview-link`: the project's Preview link dialog (to rotate it). */
  onPreview?(p: CloudProject): void;
}

/** *(spec §13.13)* Published site… of a project: see the module header. */
export function SiteDialog({ project, ...rest }: SiteDialogProps) {
  return project ? <SiteDialogOpen key={project.id} project={project} {...rest} /> : null;
}

function SiteDialogOpen({ project, publish, running = false, onClose, onChanged, onUnpublished, onHide, onRestart, onPreview }: Omit<SiteDialogProps, 'project'> & { project: CloudProject }) {
  const { api, copy, now, pollIntervalMs } = useDashEnv();
  const { toast } = useToast();
  const site: CloudSite | undefined = project.site;
  const host = safeSiteUrl(publish.siteUrl);
  const url = site ? safeSiteUrl(site.url) : null;
  const address = url ?? siteAddressOf(publish, project.slug);
  const problem = publish.problem ?? null;
  const defaultSite = publish.defaultProjectId ? publish.sites.find((x) => x.projectId === publish.defaultProjectId) : undefined;
  const otherDefault = defaultSite && defaultSite.projectId !== project.id ? defaultSite : undefined;
  const full = !site && publish.sites.length >= publish.maxSites;

  const [makeDefault, setMakeDefault] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ text?: string } | null>(null);
  const [done, setDone] = useState<{ compile: string; url: string } | null>(null);
  const [error, setError] = useState<SiteError | null>(null);
  const [defaultBusy, setDefaultBusy] = useState(false);
  const [defaultError, setDefaultError] = useState<SiteError | null>(null);
  const [confirm, setConfirm] = useState(false);
  const poll = useRef<{ ctl: AbortController; op: CloudOperation } | null>(null);
  const hideButton = useRef<HTMLButtonElement>(null);
  const progressId = useId();
  const following = progress !== null;
  const locked = busy || following || running;

  useEffect(() => () => poll.current?.ctl.abort(), []);
  useEffect(() => {
    if (following) hideButton.current?.focus();
  }, [following]);

  const follow = async (first: CloudOperation) => {
    const mine = { ctl: new AbortController(), op: first };
    poll.current = mine;
    setProgress({ text: first.progress });
    try {
      const end = await pollOperation((id) => api.operation(id), first, {
        intervalMs: pollIntervalMs,
        signal: mine.ctl.signal,
        onUpdate: (o) => {
          mine.op = o;
          setProgress((p) => (p && p.text !== o.progress ? { text: o.progress } : p));
        },
      });
      if (poll.current !== mine) return;
      poll.current = null;
      setProgress(null);
      if (end.state === 'done') {
        setDone({ compile: end.site?.compile ?? '', url: safeSiteUrl(end.site?.url) ?? address ?? '' });
        onChanged();
        return;
      }
      const err = end.error;
      if (!err) setError({ message: 'The publish failed.' });
      else if (err.code === 'gone') setError({ message: SITE_TEXT.restarted });
      else setError({ message: err.message, hint: err.hint, code: err.code });
    } catch (e) {
      if (poll.current !== mine) return; // hidden, or the page went away
      poll.current = null;
      setProgress(null);
      setError(siteErrorOf(e));
    }
  };

  const publishLatest = async () => {
    if (locked || problem) return;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const op = await api.publishSite(project.slug, !site && makeDefault ? { compile: 'latest', makeDefault: true } : { compile: 'latest' });
      void follow(op);
    } catch (e) {
      setError(siteErrorOf(e));
    } finally {
      setBusy(false);
    }
  };

  /** **Hide** (or Escape) while a publish runs: the Projects card follows the operation from here. */
  const hide = () => {
    const cur = poll.current;
    if (!cur) return;
    poll.current = null;
    cur.ctl.abort();
    onClose();
    onHide(cur.op, project.slug);
  };

  const changeDefault = async (on: boolean) => {
    if (!site) return;
    setDefaultBusy(true);
    setDefaultError(null);
    try {
      onChanged(await api.setDefaultSite(on ? site.projectId : null));
    } catch (e) {
      setDefaultError(siteErrorOf(e));
    } finally {
      setDefaultBusy(false);
    }
  };

  const defaultOn = site ? site.isDefault : makeDefault;
  const defaultHelp = host ? (!defaultOn && otherDefault ? SITE_TEXT.defaultReplaces(otherDefault.slug, host) : SITE_TEXT.defaultAlso(host)) : '';
  const shadowing = !site && !makeDefault && otherDefault && host && publish.defaultTopNames?.includes(project.slug) ? SITE_TEXT.shadowing(project.slug, host, otherDefault.slug) : null;
  const title = site ? `Published site of ${project.slug}` : `Publish ${project.slug}`;
  const titleId = `${progressId}-title`;

  return (
    <Dialog
      open
      onClose={busy ? undefined : following ? hide : onClose}
      aria-labelledby={titleId}
      maxWidth="sm"
      fullWidth
      slotProps={{ paper: { 'data-testid': 'site-dialog' } as React.HTMLAttributes<HTMLDivElement> }}
    >
      <DialogTitle id={titleId}>{title}</DialogTitle>
      <DialogContent>
        <Stack spacing={1.5} sx={{ pt: 1 }}>
          {!site ? (
            <DialogContentText sx={{ fontSize: 13 }}>
              {SITE_TEXT.intro}
              {host ? ` ${SITE_TEXT.origin(originOf(host))}` : ''}
            </DialogContentText>
          ) : null}
          {problem ? (
            <Alert severity="warning" data-testid="site-problem">
              {problem.text}
            </Alert>
          ) : site && !url ? (
            <Alert severity="info">{SITE_TEXT.offline}</Alert>
          ) : null}
          {address && (!site || url) && !problem ? (
            <Box>
              <TextField
                label="Address"
                value={address}
                fullWidth
                size="small"
                slotProps={{ htmlInput: { 'aria-label': 'Address', readOnly: true, style: mono, onFocus: (e: React.FocusEvent<HTMLInputElement>) => e.target.select() } }}
              />
              {url ? (
                <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
                  <Button
                    variant="outlined"
                    size="small"
                    onClick={async () => {
                      toast((await copy(url)) ? 'Link copied' : 'Could not copy — select the address and copy it yourself', 'info');
                    }}
                  >
                    {DASH_LABELS.copyLink}
                  </Button>
                  <Button variant="outlined" size="small" href={url} target="_blank" rel="noopener noreferrer">
                    {DASH_LABELS.open}
                  </Button>
                </Stack>
              ) : null}
            </Box>
          ) : null}
          {site ? (
            <Typography color="text.secondary" sx={{ fontSize: 12.5 }} data-testid="site-facts">
              {siteFactsText(site, now())}
            </Typography>
          ) : null}
          {site?.shadowed?.length && host ? <Alert severity="warning">{SITE_TEXT.shadowed(host, site.shadowed, project.slug)}</Alert> : null}
          {!problem && (!site || url) ? (
            <Box data-testid="site-default">
              <FormControlLabel
                control={
                  <Switch
                    checked={defaultOn}
                    disabled={site ? defaultBusy || locked : locked}
                    onChange={(e) => (site ? void changeDefault(e.target.checked) : setMakeDefault(e.target.checked))}
                    slotProps={{ input: { role: 'switch', 'aria-describedby': `${progressId}-default-help` } }}
                  />
                }
                label={DASH_LABELS.makeDefault}
                sx={{ mr: 0 }}
              />
              {defaultHelp ? (
                <FormHelperText id={`${progressId}-default-help`} sx={{ mx: 0, mt: 0 }}>
                  {defaultHelp}
                </FormHelperText>
              ) : null}
              <DialogError error={defaultError} />
            </Box>
          ) : null}
          {shadowing && !problem ? <Alert severity="warning">{shadowing}</Alert> : null}
          {!problem ? (
            <Typography color="text.secondary" sx={{ fontSize: 12 }}>
              {SITE_TEXT.latest} {SITE_TEXT.limits(formatBytes(publish.maxSiteBytes), publish.maxSiteFiles)}
            </Typography>
          ) : null}
          {full && !problem ? <Alert severity="info">{SITE_TEXT.tooMany(publish.sites.length, publish.maxSites)}</Alert> : null}
          {running && !following ? <Alert severity="info">{SITE_TEXT.running}</Alert> : null}
        </Stack>
        {progress ? (
          <Box role="status" data-testid="site-progress" sx={{ mt: 2 }}>
            <Typography id={progressId} sx={{ fontSize: 13 }}>
              {progress.text ?? 'Working…'}
            </Typography>
            <LinearProgress aria-label={`Publishing ${project.slug}`} sx={{ mt: 0.75 }} />
          </Box>
        ) : null}
        {done ? (
          <Alert severity="success" role="status" data-testid="site-published" sx={{ mt: 2 }}>
            {SITE_TEXT.published(done.compile, done.url)}
          </Alert>
        ) : null}
        {error ? (
          <Alert
            severity="error"
            sx={{ mt: 1.5 }}
            action={
              error.code === 'outdated' && onRestart ? (
                <Button
                  color="inherit"
                  size="small"
                  onClick={() => {
                    onClose();
                    onRestart();
                  }}
                >
                  {DASH_LABELS.restartWorkspace}
                </Button>
              ) : error.code === 'preview-link' && onPreview ? (
                <Button color="inherit" size="small" onClick={() => onPreview(project)}>
                  {DASH_LABELS.previewLink}
                </Button>
              ) : undefined
            }
          >
            {error.message}
            {error.hint ? <Box sx={{ mt: 0.5, opacity: 0.9 }}>{error.hint}</Box> : null}
          </Alert>
        ) : null}
      </DialogContent>
      <DialogActions>
        {site ? (
          <Button color="error" data-testid="site-unpublish" disabled={locked} onClick={() => setConfirm(true)}>
            {DASH_LABELS.unpublish}
          </Button>
        ) : null}
        <Box sx={{ flex: 1 }} />
        {following ? (
          <Button ref={hideButton} onClick={hide} aria-describedby={progressId}>
            {DASH_LABELS.hide}
          </Button>
        ) : (
          <Button onClick={onClose} disabled={busy}>
            Close
          </Button>
        )}
        {!problem ? (
          <Button variant="contained" data-testid="site-publish" onClick={() => void publishLatest()} disabled={locked || full}>
            {site ? DASH_LABELS.republishLatest : DASH_LABELS.publishLatest}
          </Button>
        ) : null}
      </DialogActions>
      <ConfirmDialog
        open={confirm}
        title={`Unpublish ${project.slug}?`}
        confirmLabel="Unpublish"
        danger
        onClose={() => setConfirm(false)}
        onConfirm={async () => {
          if (!site) return;
          try {
            onUnpublished(await api.unpublishSite(site.projectId), project.slug);
          } catch (e) {
            setError(siteErrorOf(e));
          }
        }}
      >
        <Typography sx={{ fontSize: 13 }}>{url ? SITE_TEXT.unpublish(url) : SITE_TEXT.unpublishOffline}</Typography>
      </ConfirmDialog>
    </Dialog>
  );
}
