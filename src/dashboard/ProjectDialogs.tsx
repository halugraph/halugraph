/**
 * Project dialogs of the dashboard: new project (with the **Start from** choice of spec §13.8 New project from a
 * template and *(M7, zip)* spec §13.15 New project from a .zip), rename, move to the trash, preview link (spec §13.1, §13.7 — a preview opens only for its owner, Preview
 * access), and *(spec §13.13)* the published site (`SiteDialog`).
 *
 * New project: **Empty project** (always first, the default) answers 202 and the dialog closes at once — the Projects
 * card follows the operation. A template is a clone in the workspace that takes seconds and can fail for reasons the
 * user should read where they chose it, so the dialog follows that operation itself: a status line with the gateway's
 * progress, **Hide** (or Escape) hands the operation to the Projects card, done closes it with "Created <slug>", and a
 * failure shows the gateway's message and hint with the fields kept, so **Create** tries again.
 *
 * *(M7, zip; spec §13.15)* **Start from** is always shown: Empty project, the templates, **Upload a .zip** (its trust
 * sentence as description, and under the list while it is chosen: the list scrolls). The gateway's sentences (the
 * warnings, a failure's message and hint) set each path as one monospace span (`SpanText`). **Choose .zip…** takes the file (a name not ending in `.zip`, an empty file or one over
 * `maxZipUploadBytes` is refused at once, in MiB rounded up); an empty Project name is filled from the file name
 * (`slugFromZipName`). Create follows the operation: "Starting your workspace…" → "Uploading <file>… 42 %" (a
 * determinate bar; the `PUT` goes through XHR, `uploadZip.ts`) → "Unpacking and checking <file>…". **Hide** waits until
 * the bytes are sent ("Hide when the upload is done"; leaving the page asks first). Done with warnings keeps the dialog
 * ("Created <slug>", the gateway's sentences, **Open** · **Close**); without warnings it closes as for a template.
 *
 * Published site… (`SiteDialog`, spec §13.13 UI: the dashboard): published — the address with **Copy link** and
 * **Open** (a new tab, no opener), the facts, the shadowed paths, **Make this my default site** applied at once,
 * **Republish latest build** (sends `latest`) and **Unpublish…** (confirmed); not published — the address it would
 * have, the switch (sent as `makeDefault`) and **Publish latest build**. A publish is followed in the dialog like a
 * template create (progress, **Hide** hands it to the Projects card, the build it published, or the gateway's message
 * and hint; `outdated` offers **Restart workspace**, `preview-link` the **Preview link…** dialog). With
 * `me.publish.problem` its text replaces the publishing controls (**Unpublish…** stays: it is always allowed).
 *
 * *(featured, spec §13.16 UI: the dashboard)* A featured work's site dialog adds its facts (`site-featured`, from
 * `FEATURED_TEXT`): shown — "Featured at <d>: …", "It is first on the page." on the hero, the text-card reason, what
 * republishing and unpublishing do; waiting — "Your new build waits for an administrator …". Its unpublish confirmation
 * and the trash dialog add "It is also taken off <d>, …". `SITE_TEXT` stays the project page's `PUBLISH_TEXT`.
 */
import { useEffect, useId, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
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
import { escapeSitePath } from '../shared/sitePaths';
import { FEATURED_TEXT } from '../shared/featured';
import { MAX_ZIP_UPLOAD_MB, slugFromZipName, zipMiB } from '../shared/zipRules';
import UploadFile from '@mui/icons-material/UploadFileOutlined';
import { CloudApiError } from './api';
import { ConfirmDialog, DialogError, SpanText } from './components';
import { useDashEnv } from './env';
import { formatBytes, safeSiteUrl, siteAddressOf, siteFactsText } from './format';
import { DASH_LABELS } from './labels';
import { operationWarnings, pollOperation } from './operations';
import { errorText, useToast } from './toast';
import { followZipUpload, type ZipUploadPhase } from './uploadZip';
import { usePhone } from './phone/context';
import { Dialog } from './phone/Dialog';
import { say } from '../ui/brand';

/** Why `slug` cannot be a new project name, or null. */
export function newSlugProblem(slug: string, taken: readonly string[]): string | null {
  const p = slugProblem(slug);
  if (p) return slug === '' ? null : p;
  if (taken.includes(slug)) return `you already have a project named ${slug}`;
  return null;
}

const mono = { fontFamily: "'JetBrains Mono', 'Cascadia Code', Menlo, Consolas, monospace" } as const;

/** What **Empty project** says under its title (the built-in choice: `halugraph init`). */
export const EMPTY_PROJECT_TEXT = say("A fresh project with halugraph's starter files.");
/** Under the Template choice while a template is chosen (spec §13.8: a clone without a remote). */
export const TEMPLATE_COPY_TEXT = "Your copy keeps the template's history and has no remote: the first Push asks where to send it.";
const DESCRIPTION_HELP = 'What the app should become — the agent reads it.';
/** The description's help while a template is chosen: an empty description keeps the template's. */
export const TEMPLATE_DESCRIPTION_HELP = `${DESCRIPTION_HELP} Leave it empty to keep the template's.`;
/** *(M7, zip; spec §13.15)* The value of **Upload a .zip** among the choices (template ids are slugs: never this). */
export const UPLOAD_CHOICE = ':upload';
/** *(M7, zip)* The trust sentence: the last of Upload a .zip's description, and shown under the list while it is chosen. */
export const UPLOAD_TRUST_TEXT = 'Its scripts and agent settings run when you or your agent use it: upload only a .zip you trust.';
/** *(M7, zip)* What **Upload a .zip** says under its title. */
export const UPLOAD_ZIP_TEXT = say`A halugraph project as a .zip — one you saved with Download .zip, or any .zip with a .hlg file at its top. Its history comes along when the .zip holds the .git folder. ${UPLOAD_TRUST_TEXT}`;
/** *(M7, zip)* The Title's and the Description's help while Upload a .zip is chosen. */
export const ZIP_KEEP_HELP = "Leave it empty to keep the .zip's.";
/** *(M7, zip)* Under the progress while the bytes are not sent yet: Hide waits (leaving the page fails the upload). */
export const HIDE_AFTER_UPLOAD_TEXT = 'Hide when the upload is done';
const MiB = 2 ** 20;

/**
 * *(M7, zip; spec §13.15)* Why `file` cannot be uploaded, or null: not a `.zip` name ("Choose a .zip file."), empty, or
 * over `max` bytes — both numbers in MiB written "MB", the file's rounded up (`zipMiB`), so a file over the limit never
 * reads as within it.
 */
export function zipFileProblem(file: { name: string; size: number }, max: number): string | null {
  if (!/\.zip$/i.test(file.name)) return 'Choose a .zip file.';
  if (file.size <= 0) return 'This file is empty.';
  if (file.size > max) return `This file is ${zipMiB(file.size)} MB; an upload can be at most ${zipMiB(max)} MB.`;
  return null;
}

/** Empty project, the offered templates and *(M7, zip)* Upload a .zip as radios: each named by its title and described by its description. */
function StartFromChoice({ templates, value, disabled, onChange }: { templates: readonly CloudProjectTemplate[]; value: string; disabled: boolean; onChange: (id: string) => void }) {
  const { phone } = usePhone();
  const id = useId();
  const options = [{ id: '', title: DASH_LABELS.emptyProject, description: EMPTY_PROJECT_TEXT }, ...templates, { id: UPLOAD_CHOICE, title: DASH_LABELS.uploadZip, description: UPLOAD_ZIP_TEXT }];
  return (
    <FormControl disabled={disabled}>
      <FormLabel id={`${id}-label`} sx={{ fontSize: 12, mb: 0.5 }}>
        {DASH_LABELS.startFrom}
      </FormLabel>
      <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, maxHeight: phone ? 'none' : 272, overflow: 'auto', px: 1.25, py: 0.5, bgcolor: (t) => t.palette.hlg.input }}>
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
      {value !== '' && value !== UPLOAD_CHOICE ? <FormHelperText sx={{ mx: 0 }}>{TEMPLATE_COPY_TEXT}</FormHelperText> : null}
      {/* the list scrolls (and is narrow on a phone): the trust sentence is never only at its cut-off end */}
      {value === UPLOAD_CHOICE ? (
        <FormHelperText data-testid="upload-trust" sx={{ mx: 0 }}>
          {UPLOAD_TRUST_TEXT}
        </FormHelperText>
      ) : null}
    </FormControl>
  );
}

/** *(M7, zip)* **Choose .zip…**, then the file's name and size, or why it cannot be uploaded. */
function ZipPicker({ file, problem, disabled, onPick }: { file: File | null; problem: string | null; disabled: boolean; onPick: (f: File) => void }) {
  return (
    <Box>
      <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center', minWidth: 0 }}>
        <Button component="label" variant="outlined" size="small" disabled={disabled} startIcon={<UploadFile fontSize="small" />} sx={{ flexShrink: 0 }}>
          {DASH_LABELS.chooseZip}
          <input
            hidden
            type="file"
            accept=".zip,application/zip"
            data-testid="zip-file"
            disabled={disabled}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onPick(f);
              e.target.value = '';
            }}
          />
        </Button>
        {file ? (
          <Typography data-testid="zip-file-name" sx={{ fontSize: 13, minWidth: 0, overflowWrap: 'anywhere' }}>
            <Box component="span" sx={mono}>
              {escapeSitePath(file.name)}
            </Box>
            {` · ${zipMiB(file.size)} MB`}
          </Typography>
        ) : (
          <Typography color="text.secondary" sx={{ fontSize: 13 }}>
            No file chosen
          </Typography>
        )}
      </Stack>
      {problem ? (
        <FormHelperText error data-testid="zip-file-problem" sx={{ mx: 0 }}>
          {problem}
        </FormHelperText>
      ) : null}
    </Box>
  );
}

/** What runs in the dialog: a template's clone, or *(M7, zip)* an upload in one of its phases. */
type Running = { slug: string; kind: 'template'; progress?: string } | { slug: string; kind: 'upload'; file: string; phase: ZipUploadPhase['phase']; progress?: string; percent: number };

/** *(M7, zip)* The project's address for **Open**: an http(s) URL or a path on this site (never `//host` or a script). */
function projectHref(url: string | undefined): string | null {
  if (typeof url === 'string' && /^\/(?!\/)/.test(url)) return url;
  return safeSiteUrl(url);
}

/** *(M7, zip)* The upload's progress line (the gateway's words while it starts and unpacks; the percentage while sending). */
function uploadLine(r: Extract<Running, { kind: 'upload' }>): string {
  if (r.phase === 'uploading') return `Uploading ${r.file}… ${r.percent} %`;
  if (r.phase === 'unpacking') return r.progress ?? `Unpacking and checking ${r.file}…`;
  return r.progress ?? 'Starting your workspace…';
}

export function NewProjectDialog({
  open,
  taken,
  login,
  templates = [],
  maxZipUploadBytes = MAX_ZIP_UPLOAD_MB * MiB,
  onClose,
  onStarted,
  onCreated,
}: {
  open: boolean;
  taken: string[];
  login: string;
  /** The offered templates (`me.projectTemplates`). */
  templates?: readonly CloudProjectTemplate[];
  /** *(M7, zip)* `me.user.limits.maxZipUploadBytes`: the largest `.zip` Upload a .zip takes. */
  maxZipUploadBytes?: number;
  onClose: () => void;
  /** An operation the page should follow (Empty project at once; a template or an upload after Hide). */
  onStarted: (op: CloudOperation, slug: string) => void;
  /** A create from a template or a `.zip` ended while the dialog followed it (without: handed to `onStarted` as it ended). */
  onCreated?: (project: CloudProject | undefined, slug: string) => void;
}) {
  const { api, location, pollIntervalMs } = useDashEnv();
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  /** The chosen template's id; '' = Empty project; `UPLOAD_CHOICE` = Upload a .zip. */
  const [choice, setChoice] = useState('');
  /** *(M7, zip)* The chosen `.zip` and the slug filled from its name (replaced while the field still shows it). */
  const [zip, setZip] = useState<File | null>(null);
  const autoSlug = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** A create from a template or a `.zip` the dialog follows. */
  const [running, setRunning] = useState<Running | null>(null);
  /** *(M7, zip)* An upload that ended with warnings: the dialog stays to show them. */
  const [done, setDone] = useState<{ slug: string; project?: CloudProject; warnings: string[] } | null>(null);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const poll = useRef<{ ctl: AbortController; op: CloudOperation; slug: string } | null>(null);
  const slugField = useRef<HTMLInputElement>(null);
  const hideButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const progressBox = useRef<HTMLDivElement>(null);
  const errorBox = useRef<HTMLDivElement>(null);
  const progressId = useId();
  const hideHelpId = useId();
  // a template that left the list (the page reloaded /me) is no longer chosen: what is checked is what is sent
  const upload = choice === UPLOAD_CHOICE;
  const chosen = templates.find((t) => t.id === choice) ?? null;
  const template = chosen?.id ?? '';
  const shownChoice = upload ? UPLOAD_CHOICE : template;
  const locked = busy || running !== null || done !== null;
  const problem = running || done ? null : newSlugProblem(slug, taken);
  const zipProblem = upload && zip ? zipFileProblem(zip, maxZipUploadBytes) : null;
  const zipReady = !upload || (zip !== null && zipProblem === null);
  /** While the bytes are not sent yet, Hide (and Escape) would lose the upload: nobody else can send the file. */
  const sending = running?.kind === 'upload' && (running.phase === 'starting' || running.phase === 'uploading');

  useEffect(() => () => poll.current?.ctl.abort(), []);
  // the keyboard follows the state: Hide once a template is being copied, the name after a refusal or a failure —
  // without scrolling away from what changed (on a phone the progress and the error are below the fields)
  const isRunning = running !== null;
  useEffect(() => {
    if (!isRunning) return;
    hideButton.current?.focus();
    progressBox.current?.scrollIntoView?.({ block: 'nearest' });
  }, [isRunning]);
  // *(M7, zip)* each phase of an upload stays in view (its line and "Hide when the upload is done" grow below the fields)
  const uploadPhase = running?.kind === 'upload' ? running.phase : null;
  useEffect(() => {
    if (!uploadPhase) return;
    progressBox.current?.scrollIntoView?.({ block: 'nearest' });
    // Hide waited for the bytes: now it can act, so the keyboard goes there
    if (uploadPhase === 'unpacking') hideButton.current?.focus();
  }, [uploadPhase]);
  useEffect(() => {
    if (!error || locked) return;
    slugField.current?.focus({ preventScroll: true });
    errorBox.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error, locked]);
  const isDone = done !== null;
  useEffect(() => {
    if (isDone) closeButton.current?.focus();
  }, [isDone]);
  // *(M7, zip)* leaving the page before the bytes are sent fails the upload: the browser asks first
  useEffect(() => {
    if (!sending) return;
    const ask = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [sending]);

  const reset = () => {
    setSlug('');
    setName('');
    setDescription('');
    setChoice('');
    setZip(null);
    autoSlug.current = null;
    setError(null);
    setRunning(null);
    setDone(null);
  };
  const close = () => {
    reset();
    onClose();
  };
  /** Hide (or Escape) while a template is copied or a `.zip` unpacked: the Projects card follows the operation from here. */
  const hide = () => {
    const cur = poll.current;
    if (!cur || sending) return;
    poll.current = null;
    cur.ctl.abort();
    close();
    onStarted(cur.op, cur.slug);
  };
  /** Close after an upload that ended with warnings: the page reloads its list. */
  const closeDone = () => {
    const d = done;
    close();
    if (d && onCreated) onCreated(d.project, d.slug);
  };

  /** *(M7, zip)* A chosen file: kept (even when it cannot be uploaded: the line says why); an empty name is filled from it. */
  const pick = (f: File) => {
    setZip(f);
    setError(null);
    if (slug === '' || slug === autoSlug.current) {
      const s = slugFromZipName(f.name, (x) => taken.includes(x));
      autoSlug.current = s;
      setSlug(s);
    }
  };

  const ended = (end: CloudOperation, s: string) => {
    if (end.state === 'done') {
      const warnings = operationWarnings(end);
      if (warnings.length > 0) {
        setRunning(null);
        setDone({ slug: s, project: end.project, warnings });
        return;
      }
      close();
      if (onCreated) onCreated(end.project, s);
      else onStarted(end, s);
      return;
    }
    setRunning(null);
    setError(end.error ? { message: end.error.message, hint: end.error.hint } : { message: 'The project could not be created.' });
  };

  const follow = async (first: CloudOperation, s: string) => {
    const mine = { ctl: new AbortController(), op: first, slug: s };
    poll.current = mine;
    setRunning({ slug: s, kind: 'template', progress: first.progress });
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
      ended(end, s);
    } catch (e) {
      if (poll.current !== mine) return; // hidden, or the page went away
      poll.current = null;
      setRunning(null);
      setError(errorText(e));
    }
  };

  /** *(M7, zip; spec §13.15 API steps 2–4)* wait for `uploadUrl`, send the file (Hide waits), then the unpacking. */
  const followUpload = async (first: CloudOperation, s: string, file: File) => {
    const mine = { ctl: new AbortController(), op: first, slug: s };
    poll.current = mine;
    const shownFile = escapeSitePath(file.name);
    setRunning({ slug: s, kind: 'upload', file: shownFile, phase: 'starting', progress: first.progress, percent: 0 });
    try {
      const end = await followZipUpload(api, first, file, {
        intervalMs: pollIntervalMs,
        signal: mine.ctl.signal,
        onOperation: (o) => {
          mine.op = o;
        },
        onPhase: (p) => {
          if (poll.current !== mine) return;
          setRunning({ slug: s, kind: 'upload', file: shownFile, phase: p.phase, progress: 'progress' in p ? p.progress : undefined, percent: p.phase === 'uploading' ? p.percent : 100 });
        },
      });
      if (poll.current !== mine) return;
      poll.current = null;
      ended(end, s);
    } catch (e) {
      if (poll.current !== mine) return;
      poll.current = null;
      setRunning(null);
      setError(errorText(e));
    }
  };

  const submit = async () => {
    if (problem || slug === '' || locked || !zipReady) return;
    setBusy(true);
    setError(null);
    try {
      const req: CloudProjectCreateRequest = { slug };
      if (name.trim() !== '') req.name = name.trim();
      if (description.trim() !== '') req.description = description.trim();
      if (upload && zip) req.upload = { file: zip.name, bytes: zip.size };
      else if (template !== '') req.template = template;
      const op = await api.createProject(req);
      if (upload && zip) void followUpload(op, slug, zip);
      else if (template === '') {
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
  const onDialogClose = busy ? undefined : done ? closeDone : running ? (sending ? undefined : hide) : close;
  return (
    <Dialog open={open} onClose={onDialogClose} aria-labelledby="new-project-title" maxWidth="sm" fullWidth>
      <DialogTitle id="new-project-title">{DASH_LABELS.newProject}</DialogTitle>
      <DialogContent>
        {done ? (
          <Box data-testid="new-project-done" role="status" sx={{ pt: 1 }}>
            <Typography sx={{ fontSize: 14, fontWeight: 600 }}>Created {done.slug}</Typography>
            <Alert severity="warning" sx={{ mt: 1.5, '& .MuiAlert-message': { minWidth: 0 } }}>
              <Box component="ul" sx={{ m: 0, pl: 2, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
                {done.warnings.map((w, i) => (
                  <Box component="li" key={i} sx={{ fontSize: 13, overflowWrap: 'anywhere' }}>
                    <SpanText text={w} />
                  </Box>
                ))}
              </Box>
            </Alert>
          </Box>
        ) : (
          <>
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
              <StartFromChoice templates={templates} value={shownChoice} disabled={locked} onChange={setChoice} />
              {upload ? <ZipPicker file={zip} problem={zipProblem} disabled={locked} onPick={pick} /> : null}
              <TextField
                label="Title (optional)"
                value={name}
                disabled={locked}
                onChange={(e) => setName(e.target.value)}
                helperText={upload ? ZIP_KEEP_HELP : undefined}
                slotProps={{ htmlInput: { 'aria-label': 'Title (optional)', maxLength: 200 } }}
              />
              <TextField
                label="Description (optional)"
                value={description}
                multiline
                minRows={2}
                disabled={locked}
                onChange={(e) => setDescription(e.target.value)}
                helperText={upload ? `${DESCRIPTION_HELP} ${ZIP_KEEP_HELP}` : chosen ? TEMPLATE_DESCRIPTION_HELP : DESCRIPTION_HELP}
                slotProps={{ htmlInput: { 'aria-label': 'Description (optional)', maxLength: 2000 } }}
              />
            </Stack>
            {running ? (
              <Box ref={progressBox} role="status" data-testid="new-project-progress" data-phase={running.kind === 'upload' ? running.phase : undefined} sx={{ mt: 2 }}>
                <Typography id={progressId} sx={{ fontSize: 13, overflowWrap: 'anywhere' }}>
                  {running.kind === 'upload' ? uploadLine(running) : (running.progress ?? 'Working…')}
                </Typography>
                {running.kind === 'upload' && running.phase === 'uploading' ? (
                  <LinearProgress variant="determinate" value={running.percent} aria-label={`Uploading ${running.file}`} sx={{ mt: 0.75 }} />
                ) : (
                  <LinearProgress aria-label={`Creating ${running.slug}`} sx={{ mt: 0.75 }} />
                )}
                {sending ? (
                  <Typography id={hideHelpId} color="text.secondary" sx={{ fontSize: 12, mt: 0.75 }}>
                    {HIDE_AFTER_UPLOAD_TEXT}
                  </Typography>
                ) : null}
              </Box>
            ) : null}
            <Box ref={errorBox}>
              <DialogError error={error} />
            </Box>
          </>
        )}
      </DialogContent>
      <DialogActions>
        {done ? (
          <>
            <Button ref={closeButton} onClick={closeDone}>
              Close
            </Button>
            {done.project && projectHref(done.project.url) ? (
              <Button variant="contained" href={projectHref(done.project.url)!}>
                {DASH_LABELS.open}
              </Button>
            ) : null}
          </>
        ) : (
          <>
            {running ? (
              <Button ref={hideButton} onClick={hide} disabled={sending} aria-describedby={sending ? `${progressId} ${hideHelpId}` : progressId}>
                {DASH_LABELS.hide}
              </Button>
            ) : (
              <Button onClick={close} disabled={busy}>
                Cancel
              </Button>
            )}
            <Button variant="contained" onClick={submit} disabled={locked || slug === '' || problem !== null || !zipReady}>
              {DASH_LABELS.create}
            </Button>
          </>
        )}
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
  // (featured, spec §13.16) the trash unpins it for good
  const featured = publish && project.site?.featured ? ` ${FEATURED_TEXT.unpublish(publish.domain)}` : '';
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
          {siteUrl ? ` ${trashSiteText(siteUrl)}${featured}` : ''}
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
  say("Only you can open this link — in a browser where you are signed in to halugraph (on a phone, sign in there first). It shows the project's builds while the project is running.");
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
  restarted: say('halugraph restarted during the publish — publish again.'),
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
  /** *(featured, spec §13.16)* Shown on the Featured page, or pinned and waiting for approval. */
  const featured = site?.featured ?? null;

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
          {featured ? (
            <Alert severity={featured.waiting ? 'warning' : 'info'} data-testid="site-featured" sx={{ fontSize: 13 }}>
              {featured.waiting
                ? FEATURED_TEXT.siteWaiting(publish.domain)
                : [FEATURED_TEXT.siteFeatured(publish.domain), featured.hero ? FEATURED_TEXT.siteHero : null, featured.textCard ? FEATURED_TEXT.siteTextCard : null, FEATURED_TEXT.siteRepublish(publish.domain)].filter(Boolean).join(' ')}
            </Alert>
          ) : null}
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
        <Typography sx={{ fontSize: 13 }}>
          {url ? SITE_TEXT.unpublish(url) : SITE_TEXT.unpublishOffline}
          {featured ? ` ${FEATURED_TEXT.unpublish(publish.domain)}` : ''}
        </Typography>
      </ConfirmDialog>
    </Dialog>
  );
}
