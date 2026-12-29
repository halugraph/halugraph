/**
 * GitHub dialogs of the dashboard (spec §13.8): the push target of a project (create the repository, install the
 * app, pick it) and "New project from GitHub" (import). Repositories come from `GET /_/api/github/repos`, which
 * needs the session's in-memory GitHub token: without it (`githubAuthorized: false`, or a 409 `auth-required`)
 * the dialogs offer the one-click re-authorization, back to the same place.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  FormControlLabel,
  Link,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import Lock from '@mui/icons-material/LockOutlined';
import Refresh from '@mui/icons-material/Refresh';
import type { CloudOperation, CloudProject, GithubReposResponse } from '../shared/cloudApi';
import { CloudApiError } from './api';
import { DialogError } from './components';
import { useDashEnv } from './env';
import { slugFromRepo, uniqueSlug } from './format';
import { DASH_LABELS, ONLY_SELECT, TARGET_STEPS } from './labels';
import { newSlugProblem } from './ProjectDialogs';
import { authorizeUrl, newRepoUrl } from './route';
import { errorText, useToast } from './toast';
import { Dialog } from './phone/Dialog';
import { say } from '../ui/brand';

type Repo = GithubReposResponse['repos'][number];

function AuthorizeGithub({ href, what }: { href: string; what: string }) {
  return (
    <Alert
      severity="info"
      action={
        <Button color="inherit" href={href} variant="outlined" size="small" sx={{ whiteSpace: 'nowrap', alignSelf: 'center' }}>
          {DASH_LABELS.authorize}
        </Button>
      }
    >
      To {what}{say(', halugraph needs a fresh permission from GitHub (it keeps it only while you are signed in). One click — no new consent.')}
    </Alert>
  );
}

/** Loads the pushable repositories; `needsAuth` when GitHub must be asked again. */
function useRepos(enabled: boolean) {
  const { api } = useDashEnv();
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setRepos(await api.githubRepos());
    } catch (e) {
      if (e instanceof CloudApiError && e.code === 'auth-required') setNeedsAuth(true);
      else setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [api]);
  useEffect(() => {
    if (enabled) void load();
  }, [enabled, load]);
  return { repos, loading, needsAuth, error, reload: load };
}

function RepoList({ repos, loading, value, onChange, onReload }: { repos: Repo[] | null; loading: boolean; value: number | null; onChange: (r: Repo) => void; onReload: () => void }) {
  return (
    <Box>
      <Stack direction="row" sx={{ alignItems: 'center', mb: 0.5 }}>
        <Typography sx={{ fontSize: 12 }} color="text.secondary">
          {say('Repositories where the halugraph app is installed and you can push')}
        </Typography>
        <Box sx={{ flex: 1 }} />
        <Button size="small" startIcon={<Refresh fontSize="small" />} onClick={onReload} disabled={loading} sx={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
          {DASH_LABELS.refreshList}
        </Button>
      </Stack>
      <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, maxHeight: 240, overflow: 'auto', px: 1.5, py: 0.5, bgcolor: (t) => t.palette.hlg.input }}>
        {loading && repos === null ? (
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', py: 1 }}>
            <CircularProgress size={14} />
            <Typography sx={{ fontSize: 13 }}>Asking GitHub…</Typography>
          </Stack>
        ) : repos === null || repos.length === 0 ? (
          <Typography sx={{ fontSize: 13, py: 1 }} color="text.secondary">
            None yet — install the app on a repository, then refresh this list.
          </Typography>
        ) : (
          <RadioGroup
            value={value === null ? '' : String(value)}
            onChange={(e) => {
              const r = repos.find((x) => String(x.id) === e.target.value);
              if (r) onChange(r);
            }}
          >
            {repos.map((r) => (
              <FormControlLabel
                key={r.id}
                value={String(r.id)}
                control={<Radio size="small" />}
                label={
                  <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                    <span>
                      {r.owner}/{r.repo}
                    </span>
                    {r.private ? <Lock sx={{ fontSize: 13, opacity: 0.7 }} aria-label="private" /> : null}
                  </Stack>
                }
                sx={{ '& .MuiFormControlLabel-label': { fontSize: 13 } }}
              />
            ))}
          </RadioGroup>
        )}
      </Box>
    </Box>
  );
}

/**
 * The push target picker of `project`. `choose` opens it on the repository list even when the project has a target
 * (the deep link `/<login>/?target=<slug>`: Push without a target, or back from a re-authorization that started at
 * "Change repository").
 */
export function TargetDialog({
  project,
  login,
  githubAuthorized,
  installUrl,
  choose = false,
  onClose,
  onChanged,
}: {
  project: CloudProject | null;
  login: string;
  githubAuthorized: boolean;
  installUrl: string;
  choose?: boolean;
  onClose: () => void;
  onChanged: (p: CloudProject | null) => void;
}) {
  return project ? (
    <TargetDialogOpen key={project.slug} project={project} login={login} githubAuthorized={githubAuthorized} installUrl={installUrl} choose={choose} onClose={onClose} onChanged={onChanged} />
  ) : null;
}

function TargetDialogOpen({
  project,
  login,
  githubAuthorized,
  installUrl,
  choose,
  onClose,
  onChanged,
}: {
  project: CloudProject;
  login: string;
  githubAuthorized: boolean;
  installUrl: string;
  choose: boolean;
  onClose: () => void;
  onChanged: (p: CloudProject | null) => void;
}) {
  const { api } = useDashEnv();
  const { toast } = useToast();
  const [picking, setPicking] = useState(choose || !project.target);
  const [choice, setChoice] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const repos = useRepos(picking && githubAuthorized);
  const needsAuth = !githubAuthorized || repos.needsAuth;
  const bind = async (repoId: number | null) => {
    setBusy(true);
    setError(null);
    try {
      onChanged(await api.setTarget(project.slug, repoId));
      toast(repoId === null ? `${project.slug} has no push target now` : `${project.slug} pushes to ${repos.repos?.find((r) => r.id === repoId)?.repo ?? 'the repository'} now`, 'success');
      onClose();
    } catch (e) {
      if (e instanceof CloudApiError && e.code === 'auth-required') repos.reload();
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={busy ? undefined : onClose} aria-labelledby="target-title" maxWidth="sm" fullWidth>
      <DialogTitle id="target-title">Push target of {project.slug}</DialogTitle>
      <DialogContent>
        {project.target && !picking ? (
          <Stack spacing={1.5}>
            <Typography sx={{ fontSize: 13 }}>
              Pushes go to{' '}
              <Link href={project.target.htmlUrl} target="_blank" rel="noopener noreferrer">
                {project.target.owner}/{project.target.repo}
              </Link>
              .
            </Typography>
            <DialogContentText sx={{ fontSize: 12 }}>
              {say('halugraph holds a token for this one repository only while it pushes or pulls; it never creates, deletes or administers repositories.')}
            </DialogContentText>
            <Stack direction="row" spacing={1}>
              <Button variant="outlined" onClick={() => setPicking(true)} disabled={busy}>
                {DASH_LABELS.changeRepository}
              </Button>
              <Button color="error" onClick={() => void bind(null)} disabled={busy}>
                {DASH_LABELS.disconnect}
              </Button>
            </Stack>
          </Stack>
        ) : (
          <Stack spacing={2}>
            <DialogContentText sx={{ fontSize: 13 }}>
              Push sends the project's commits to one GitHub repository of yours — your backup and your way to share the code.
            </DialogContentText>
            <Box component="ol" sx={{ m: 0, pl: 2.5, '& li': { mb: 1, fontSize: 13 } }}>
              <li>
                <strong>{TARGET_STEPS[0]}</strong> —{' '}
                <Link href={newRepoUrl(installUrl, project.slug, login)} target="_blank" rel="noopener noreferrer">
                  {DASH_LABELS.createRepo}
                </Link>
              </li>
              <li>
                <strong>{TARGET_STEPS[1]}</strong> — choose “{ONLY_SELECT}” and pick that one:{' '}
                <Link href={installUrl} target="_blank" rel="noopener noreferrer">
                  {DASH_LABELS.installApp}
                </Link>
              </li>
              <li>
                <strong>{TARGET_STEPS[2]}</strong> ({DASH_LABELS.refreshList} when it is not there yet).
              </li>
            </Box>
            {needsAuth ? (
              <AuthorizeGithub href={authorizeUrl(login, project.slug)} what="list your repositories" />
            ) : (
              <RepoList repos={repos.repos} loading={repos.loading} value={choice} onChange={(r) => setChoice(r.id)} onReload={() => void repos.reload()} />
            )}
            <DialogError error={repos.error} />
          </Stack>
        )}
        <DialogError error={error} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          {picking ? 'Cancel' : 'Close'}
        </Button>
        {picking ? (
          <Button variant="contained" disabled={busy || choice === null || needsAuth} onClick={() => choice !== null && void bind(choice)}>
            {DASH_LABELS.connect}
          </Button>
        ) : null}
      </DialogActions>
    </Dialog>
  );
}

export function ImportDialog({
  open,
  login,
  githubAuthorized,
  installUrl,
  taken,
  onClose,
  onStarted,
}: {
  open: boolean;
  login: string;
  githubAuthorized: boolean;
  installUrl: string;
  taken: string[];
  onClose: () => void;
  onStarted: (op: CloudOperation, slug: string) => void;
}) {
  return open ? <ImportDialogOpen login={login} githubAuthorized={githubAuthorized} installUrl={installUrl} taken={taken} onClose={onClose} onStarted={onStarted} /> : null;
}

function ImportDialogOpen({
  login,
  githubAuthorized,
  installUrl,
  taken,
  onClose,
  onStarted,
}: {
  login: string;
  githubAuthorized: boolean;
  installUrl: string;
  taken: string[];
  onClose: () => void;
  onStarted: (op: CloudOperation, slug: string) => void;
}) {
  const { api } = useDashEnv();
  const repos = useRepos(githubAuthorized);
  const [choice, setChoice] = useState<Repo | null>(null);
  const [slug, setSlug] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const needsAuth = !githubAuthorized || repos.needsAuth;
  const problem = newSlugProblem(slug, taken);
  const submit = async () => {
    if (!choice || slug === '' || problem || busy) return;
    setBusy(true);
    setError(null);
    try {
      onStarted(await api.createProject({ slug, fromRepoId: choice.id }), slug);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={busy ? undefined : onClose} aria-labelledby="import-title" maxWidth="sm" fullWidth>
      <DialogTitle id="import-title">{DASH_LABELS.importProject}</DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <DialogContentText sx={{ fontSize: 13 }}>
            {say('Bring a halugraph project you pushed before (a repository with a ')}<code>.hlg</code>{say(' file at its root). Its default branch is copied into your workspace, and the repository becomes the project\'s push target. Repositories without the halugraph app installed are not listed:')}{' '}
            <Link href={installUrl} target="_blank" rel="noopener noreferrer">
              install the app
            </Link>
            .
          </DialogContentText>
          {needsAuth ? (
            <AuthorizeGithub href={authorizeUrl(login, null)} what="list your repositories" />
          ) : (
            <RepoList
              repos={repos.repos}
              loading={repos.loading}
              value={choice?.id ?? null}
              onChange={(r) => {
                setChoice(r);
                setSlug(uniqueSlug(slugFromRepo(r.repo), taken));
              }}
              onReload={() => void repos.reload()}
            />
          )}
          <DialogError error={repos.error} />
          {choice ? (
            <TextField
              label="Project name"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              error={problem !== null}
              helperText={problem ?? ' '}
              slotProps={{ htmlInput: { 'aria-label': 'Project name', spellCheck: false, autoCapitalize: 'none', maxLength: 60 } }}
            />
          ) : null}
        </Stack>
        <DialogError error={error} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" onClick={submit} disabled={busy || !choice || slug === '' || problem !== null || needsAuth}>
          {DASH_LABELS.import}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
