/**
 * *(M7, spec §13.1, §13.6)* The project's place in the cloud: `ProjectInfo.hosted` (present only behind the
 * gateway). Components word their hints for the cloud with {@link useHosted}.
 *
 * `ProjectInfo.hosted` comes from the project server inside the user's workspace, which is untrusted (code run by a
 * compile can take it over). So nothing security-relevant follows it:
 * - links out of the project page are built from the page itself (spec §13.6 item 2): {@link signInHref}
 *   (`/_/auth/login?return=<appBase>/`) and {@link dashboardHref} (`/<login>/`, `?target=<slug>` for the push target
 *   picker) — `hosted.signInUrl` / `hosted.dashboardUrl` are never followed;
 * - whether the page runs behind the gateway is {@link useHostedPage}: the gateway-injected storage-scope meta OR
 *   `hosted` (the preview sandbox, spec §13.6 item 4, is on when either says so);
 * - *(auth: password)* whether Push runs in the workspace (no GitHub App) is {@link pushInWorkspace}: `hosted.push`
 *   OR the gateway's own `GET /_/api/me` `auth: password` — then a `github` part of `GitRemoteInfo` (which the
 *   workspace answers there) is never followed;
 * - *(Publishing, spec §13.13)* which project the publish routes name is {@link pageProject}: the page's own path.
 */
import type { HostedInfo, ProjectInfo } from '../../shared/types';
import { CLOUD_PREFIX } from '../../shared/cloudApi';
import { parseCloudPath } from '../../shared/cloudNames';
import { appBase } from '../api/base';
import { isHostedPage } from '../api/client';
import { useStore } from '../state/store';
import { useCloudMe } from './usage';

/**
 * *(spec §13.4)* Codex started by hand in a workspace: the line the hosted launcher types (`--sandbox
 * danger-full-access` — the container is the sandbox; Codex's own may not work in it). The connect card, tutorial
 * step 10 and docs/user/cloud.md name it.
 */
export const HOSTED_CODEX_LINE = 'codex --sandbox danger-full-access';

const HOSTED_FIELDS = ['publicUrl', 'basePath', 'storageScope', 'login', 'project', 'dashboardUrl', 'signInUrl', 'version'] as const;

/** The project's hosted info when present and well-formed (the object itself), else null (local mode). */
export function hostedOf(project: ProjectInfo | null | undefined): HostedInfo | null {
  const h: unknown = project?.hosted;
  if (typeof h !== 'object' || h === null || Array.isArray(h)) return null;
  const rec = h as Record<string, unknown>;
  return HOSTED_FIELDS.every((k) => typeof rec[k] === 'string') ? (h as HostedInfo) : null;
}

/** The hosted info of the loaded project, or null (local mode, or not loaded yet). Stable identity. For wording only. */
export function useHosted(): HostedInfo | null {
  return useStore((s) => hostedOf(s.server?.project));
}

/** The hosted info right now (for commands and flows). For wording only. */
export function currentHosted(): HostedInfo | null {
  return hostedOf(useStore.getState().server?.project);
}

/**
 * Whether this page runs behind the cloud gateway: the gateway's storage-scope meta is on the page, or the project
 * says it is hosted. Security decisions (the preview sandbox) use this, never `useHosted()` alone — the workspace
 * can leave `hosted` out.
 */
export function useHostedPage(): boolean {
  const hosted = useHosted() !== null;
  return hosted || isHostedPage();
}

/**
 * *(M7, auth: password, spec §13.8)* Push runs inside the workspace with the user's own credentials (no GitHub App):
 * the project says `hosted.push: 'workspace'`, or the gateway itself says `auth: password` (`GET /_/api/me`, which the
 * workspace cannot change). Then the push flows are local mode's, worded for the workspace, and a `github` part of
 * `GitRemoteInfo` — answered by the workspace there — is dropped.
 */
export function pushInWorkspace(): boolean {
  return currentHosted()?.push === 'workspace' || useCloudMe.getState().me?.auth === 'password';
}

/** The subset of `window.location` the link helpers need. */
export interface PageLike {
  origin: string;
  pathname: string;
}

const currentPage = (): PageLike => (typeof window !== 'undefined' ? window.location : { origin: 'http://localhost', pathname: '/' });

/** `url` as an absolute URL when it is on the page's origin (http(s)), else null. */
export function sameOriginHref(url: string | undefined, page: PageLike = currentPage()): string | null {
  if (!url) return null;
  try {
    const u = new URL(url, `${page.origin}/`);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === page.origin ? u.href : null;
  } catch {
    return null;
  }
}

/** The first `n` segments of the page's base path (`/<login>/<slug>` → ['<login>', '<slug>']), decoded where possible. */
function baseSegments(page: PageLike): string[] {
  return appBase({ pathname: page.pathname })
    .split('/')
    .filter((s) => s !== '')
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
}

/** Where "Sign in again" goes: the gateway's login, back to this page's base (`/_/auth/login?return=<appBase>/`). */
export function signInHref(page: PageLike = currentPage()): string {
  const ret = `${appBase({ pathname: page.pathname })}/`;
  return `${page.origin}${CLOUD_PREFIX}/auth/login?return=${encodeURIComponent(ret)}`;
}

/**
 * The user's dashboard: `/<login>/` (login = the first segment of the page's base path); with `target`, the push
 * target picker of this project (`/<login>/?target=<slug>`, slug = the second segment).
 */
export function dashboardHref(opts: { target?: boolean } = {}, page: PageLike = currentPage()): string {
  const [login, slug] = baseSegments(page);
  if (!login) return `${page.origin}/`;
  const query = opts.target && slug ? `?target=${encodeURIComponent(slug)}` : '';
  return `${page.origin}/${encodeURIComponent(login)}/${query}`;
}

/** What {@link openDashboard} needs of a window; `navigation` is missing in older browsers. */
export interface DashboardWindow {
  location: PageLike & { replace(url: string): void };
  navigation?: {
    readonly currentEntry: { readonly index: number } | null;
    entries(): { readonly key: string; readonly url: string | null }[];
    traverseTo(key: string): { committed: Promise<unknown>; finished: Promise<unknown> };
  };
}

/**
 * *(mobile first)* The arrow to the dashboard leads up and leaves no way back into the project: back to the dashboard the user came
 * from, else the dashboard in place of this page. So the browser's Back on the dashboard never opens the project again.
 */
export function openDashboard(win: DashboardWindow): void {
  const target = dashboardHref({}, win.location);
  const nav = win.navigation;
  const pathOf = (url: string | null) => (url === null ? null : new URL(url).pathname);
  // the steps within this page have its own URL
  const before = nav?.currentEntry ? nav.entries().slice(0, nav.currentEntry.index).reverse().find((e) => pathOf(e.url) !== win.location.pathname) : undefined;
  if (!nav || !before || pathOf(before.url) !== pathOf(target)) return win.location.replace(target);
  const went = nav.traverseTo(before.key);
  went.committed.catch(() => win.location.replace(target));
  went.finished.catch(() => {});
}

/**
 * *(Publishing, spec §13.13)* The project this page shows, `{login, slug}` of `/<login>/<slug>/…`, read from the page's
 * path with the gateway's own rule (`parseCloudPath`: lower case, a valid slug, the trailing slash) — never from
 * `HostedInfo`, which the workspace answers. Null off a project page (local mode, the dashboard, a path the gateway
 * would redirect).
 */
export function pageProject(page: PageLike = currentPage()): { login: string; slug: string } | null {
  const parsed = parseCloudPath(page.pathname);
  return parsed.kind === 'project' ? { login: parsed.login, slug: parsed.slug } : null;
}
