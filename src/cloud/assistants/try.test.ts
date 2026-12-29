/** `npm run assistant:try` against the site `npm run dev:cloud` starts (spec §13.19, §13.11). */
import { describe, expect, it } from 'vitest';
import { localSite, parseArgs, tryAssistant } from '../../../scripts/assistant-try.mjs';
import { BOB_PASSWORD, startAssistantsKit } from './testAssistants';

describe('assistant:try', () => {
  it('talks to this machine only', () => {
    expect(localSite('http://hlg.localhost:4791/x')).toBe('http://hlg.localhost:4791');
    for (const site of ['https://halugraph.com', 'http://halugraph.com', 'http://localhost.example', 'https://hlg.localhost', 'http://10.0.0.1:80', 'x']) expect(() => localSite(site), site).toThrow();
  });

  it('reads its arguments', () => {
    expect(parseArgs(['http://hlg.localhost:1', '--login', 'alice', '--read-only', '--keep', '--search', 'x', '--browser', '--talk', '--password', 'p'])).toEqual({ talk: true, site: 'http://hlg.localhost:1', login: 'alice', readOnly: true, keep: true, search: 'x', browser: true, password: 'p' });
    for (const argv of [[], ['a', 'b'], ['a', '--login'], ['a', '--other']]) expect(() => parseArgs(argv)).toThrow(/usage|needs/);
  });

  it('--talk plays the user too', async () => {
    await expect(tryAssistant({ site: 'http://127.0.0.1:1', talk: true, browser: true })).rejects.toThrow('--talk');
  });

  // cloud mode is Linux-only (spec §13)
  it.skipIf(process.platform !== 'linux').each(['github', 'password'] as const)('walks the whole way (auth: %s)', async (auth) => {
    const k = await startAssistantsKit({ auth, assistants: { clients: ['claude', 'local'], extra: [] } });
    try {
      await k.h.signIn('bob');
      await k.projects('bob', ['garden']);
      const lines: string[] = [];
      const r = await tryAssistant({ site: k.h.url, readOnly: true, out: (l) => lines.push(l), ...(auth === 'password' ? { password: BOB_PASSWORD } : {}) });
      expect(r).toMatchObject({ scope: 'projects:read', tools: ['ws_projects', 'ws_status', 'ws_read'] });
      expect(r.content[0]).toBe('You have 1 project: garden. Your workspace is asleep.');
      expect(lines.at(-1)).toBe('disconnected');
      expect(k.service().store.all()).toEqual([]);
      if (auth === 'password') await expect(tryAssistant({ site: k.h.url, out: () => {} })).rejects.toThrow('--password');
    } finally {
      await k.close();
    }
  }, 60_000);

  it.skipIf(process.platform !== 'linux')('--browser waits for a real one', async () => {
    const k = await startAssistantsKit({ assistants: { clients: ['local'], extra: [] } });
    try {
      const bob = await k.h.signIn('bob');
      const lines: string[] = [];
      let link!: (l: string) => void;
      const shown = new Promise<string>((r) => (link = r));
      const walk = tryAssistant({
        site: k.h.url,
        browser: true,
        out: (l) => {
          lines.push(l);
          if (l.startsWith('open this')) link(l.split(/\s+/)[2]);
        },
      });
      const r = await k.authorize(new URL(await shown).search.slice(1), { cookie: bob.cookie });
      const cookie = `${bob.cookie}; ${r.headers['set-cookie']![0].split(';')[0]}`;
      const id = new URL(r.headers.location!, k.h.url).searchParams.get('request');
      const ok = await k.h.request({ method: 'POST', path: `/_/api/assistants/requests/${id}/approve`, cookie, headers: { origin: k.h.url, 'content-type': 'application/json' }, body: '{"scopes":["projects:read"]}' });
      await fetch(ok.json().redirect);
      expect((await walk).scope).toBe('projects:read');
    } finally {
      await k.close();
    }
  }, 60_000);
});
