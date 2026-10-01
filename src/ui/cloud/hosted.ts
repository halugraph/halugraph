/**
 * *(M7, spec §13.1, §13.6)* The project's place in the cloud: `ProjectInfo.hosted` (present only behind the
 * gateway). Components word their hints for the cloud with {@link useHosted}; links out of the project page
 * (sign in again, the dashboard) go through {@link signInHref} / {@link dashboardHref}, which only accept URLs on
 * the page's own origin — the info comes from the project server inside the workspace, which is untrusted, and a
 * `javascript:` or foreign link must never be offered on the main origin.
 */
import type { HostedInfo, ProjectInfo } from '../../shared/types';
import { CLOUD_PREFIX } from '../../shared/cloudApi';
import { appBase } from '../api/base';
import { useStore } from '../state/store';

const HOSTED_FIELDS = ['publicUrl', 'basePath', 'storageScope', 'login', 'project', 'dashboardUrl', 'signInUrl', 'version'] as const;

/** The project's hosted info when present and well-formed (the object itself), else null (local mode). */
export function hostedOf(project: ProjectInfo | null | undefined): HostedInfo | null {
  const h: unknown = project?.hosted;
  if (typeof h !== 'object' || h === null || Array.isArray(h)) return null;
  const rec = h as Record<string, unknown>;
  return HOSTED_FIELDS.every((k) => typeof rec[k] === 'string') ? (h as HostedInfo) : null;
}

/** The hosted info of the loaded project, or null (local mode, or not loaded yet). Stable identity. */
export function useHosted(): HostedInfo | null {
  return useStore((s) => hostedOf(s.server?.project));
}

/** The hosted info right now (for commands and flows). */
export function currentHosted(): HostedInfo | null {
  return hostedOf(useStore.getState().server?.project);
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

/** Where "Sign in again" goes: `hosted.signInUrl` on this origin, else the gateway's login for this page. */
export function signInHref(hosted: HostedInfo | null, page: PageLike = currentPage()): string {
  const given = sameOriginHref(hosted?.signInUrl, page);
  if (given) return given;
  const ret = `${appBase({ pathname: page.pathname })}/`;
  return `${page.origin}${CLOUD_PREFIX}/auth/login?return=${encodeURIComponent(ret)}`;
}

/** The user's dashboard: `hosted.dashboardUrl` on this origin, else `/<login>/` from the page path. */
export function dashboardHref(hosted: HostedInfo | null, page: PageLike = currentPage()): string {
  const given = sameOriginHref(hosted?.dashboardUrl, page);
  if (given) return given;
  const login = page.pathname.split('/')[1] ?? '';
  return `${page.origin}/${login ? `${login}/` : ''}`;
}
