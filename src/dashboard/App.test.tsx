import fs from 'node:fs';
import path from 'node:path';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DashboardApp } from './App';
import { createEnv } from './env';
import { THEME_STORAGE_KEY } from './themeMode';
import { makeFakeCloud, makeTestEnv } from './test/fakeCloud';

const at = (pathname: string, search = '') => ({ pathname, search, host: 'halugraph.com' });

describe('DashboardApp — routes by location (spec §13.2)', () => {
  it('/<login>/ is the dashboard', async () => {
    const fake = makeFakeCloud();
    render(<DashboardApp env={makeTestEnv(fake, { location: at('/alice/') })} />);
    expect(await screen.findByRole('region', { name: 'Projects' })).toBeInTheDocument();
    expect(fake.api.me).toHaveBeenCalled();
  });

  it('/_/admin/ is the admin page', async () => {
    const fake = makeFakeCloud();
    render(<DashboardApp env={makeTestEnv(fake, { location: at('/_/admin/') })} />);
    expect(await screen.findByRole('region', { name: 'Users' })).toBeInTheDocument();
    expect(fake.api.adminOverview).toHaveBeenCalled();
  });

  it('anything else says "not found" and calls nothing', async () => {
    const fake = makeFakeCloud();
    render(<DashboardApp env={makeTestEnv(fake, { location: at('/alice/my-synth/') })} />);
    expect(screen.getByText(/This page does not exist/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to the start page' })).toHaveAttribute('href', '/');
    expect(fake.api.me).not.toHaveBeenCalled();
  });

  it('the theme toggle switches dark ↔ light and is remembered under the project UI key', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    render(<DashboardApp env={makeTestEnv(fake, { location: at('/alice/') })} />);
    await screen.findByRole('region', { name: 'Projects' });
    await user.click(screen.getByRole('button', { name: 'Switch to light theme' }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(screen.getByRole('button', { name: 'Switch to dark theme' })).toBeInTheDocument();
  });
});

describe('createEnv — a 401 sends the browser to the sign-in, back to this page', () => {
  it('navigates once, however many calls are refused', async () => {
    const assigned: string[] = [];
    const env = createEnv({
      fetch: (async () => new Response(JSON.stringify({ error: 'signed out' }), { status: 401, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
      location: at('/alice/', '?target=ideas'),
      assign: (u) => assigned.push(u),
      replace: () => {},
    });
    await Promise.allSettled([env.api.me(), env.api.sessions(), env.api.githubRepos()]);
    expect(assigned).toEqual(['/_/auth/login?return=%2Falice%2F%3Ftarget%3Dideas']);
  });

  it('the admin page comes back to the admin page', async () => {
    const assigned: string[] = [];
    const env = createEnv({
      fetch: (async () => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
      location: at('/_/admin/'),
      assign: (u) => assigned.push(u),
      replace: () => {},
    });
    await env.api.adminOverview().catch(() => {});
    expect(assigned).toEqual(['/_/auth/login?return=%2F_%2Fadmin%2F']);
  });

  it('navigate / replace / now / intervals', () => {
    const assigned: string[] = [];
    const replaced: string[] = [];
    const env = createEnv({ location: at('/alice/'), assign: (u) => assigned.push(u), replace: (u) => replaced.push(u), now: () => 42 });
    env.navigate('/');
    env.replace('/bob/');
    expect([assigned, replaced, env.now()]).toEqual([['/'], ['/bob/'], 42]);
    expect(env.pollIntervalMs).toBe(1000);
    expect(env.refreshIntervalMs).toBe(15_000);
  });
});

describe('index.html (the gateway CSP allows only hashed inline scripts and same-origin resources, spec §13.6)', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  it('has one module script, only the theme painter inline (indexHtml.test.ts), and no event handler attributes', () => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBe(2);
    const external = scripts.filter(([, attrs]) => /\bsrc=/.test(attrs));
    expect(external).toHaveLength(1);
    expect(external[0][2].trim()).toBe('');
    const inline = scripts.filter(([, attrs]) => !/\bsrc=/.test(attrs));
    expect(inline).toHaveLength(1);
    expect(inline[0][2]).toContain("localStorage.getItem('halugraph.theme')");
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });
  it('loads nothing from another origin (fonts, styles, scripts)', () => {
    expect(html).not.toMatch(/(src|href)=["']?(https?:)?\/\//i);
  });
  it('paints the dark / light background before the script runs (a stylesheet, not a script)', () => {
    expect(html).toMatch(/<style>[\s\S]*prefers-color-scheme: light[\s\S]*<\/style>/);
  });
});
