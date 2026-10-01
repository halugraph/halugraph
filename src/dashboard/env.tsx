/**
 * What the dashboard needs from the browser, injected so tests run without one: the API client, navigation,
 * the clock, the clipboard and polling intervals. `browserEnv()` is the real thing (main.tsx).
 */
import { createContext, useContext, type ReactNode } from 'react';
import { createCloudApi, type CloudApi } from './api';
import { signInUrl } from './route';

export interface DashEnv {
  api: CloudApi;
  /** Go to another page (`location.assign`). */
  navigate(url: string): void;
  /** Replace this page (`location.replace`), e.g. after a GitHub rename changed the login. */
  replace(url: string): void;
  /** The page's own location. */
  location: { pathname: string; search: string; host: string };
  now(): number;
  copy(text: string): Promise<boolean>;
  /** Operation polling (default 1 s). */
  pollIntervalMs: number;
  /** Refresh of the dashboard data while the page is visible (default 15 s; 0 = never). */
  refreshIntervalMs: number;
}

const EnvContext = createContext<DashEnv | null>(null);

export function DashEnvProvider({ env, children }: { env: DashEnv; children: ReactNode }) {
  return <EnvContext.Provider value={env}>{children}</EnvContext.Provider>;
}

export function useDashEnv(): DashEnv {
  const env = useContext(EnvContext);
  if (!env) throw new Error('useDashEnv outside DashEnvProvider');
  return env;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // permission denied: the legacy way below
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  try {
    ta.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

export interface EnvOptions {
  fetch?: typeof fetch;
  location: DashEnv['location'];
  /** `location.assign`. */
  assign(url: string): void;
  /** `location.replace`. */
  replace(url: string): void;
  now?: () => number;
  copy?: (text: string) => Promise<boolean>;
}

/** An environment; a 401 from any call sends the browser to the sign-in (once), back to this page. */
export function createEnv(o: EnvOptions): DashEnv {
  let leaving = false;
  return {
    api: createCloudApi({
      fetch: o.fetch,
      onSignedOut: () => {
        if (leaving) return;
        leaving = true;
        o.assign(signInUrl(o.location.pathname + o.location.search));
      },
    }),
    navigate: (url) => o.assign(url),
    replace: (url) => o.replace(url),
    location: o.location,
    now: o.now ?? (() => Date.now()),
    copy: o.copy ?? copyToClipboard,
    pollIntervalMs: 1000,
    refreshIntervalMs: 15_000,
  };
}

/** The real browser environment (main.tsx). */
export function browserEnv(): DashEnv {
  const loc = window.location;
  return createEnv({
    location: { pathname: loc.pathname, search: loc.search, host: loc.host },
    assign: (url) => loc.assign(url),
    replace: (url) => loc.replace(url),
  });
}
