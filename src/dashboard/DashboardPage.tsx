/**
 * The user's dashboard at `/<login>/` (spec §13.2): projects (open, create — empty, from a template of
 * `me.projectTemplates`, spec §13.8, or *(M7, zip)* from an uploaded `.zip`, spec §13.15 — import, rename, stop, preview
 * link, push target, *(M7, zip)* Download .zip… (the project page's own dialog, `src/ui/cloud/zip/ZipDownloadDialog`),
 * trash), storage, the workspace, sessions, sign out. All data comes from `GET /_/api/me` and
 * `GET /_/api/sessions`, refreshed while the page is visible; long actions are operations the page polls.
 * *(auth: password, `me.auth`)* No GitHub App: **New project from GitHub**, push targets (the column, **Push
 * target…**, `?target=<slug>`) and the GitHub authorization are hidden, and GitHub is never asked.
 * *(spec §13.13, `me.publish`)* Publishing: the Projects card's site links and **Published site…** (`SiteDialog`), the
 * **Published sites** card; a publish handed over by the dialog is followed here and its toast names the build.
 * *(M7, zip; spec §13.15 Warnings)* A New project hidden after its upload that ends with warnings: the toast counts them
 * ("Created <slug> with 2 warnings — see Projects") and the Projects card keeps them until closed (`RunningOp.warnings`).
 * *(featured, spec §13.16)* The rows' **Featured at <d>** / **Awaiting review at <d>** chips, and the **Artist profile**
 * card under **Published sites** (while the gateway sends `me.publish.artist`); its answers update the page at once.
 * *(halugraph AI, spec §13.17)* The **halugraph AI** card right after Storage while `me.ai` is sent (cloud.yaml has `ai:`
 * and this user's budget is above 0): today's use, the reset, the problem, where to start it (`HalugraphAiCard`).
 * *(assistants, spec §13.19)* While `me.assistants` is sent: the **Connected assistants** card, the notice of a new connection, and what
 * ending a session, signing out everywhere or a new password means for them (`AssistantsCard.tsx`).
 * *(mobile first)* In the phone form (`phone/`) the cards are four screens behind a bottom bar — Projects first, Workspace,
 * Publishing (with a publish domain), Settings — with **New project** above it at the right, where a thumb is.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Box, Button, CircularProgress, Fab, Stack, Typography } from '@mui/material';
import Add from '@mui/icons-material/Add';
import AdminPanel from '@mui/icons-material/AdminPanelSettingsOutlined';
import Dns from '@mui/icons-material/DnsOutlined';
import Folder from '@mui/icons-material/FolderOutlined';
import Public from '@mui/icons-material/Public';
import Settings from '@mui/icons-material/SettingsOutlined';
import { BRAND, say } from '../ui/brand';
import type { CloudMeResponse, CloudOperation, CloudProject, CloudProjectTemplate, CloudPublishInfo, CloudSessionInfo } from '../shared/cloudApi';
import { CloudApiError } from './api';
import { AboutCard, HalugraphAiCard, isNoBackupsNotice, PasswordCard, PublishedSitesCard, SessionsCard, StorageCard, WorkspaceCard } from './AccountCards';
import { ArtistCard } from './ArtistCard';
import { AssistantNotices, AssistantsCard, useAssistants } from './AssistantsCard';
import { Header, Page } from './components';
import { useDashEnv } from './env';
import { ImportDialog, TargetDialog } from './GithubDialogs';
import { DASH_LABELS } from './labels';
import { operationWarnings, pollOperation } from './operations';
import { NewProjectDialog, PreviewDialog, RenameDialog, SiteDialog, TrashDialog } from './ProjectDialogs';
import { ProjectsCard, type ProjectActions, type RunningOp } from './ProjectsCard';
import { safeSiteUrl } from './format';
import { useBackCloses } from './phone/back';
import { usePhone } from './phone/context';
import { PhoneNav, Slot, navSpace, phoneCards, type NavScreen } from './phone/PhoneNav';
import { phoneMain } from './phone/theme';
import { ADMIN_PATH, targetFromSearch } from './route';
import { PhoneLayoutButton, SettingsCard } from './SettingsCard';
import { ZIP_TEXT, zipDashboardTitle, zipDownloadingText } from '../ui/cloud/zip/text';
import { ZipDownloadDialog } from '../ui/cloud/zip/ZipDownloadDialog';
import { errorText, useToast } from './toast';

/** "halugraph.com" from "halugraph.com" or "hlg.localhost:4321" → "hlg.localhost" (prose, not addresses). */
function hostName(host: string): string {
  return host.replace(/:\d+$/, '');
}

/** The site in a sentence: what its brand calls it (spec §13.18), else the page's host. */
const siteName = (host: string): string => BRAND.site ?? hostName(host);

type DialogState = { kind: 'new' } | { kind: 'import' } | { kind: 'rename' | 'trash' | 'preview' | 'site' | 'download'; slug: string } | { kind: 'target'; slug: string; choose?: boolean } | null;

const OP_VERB: Record<CloudOperation['kind'], string> = { create: 'Created', import: 'Imported', start: 'Started', restart: 'Restarted', publish: 'Published' };
/** *(mobile first)* The phone form's screens. */
type PhoneScreen = 'projects' | 'workspace' | 'publishing' | 'settings';

/** The cards beside **Projects**, by the screen they are on in the phone form. */
const SCREEN_OF = { workspace: 'workspace', storage: 'workspace', ai: 'workspace', sites: 'publishing', artist: 'publishing', assistants: 'settings', password: 'settings', sessions: 'settings', settings: 'settings', about: 'settings' } as const satisfies Record<string, PhoneScreen>;
type SideCard = keyof typeof SCREEN_OF;
const DESKTOP_ORDER: readonly SideCard[] = ['workspace', 'storage', 'ai', 'sites', 'artist', 'assistants', 'password', 'sessions', 'settings', 'about'];
/** Settings is the first card of its screen. */
const PHONE_ORDER: readonly SideCard[] = ['workspace', 'storage', 'ai', 'sites', 'artist', 'settings', 'assistants', 'password', 'sessions', 'about'];

const NO_TEMPLATES: readonly CloudProjectTemplate[] = [];

/** `me` with new publishing info: each project's `site` follows it (by project id). */
function withPublish(m: CloudMeResponse, publish: CloudPublishInfo): CloudMeResponse {
  return {
    ...m,
    publish,
    projects: m.projects.map((p) => {
      const site = publish.sites.find((x) => x.projectId === p.id);
      if (site) return { ...p, site };
      const { site: _gone, ...rest } = p;
      return rest;
    }),
  };
}

function useVisibleInterval(fn: () => void, ms: number) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (ms <= 0) return;
    const t = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') ref.current();
    }, ms);
    return () => clearInterval(t);
  }, [ms]);
}

export function DashboardPage({ login }: { login: string }) {
  const env = useDashEnv();
  const { api } = env;
  const { toast, toastError } = useToast();
  const [me, setMe] = useState<CloudMeResponse | null>(null);
  const [sessions, setSessions] = useState<CloudSessionInfo[] | null>(null);
  const [loadError, setLoadError] = useState<{ message: string; hint?: string } | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [ops, setOps] = useState<RunningOp[]>([]);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [wsBusy, setWsBusy] = useState(false);
  const { phone } = usePhone();
  const [chosenScreen, setScreen] = useState<PhoneScreen>('projects');
  const abort = useRef<AbortController>(new AbortController());
  const deepLinked = useRef(false);
  const loaded = me !== null;
  const assistants = useAssistants(me?.assistants === true, login, () => setSignedOut(true));
  const loadAssistants = assistants.load;
  /** GitHub is connected (`auth: github`, the default): import, push targets, authorization (spec §13.3). */
  const github = me?.auth !== 'password';

  useEffect(() => {
    const ctl = new AbortController();
    abort.current = ctl;
    return () => ctl.abort();
  }, []);

  const fail = useCallback(
    (e: unknown, what?: string) => {
      if (e instanceof CloudApiError && e.signedOut) setSignedOut(true);
      else toastError(e, what);
    },
    [toastError],
  );

  const load = useCallback(async () => {
    try {
      const m = await api.me();
      if (abort.current.signal.aborted) return;
      setMe(m);
      setLoadError(null);
      if (m.user.login !== login) env.replace(`/${m.user.login}/${env.location.search}`);
    } catch (e) {
      if (e instanceof CloudApiError && e.signedOut) setSignedOut(true);
      else if (!loaded) setLoadError(errorText(e));
      return;
    }
    try {
      const s = await api.sessions();
      if (!abort.current.signal.aborted) setSessions(s.sessions);
    } catch (e) {
      if (e instanceof CloudApiError && e.signedOut) setSignedOut(true);
    }
  }, [api, env, login, loaded]);

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once on mount; refreshes go through the interval
  }, []);
  useVisibleInterval(() => {
    void load();
    void loadAssistants();
  }, env.refreshIntervalMs);
  useEffect(() => void loadAssistants(), [loadAssistants]);

  useEffect(() => {
    document.title = `${login} — ${BRAND.name}`;
  }, [login]);

  // /<login>/?target=<slug>: Push in a project without a target sends the user here (GitRemoteInfo.github.targetUrl),
  // and a GitHub re-authorization started in the picker comes back here — so it opens on the repository list
  useEffect(() => {
    if (!me || deepLinked.current) return;
    deepLinked.current = true;
    if (me.auth === 'password') return; // (auth: password) no push targets
    const slug = targetFromSearch(env.location.search);
    if (!slug) return;
    if (me.projects.some((p) => p.slug === slug)) setDialog({ kind: 'target', slug, choose: true });
    else toast(`You have no project named ${slug} — it may have been renamed or moved to the trash.`, 'info');
  }, [me, env.location.search, toast]);

  const trackOp = useCallback(
    (op: CloudOperation, label: string, slug?: string) => {
      setOps((list) => [...list, { id: op.id, label, progress: op.progress, kind: op.kind, slug }]);
      void (async () => {
        /** *(M7, zip)* The warnings it ended with, and what the card then says above them. */
        let ended: { label: string; warnings: string[] } | null = null;
        try {
          const end = await pollOperation((id) => api.operation(id), op, {
            intervalMs: env.pollIntervalMs,
            signal: abort.current.signal,
            onUpdate: (o) => setOps((list) => list.map((x) => (x.id === op.id ? { ...x, progress: o.progress } : x))),
          });
          if (end.state === 'done') {
            const project = end.project;
            const name = project?.slug ?? '';
            const verb = OP_VERB[end.kind] ?? 'Done';
            const warnings = operationWarnings(end);
            if (warnings.length > 0) ended = { label: `${verb} ${name || slug || ''}`.trim(), warnings };
            if (end.kind === 'restart' || end.kind === 'start') toast(`${verb} your workspace`, 'success');
            else if (end.kind === 'publish') {
              // (spec §13.13) the build it published; the site opens from its link (a new tab), not from the toast
              const where = safeSiteUrl(end.site?.url);
              toast(`${verb} ${name || slug || ''}${where ? ` at ${where}` : ''}${end.site?.compile ? ` (build ${end.site.compile})` : ''}`, 'success');
            } else if (ended) {
              // (M7, zip) a New project hidden after its upload: its warnings stay in the Projects card
              const n = ended.warnings.length;
              toast(`${ended.label} with ${n} ${n === 1 ? 'warning' : 'warnings'} — see ${DASH_LABELS.projects}`, 'warning', project ? { action: { label: 'Open', href: project.url } } : undefined);
            } else toast(`${verb} ${name}`.trim(), 'success', project ? { action: { label: 'Open', href: project.url } } : undefined);
          } else {
            toast(end.error?.message ?? `${label} failed`, 'error', { hint: end.error?.hint });
          }
        } catch (e) {
          fail(e, label);
        } finally {
          const kept = ended;
          setOps((list) => (kept ? list.map((x) => (x.id === op.id ? { id: x.id, label: kept.label, kind: x.kind, slug: x.slug, warnings: kept.warnings } : x)) : list.filter((x) => x.id !== op.id)));
          if (!abort.current.signal.aborted) void load();
        }
      })();
    },
    [api, env.pollIntervalMs, fail, load, toast],
  );

  /** *(M7, zip)* Close an ended operation's warnings in the Projects card. */
  const dismissOp = useCallback((id: string) => setOps((list) => list.filter((x) => x.id !== id)), []);

  const replaceProject = useCallback((p: CloudProject | null, previousSlug: string) => {
    if (!p) return;
    // (featured) an answer that leaves the site's `featured` out keeps the one shown, until the next /me says otherwise
    const keep = (old: CloudProject): CloudProject => (p.site && !p.site.featured && old.site?.featured && old.site.projectId === p.site.projectId ? { ...p, site: { ...p.site, featured: old.site.featured } } : p);
    setMe((m) => (m ? { ...m, projects: m.projects.map((x) => (x.id === p.id || x.slug === previousSlug ? keep(x) : x)) } : m));
  }, []);

  const projectBySlug = (slug: string | undefined) => (slug === undefined ? null : (me?.projects.find((p) => p.slug === slug) ?? null));
  const dialogProject = dialog && 'slug' in dialog ? projectBySlug(dialog.slug) : null;
  const slugs = useMemo(() => me?.projects.map((p) => p.slug) ?? [], [me]);

  const actions: ProjectActions = {
    onNew: () => setDialog({ kind: 'new' }),
    onImport: () => setDialog({ kind: 'import' }),
    onRename: (p) => setDialog({ kind: 'rename', slug: p.slug }),
    onTrash: (p) => setDialog({ kind: 'trash', slug: p.slug }),
    onPreview: (p) => setDialog({ kind: 'preview', slug: p.slug }),
    onTarget: (p) => setDialog({ kind: 'target', slug: p.slug }),
    onSite: (p) => setDialog({ kind: 'site', slug: p.slug }),
    onDownload: (p) => setDialog({ kind: 'download', slug: p.slug }),
    onStop: async (p) => {
      try {
        await api.stopProject(p.slug);
        toast(`Stopped ${p.slug}`, 'success');
      } catch (e) {
        fail(e, `Could not stop ${p.slug}`);
      }
      void load();
    },
  };

  // (mobile first) the Download .zip dialog is the project page's own: Back closes it here
  useBackCloses(phone && dialog?.kind === 'download' && dialogProject !== null, () => setDialog(null));

  const signOut = async () => {
    try {
      await api.logout();
    } catch (e) {
      if (!(e instanceof CloudApiError && e.signedOut)) {
        fail(e, 'Could not sign out');
        return;
      }
    }
    env.navigate('/');
  };

  const restart = async () => {
    setWsBusy(true);
    try {
      const op = await api.restartWorkspace();
      if (op) trackOp(op, 'Restarting your workspace');
      else void load();
    } catch (e) {
      fail(e, 'Could not restart the workspace');
    } finally {
      setWsBusy(false);
    }
  };

  const unpublished = useCallback(
    (info: CloudPublishInfo, slug: string) => {
      setMe((m) => (m ? withPublish(m, info) : m));
      toast(`Unpublished ${slug}`, 'success');
      void load();
    },
    [load, toast],
  );

  const now = env.now();
  const notices = (me?.notices ?? []).filter((n) => !isNoBackupsNotice(n));
  const publish = me?.publish;
  const screen = chosenScreen === 'publishing' && !publish ? 'projects' : chosenScreen;
  const atLimit = me !== null && me.projects.length >= me.user.limits.maxProjects;
  const cards = me && {
    projects: (
      <ProjectsCard
        projects={me.projects}
        maxProjects={me.user.limits.maxProjects}
        ops={ops}
        actions={actions}
        github={github}
        publishing={publish !== undefined}
        publishDomain={publish?.domain}
        onDismissOp={dismissOp}
      />
    ),
    workspace: (
      <WorkspaceCard
        workspace={me.workspace}
        now={now}
        busy={wsBusy}
        // on a phone the Projects card, which shows what runs, is another screen
        running={phone ? ops.find((o) => o.kind === 'restart' && !o.warnings) : undefined}
        onStop={async () => {
          try {
            await api.stopWorkspace();
            toast('Your workspace stopped', 'success');
          } catch (e) {
            fail(e, 'Could not stop the workspace');
          }
          void load();
        }}
        onRestart={() => void restart()}
      />
    ),
    storage: (
      <StorageCard
        usage={me.usage}
        trashBytes={me.trashBytes ?? 0}
        onEmptyTrash={async () => {
          try {
            await api.emptyTrash();
            toast('The trash is empty', 'success');
          } catch (e) {
            fail(e, 'Could not empty the trash');
          }
          void load();
        }}
      />
    ),
    ai: me.ai ? <HalugraphAiCard ai={me.ai} host={siteName(env.location.host)} now={now} /> : null,
    sites: publish ? (
      <PublishedSitesCard
        publish={publish}
        onUnpublish={async (site) => {
          try {
            unpublished(await api.unpublishSite(site.projectId), site.slug);
          } catch (e) {
            fail(e, `Could not unpublish ${site.slug}`);
          }
        }}
      />
    ) : null,
    artist: publish?.artist ? (
      <ArtistCard
        publish={publish}
        login={me.user.login}
        githubName={me.user.name}
        onSaved={(info) => {
          setMe((m) => (m ? withPublish(m, info) : m));
          void load();
        }}
      />
    ) : null,
    assistants: me.assistants ? <AssistantsCard assistants={assistants} now={now} /> : null,
    password: me.passwordChange ? (
      <PasswordCard
        login={me.user.login}
        assistants={me.assistants === true}
        onChange={async (r) => {
          await api.changePassword(r);
          void load();
          void loadAssistants();
        }}
      />
    ) : null,
    sessions: (
      <SessionsCard
        sessions={sessions}
        now={now}
        assistants={me.assistants ? (assistants.info?.assistants ?? []) : undefined}
        onEnd={async (s) => {
          try {
            await api.endSession(s.id);
            setSessions((list) => list?.filter((x) => x.id !== s.id) ?? null);
            void loadAssistants();
          } catch (e) {
            fail(e, 'Could not end the session');
          }
        }}
        onEndAll={async () => {
          try {
            await api.endAllSessions();
            env.navigate('/');
          } catch (e) {
            if (e instanceof CloudApiError && e.signedOut) env.navigate('/');
            else fail(e, 'Could not sign out everywhere');
          }
        }}
      />
    ),
    settings: <SettingsCard onChoose={() => setScreen('settings')} admin={me.user.role === 'admin'} onSignOut={() => void signOut()} />,
    about: <AboutCard host={siteName(env.location.host)} github={github} />,
  };
  const screens: NavScreen<PhoneScreen>[] = [
    { key: 'projects', label: DASH_LABELS.projects, icon: <Folder /> },
    { key: 'workspace', label: DASH_LABELS.workspace, icon: <Dns />, note: me && ((me.usage && me.usage.level !== 'ok') || me.workspace.outdated || me.workspace.status === 'failed') ? 'needs a look' : undefined },
    ...(publish ? [{ key: 'publishing' as const, label: DASH_LABELS.publishing, icon: <Public /> }] : []),
    { key: 'settings', label: DASH_LABELS.settings, icon: <Settings /> },
  ];

  return (
    <Page>
      <Header screen={phone && screen !== 'projects' ? DASH_LABELS[screen] : undefined} login={me?.user.login ?? login} onSignOut={signedOut || (phone && me) ? undefined : () => void signOut()}>
        {cards ? <PhoneLayoutButton /> : null}
        {!phone && me?.user.role === 'admin' ? (
          <Button size="small" color="inherit" startIcon={<AdminPanel fontSize="small" />} href={ADMIN_PATH}>
            Admin
          </Button>
        ) : null}
      </Header>
      <Box component="main" sx={phone ? { ...phoneMain, pb: navSpace(screen === 'projects') } : { maxWidth: 1240, mx: 'auto', px: { xs: 2, md: 3 }, py: 3 }}>
        {signedOut ? (
          <Alert severity="info">You are signed out — taking you to the sign-in…</Alert>
        ) : !me || !cards ? (
          loadError ? (
            <Alert
              severity="error"
              action={
                <Button color="inherit" size="small" onClick={() => void load()}>
                  Try again
                </Button>
              }
            >
              Could not load your dashboard: {loadError.message}
              {loadError.hint ? <Box sx={{ mt: 0.5 }}>{loadError.hint}</Box> : null}
            </Alert>
          ) : (
            <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', py: 6, justifyContent: 'center' }}>
              <CircularProgress size={18} />
              <Typography color="text.secondary">Loading your dashboard…</Typography>
            </Stack>
          )
        ) : (
          <>
            {phone ? null : (
              <Box sx={{ mb: 2.5 }}>
                <Typography component="h1" sx={{ fontSize: 22, fontWeight: 600 }}>
                  {me.user.name ? `Hello, ${me.user.name}` : `Hello, ${me.user.login}`}
                </Typography>
                <Typography color="text.secondary" sx={{ fontSize: 13 }}>
                  {say('Your halugraph projects on ')}{siteName(env.location.host)}.
                </Typography>
              </Box>
            )}
            <AssistantNotices assistants={assistants} now={now} canChangePassword={me.passwordChange === true} onShow={() => setScreen('settings')} />
            <Stack spacing={1} sx={{ mb: notices.length || me.workspace.outdated ? 2 : 0, ...(phone && screen !== 'projects' && screen !== 'workspace' ? { display: 'none' } : {}) }}>
              {notices.map((n) => (
                <Alert key={n} severity="warning" data-testid="notice">
                  {n}
                </Alert>
              ))}
              {me.workspace.outdated ? (
                <Alert
                  severity="info"
                  data-testid="outdated"
                  action={
                    <Button color="inherit" size="small" onClick={() => void restart()} disabled={wsBusy}>
                      {DASH_LABELS.restartWorkspace}
                    </Button>
                  }
                >
                  {say('halugraph was updated — restart your workspace to use the new version. Open terminals and agents end.')}
                </Alert>
              ) : null}
            </Stack>
            {/* one tree for both forms: what is typed in a card stays when the form changes */}
            <Box sx={phone ? phoneCards : { display: 'grid', gridTemplateColumns: { xs: '1fr', lg: 'minmax(0, 2fr) minmax(320px, 1fr)' }, gap: 2, alignItems: 'start' }}>
              <Slot on={!phone || screen === 'projects'}>{cards.projects}</Slot>
              <Box sx={phone ? { display: 'contents' } : { display: 'flex', flexDirection: 'column', gap: 2 }}>
                {(phone ? PHONE_ORDER : DESKTOP_ORDER).map((k) => (cards[k] ? <Slot key={k} on={!phone || SCREEN_OF[k] === screen}>{cards[k]}</Slot> : null))}
              </Box>
            </Box>
          </>
        )}
      </Box>
      {me && phone ? (
        <PhoneNav
          screens={screens}
          current={screen}
          onChange={setScreen}
          action={
            screen === 'projects' ? (
              <Fab variant="extended" color="primary" onClick={actions.onNew} disabled={atLimit} sx={{ height: 52, px: 2.5, gap: 1, fontSize: 16, fontWeight: 600, textTransform: 'none', '&.Mui-disabled': { bgcolor: 'hlg.input' } }}>
                <Add />
                {DASH_LABELS.newProject}
              </Fab>
            ) : null
          }
        />
      ) : null}
      {me ? (
        <>
          <NewProjectDialog
            open={dialog?.kind === 'new'}
            taken={slugs}
            login={me.user.login}
            templates={me.projectTemplates ?? NO_TEMPLATES}
            maxZipUploadBytes={me.user.limits.maxZipUploadBytes}
            onClose={() => setDialog(null)}
            onStarted={(op, slug) => trackOp(op, `Creating ${slug}`)}
            onCreated={(project, slug) => {
              // a create from a template the dialog followed to its end (spec §13.8)
              toast(`Created ${project?.slug ?? slug}`, 'success', project ? { action: { label: DASH_LABELS.open, href: project.url } } : undefined);
              void load();
            }}
          />
          <ImportDialog
            open={github && dialog?.kind === 'import'}
            login={me.user.login}
            githubAuthorized={me.githubAuthorized}
            installUrl={me.githubInstallUrl}
            taken={slugs}
            onClose={() => setDialog(null)}
            onStarted={(op, slug) => trackOp(op, `Importing ${slug}`)}
          />
          <RenameDialog
            project={dialog?.kind === 'rename' ? dialogProject : null}
            taken={slugs}
            publish={publish}
            onClose={() => setDialog(null)}
            onRenamed={(p) => {
              if (dialogProject) replaceProject(p, dialogProject.slug);
              void load();
            }}
          />
          <TrashDialog
            project={dialog?.kind === 'trash' ? dialogProject : null}
            publish={publish}
            onClose={() => setDialog(null)}
            onTrashed={(slug) => {
              setMe((m) => (m ? { ...m, projects: m.projects.filter((p) => p.slug !== slug) } : m));
              toast(`Moved ${slug} to the trash`, 'success');
              void load();
            }}
          />
          <PreviewDialog
            project={dialog?.kind === 'preview' ? dialogProject : null}
            publishing={publish !== undefined}
            onClose={() => setDialog(null)}
            onRotated={(p) => {
              if (dialogProject) replaceProject(p, dialogProject.slug);
              void load();
            }}
          />
          {publish ? (
            <SiteDialog
              project={dialog?.kind === 'site' ? dialogProject : null}
              publish={publish}
              running={dialog?.kind === 'site' && ops.some((o) => !o.warnings && o.kind === 'publish' && o.slug === dialog.slug)}
              onClose={() => setDialog(null)}
              onChanged={(info) => {
                if (info) setMe((m) => (m ? withPublish(m, info) : m));
                void load();
              }}
              onUnpublished={(info, slug) => {
                setDialog(null);
                unpublished(info, slug);
              }}
              onHide={(op, slug) => trackOp(op, `Publishing ${slug}`, slug)}
              onRestart={() => void restart()}
              onPreview={(p) => setDialog({ kind: 'preview', slug: p.slug })}
            />
          ) : null}
          {dialog?.kind === 'download' && dialogProject ? (
            // (M7, zip; spec §13.15) the dialog the hosted project page shows too (src/ui/cloud/zip/)
            <ZipDownloadDialog
              key={dialogProject.id}
              open
              title={zipDashboardTitle(dialogProject.slug)}
              checkingText={me.workspace.status === 'running' ? ZIP_TEXT.counting : ZIP_TEXT.starting}
              check={() => api.downloadCheck(dialog.slug)}
              mint={(history) => api.download(dialog.slug, history)}
              onClose={() => setDialog(null)}
              onStarted={(file) => {
                setDialog(null);
                toast(zipDownloadingText(file), 'info');
              }}
            />
          ) : null}
          <TargetDialog
            project={github && dialog?.kind === 'target' ? dialogProject : null}
            choose={dialog?.kind === 'target' && dialog.choose === true}
            login={me.user.login}
            githubAuthorized={me.githubAuthorized}
            installUrl={me.githubInstallUrl}
            onClose={() => setDialog(null)}
            onChanged={(p) => {
              if (dialogProject) replaceProject(p, dialogProject.slug);
              void load();
            }}
          />
        </>
      ) : null}
    </Page>
  );
}
