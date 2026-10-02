/**
 * Project dialogs of the dashboard: new project (with the **Template** choice of spec §13.8 New project from a
 * template), rename, move to the trash, preview link (spec §13.1, §13.7 — a preview opens only for its owner, Preview
 * access).
 *
 * New project: **Empty project** (always first, the default) answers 202 and the dialog closes at once — the Projects
 * card follows the operation. A template is a clone in the workspace that takes seconds and can fail for reasons the
 * user should read where they chose it, so the dialog follows that operation itself: a status line with the gateway's
 * progress, **Hide** (or Escape) hands the operation to the Projects card, done closes it with "Created <slug>", and a
 * failure shows the gateway's message and hint with the fields kept, so **Create** tries again.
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
  TextField,
  Typography,
} from '@mui/material';
import type { CloudOperation, CloudProject, CloudProjectCreateRequest, CloudProjectTemplate } from '../shared/cloudApi';
import { slugProblem } from '../shared/cloudNames';
import { ConfirmDialog, DialogError } from './components';
import { useDashEnv } from './env';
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

export function RenameDialog({ project, taken, onClose, onRenamed }: { project: CloudProject | null; taken: string[]; onClose: () => void; onRenamed: (p: CloudProject | null) => void }) {
  return project ? <RenameDialogOpen key={project.slug} project={project} taken={taken} onClose={onClose} onRenamed={onRenamed} /> : null;
}

function RenameDialogOpen({ project, taken, onClose, onRenamed }: { project: CloudProject; taken: string[]; onClose: () => void; onRenamed: (p: CloudProject | null) => void }) {
  const { api } = useDashEnv();
  const [to, setTo] = useState(project.slug);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const problem = to === project.slug ? null : newSlugProblem(to, taken);
  const unchanged = to === project.slug;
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

export function TrashDialog({ project, onClose, onTrashed }: { project: CloudProject | null; onClose: () => void; onTrashed: (slug: string) => void }) {
  return project ? <TrashDialogOpen key={project.slug} project={project} onClose={onClose} onTrashed={onTrashed} /> : null;
}

function TrashDialogOpen({ project, onClose, onTrashed }: { project: CloudProject; onClose: () => void; onTrashed: (slug: string) => void }) {
  const { api } = useDashEnv();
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
 * The site has no publish domain yet, so there is no "publish it" sentence (Publish adds one where it exists).
 */
export const PREVIEW_LINK_TEXT =
  "Only you can open this link — in a browser where you are signed in to halugraph (on a phone, sign in there first). It shows the project's builds while the project is running.";
/** What rotating does (spec §13.7): the old address stops at once, open tabs included; a running project restarts. */
export const ROTATE_PREVIEW_TEXT = 'The current link stops working at once, also in tabs that have it open. If the project is running it restarts, so the Preview panel uses the new link.';

export function PreviewDialog({ project, onClose, onRotated }: { project: CloudProject | null; onClose: () => void; onRotated: (p: CloudProject | null) => void }) {
  const { api, copy } = useDashEnv();
  const { toast, toastError } = useToast();
  const [confirm, setConfirm] = useState(false);
  if (!project) return null;
  const url = project.previewBaseUrl;
  return (
    <Dialog open onClose={onClose} aria-labelledby="preview-title" maxWidth="sm" fullWidth>
      <DialogTitle id="preview-title">Preview link of {project.slug}</DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ fontSize: 13, mb: 2 }}>{PREVIEW_LINK_TEXT}</DialogContentText>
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
