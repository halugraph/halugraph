/** Project dialogs of the dashboard: new project, rename, move to the trash, preview link (spec §13.1, §13.7). */
import { useState } from 'react';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle, Stack, TextField, Typography } from '@mui/material';
import type { CloudOperation, CloudProject } from '../shared/cloudApi';
import { slugProblem } from '../shared/cloudNames';
import { ConfirmDialog, DialogError } from './components';
import { useDashEnv } from './env';
import { DASH_LABELS } from './labels';
import { errorText, useToast } from './toast';

/** Why `slug` cannot be a new project name, or null. */
export function newSlugProblem(slug: string, taken: readonly string[]): string | null {
  const p = slugProblem(slug);
  if (p) return slug === '' ? null : p;
  if (taken.includes(slug)) return `you already have a project named ${slug}`;
  return null;
}

const mono = { fontFamily: "'JetBrains Mono', 'Cascadia Code', Menlo, Consolas, monospace" } as const;

export function NewProjectDialog({ open, taken, login, onClose, onStarted }: { open: boolean; taken: string[]; login: string; onClose: () => void; onStarted: (op: CloudOperation, slug: string) => void }) {
  const { api, location } = useDashEnv();
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const problem = newSlugProblem(slug, taken);
  const close = () => {
    setSlug('');
    setName('');
    setDescription('');
    setError(null);
    onClose();
  };
  const submit = async () => {
    if (problem || slug === '' || busy) return;
    setBusy(true);
    setError(null);
    try {
      const req: { slug: string; name?: string; description?: string } = { slug };
      if (name.trim() !== '') req.name = name.trim();
      if (description.trim() !== '') req.description = description.trim();
      const op = await api.createProject(req);
      onStarted(op, slug);
      close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={busy ? undefined : close} aria-labelledby="new-project-title" maxWidth="sm" fullWidth>
      <DialogTitle id="new-project-title">{DASH_LABELS.newProject}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <TextField
            label="Project name"
            value={slug}
            autoFocus
            required
            onChange={(e) => setSlug(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submit();
            }}
            error={problem !== null}
            helperText={problem ?? `Lower-case letters, digits and hyphens. The project opens at ${location.host}/${login}/${slug || '<name>'}/`}
            slotProps={{ htmlInput: { 'aria-label': 'Project name', spellCheck: false, autoCapitalize: 'none', maxLength: 60, style: mono } }}
          />
          <TextField label="Title (optional)" value={name} onChange={(e) => setName(e.target.value)} slotProps={{ htmlInput: { 'aria-label': 'Title (optional)', maxLength: 200 } }} />
          <TextField
            label="Description (optional)"
            value={description}
            multiline
            minRows={2}
            onChange={(e) => setDescription(e.target.value)}
            helperText="What the app should become — the agent reads it."
            slotProps={{ htmlInput: { 'aria-label': 'Description (optional)', maxLength: 2000 } }}
          />
        </Stack>
        <DialogError error={error} />
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" onClick={submit} disabled={busy || slug === '' || problem !== null}>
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
        <DialogContentText sx={{ fontSize: 13, mb: 2 }}>
          Anyone with this link can open the project's builds while the project is running — handy on a phone. Rotating it makes old links stop working at
          once.
        </DialogContentText>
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
        <Typography sx={{ fontSize: 13 }}>
          Everyone who has the current link loses access at once. If the project is running it restarts, so later compiles name the new link.
        </Typography>
      </ConfirmDialog>
    </Dialog>
  );
}
