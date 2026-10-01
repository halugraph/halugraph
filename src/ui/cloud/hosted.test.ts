import { renderHook } from '@testing-library/react';
import { STORAGE_SCOPE_META } from '../../shared/api';
import type { HostedInfo } from '../../shared/types';
import { useStore } from '../state/store';
import { makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { dashboardHref, hostedOf, sameOriginHref, signInHref, useHostedPage } from './hosted';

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
