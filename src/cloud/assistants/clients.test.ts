import { describe, expect, it } from 'vitest';
import type { AssistantsConfig } from '../contracts';
import { assistantsProblem, CLIENT_REDIRECTS, clientTable, extraId } from './clients';

const site = { publicUrl: 'https://halugraph.test', insecureDev: false };
const extra = (name: unknown, redirect: unknown) => ({ clients: ['claude'], extra: [{ name, redirect }] });
const OK = 'https://example.com/callback';

describe('the table of assistants', () => {
  it('compares addresses as they are written', () => {
    const t = clientTable({ clients: ['claude', 'chatgpt', 'perplexity', 'local'], extra: [{ name: 'My App', redirect: OK }] });
    for (const [id, { redirect }] of Object.entries(CLIENT_REDIRECTS)) {
      expect(t.byRedirect(redirect)?.id).toBe(id);
      for (const wrong of [`${redirect}/`, `${redirect}?`, `${redirect}#`, redirect.toUpperCase(), redirect.replace('https', 'http'), ` ${redirect}`]) expect(t.byRedirect(wrong), wrong).toBeNull();
    }
    expect(t.byRedirect(OK)).toMatchObject({ id: 'extra-my-app', name: 'My App' });
    expect(t.byRedirect('http://localhost:65535/callback')?.id).toBe('local');
    for (const wrong of ['http://localhost:65536/callback', 'http://localhost:01/callback', 'http://[::1]:1/callback', 'http://localhost:1/callback?x']) expect(t.byRedirect(wrong), wrong).toBeNull();
    expect(t.byId('__proto__')).toBeNull();
  });

  it('lets in the origins of its rows and no other; none for local', () => {
    const t = clientTable({ clients: ['claude', 'local'], extra: [{ name: 'x', redirect: OK }] });
    expect([undefined, 'https://claude.ai', 'https://example.com', 'https://chatgpt.com', 'null', '', 'http://localhost:1'].map((o) => t.originAllowed(o))).toEqual([true, true, true, false, false, false, false]);
  });

  it('accepts a sensible configuration', () => {
    const good: AssistantsConfig[] = [{ clients: ['claude', 'chatgpt'], extra: [] }, { clients: [], extra: [{ name: 'Ada’s'.replace('’', '-'), redirect: OK }] }, { clients: ['perplexity'], extra: [] }];
    for (const c of good) expect(assistantsProblem(c, site), JSON.stringify(c)).toBeNull();
    expect(assistantsProblem({ clients: ['local'], extra: [] }, { ...site, insecureDev: true })).toBeNull();
  });

  it.each([
    [{ clients: [], extra: [] }, /names no assistant/],
    [{ clients: ['gemini'], extra: [] }, /"gemini" is not known here \(claude, chatgpt, perplexity\)/],
    [{ clients: [7], extra: [] }, /not known/],
    [{ clients: ['claude', 'claude'], extra: [] }, /twice/],
    [{ clients: ['local'], extra: [] }, /development only/],
    [{ clients: 'claude', extra: [] }, /lists/],
    [null, /mapping/],
    [extra('', OK), /name/],
    [extra('a\nb', OK), /name/],
    [extra('x'.repeat(41), OK), /name/],
    [extra('日本', OK), /a to z/],
    [extra('claude', OK), /taken/],
    [extra('ChatGPT', OK), /taken/],
    [extra('a', 'http://example.com/cb'), /https/],
    [extra('a', 'https://example.com'), /exactly as https:\/\/example.com\//],
    [extra('a', 'https://Example.com/cb'), /exactly as/],
    [extra('a', 'https://example.com:443/cb'), /exactly as/],
    [extra('a', 'https://example.com/*'), null],
    [extra('a', 'https://me@example.com/cb'), /user name/],
    [extra('a', 'https://example.com/cb?x=1'), /query/],
    [extra('a', 'https://example.com/cb#'), /fragment/],
    [extra('a', 'https://halugraph.test/cb'), /this site/],
    [extra('a', CLIENT_REDIRECTS.chatgpt.redirect), /listed already/],
    [extra('a', 7), /https/],
    [extra('a', `https://example.com/${'x'.repeat(500)}`), /500/],
    [{ clients: [], extra: [{ name: 'a b', redirect: OK }, { name: 'A-B', redirect: 'https://example.com/2' }] }, /taken/],
    [{ clients: [], extra: Array.from({ length: 11 }, (_, i) => ({ name: `a${i}`, redirect: `https://example.com/${i}` })) }, /at most 10/],
  ])('%j', (c, message) => {
    if (message === null) expect(assistantsProblem(c, site)).toBeNull();
    else expect(assistantsProblem(c, site)).toMatch(message);
  });

  it('extra ids', () => expect(['My App 2', 'ä-b', '日本'].map(extraId)).toEqual(['extra-my-app-2', 'extra-b', '']));
});
