/**
 * The project list of the dashboard: open, rename, stop, preview link, push target, *(M7, zip)* Download .zip…, trash;
 * create and import.
 * *(auth: password)* `github` false (no GitHub App): no import, no push target column, no **Push target…** — a project
 * pushes to the remote its page asks for, with the user's own git sign-in (spec §13.8).
 * *(spec §13.13)* With publishing on (`publishing`): a published project's row shows its site link
 * (`<login>.<domain>/<slug>/`, a new tab without opener) and a **default** chip — or "published site offline" while it
 * is not served — and its ⋮ menu has **Published site…**. *(featured, spec §13.16)* A featured work's site line adds a chip
 * (`project-site-featured`): **Featured at <d>** while shown, **Awaiting review at <d>** while its new build waits for an
 * administrator, a link to the Featured page in a new tab; the line wraps, and below 600 px the chip has its own line.
 * *(M7, zip; spec §13.15 Warnings)* An operation the page followed (a New project hidden after its upload) that ended
 * with warnings stays at the top of the card — "Created <slug>" and the gateway's sentences, each path one monospace
 * span (`SpanText`) — until its **Close** (`onDismissOp`).
 * *(mobile first)* In the phone form a tap anywhere on a row opens the project, its ⋮ menu is a sheet from the bottom edge
 * (with the preview link, which has no button of its own there), and **New project** is the page's own button (`DashboardPage`).
 */
import { useState } from 'react';
import { Alert, Box, Button, Chip, IconButton, LinearProgress, Link, ListItemText, MenuItem, Stack, Tooltip, Typography } from '@mui/material';
import Add from '@mui/icons-material/Add';
import CloudDownload from '@mui/icons-material/CloudDownloadOutlined';
import GitHubIcon from '@mui/icons-material/GitHub';
import MoreVert from '@mui/icons-material/MoreVert';
import Public from '@mui/icons-material/Public';
import Star from '@mui/icons-material/StarBorder';
import Visibility from '@mui/icons-material/VisibilityOutlined';
import type { CloudOperation, CloudProject } from '../shared/cloudApi';
import { featuredLabel, featuredWaitingLabel } from '../shared/featured';
import { Section, SpanText } from './components';
import { formatBytes, safeSiteUrl, siteAddressText } from './format';
import { DASH_LABELS } from './labels';
import { ActionMenu } from './phone/ActionMenu';
import { usePhone } from './phone/context';

export interface RunningOp {
  id: string;
  label: string;
  progress?: string;
  /** What runs, for whom (a publish of `slug`: its site dialog says so instead of starting a second one). */
  kind?: CloudOperation['kind'];
  slug?: string;
  /** *(M7, zip)* Ended with these warnings (the gateway's sentences): no longer running, shown until closed. */
  warnings?: string[];
}

export interface ProjectActions {
  onNew(): void;
  onImport(): void;
  onRename(p: CloudProject): void;
  onTrash(p: CloudProject): void;
  onStop(p: CloudProject): void;
  onPreview(p: CloudProject): void;
  onTarget(p: CloudProject): void;
  /** *(spec §13.13)* Published site… */
  onSite(p: CloudProject): void;
  /** *(M7, zip; spec §13.15)* Download .zip… */
  onDownload(p: CloudProject): void;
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

/**
 * A published project's site: its link and the default chip, or that it is offline (spec §13.13); *(featured)* the
 * Featured chip, a link to the Featured page when its address is http(s).
 */
function SiteLine({ project: p, domain, phone }: { project: CloudProject; domain?: string; phone: boolean }) {
  const site = p.site;
  if (!site) return null;
  const url = safeSiteUrl(site.url);
  const featured = site.featured && domain ? site.featured : null;
  const featuredUrl = featured ? safeSiteUrl(featured.url) : null;
  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 0.75, rowGap: 0.5, minWidth: 0, mt: 0.25, ...(phone ? { minHeight: 44, rowGap: 1.5, pb: featured ? 1.5 : 0, '& a': { zIndex: 1 } } : {}) }}>
      <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', minWidth: 0, maxWidth: '100%' }}>
        <Public sx={{ fontSize: 14, opacity: 0.75, flexShrink: 0 }} aria-hidden="true" />
        {url ? (
          <Link href={url} target="_blank" rel="noopener noreferrer" underline="hover" data-testid="project-site-link" sx={{ fontSize: phone ? 13 : 12, fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', ...(phone ? { position: 'relative', lineHeight: '44px' } : {}) }}>
            {siteAddressText(url)}
          </Link>
        ) : (
          <Typography color="text.secondary" data-testid="project-site-offline" sx={{ fontSize: 12, whiteSpace: 'nowrap' }}>
            published site offline
          </Typography>
        )}
        {site.isDefault ? <Chip label="default" color="primary" variant="outlined" sx={{ height: 18, fontSize: 11, flexShrink: 0 }} /> : null}
      </Stack>
      {featured && domain ? (
        // below 600 px the chip takes its own line (spec §13.16 Projects card)
        <Box sx={{ flexBasis: { xs: '100%', sm: 'auto' }, minWidth: 0 }}>
          <Chip
            data-testid="project-site-featured"
            icon={<Star sx={{ fontSize: 14 }} />}
            label={featured.waiting ? featuredWaitingLabel(domain) : featuredLabel(domain)}
            color={featured.waiting ? 'warning' : 'secondary'}
            variant="outlined"
            size="small"
            {...(featuredUrl ? { component: 'a', href: featuredUrl, target: '_blank', rel: 'noopener noreferrer', clickable: true } : {})}
            sx={{ height: 20, fontSize: 11, maxWidth: '100%' }}
          />
        </Box>
      ) : null}
    </Box>
  );
}

function ProjectRow({ project: p, actions, github, publishing, publishDomain }: { project: CloudProject; actions: ProjectActions; github: boolean; publishing: boolean; publishDomain?: string }) {
  const { phone } = usePhone();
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
        position: 'relative',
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
          {/* on a phone the whole row is the link: its ::after covers the row, under the row's other controls */}
          <Link href={p.url} underline="hover" sx={{ fontSize: phone ? 16 : 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', ...(phone ? { '&::after': { content: '""', position: 'absolute', inset: 0 } } : {}) }}>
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
        {publishing ? <SiteLine project={p} domain={publishDomain} phone={phone} /> : null}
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
        {phone ? null : (
          <>
            <Tooltip title="Preview link">
              <IconButton aria-label={`Preview link of ${p.slug}`} onClick={() => actions.onPreview(p)}>
                <Visibility fontSize="small" />
              </IconButton>
            </Tooltip>
            <Button variant="outlined" size="small" href={p.url} aria-label={`${DASH_LABELS.open} ${p.slug}`} sx={{ display: { xs: 'none', sm: 'inline-flex' } }}>
              {DASH_LABELS.open}
            </Button>
          </>
        )}
        <IconButton aria-label={`More actions for ${p.slug}`} sx={phone ? { zIndex: 1, mr: -1 } : undefined} onClick={(e) => setMenu(e.currentTarget)}>
          <MoreVert fontSize={phone ? 'medium' : 'small'} />
        </IconButton>
        <ActionMenu anchorEl={menu} label={`Actions for ${p.slug}`} title={p.name && p.name !== p.slug ? p.name : p.slug} onClose={() => setMenu(null)}>
          <MenuItem onClick={run(actions.onRename)}>{DASH_LABELS.rename}</MenuItem>
          {p.running ? <MenuItem onClick={run(actions.onStop)}>{DASH_LABELS.stopProject}</MenuItem> : null}
          <MenuItem onClick={run(actions.onPreview)}>{DASH_LABELS.previewLink}</MenuItem>
          {publishing ? <MenuItem onClick={run(actions.onSite)}>{DASH_LABELS.publishedSite}</MenuItem> : null}
          <MenuItem onClick={run(actions.onDownload)}>{DASH_LABELS.downloadZip}</MenuItem>
          {github ? <MenuItem onClick={run(actions.onTarget)}>{DASH_LABELS.pushTarget}</MenuItem> : null}
          <MenuItem onClick={run(actions.onTrash)} sx={{ color: 'error.main' }}>
            <ListItemText>{DASH_LABELS.moveToTrash}</ListItemText>
          </MenuItem>
        </ActionMenu>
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
  publishing = false,
  publishDomain,
  onDismissOp,
}: {
  projects: CloudProject[];
  maxProjects: number;
  ops: RunningOp[];
  actions: ProjectActions;
  /** *(M7, zip)* Close an ended operation's warnings. */
  onDismissOp?: (id: string) => void;
  /** GitHub is connected (`auth: github`): import and push targets. */
  github?: boolean;
  /** *(spec §13.13)* The site has a publish domain (`me.publish`): site links and **Published site…**. */
  publishing?: boolean;
  /** *(featured, spec §13.16)* That domain ("halugraph.cc"), which the Featured chip names. */
  publishDomain?: string;
}) {
  const { phone } = usePhone();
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
          {phone ? null : (
            <Button size="small" variant="contained" startIcon={<Add fontSize="small" />} onClick={actions.onNew} disabled={atLimit}>
              {DASH_LABELS.newProject}
            </Button>
          )}
        </Stack>
      }
    >
      {atLimit ? (
        <Typography color="text.secondary" sx={{ fontSize: 12, mb: 1 }}>
          You can have at most {maxProjects} projects. Move one to the trash to make room.
        </Typography>
      ) : null}
      {ops.map((op) =>
        op.warnings ? (
          <Alert
            key={op.id}
            data-testid="op-warnings"
            role="status"
            severity="warning"
            onClose={onDismissOp ? () => onDismissOp(op.id) : undefined}
            sx={{ mb: 1.5, '& .MuiAlert-message': { minWidth: 0 } }}
          >
            <Typography sx={{ fontSize: 13, fontWeight: 600 }}>{op.label}</Typography>
            <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
              {op.warnings.map((w, i) => (
                <Box component="li" key={i} sx={{ fontSize: 13, overflowWrap: 'anywhere' }}>
                  <SpanText text={w} />
                </Box>
              ))}
            </Box>
          </Alert>
        ) : (
          <Box key={op.id} data-testid="running-op" sx={{ mb: 1.5 }}>
            <Typography sx={{ fontSize: 13 }}>
              {op.label}
              {op.progress ? <Box component="span" sx={{ color: 'text.secondary' }}>{` — ${op.progress}`}</Box> : null}
            </Typography>
            <LinearProgress sx={{ mt: 0.5 }} />
          </Box>
        ),
      )}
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
            <ProjectRow key={p.id} project={p} actions={actions} github={github} publishing={publishing} publishDomain={publishDomain} />
          ))}
        </Box>
      )}
    </Section>
  );
}
