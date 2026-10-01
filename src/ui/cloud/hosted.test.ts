import type { HostedInfo } from '../../shared/types';
import { makeHosted, makeProject } from '../test/fixtures';
import { dashboardHref, hostedOf, signInHref } from './hosted';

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

describe('links out of the project page (the info comes from the untrusted workspace)', () => {
  it('uses the sign-in and dashboard URLs when they are on the page origin', () => {
    expect(signInHref(makeHosted(), PAGE)).toBe('https://halugraph.com/_/auth/login?return=%2Fskmp%2Fmy-synth%2F');
    expect(dashboardHref(makeHosted(), PAGE)).toBe('https://halugraph.com/skmp/');
  });
  it.each(['javascript:alert(1)', 'https://evil.example/_/auth/login', '//evil.example/x', 'data:text/html,x', 'https://halugraph.com.evil.example/'])(
    'falls back to a URL built from the page for %j',
    (bad) => {
      expect(signInHref(makeHosted({ signInUrl: bad }), PAGE)).toBe('https://halugraph.com/_/auth/login?return=%2Fskmp%2Fmy-synth%2F');
      expect(dashboardHref(makeHosted({ dashboardUrl: bad }), PAGE)).toBe('https://halugraph.com/skmp/');
    },
  );
  it('builds them from the page without any hosted info (a 401 before the project loaded)', () => {
    expect(signInHref(null, PAGE)).toBe('https://halugraph.com/_/auth/login?return=%2Fskmp%2Fmy-synth%2F');
    expect(dashboardHref(null, PAGE)).toBe('https://halugraph.com/skmp/');
    expect(dashboardHref(null, { origin: 'https://halugraph.com', pathname: '/' })).toBe('https://halugraph.com/');
  });
  it('accepts a relative same-origin URL', () => {
    expect(dashboardHref(makeHosted({ dashboardUrl: '/skmp/' }), PAGE)).toBe('https://halugraph.com/skmp/');
  });
});
