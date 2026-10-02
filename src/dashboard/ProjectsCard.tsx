/**
 * The project list of the dashboard: open, rename, stop, preview link, push target, trash; create and import.
 * *(auth: password)* `github` false (no GitHub App): no import, no push target column, no **Push target…** — a project
 * pushes to the remote its page asks for, with the user's own git sign-in (spec §13.8).
 */
import { useState } from 'react';
import { Box, Button, Chip, IconButton, LinearProgress, Link, ListItemText, Menu, MenuItem, Stack, Tooltip, Typography } from '@mui/material';
import Add from '@mui/icons-material/Add';
import CloudDownload from '@mui/icons-material/CloudDownloadOutlined';
import GitHubIcon from '@mui/icons-material/GitHub';
import MoreVert from '@mui/icons-material/MoreVert';
import Visibility from '@mui/icons-material/VisibilityOutlined';
import type { CloudProject } from '../shared/cloudApi';
import { Section } from './components';
import { formatBytes } from './format';
import { DASH_LABELS } from './labels';

export interface RunningOp {
  id: string;
  label: string;
  progress?: string;
}

export interface ProjectActions {
  onNew(): void;
  onImport(): void;
  onRename(p: CloudProject): void;
  onTrash(p: CloudProject): void;
  onStop(p: CloudProject): void;
  onPreview(p: CloudProject): void;
  onTarget(p: CloudProject): void;
}

function sizeText(p: CloudProject): string | null {
  if (p.sizeBytes === undefined) return null;
  const compiles = p.compilesBytes ? ` · compiles ${formatBytes(p.compilesBytes)}` : '';
  return `${formatBytes(p.sizeBytes)}${compiles}`;
}

/** The empty list's invitation: create, or bring one back (from GitHub, or — without GitHub — cloned in a terminal). */
export const EMPTY_PROJECTS_TEXT = {
  github: 'Create one, or bring one you pushed before from GitHub.',
  password: 'Create one, or clone one in a terminal tab of your workspace into ~/projects/<name>.',
} as const;

function ProjectRow({ project: p, actions, github }: { project: CloudProject; actions: ProjectActions; github: boolean }) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const size = sizeText(p);
  const run = (fn: (p: CloudProject) => void) => () => {
    setMenu(null);
    fn(p);
  };
  return (
    <Box
      data-testid="project-row"
      data-slug={p.slug}
      sx={{
        display: 'grid',
        gridTemplateColumns: github ? { xs: '1fr auto', md: 'minmax(0, 1.4fr) minmax(0, 1fr) auto' } : '1fr auto',
        alignItems: 'center',
        gap: 1.5,
        py: 1.25,
        borderBottom: 1,
        borderColor: 'divider',
        '&:last-of-type': { borderBottom: 0 },
      }}
    >
      <Box sx={{ minWidth: 0 }}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', minWidth: 0 }}>
          <Link href={p.url} underline="hover" sx={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {p.name && p.name !== p.slug ? p.name : p.slug}
          </Link>
          <Chip
            label={p.running ? 'Running' : 'Stopped'}
            color={p.running ? 'success' : 'default'}
            variant={p.running ? 'filled' : 'outlined'}
            sx={{ height: 18, fontSize: 11 }}
          />
        </Stack>
        <Typography color="text.secondary" sx={{ fontSize: 12, mt: 0.25, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <Box component="span" sx={{ fontFamily: 'monospace' }}>
            {p.slug}
          </Box>
          {size ? ` · ${size}` : ''}
        </Typography>
      </Box>
      {github ? (
        <Box sx={{ minWidth: 0, display: { xs: 'none', md: 'block' } }}>
          {p.target ? (
            <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', minWidth: 0 }}>
              <GitHubIcon sx={{ fontSize: 15, opacity: 0.8 }} />
              <Link href={p.target.htmlUrl} target="_blank" rel="noopener noreferrer" underline="hover" sx={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {p.target.owner}/{p.target.repo}
              </Link>
            </Stack>
          ) : (
            <Button size="small" startIcon={<GitHubIcon sx={{ fontSize: 15 }} />} onClick={() => actions.onTarget(p)} color="inherit" sx={{ opacity: 0.85 }}>
              {DASH_LABELS.connectRepository}
            </Button>
          )}
        </Box>
      ) : null}
      <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
        <Tooltip title="Preview link">
          <IconButton aria-label={`Preview link of ${p.slug}`} onClick={() => actions.onPreview(p)}>
            <Visibility fontSize="small" />
          </IconButton>
        </Tooltip>
        <Button variant="outlined" size="small" href={p.url} aria-label={`${DASH_LABELS.open} ${p.slug}`} sx={{ display: { xs: 'none', sm: 'inline-flex' } }}>
          {DASH_LABELS.open}
        </Button>
        <IconButton aria-label={`More actions for ${p.slug}`} onClick={(e) => setMenu(e.currentTarget)}>
          <MoreVert fontSize="small" />
        </IconButton>
        <Menu anchorEl={menu} open={menu !== null} onClose={() => setMenu(null)} slotProps={{ list: { 'aria-label': `Actions for ${p.slug}` } }}>
          <MenuItem onClick={run(actions.onRename)}>{DASH_LABELS.rename}</MenuItem>
          {p.running ? <MenuItem onClick={run(actions.onStop)}>{DASH_LABELS.stopProject}</MenuItem> : null}
          <MenuItem onClick={run(actions.onPreview)}>{DASH_LABELS.previewLink}</MenuItem>
          {github ? <MenuItem onClick={run(actions.onTarget)}>{DASH_LABELS.pushTarget}</MenuItem> : null}
          <MenuItem onClick={run(actions.onTrash)} sx={{ color: 'error.main' }}>
            <ListItemText>{DASH_LABELS.moveToTrash}</ListItemText>
          </MenuItem>
        </Menu>
      </Stack>
    </Box>
  );
}

export function ProjectsCard({
  projects,
  maxProjects,
  ops,
  actions,
  github = true,
}: {
  projects: CloudProject[];
  maxProjects: number;
  ops: RunningOp[];
  actions: ProjectActions;
  /** GitHub is connected (`auth: github`): import and push targets. */
  github?: boolean;
}) {
  const atLimit = projects.length >= maxProjects;
  return (
    <Section
      title={DASH_LABELS.projects}
      subtitle={`${projects.length} of ${maxProjects}`}
      testId="projects"
      actions={
        <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', rowGap: 0.5 }}>
          {github ? (
            <Button size="small" startIcon={<CloudDownload fontSize="small" />} onClick={actions.onImport} disabled={atLimit}>
              {DASH_LABELS.importProject}
            </Button>
          ) : null}
          <Button size="small" variant="contained" startIcon={<Add fontSize="small" />} onClick={actions.onNew} disabled={atLimit}>
            {DASH_LABELS.newProject}
          </Button>
        </Stack>
      }
    >
      {atLimit ? (
        <Typography color="text.secondary" sx={{ fontSize: 12, mb: 1 }}>
          You can have at most {maxProjects} projects. Move one to the trash to make room.
        </Typography>
      ) : null}
      {ops.map((op) => (
        <Box key={op.id} data-testid="running-op" sx={{ mb: 1.5 }}>
          <Typography sx={{ fontSize: 13 }}>
            {op.label}
            {op.progress ? <Box component="span" sx={{ color: 'text.secondary' }}>{` — ${op.progress}`}</Box> : null}
          </Typography>
          <LinearProgress sx={{ mt: 0.5 }} />
        </Box>
      ))}
      {projects.length === 0 ? (
        <Box sx={{ py: 3, textAlign: 'center' }}>
          <Typography sx={{ fontSize: 14, fontWeight: 600 }}>No projects yet</Typography>
          <Typography color="text.secondary" sx={{ fontSize: 13, mt: 0.5 }}>
            {github ? EMPTY_PROJECTS_TEXT.github : EMPTY_PROJECTS_TEXT.password}
          </Typography>
        </Box>
      ) : (
        <Box>
          {projects.map((p) => (
            <ProjectRow key={p.id} project={p} actions={actions} github={github} />
          ))}
        </Box>
      )}
    </Section>
  );
}
