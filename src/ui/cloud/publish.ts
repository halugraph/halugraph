/**
 * *(Publishing, spec §13.13 "UI: the hosted project page")* Publish a build of this project to the user's host on the
 * publish domain (`https://<login>.<publish_domain>/<slug>/`): the state behind `PublishButton`, `PublishDialog`, the
 * status bar's `status-site` and the palette command `cloud.publish`.
 *
 * **Gateway facts only.** Whether Publish exists, the user's host, the limits, the problem and the sites come from the
 * gateway's own `GET /_/api/me` (`useCloudMe`), never from `HostedInfo` (the workspace's answer; its `publishUrl` is
 * for the App node's link previews). Which project this is comes from the page's path (`pageProject`). The builds the
 * dialog offers are the project's compile records; the page always sends the compile id it shows, never `latest`.
 *
 * **Flows** (the pattern of `restart.ts`; never throw — failures go to the dialog and a toast):
 * - {@link publishProject}: `POST /_/api/projects/<slug>/publish`, then the operation is polled; its `progress` shows in
 *   the dialog and in a progress toast that keeps polling when the dialog is closed; the result is the toast
 *   "Published <slug> at <url>" (**Open**, **Copy link**) or the failure's message and hint (**Restart workspace** on
 *   `outdated`, **Rotate preview link** on `preview-link`); a 404 on the poll means the gateway restarted;
 * - {@link unpublishSite} (confirmed first; *(featured, spec §13.16)* a featured work's confirmation adds
 *   `FEATURED_TEXT.unpublish`: it leaves the Featured page for good), {@link setDefaultSite} (applied at once, errors
 *   inline), {@link rotatePreviewLink} (the existing rotate route, confirmed first).
 *
 * `refreshMe()` runs after every publish, unpublish or default change. After the session ended every flow refuses
 * (`refuseAfterSessionEnd`).
 */
import { useMemo } from 'react';
import { create } from 'zustand';
import type { CloudMeResponse, CloudProject, CloudPublishInfo, CloudSite, PublishProblemCode } from '../../shared/cloudApi';
import { compareCompileIdTexts, isCompileIdText } from '../../shared/compileIds';
import { FEATURED_TEXT } from '../../shared/featured';
import type { CompileRecord } from '../../shared/types';
import { isHostedPage, ApiRequestError } from '../api/client';
import { copyText } from '../components/CopyButton';
import { safeHttpUrl } from '../state/safeUrl';
import { mdInlineCode } from '../state/mdText';
import { useStore } from '../state/store';
import { notify, showDialog, updateToast, type ToastAction } from '../state/ui';
import { cloudApi, operationOf, type CloudClient } from './client';
import { currentHosted, pageProject, useHostedPage } from './hosted';
import { restartWorkspace } from './restart';
import { SESSION_END_TEXT, refuseAfterSessionEnd, sessionEnded, useCloudSession, type SessionEnd } from './session';
import { isCloudPublishInfo, isCloudSite, refreshMe, useCloudMe } from './usage';
import { say } from '../brand';

/** The toasts' title. */
export const PUBLISH_TITLE = 'Publish';
/** Between two polls of the publish operation (ms). */
export const PUBLISH_POLL_MS = 1000;
/** Consecutive failed polls before giving up (the gateway or the network is gone). */
const MAX_POLL_ERRORS = 30;
/**
 * The whole wait for a publish (ms), from the request: the gateway bounds one by the workspace start (3 min) and the
 * copy (at most 20 min), so a wait longer than this means the answer is lost.
 */
export const PUBLISH_TIMEOUT_MS = 30 * 60 * 1000;

const MIB = 2 ** 20;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Every sentence of the hosted project page's publishing UI (spec §13.13 "UI: the hosted project page"). */
export const PUBLISH_TEXT = {
  buttonLabel: 'Publish',
  /** The button's tooltip, not published. */
  notPublished: (url: string) => `Publish a build of this project at ${url}`,
  /** The button's tooltip, published. */
  published: (url: string, id: string) => `Published at ${url} (build ${id}) — republish, change or unpublish`,
  running: 'Publishing…',
  title: (slug: string) => `Publish ${slug}`,
  titlePublished: (slug: string) => `Published: ${slug}`,
  intro: 'Publishing copies a build of this project to a public address, where anyone can open it. It stays up while your workspace sleeps, until you unpublish it.',
  shared: (host: string) =>
    `All your published projects share ${host}: a script in one can read what the others keep in visitors' browsers. They are listed at that address unless you choose a default. Published sites keep no cookies.`,
  address: 'Address',
  build: 'Build',
  buildOption: (id: string, ago: string, latest: boolean) => `${id}${ago ? ` · ${ago}` : ''}${latest ? ' (latest)' : ''}`,
  makeDefault: 'Make this my default site',
  defaultAlso: (siteUrl: string) => `Also at ${siteUrl}`,
  defaultReplaces: (other: string, siteUrl: string) => `Replaces ${other} at ${siteUrl}`,
  shadowWarning: (slug: string, siteUrl: string, defaultSlug: string) => `Publishing ${slug} hides /${slug}/ of your default site at ${siteUrl} (it stays at /${defaultSlug}/${slug}/).`,
  limits: (mb: number, files: number) => `Up to ${mb} MB and ${files} files. Files and folders whose names start with “.” are left out. Use relative paths in the build, as the preview does.`,
  cancel: 'Cancel',
  close: 'Close',
  submit: 'Publish',
  noBuild: 'Compile first: there is no successful build to publish.',
  progressToast: (slug: string) => `Publishing ${slug}…`,
  done: (slug: string, url: string) => `Published ${slug} at ${url}`,
  open: 'Open',
  copyLink: 'Copy link',
  copied: 'Link copied',
  copyFailed: 'Could not copy — select the text and press Ctrl+C instead.',
  restarted: say('halugraph restarted during the publish — publish again.'),
  restartWorkspace: 'Restart workspace',
  rotatePreview: 'Rotate preview link',
  facts: (id: string, ago: string, files: number, size: string, skipped: number) =>
    `Build ${id} · published ${ago} · ${plural(files, 'file', 'files')}, ${size}${skipped > 0 ? ` · ${plural(skipped, 'hidden file', 'hidden files')} left out` : ''}`,
  shadowed: (siteUrl: string, names: readonly string[], slug: string) =>
    `On ${siteUrl} these paths of this site are hidden by your other published projects: ${names.map((n) => `/${n}/`).join(', ')}. They still work under /${slug}/.`,
  republish: 'Republish',
  republishLatest: 'Republish latest build',
  newer: (id: string) => `A newer build (${id}) exists.`,
  unpublish: 'Unpublish…',
  unpublishTitle: (slug: string) => `Unpublish ${slug}?`,
  /** `url` is already Markdown (an inline code span). */
  unpublishBody: (urlMd: string) => `${urlMd} stops working at once. Your project and its builds are not changed.`,
  unpublishAction: 'Unpublish',
  unpublished: (slug: string) => `Unpublished ${slug}`,
  rotateTitle: 'Rotate the preview link?',
  /** The dashboard's rotate confirmation, word for word (src/dashboard/ProjectDialogs.tsx `ROTATE_PREVIEW_TEXT`). */
  rotateBody: 'The current link stops working at once, also in tabs that have it open. If the project is running it restarts, so the Preview panel uses the new link.',
  rotateThen: 'Then publish again: a build that names the old address can be published once it no longer works.',
  rotateAction: 'Rotate',
  rotated: 'The preview link was rotated — publish again.',
  stopped: 'Stopped waiting for the publish.',
  lost: say('halugraph did not answer during the publish.'),
  timedOut: 'The publish did not finish within 30 minutes.',
  reloadHint: 'Reload the page to see whether it was published.',
  failed: 'The publish failed.',
  statusLabel: 'Published',
  statusTooltip: (url: string, id: string) => `Published at ${url} (build ${id})`,
} as const;

// -------------------------------------------------------------------------------------------- state

/** A publish of this project in progress. */
export interface PublishRun {
  slug: string;
  /** The operation, once the gateway accepted the publish. */
  opId: string | null;
  /** The operation's `progress` ("Copying files: 120 of 840 (12 of 45 MB)…"). */
  progress: string | null;
}

/** Why the last publish failed (the gateway's code, message and hint; or the page's own sentence). */
export interface PublishFailure {
  code: string;
  message: string;
  hint?: string;
}

export interface PublishState {
  /** The Publish dialog is open. */
  open: boolean;
  /** The build chosen in the dialog (null: the newest). */
  build: string | null;
  /** The not-published dialog's **Make this my default site**. */
  makeDefault: boolean;
  running: PublishRun | null;
  failure: PublishFailure | null;
  /** The default switch, an unpublish or a rotation waiting for the gateway. */
  pending: 'default' | 'unpublish' | 'rotate' | null;
  /** The default switch's or the unpublish's error, shown in the dialog. */
  inlineError: string | null;
}

const INITIAL: PublishState = { open: false, build: null, makeDefault: false, running: null, failure: null, pending: null, inlineError: null };

export const usePublish = create<PublishState>()(() => ({ ...INITIAL }));

// -------------------------------------------------------------------------------------------- view

/** What the button, the dialog, the status item and the command show, from the gateway's facts. */
export interface PublishView {
  login: string;
  slug: string;
  info: CloudPublishInfo;
  /** This project in `me.projects` (null when the answer does not list it yet). */
  project: CloudProject | null;
  /** This project's site (null: not published). */
  site: CloudSite | null;
  /** The user's host, "https://skmp.halugraph.cc/"; null when the login cannot publish. */
  siteUrl: string | null;
  /** The user's origin, "https://skmp.halugraph.cc". */
  host: string | null;
  /** This project's address there, "https://skmp.halugraph.cc/neon-synth/" (published or not). */
  address: string | null;
  problem: { code: PublishProblemCode; text: string } | null;
  /** Why Publish is off (the session ended, the problem, a publish running), or null. */
  blocker: string | null;
  /** A publish of this project runs. */
  running: boolean;
  /** The button's tooltip. */
  tooltip: string;
}

/**
 * The view of the page `page` (`pageProject()`), or null when Publish is not there at all: no hosted page, no answer
 * from the gateway, publishing off (`me.publish` absent — whatever `HostedInfo` says), not a project page, or a
 * malformed answer (no user host and no problem).
 */
export function publishViewOf(
  me: CloudMeResponse | null,
  hostedPage: boolean,
  page: { login: string; slug: string } | null,
  ended: SessionEnd | null,
  run: PublishRun | null,
): PublishView | null {
  if (!hostedPage || !me || !page || !isCloudPublishInfo(me.publish)) return null;
  const info = me.publish;
  const problem = info.problem ?? null;
  const siteUrl = typeof info.siteUrl === 'string' && info.siteUrl !== '' ? info.siteUrl.replace(/\/*$/, '/') : null;
  if (!siteUrl && !problem) return null;
  const project = (Array.isArray(me.projects) ? me.projects : []).find((p) => p?.slug === page.slug) ?? null;
  const site = project
    ? (info.sites.find((s) => s.projectId === project.id) ?? null)
    : (info.sites.find((s) => s.slug === page.slug && s.notServed !== 'project-gone') ?? null);
  const address = siteUrl ? `${siteUrl}${page.slug}/` : null;
  const running = run !== null && run.slug === page.slug;
  const blocker = ended ? SESSION_END_TEXT[ended].title : problem ? problem.text : running ? PUBLISH_TEXT.running : null;
  const shown = site?.url ?? address ?? '';
  return {
    login: page.login,
    slug: page.slug,
    info,
    project,
    site,
    siteUrl,
    host: siteUrl ? siteUrl.replace(/\/+$/, '') : null,
    address,
    problem,
    blocker,
    running,
    tooltip: blocker ?? (site ? PUBLISH_TEXT.published(shown, site.compile) : PUBLISH_TEXT.notPublished(shown)),
  };
}

/** The view right now (flows and commands). */
export function currentPublishView(): PublishView | null {
  const hostedPage = currentHosted() !== null || isHostedPage();
  return publishViewOf(useCloudMe.getState().me, hostedPage, pageProject(), useCloudSession.getState().ended, usePublish.getState().running);
}

/** The view, following the stores (components). */
export function usePublishView(): PublishView | null {
  const me = useCloudMe((s) => s.me);
  const hostedPage = useHostedPage();
  const ended = useCloudSession((s) => s.ended);
  const running = usePublish((s) => s.running);
  const path = typeof window !== 'undefined' ? window.location.pathname : '/';
  return useMemo(() => publishViewOf(me, hostedPage, pageProject(), ended, running), [me, hostedPage, ended, running, path]);
}

/** Whether the command `cloud.publish` exists here (the button's visibility). */
export function publishVisible(): boolean {
  return currentPublishView() !== null;
}

/** Whether the command `cloud.publish` can run now (the button's enablement). */
export function publishEnabled(): boolean {
  const v = currentPublishView();
  return v !== null && v.blocker === null;
}

/**
 * The builds the dialog offers: the succeeded compiles with a compile id, newest first — by finish time, ties by id
 * (`newestSucceeded`'s rule, so the first one is what `latest` means).
 */
export function publishableBuilds(compiles: readonly CompileRecord[] | null | undefined): CompileRecord[] {
  return (compiles ?? [])
    .filter((c) => c.state === 'succeeded' && isCompileIdText(c.id) && (c.finishedAt === undefined || typeof c.finishedAt === 'string'))
    .sort((a, b) => {
      const fa = a.finishedAt ?? '';
      const fb = b.finishedAt ?? '';
      if (fa !== fb) return fa < fb ? 1 : -1;
      return compareCompileIdTexts(b.id, a.id);
    });
}

// -------------------------------------------------------------------------------------------- flows

export interface PublishDeps {
  client?: CloudClient;
  sleep?: (ms: number) => Promise<void>;
  /** The clock of the overall limit (ms). */
  now?: () => number;
  /** Open a site in a new tab (default: `window.open(url, '_blank', 'noopener')`). */
  open?: (url: string) => void;
  copy?: (text: string) => Promise<boolean>;
  /** **Restart workspace** (default: the existing flow, `restart.ts`). */
  restart?: () => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const defaultOpen = (url: string) => {
  window.open(url, '_blank', 'noopener');
};

/** A refusal's text: "message — hint". */
function errorText(e: unknown): string {
  if (e instanceof ApiRequestError) return e.body.hint ? `${e.body.error} — ${e.body.hint}` : e.body.error;
  return e instanceof Error ? e.message : String(e);
}

/** A refusal as a failure: the gateway's code, message and hint. */
function failureOf(e: unknown): PublishFailure {
  if (e instanceof ApiRequestError) return { code: e.body.code ?? 'failed', message: e.body.error, ...(e.body.hint ? { hint: e.body.hint } : {}) };
  return { code: 'failed', message: e instanceof Error ? e.message : String(e) };
}

/** Put a `{publish}` answer of the gateway into `me` at once (the refresh that follows confirms it). */
function mergePublish(answer: unknown): void {
  const info = typeof answer === 'object' && answer !== null ? (answer as { publish?: unknown }).publish : undefined;
  const me = useCloudMe.getState().me;
  if (me && isCloudPublishInfo(info)) useCloudMe.setState({ me: { ...me, publish: info } });
}

/** Open the Publish dialog with the newest build chosen. Nothing after the session ended or while Publish is off. */
export function openPublishDialog(): void {
  if (refuseAfterSessionEnd()) return;
  const view = currentPublishView();
  if (!view || view.blocker !== null) return;
  const newest = publishableBuilds(useStore.getState().server?.compiles)[0]?.id ?? null;
  usePublish.setState({ open: true, build: newest, makeDefault: false, failure: null, inlineError: null });
}

export function closePublishDialog(): void {
  usePublish.setState({ open: false });
}

export function setPublishBuild(id: string): void {
  usePublish.setState({ build: id });
}

export function setPublishMakeDefault(on: boolean): void {
  usePublish.setState({ makeDefault: on });
}

/** The actions a failure offers (dialog and toast). */
export function failureActions(code: string, deps: PublishDeps = {}): ToastAction[] {
  if (code === 'outdated')
    return [
      {
        label: PUBLISH_TEXT.restartWorkspace,
        run: () => {
          closePublishDialog();
          void (deps.restart ?? restartWorkspace)();
        },
      },
    ];
  if (code === 'preview-link') return [{ label: PUBLISH_TEXT.rotatePreview, run: () => void rotatePreviewLink(deps) }];
  return [];
}

/**
 * Publish the build `compile` (a compile id — the one the dialog shows; anything else, `latest` included, is never
 * sent) of this project, optionally as the default; then poll until it ends. One at a time. Never throws.
 */
export async function publishProject(compile: string, makeDefault: boolean, deps: PublishDeps = {}): Promise<void> {
  const client = deps.client ?? cloudApi;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => Date.now());
  if (refuseAfterSessionEnd()) return;
  const view = currentPublishView();
  if (!view || view.blocker !== null || !isCompileIdText(compile)) return;
  const { slug } = view;
  const started = now();
  usePublish.setState({ running: { slug, opId: null, progress: null }, failure: null, inlineError: null });
  const progressText = PUBLISH_TEXT.progressToast(slug);
  const toast = notify(progressText, 'info', { title: PUBLISH_TITLE, progress: true });

  const fail = (f: PublishFailure, level: 'error' | 'warning' = 'error') => {
    usePublish.setState({ running: null, failure: f });
    const actions = failureActions(f.code, { ...deps, client });
    updateToast(toast, { progress: false, level, message: f.hint ? `${f.message}\n${f.hint}` : f.message, actions });
  };
  const succeed = (site: CloudSite | null) => {
    usePublish.setState({ running: null, failure: null });
    const url = site?.url ?? view.address ?? '';
    const safe = url ? safeHttpUrl(url) : null;
    const open = deps.open ?? defaultOpen;
    const copy = deps.copy ?? copyText;
    const actions: ToastAction[] = [];
    if (safe) actions.push({ label: PUBLISH_TEXT.open, run: () => open(safe) });
    if (url)
      actions.push({
        label: PUBLISH_TEXT.copyLink,
        run: () =>
          void copy(url).then((ok) => {
            notify(ok ? PUBLISH_TEXT.copied : PUBLISH_TEXT.copyFailed, ok ? 'info' : 'error', { title: PUBLISH_TITLE });
          }),
      });
    updateToast(toast, { progress: false, level: 'success', message: PUBLISH_TEXT.done(slug, url), actions });
  };

  try {
    let id: string;
    try {
      const op = operationOf(await client.publish(slug, { compile, makeDefault }));
      if (!op) throw new Error(say('unexpected answer from halugraph'));
      id = op.id;
    } catch (e) {
      fail(failureOf(e));
      return;
    }
    usePublish.setState((s) => (s.running ? { running: { ...s.running, opId: id } } : s));
    let errors = 0;
    while (!sessionEnded()) {
      await sleep(PUBLISH_POLL_MS);
      if (sessionEnded()) break;
      if (now() - started >= PUBLISH_TIMEOUT_MS) {
        fail({ code: 'failed', message: PUBLISH_TEXT.timedOut, hint: PUBLISH_TEXT.reloadHint }, 'warning');
        return;
      }
      let op;
      try {
        op = operationOf(await client.operation(id));
        errors = 0;
      } catch (e) {
        if (e instanceof ApiRequestError && e.status === 404) {
          fail({ code: 'restarted', message: PUBLISH_TEXT.restarted });
          return;
        }
        if (++errors >= MAX_POLL_ERRORS) {
          fail({ code: 'failed', message: PUBLISH_TEXT.lost, hint: PUBLISH_TEXT.reloadHint });
          return;
        }
        continue;
      }
      if (!op) continue;
      if (op.state === 'running') {
        const progress = typeof op.progress === 'string' && op.progress !== '' ? op.progress : null;
        if (progress !== usePublish.getState().running?.progress) {
          usePublish.setState((s) => (s.running ? { running: { ...s.running, progress } } : s));
          updateToast(toast, { message: progress ? `${progressText}\n${progress}` : progressText });
        }
        continue;
      }
      if (op.state === 'done') {
        const site = 'site' in op && isCloudSite(op.site) ? op.site : null;
        succeed(site);
        return;
      }
      const err = op.error;
      fail(err && typeof err.message === 'string' ? { code: typeof err.code === 'string' ? err.code : 'failed', message: err.message, ...(typeof err.hint === 'string' ? { hint: err.hint } : {}) } : { code: 'failed', message: PUBLISH_TEXT.failed });
      return;
    }
    usePublish.setState({ running: null });
    updateToast(toast, { progress: false, level: 'info', message: PUBLISH_TEXT.stopped });
  } finally {
    await refreshMe(client);
  }
}

/** **Unpublish…**: ask, then unpublish this project's site. Errors inline. Never throws. */
export async function unpublishSite(deps: PublishDeps = {}): Promise<void> {
  const client = deps.client ?? cloudApi;
  if (refuseAfterSessionEnd()) return;
  const view = currentPublishView();
  const site = view?.site;
  if (!view || !site) return;
  const url = site.url ?? view.address ?? '';
  // (featured, spec §13.16) PUBLISH_TEXT is unchanged: the Featured works sentence is FEATURED_TEXT's, as on the dashboard
  const featured = site.featured ? ` ${FEATURED_TEXT.unpublish(view.info.domain)}` : '';
  const res = await showDialog({
    title: PUBLISH_TEXT.unpublishTitle(view.slug),
    markdown: `${PUBLISH_TEXT.unpublishBody(mdInlineCode(url))}${featured}`,
    actions: [PUBLISH_TEXT.cancel, PUBLISH_TEXT.unpublishAction],
  });
  if (res.action !== PUBLISH_TEXT.unpublishAction || refuseAfterSessionEnd()) return;
  usePublish.setState({ pending: 'unpublish', inlineError: null });
  try {
    mergePublish(await client.unpublishSite(site.projectId));
    notify(PUBLISH_TEXT.unpublished(view.slug), 'success', { title: PUBLISH_TITLE });
  } catch (e) {
    usePublish.setState({ inlineError: errorText(e) });
  } finally {
    usePublish.setState({ pending: null });
    await refreshMe(client);
  }
}

/** **Make this my default site** on a published project: applied at once; errors inline. Never throws. */
export async function setDefaultSite(on: boolean, deps: PublishDeps = {}): Promise<void> {
  const client = deps.client ?? cloudApi;
  if (refuseAfterSessionEnd()) return;
  const site = currentPublishView()?.site;
  if (!site) return;
  usePublish.setState({ pending: 'default', inlineError: null });
  try {
    mergePublish(await client.setDefaultSite(on ? site.projectId : null));
  } catch (e) {
    usePublish.setState({ inlineError: errorText(e) });
  } finally {
    usePublish.setState({ pending: null });
    await refreshMe(client);
  }
}

/**
 * **Rotate preview link** (a publish refused `preview-link`): ask, then the existing rotate route (§13.7) — the old
 * preview address stops working, so the same build can be published. Never throws.
 */
export async function rotatePreviewLink(deps: PublishDeps = {}): Promise<void> {
  const client = deps.client ?? cloudApi;
  if (refuseAfterSessionEnd()) return;
  const view = currentPublishView();
  if (!view) return;
  const res = await showDialog({
    title: PUBLISH_TEXT.rotateTitle,
    markdown: `${PUBLISH_TEXT.rotateBody}\n\n${PUBLISH_TEXT.rotateThen}`,
    actions: [PUBLISH_TEXT.cancel, PUBLISH_TEXT.rotateAction],
  });
  if (res.action !== PUBLISH_TEXT.rotateAction || refuseAfterSessionEnd()) return;
  usePublish.setState({ pending: 'rotate' });
  try {
    await client.rotatePreview(view.slug);
    usePublish.setState({ failure: null });
    notify(PUBLISH_TEXT.rotated, 'success', { title: PUBLISH_TEXT.rotatePreview });
  } catch (e) {
    const f = failureOf(e);
    notify(f.hint ? `${f.message}\n${f.hint}` : f.message, 'error', { title: PUBLISH_TEXT.rotatePreview });
  } finally {
    usePublish.setState({ pending: null });
  }
}

/** Test helper. */
export function resetPublishForTests(): void {
  usePublish.setState({ ...INITIAL }, true);
}
