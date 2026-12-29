import { renderHook } from '@testing-library/react';
import { STORAGE_SCOPE_META } from '../../shared/api';
import type { HostedInfo } from '../../shared/types';
import { useStore } from '../state/store';
import { makeCloudMe, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { dashboardHref, hostedOf, openDashboard, pageProject, pushInWorkspace, sameOriginHref, signInHref, useHostedPage, type DashboardWindow } from './hosted';
import { useCloudMe } from './usage';

const PAGE = { origin: 'https://halugraph.com', pathname: '/skmp/my-synth/' };

describe('hostedOf', () => {
  it('is null in local mode', () => {
    expect(hostedOf(makeProject())).toBeNull();
    expect(hostedOf(null)).toBeNull();
    expect(hostedOf(undefined)).toBeNull();
  });
  it('returns the info itself (stable identity for selectors)', () => {
    const hosted = makeHosted();
    const project = makeProject({ hosted });
    expect(hostedOf(project)).toBe(hosted);
  });
  it('refuses a malformed info (an older or broken server)', () => {
    for (const bad of [{}, { ...makeHosted(), login: 3 }, { ...makeHosted(), signInUrl: null }, 'x', []] as unknown[]) {
      expect(hostedOf(makeProject({ hosted: bad as HostedInfo }))).toBeNull();
    }
  });
});

describe('links out of the project page (built from the page only: the hosted info comes from the untrusted workspace)', () => {
  it('sign in again: the gateway login, back to the page base', () => {
    expect(signInHref(PAGE)).toBe('https://halugraph.com/_/auth/login?return=%2Fskmp%2Fmy-synth%2F');
    expect(signInHref({ origin: 'https://halugraph.com', pathname: '/skmp/my-synth/index.html' })).toBe('https://halugraph.com/_/auth/login?return=%2Fskmp%2Fmy-synth%2F');
  });
  it('the dashboard: /<login>/, and /<login>/?target=<slug> for the push target picker', () => {
    expect(dashboardHref({}, PAGE)).toBe('https://halugraph.com/skmp/');
    expect(dashboardHref({ target: true }, PAGE)).toBe('https://halugraph.com/skmp/?target=my-synth');
    expect(dashboardHref({ target: true }, { origin: 'https://halugraph.com', pathname: '/skmp/' })).toBe('https://halugraph.com/skmp/');
    expect(dashboardHref({}, { origin: 'https://halugraph.com', pathname: '/' })).toBe('https://halugraph.com/');
  });
  it('(finding 16) a deeper page path still names the right login and project', () => {
    const deep = { origin: 'https://halugraph.com', pathname: '/skmp/my-synth/graphs/main' };
    expect(dashboardHref({ target: true }, deep)).toBe('https://halugraph.com/skmp/?target=my-synth');
  });
  it('percent-encoding of the page path is kept safe', () => {
    const odd = { origin: 'https://halugraph.com', pathname: '/sk%20mp/a%3Fb/' };
    expect(dashboardHref({ target: true }, odd)).toBe('https://halugraph.com/sk%20mp/?target=a%3Fb');
  });
  it('sameOriginHref accepts only http(s) on the page origin', () => {
    for (const bad of ['javascript:alert(1)', 'https://evil.example/_/auth/login', '//evil.example/x', 'data:text/html,x', 'https://halugraph.com.evil.example/']) {
      expect(sameOriginHref(bad, PAGE)).toBeNull();
    }
    expect(sameOriginHref('/skmp/', PAGE)).toBe('https://halugraph.com/skmp/');
  });
});

describe('useHostedPage (finding 15)', () => {
  afterEach(() => {
    document.head.querySelectorAll(`meta[name="${STORAGE_SCOPE_META}"]`).forEach((m) => m.remove());
    useStore.setState({ server: null });
  });
  const hostedPage = () => renderHook(() => useHostedPage()).result.current;
  it('is false in local mode', () => {
    expect(hostedPage()).toBe(false);
  });
  it('is true with the gateway meta even without (or with a malformed) hosted info', () => {
    const meta = document.createElement('meta');
    meta.name = STORAGE_SCOPE_META;
    meta.content = 'u1.p1';
    document.head.appendChild(meta);
    expect(hostedPage()).toBe(true);
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: { ...makeHosted(), login: 3 } as never }) }) });
    expect(hostedPage()).toBe(true);
  });
  it('is true with hosted info alone', () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted() }) }) });
    expect(hostedPage()).toBe(true);
  });
});

/**
 * *(M7, auth: password, spec §13.8)* Push runs in the workspace (no GitHub App): the project's `hosted.push`, or —
 * from the gateway itself, which the workspace cannot change — `GET /_/api/me` `auth: password`.
 */
describe('pushInWorkspace', () => {
  afterEach(() => {
    useStore.setState({ server: null });
    useCloudMe.setState({ me: null, error: null });
  });
  const hosted = (patch: Parameters<typeof makeHosted>[0] = {}) => useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted(patch) }) }) });

  it('is false locally and with the gateway pushing (auth: github, push absent or "gateway")', () => {
    expect(pushInWorkspace()).toBe(false);
    hosted();
    expect(pushInWorkspace()).toBe(false);
    hosted({ push: 'gateway' });
    expect(pushInWorkspace()).toBe(false);
    useCloudMe.setState({ me: makeCloudMe({ auth: 'github' }) });
    expect(pushInWorkspace()).toBe(false);
  });

  it("is true with hosted.push 'workspace'", () => {
    hosted({ push: 'workspace' });
    expect(pushInWorkspace()).toBe(true);
  });

  it("is true when the gateway says auth: password, whatever the workspace says (it may leave push out)", () => {
    hosted({ push: 'gateway' });
    useCloudMe.setState({ me: makeCloudMe({ auth: 'password' }) });
    expect(pushInWorkspace()).toBe(true);
  });
});

/**
 * *(Publishing, spec §13.13)* The project of this page — `/<login>/<slug>/…` — from the page's own path (the gateway's
 * `parseCloudPath` rule), never from `HostedInfo` (the workspace's answer). The publish routes use this slug.
 */
describe('pageProject', () => {
  const at = (pathname: string) => pageProject({ origin: 'https://halugraph.com', pathname });

  it('is the login and slug of a project page, also deeper inside it', () => {
    expect(at('/skmp/my-synth/')).toEqual({ login: 'skmp', slug: 'my-synth' });
    expect(at('/skmp/my-synth/index.html')).toEqual({ login: 'skmp', slug: 'my-synth' });
    expect(at('/skmp/my-synth/graphs/main')).toEqual({ login: 'skmp', slug: 'my-synth' });
    expect(at('/a-b_c1/x9/')).toEqual({ login: 'a-b_c1', slug: 'x9' });
  });

  it('is null off a project page: local mode, the dashboard, the gateway, a redirect, a bad path', () => {
    for (const p of ['/', '/index.html', '/skmp/', '/skmp', '/skmp/my-synth', '/_/dash/', '/_/x/y/', '/SKMP/my-synth/', '/skmp/My-Synth/', '/skmp/-x/', '/skmp/a%2Fb/', '/skmp/../x/', '//x/', '/skmp/con/']) {
      expect(at(p), p).toBeNull();
    }
  });

  it('reads the real page by default', () => {
    window.history.replaceState(null, '', '/skmp/neon-synth/');
    try {
      expect(pageProject()).toEqual({ login: 'skmp', slug: 'neon-synth' });
    } finally {
      window.history.replaceState(null, '', '/');
    }
    expect(pageProject()).toBeNull();
  });

  it('never follows HostedInfo (the workspace may claim another project)', () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted({ login: 'evil', project: 'other' }) }) }) });
    try {
      expect(at('/skmp/my-synth/')).toEqual({ login: 'skmp', slug: 'my-synth' });
    } finally {
      useStore.setState({ server: null });
    }
  });
});

describe('openDashboard', () => {
  const HOST = 'https://halugraph.example';
  function win(urls: string[] | null, index = (urls?.length ?? 1) - 1) {
    const replace = vi.fn();
    const traverseTo = vi.fn(() => ({ committed: Promise.resolve(), finished: Promise.resolve() }));
    const w: DashboardWindow = {
      location: { origin: HOST, pathname: '/ada/synth/', replace },
      ...(urls ? { navigation: { currentEntry: { index }, entries: () => urls.map((url, i) => ({ key: `k${i}`, url: HOST + url })), traverseTo } } : {}),
    };
    openDashboard(w);
    return { replace, traverseTo };
  }

  it('goes back to the dashboard the user came from, over the steps within the project', () => {
    for (const urls of [['/ada/', '/ada/synth/'], ['/ada/other/', '/ada/', '/ada/synth/', '/ada/synth/']]) {
      const { replace, traverseTo } = win(urls);
      expect(traverseTo).toHaveBeenCalledWith(`k${urls.indexOf('/ada/')}`);
      expect(replace).not.toHaveBeenCalled();
    }
  });

  it('from anywhere else, and in a browser that cannot say, the dashboard takes the place of the project', () => {
    for (const w of [win(['/ada/synth/']), win(['/ada/', '/ada/other/', '/ada/synth/']), win(null), win(['/ada/synth/', '/ada/'], 0)]) {
      expect(w.traverseTo).not.toHaveBeenCalled();
      expect(w.replace).toHaveBeenCalledWith(`${HOST}/ada/`);
    }
  });
});
