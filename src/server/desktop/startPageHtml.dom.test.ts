// @vitest-environment jsdom
/**
 * The start page's script (spec §14.6) in jsdom against a fake `/start/api/`: listing and moving through folders
 * (POSIX and Windows paths — the page joins names with the separator of the path it shows), Up, a typed path,
 * Open, the question (confirmYes / confirmNo), refusals with their hints, New folder…, the recent folders, the
 * project's URL after a 200, and a start page that has stopped. Names reach the page as text only. A real browser
 * runs it in e2e/desktop-start.spec.ts.
 */
import { DESKTOP_TEXT } from '../../shared/desktop';
import { START_PAGE_HTML, START_PAGE_SCRIPT, START_PAGE_WORDS } from './startPageHtml';

interface Call {
  url: string;
  method: string;
  body: any;
}
type Reply = { status: number; body: unknown } | 'network-error';

let calls: Call[];

interface FakeFs {
  [dir: string]: string[];
}

/** A fake API over `tree`: folders, recent, and `open` answered by `onOpen`. */
function fakeApi(tree: FakeFs, home: string, opts: { recent?: string[]; onOpen?: (body: any) => Reply; parentOf?: (p: string) => string | null } = {}) {
  const parentOf =
    opts.parentOf ??
    ((p: string) => {
      if (p === '/') return null;
      const i = p.lastIndexOf('/');
      return i <= 0 ? '/' : p.slice(0, i);
    });
  return (url: string, body: any): Reply => {
    const u = new URL(url, 'http://127.0.0.1:1234/start/');
    if (u.pathname === '/start/api/folders') {
      const p = u.searchParams.has('path') ? u.searchParams.get('path')! : home;
      if (!(p in tree)) return { status: 400, body: { error: `There is no folder ${p}.` } };
      return { status: 200, body: { path: p, parent: parentOf(p), folders: tree[p] } };
    }
    if (u.pathname === '/start/api/recent') return { status: 200, body: { folders: opts.recent ?? [] } };
    if (u.pathname === '/start/api/open') return opts.onOpen ? opts.onOpen(body) : { status: 200, body: { url: 'http://127.0.0.1:4747/' } };
    return { status: 404, body: { error: 'not found' } };
  };
}

function boot(api: (url: string, body: any) => Reply | Promise<Reply>): void {
  calls = [];
  const body = /<body>([\s\S]*)<\/body>/.exec(START_PAGE_HTML)![1].replace(/<script>[\s\S]*?<\/script>/, '');
  document.body.innerHTML = body;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const parsed = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method === 'POST') expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
    calls.push({ url, method, body: parsed });
    const r = await api(url, parsed);
    if (r === 'network-error') throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  new Function(START_PAGE_SCRIPT)();
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const folderNames = () => [...$('folders').querySelectorAll('button')].map((b) => b.textContent);
const folderButton = (name: string) => [...$('folders').querySelectorAll('button')].find((b) => b.textContent === name)!;
const pathValue = () => $<HTMLInputElement>('path').value;
const visible = (id: string) => !$(id).hidden;

function typePath(value: string): void {
  const input = $<HTMLInputElement>('path');
  input.value = value;
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
}

const HOME = '/home/me';
const TREE: FakeFs = { '/': ['home'], '/home': ['me'], [HOME]: ['a b', 'Docs', '.cache'], '/home/me/a b': ['inner'], '/home/me/a b/inner': [] };

describe('the start page script', () => {
  it('lists the home folder at first: the path, the folders as buttons (dot-folders dimmed), Up enabled', async () => {
    boot(fakeApi(TREE, HOME));
    await vi.waitFor(() => expect(folderNames()).toEqual(['a b', 'Docs', '.cache']));
    expect(pathValue()).toBe(HOME);
    expect(calls.map((c) => c.url)).toEqual(['api/folders', 'api/recent']);
    expect($<HTMLButtonElement>('up').disabled).toBe(false);
    expect(folderButton('.cache').className).toBe('dot');
    expect(visible('empty')).toBe(false);
    expect(visible('recentbox')).toBe(false);
    expect(visible('error')).toBe(false);
    expect(visible('ask')).toBe(false);
  });

  it('a folder click lists it (POSIX join), Up goes back, and Up is off at the root', async () => {
    boot(fakeApi(TREE, HOME));
    await vi.waitFor(() => expect(folderNames()).toContain('a b'));
    folderButton('a b').click();
    await vi.waitFor(() => expect(pathValue()).toBe('/home/me/a b'));
    expect(calls.at(-1)!.url).toBe(`api/folders?path=${encodeURIComponent('/home/me/a b')}`);
    folderButton('inner').click();
    await vi.waitFor(() => expect(pathValue()).toBe('/home/me/a b/inner'));
    expect(visible('empty')).toBe(true);
    expect(visible('folders')).toBe(false);
    $('up').click();
    await vi.waitFor(() => expect(pathValue()).toBe('/home/me/a b'));
    typePath('/');
    await vi.waitFor(() => expect(folderNames()).toEqual(['home']));
    expect($<HTMLButtonElement>('up').disabled).toBe(true);
    folderButton('home').click();
    await vi.waitFor(() => expect(pathValue()).toBe('/home'));
    expect(calls.at(-1)!.url).toBe(`api/folders?path=${encodeURIComponent('/home')}`);
  });

  it('Windows paths are joined with a backslash, also at a drive root and on a share', async () => {
    const tree: FakeFs = { 'C:\\Users\\me': ['My Synth'], 'C:\\Users\\me\\My Synth': [], 'C:\\': ['Users'], 'C:\\Users': [], '\\\\srv\\share\\': ['proj'], '\\\\srv\\share\\proj': [] };
    const parentOf = (p: string) => (p === 'C:\\' || p === '\\\\srv\\share\\' ? null : p.slice(0, p.lastIndexOf('\\')) || null);
    boot(fakeApi(tree, 'C:\\Users\\me', { parentOf }));
    await vi.waitFor(() => expect(folderNames()).toEqual(['My Synth']));
    folderButton('My Synth').click();
    await vi.waitFor(() => expect(pathValue()).toBe('C:\\Users\\me\\My Synth'));
    typePath('C:\\');
    await vi.waitFor(() => expect(folderNames()).toEqual(['Users']));
    folderButton('Users').click();
    await vi.waitFor(() => expect(pathValue()).toBe('C:\\Users'));
    typePath('\\\\srv\\share\\');
    await vi.waitFor(() => expect(folderNames()).toEqual(['proj']));
    folderButton('proj').click();
    await vi.waitFor(() => expect(pathValue()).toBe('\\\\srv\\share\\proj'));
  });

  it('a typed path that cannot be listed shows the error and keeps the list', async () => {
    boot(fakeApi(TREE, HOME));
    await vi.waitFor(() => expect(folderNames()).toHaveLength(3));
    typePath('  /nope  ');
    await vi.waitFor(() => expect(visible('error')).toBe(true));
    expect($('error').textContent).toBe('There is no folder /nope.');
    expect(calls.at(-1)!.url).toBe(`api/folders?path=${encodeURIComponent('/nope')}`);
    expect(folderNames()).toEqual(['a b', 'Docs', '.cache']);
  });

  it('Open sends the shown path; 409 asks with the server text; confirmNo closes the question; confirmYes resends with confirm', async () => {
    const asked = '“a b” is not a halugraph project and is not empty (3 items). …';
    boot(fakeApi(TREE, HOME, { onOpen: (b) => (b.confirm ? { status: 200, body: { url: 'http://127.0.0.1:4747/' } } : { status: 409, body: { ask: asked } }) }));
    await vi.waitFor(() => expect(folderNames()).toHaveLength(3));
    folderButton('a b').click();
    await vi.waitFor(() => expect(pathValue()).toBe('/home/me/a b'));
    $('open').click();
    await vi.waitFor(() => expect(visible('ask')).toBe(true));
    expect(calls.at(-1)).toEqual({ url: 'api/open', method: 'POST', body: { path: '/home/me/a b' } });
    expect($('asktitle').textContent).toBe(DESKTOP_TEXT.confirmTitle);
    expect($('asktext').textContent).toBe(asked);
    expect($('yes').textContent).toBe(DESKTOP_TEXT.confirmYes);
    expect($('no').textContent).toBe(DESKTOP_TEXT.confirmNo);
    expect(document.activeElement).toBe($('yes'));
    $('no').click();
    expect(visible('ask')).toBe(false);
    $('open').click();
    await vi.waitFor(() => expect(visible('ask')).toBe(true));
    $('yes').click();
    await vi.waitFor(() => expect(visible('status')).toBe(true));
    expect(calls.at(-1)).toEqual({ url: 'api/open', method: 'POST', body: { path: '/home/me/a b', confirm: true } });
    expect(visible('ask')).toBe(false);
  });

  it('a refusal shows its text and hint; the buttons work again afterwards', async () => {
    boot(fakeApi(TREE, HOME, { onOpen: () => ({ status: 400, body: { error: DESKTOP_TEXT.refusedHome } }) }));
    await vi.waitFor(() => expect(folderNames()).toHaveLength(3));
    $('open').click();
    await vi.waitFor(() => expect(visible('error')).toBe(true));
    expect($('error').textContent).toBe(DESKTOP_TEXT.refusedHome);
    expect($<HTMLButtonElement>('open').disabled).toBe(false);
    boot(fakeApi(TREE, HOME, { onOpen: () => ({ status: 500, body: { error: 'halugraph could not open x: git is not installed', hint: 'Install git.' } }) }));
    await vi.waitFor(() => expect(folderNames()).toHaveLength(3));
    $('open').click();
    await vi.waitFor(() => expect(visible('error')).toBe(true));
    expect([...$('error').children].map((c) => c.textContent)).toEqual(['halugraph could not open x: git is not installed', 'Install git.']);
  });

  it('while a request runs the buttons are off; a 200 shows the project URL as a link and keeps them off', async () => {
    let release!: (r: Reply) => void;
    boot(fakeApi(TREE, HOME, { onOpen: () => new Promise<Reply>((r) => (release = r)) as unknown as Reply }));
    await vi.waitFor(() => expect(folderNames()).toHaveLength(3));
    $('open').click();
    await vi.waitFor(() => expect($<HTMLButtonElement>('open').disabled).toBe(true));
    expect($<HTMLButtonElement>('new').disabled).toBe(true);
    expect(folderButton('Docs').disabled).toBe(true);
    $('open').click(); // ignored
    release({ status: 200, body: { url: 'http://127.0.0.1:4747/' } });
    await vi.waitFor(() => expect(visible('status')).toBe(true));
    expect(calls.filter((c) => c.url === 'api/open')).toHaveLength(1);
    const link = $('status').querySelector('a')!;
    expect(link.getAttribute('href')).toBe('http://127.0.0.1:4747/');
    expect($('status').textContent).toBe(START_PAGE_WORDS.opening.replace('<url>', 'http://127.0.0.1:4747/'));
    expect($<HTMLButtonElement>('open').disabled).toBe(true);
  });

  it('a 200 whose url is not http(s) is not followed', async () => {
    boot(fakeApi(TREE, HOME, { onOpen: () => ({ status: 200, body: { url: 'javascript:alert(1)' } }) }));
    await vi.waitFor(() => expect(folderNames()).toHaveLength(3));
    $('open').click();
    await vi.waitFor(() => expect(visible('error')).toBe(true));
    expect($('error').textContent).toBe(START_PAGE_WORDS.stopped);
    expect($('status').querySelector('a')).toBeNull();
  });

  it('New folder… asks for a name; Create sends path + newFolder (Enter too); Cancel and Escape close it', async () => {
    boot(fakeApi(TREE, HOME, { onOpen: () => ({ status: 400, body: { error: 'bad name' } }) }));
    await vi.waitFor(() => expect(folderNames()).toHaveLength(3));
    expect(visible('newrow')).toBe(false);
    $('new').click();
    expect(visible('newrow')).toBe(true);
    expect(document.activeElement).toBe($('newname'));
    $<HTMLInputElement>('newname').value = 'my synth ✨';
    $('create').click();
    await vi.waitFor(() => expect(visible('error')).toBe(true));
    expect(calls.at(-1)).toEqual({ url: 'api/open', method: 'POST', body: { path: HOME, newFolder: 'my synth ✨' } });
    $<HTMLInputElement>('newname').value = 'other';
    $('newname').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(calls.at(-1)!.body).toEqual({ path: HOME, newFolder: 'other' }));
    await vi.waitFor(() => expect($<HTMLButtonElement>('cancel').disabled).toBe(false));
    $('cancel').click();
    expect(visible('newrow')).toBe(false);
    $('new').click();
    $('newname').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(visible('newrow')).toBe(false);
  });

  it('the recent folders are shown and open with one click', async () => {
    const recent = ['/home/me/synth', '/home/me/a b'];
    boot(fakeApi(TREE, HOME, { recent }));
    await vi.waitFor(() => expect(visible('recentbox')).toBe(true));
    const buttons = [...$('recent').querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(recent);
    buttons[1].click();
    await vi.waitFor(() => expect(calls.at(-1)).toEqual({ url: 'api/open', method: 'POST', body: { path: '/home/me/a b' } }));
  });

  it('names are text: a folder called <img src=x onerror=…> makes no element', async () => {
    const evil = '<img src=x onerror="window.__pwned=1">';
    boot(fakeApi({ [HOME]: [evil] }, HOME, { recent: [`/x/${evil}`] }));
    await vi.waitFor(() => expect(folderNames()).toEqual([evil]));
    await vi.waitFor(() => expect(visible('recentbox')).toBe(true));
    expect(document.querySelectorAll('img').length).toBe(document.querySelectorAll('img.mark').length);
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('a start page that stopped (network error, 404) says so and turns everything off', async () => {
    boot(() => 'network-error');
    await vi.waitFor(() => expect(visible('error')).toBe(true));
    expect($('error').textContent).toBe(START_PAGE_WORDS.stopped);
    expect($<HTMLButtonElement>('open').disabled).toBe(true);
    boot((url) => (url.startsWith('api/folders') ? { status: 200, body: { path: HOME, parent: '/home', folders: [] } } : { status: 404, body: { error: 'not found' } }));
    await vi.waitFor(() => expect(visible('empty')).toBe(true));
    $('open').click();
    await vi.waitFor(() => expect($('error').textContent).toBe(START_PAGE_WORDS.stopped));
    expect($<HTMLButtonElement>('up').disabled).toBe(true);
  });
});
