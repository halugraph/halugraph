/** *(brands, spec §13.18)* The page of a site with a brand: names, sentences, colours, corners, mark and modes, from the block the gateway wrote. */
import { render, screen } from '@testing-library/react';
import { Alert, ButtonBase } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { completeColors, contrastRatio } from '../shared/brandColors';
import type { PageBrand } from '../shared/pageBrand';

const colors = {
  dark: completeColors({ page: '#0c0f13', editor: '#101418', sidebar: '#151a1f', widget: '#1b2127', text: '#e6eaee', textMuted: '#98a2ac', accent: '#5fb58a', onAccent: '#08130d', border: '#2a323a' }).colors,
  light: completeColors({ page: '#f6f8f9', editor: '#ffffff', sidebar: '#f1f4f6', widget: '#ffffff', text: '#1c2329', textMuted: '#55616c', accent: '#1f6b47', onAccent: '#ffffff', border: '#d5dce2' }).colors,
};
const BLOCK: PageBrand = {
  name: 'Acme',
  site: 'acme.test',
  aiName: 'Acme AI',
  wordmark: [{ text: 'Ac', tone: 'a' }, { text: 'me', tone: 'plain' }],
  logo: null,
  look: { modes: ['dark', 'light'], colors, shape: { button: 999, input: 40, card: 60 }, fontFamily: 'Some Sans' },
  attribution: true,
  agents: null,
  texts: { 'signIn.h1': 'Welcome to Acme' },
};

/** The modules as a page with `block` loads them. */
async function page(block: unknown = BLOCK) {
  vi.resetModules();
  // only the block: the styles of what was drawn before stay with the library that wrote them
  document.getElementById('hlg-brand')?.remove();
  const el = Object.assign(document.createElement('script'), { type: 'application/json', id: 'hlg-brand', textContent: typeof block === 'string' ? block : JSON.stringify(block) });
  document.head.append(el);
  return { ...(await import('./brand')), ...(await import('./theme')), ...(await import('./components/Logo')), ui: (await import('./state/ui')).useUi, dash: await import('../dashboard/themeMode') };
}
beforeEach(() => localStorage.clear());
afterEach(() => {
  document.getElementById('hlg-brand')?.remove();
  vi.resetModules();
  vi.restoreAllMocks();
});

describe('the words', () => {
  it('names and sentences are the brand\'s; a user\'s words stay', async () => {
    const { BRAND, say } = await page();
    expect([BRAND.name, BRAND.aiName, BRAND.site, BRAND.guide.note]).toEqual(['Acme', 'Acme AI', 'acme.test', 'fixed text by Acme, not the AI']);
    expect(say('halugraph.com has halugraph AI')).toBe('acme.test has Acme AI');
    const mine = 'my halugraph demo';
    expect(say`“${mine}” is built into halugraph`).toBe('“my halugraph demo” is built into Acme');
    expect(BRAND.text('signIn.h1')).toBe('Welcome to Acme');
    expect(BRAND.text('signUp.h1')).toBe('Create your Acme account');
    expect(BRAND.version('1.2')).toBe('Runs on halugraph 1.2');
  });
  it('the line about the version can be left out', async () => {
    expect((await page({ ...BLOCK, attribution: false })).BRAND.version('1.2')).toBeNull();
  });
  it('a page without the block, or with one that cannot be read, is halugraph\'s', async () => {
    const { BRAND, say } = await import('./brand');
    expect([BRAND.name, BRAND.look, say('halugraph AI'), BRAND.version('1.2'), BRAND.twoModes]).toEqual(['halugraph', null, 'halugraph AI', 'halugraph 1.2', true]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const bad of ['{', '{"name":"Acme"}']) expect((await page(bad)).BRAND.name).toBe('halugraph');
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('the look', () => {
  it.each(['dark', 'light'] as const)('%s: colours, corners and font of the brand', async (mode) => {
    const { createAppTheme, uiFont } = await page();
    const t = createAppTheme(mode);
    const c = colors[mode];
    expect([t.palette.primary.main, t.palette.primary.contrastText, t.palette.background.default, t.palette.hlg.node]).toEqual([c.accent, c.onAccent, c.editor, c.nodeBg]);
    expect(t.typography.fontFamily).toMatch(/^"Some Sans", Inter/);
    expect(uiFont).toBe(t.typography.fontFamily);
    // the corners of a pill are for buttons; what holds several lines stays a box
    const json = JSON.stringify(t.components);
    expect(json).toContain('"borderRadius":999');
    expect(json).toContain('"&.MuiInputBase-multiline":{"borderRadius":16}');
    expect(json).toContain('"borderRadius":24');
    expect(JSON.stringify({ c: t.components, p: t.palette })).not.toMatch(/#0078d4|#005fb8|#3794ff|#8a7cf0|#c586c0|#1f1f1f"/i);
  });
  it.each(['dark', 'light'] as const)('%s: what stands on a colour can be read', async (mode) => {
    const { palette: p } = (await page()).createAppTheme(mode);
    for (const [text, on] of [[p.hlg.onError, p.error.main], [p.hlg.onWarning, p.warning.main], [p.hlg.onInfo, p.info.main], [p.hlg.onSuccess, p.success.main], [p.hlg.onArt, p.info.main], [p.hlg.onArt, p.secondary.main], [p.primary.contrastText, p.primary.main]])
      expect(contrastRatio(text, on)).toBeGreaterThanOrEqual(4.5);
  });
  it.each(['dark', 'light'] as const)('%s: under the pointer and in a filled message too, also with an accent that only just passes', async (mode) => {
    const { createAppTheme } = await page();
    const tight = { ...colors[mode], ...(mode === 'dark' ? { accent: '#3d8d64', success: '#3d8d64' } : { accent: '#767676', success: '#767676' }) };
    expect(contrastRatio(tight.onAccent, tight.accent)).toBeGreaterThanOrEqual(4.5);
    for (const c of [colors[mode], tight]) {
      const t = createAppTheme(mode, { ...BLOCK.look, colors: { [mode]: c } });
      for (const k of ['primary', 'secondary', 'error', 'warning', 'info', 'success'] as const) expect(contrastRatio(t.palette[k].contrastText, t.palette[k].dark), k).toBeGreaterThanOrEqual(4.5);
      for (const severity of ['error', 'warning', 'info', 'success'] as const) {
        const { unmount } = render(<ThemeProvider theme={t}><Alert variant="filled" severity={severity}>{severity}</Alert></ThemeProvider>);
        const s = getComputedStyle(screen.getByRole('alert'));
        const hex = (rgb: string) => `#${rgb.match(/\d+/g)!.slice(0, 3).map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`;
        expect(contrastRatio(hex(s.color), hex(s.backgroundColor)), severity).toBeGreaterThanOrEqual(4.5);
        unmount();
      }
    }
  });
  it.each(['dark', 'light'] as const)('%s: a page of the guide has its links and listings in the brand\'s colours', async (mode) => {
    const { createAppTheme } = await page();
    const { DocMarkdown } = await import('./panels/docs/DocMarkdown');
    const markdown = 'See [the web](https://example.org).\n\n```\ncode\n```\n';
    const { container } = render(<ThemeProvider theme={createAppTheme(mode)}><DocMarkdown page={{ id: 'x', title: 'x', markdown, headings: [] } as never} pageIds={new Set()} onLink={() => {}} /></ThemeProvider>);
    expect(container.querySelector('a')).toHaveStyle({ color: colors[mode].link });
    expect(container.querySelector('pre')).toHaveStyle({ backgroundColor: colors[mode].code });
  });
  it('the plain words in a button have the brand\'s font', async () => {
    const { createAppTheme } = await page();
    render(<ThemeProvider theme={createAppTheme('dark')}><ButtonBase>words</ButtonBase></ThemeProvider>);
    expect(getComputedStyle(screen.getByRole('button')).fontFamily).toMatch(/^"?Some Sans/);
  });
});

it('a hint the project server sent is shown as it came: it has the site\'s words already', async () => {
  // a name with our own word in it would be put in twice
  await page({ ...BLOCK, name: 'halugraph Staging', agents: ['opencode'] });
  const [{ AgentLauncher }, launcher, { useStore }, kit, { createAppTheme }] = await Promise.all([import('./launcher/AgentLauncher'), import('./launcher/state'), import('./state/store'), import('./test/fixtures'), import('./theme')]);
  const modelHint = 'Until halugraph Staging sees one, it starts without the first prompt.';
  launcher.setLauncherFetchForTests(() => Promise.resolve(new Response(JSON.stringify({ agents: [{ id: 'opencode', found: true, version: '1.0.0', firstPrompt: false, modelHint }] }))));
  useStore.setState({ server: kit.makeServerState({ project: kit.makeProject({ terminal: { available: true } }) }) });
  render(<ThemeProvider theme={createAppTheme('dark')}><AgentLauncher /></ThemeProvider>);
  expect(await screen.findByTestId('launcher-sign-in')).toHaveTextContent(modelHint);
  launcher.setLauncherFetchForTests(null);
});

describe('the site in a sentence', () => {
  it('the dashboard and the sign-up page say the brand\'s, and the page\'s own host where it is an address', async () => {
    await page();
    const [{ DashboardPage }, { SignUpPage }, { DashEnvProvider }, { ThemeModeProvider }, { ToastProvider }, kit] = await Promise.all([
      import('../dashboard/DashboardPage'), import('../dashboard/SignUpPage'), import('../dashboard/env'), import('../dashboard/themeMode'), import('../dashboard/toast'), import('../dashboard/test/fakeCloud'),
    ]);
    const draw = (node: React.ReactNode) => render(<ThemeModeProvider initial="dark"><DashEnvProvider env={kit.makeTestEnv(kit.makeFakeCloud({ me: kit.makeMe({ ai: { model: 'gemini-3.8-flash', usedMicroUsd: 1, budgetMicroUsd: 5_000_000, resetsAt: '2026-01-01T00:00:00Z' } }) }))}><ToastProvider>{node}</ToastProvider></DashEnvProvider></ThemeModeProvider>);
    const dash = draw(<DashboardPage login="alice" />);
    await screen.findAllByTestId('project-row');
    expect(document.body).toHaveTextContent('acme.test keeps no backups');
    expect(document.body).toHaveTextContent('paid for by acme.test');
    expect(document.body.textContent).not.toMatch(/(for by|runs|through) halugraph\.com|halugraph\.com keeps/);
    dash.unmount();
    draw(<SignUpPage />);
    expect(document.body).toHaveTextContent('acme.test keeps no backups');
    expect(document.body).toHaveTextContent('your web address: halugraph.com/');
  });
});

describe('mark and name', () => {
  const show = async (block: PageBrand, markOnly?: string) => {
    const { Lockup, createAppTheme } = await page(block);
    return render(<ThemeProvider theme={createAppTheme('dark')}><Lockup markOnly={markOnly} /></ThemeProvider>);
  };
  it('the icon and the wordmark in its colours', async () => {
    const { container } = await show(BLOCK);
    expect(container.querySelector('img')).toHaveAttribute('src', '/favicon.svg');
    expect(container).toHaveTextContent(/^Acme$/);
    expect(screen.getByText('Ac')).toHaveStyle({ color: colors.dark.toneA });
  });
  it('the logo in place of both, and the icon where a bar is narrow', async () => {
    const logo = '/_/brand/0123456789abcdef/logo.svg';
    const { container } = await show({ ...BLOCK, logo }, '@media (max-width: 1px)');
    expect(screen.getByRole('img', { name: 'Acme' })).toHaveAttribute('src', logo);
    expect(container.querySelectorAll('img')).toHaveLength(2);
    expect(container).toHaveTextContent(/^$/);
  });
});

it('a long name is one line that may end in "…", with all of it in the title', async () => {
  const name = 'Northern Lights Creative Workshop Garden';
  const { Lockup, createAppTheme } = await page({ ...BLOCK, name, wordmark: [{ text: name, tone: 'plain' }] });
  render(<ThemeProvider theme={createAppTheme('dark')}><Lockup /></ThemeProvider>);
  expect(screen.getByTestId('lockup')).toHaveAttribute('title', name);
  expect(screen.getByText(name).closest('p')).toHaveStyle({ textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0' });
});

describe('the modes', () => {
  it('without a choice the editor starts in the brand\'s first one', async () => {
    const light = { ...BLOCK, look: { ...BLOCK.look, modes: ['light', 'dark'] } };
    expect((await page(light)).ui.getState().themeMode).toBe('light');
    localStorage.setItem('halugraph.theme', 'dark');
    expect((await page(light)).ui.getState().themeMode).toBe('dark');
  });
  it('a brand with one mode has no other, and the choice of this browser is kept', async () => {
    localStorage.setItem('halugraph.theme', 'light');
    const { BRAND, ui, dash, createAppTheme } = await page({ ...BLOCK, look: { ...BLOCK.look, modes: ['dark'], colors: { dark: colors.dark } } });
    expect(BRAND.twoModes).toBe(false);
    ui.getState().toggleTheme();
    expect([ui.getState().themeMode, dash.readThemeMode(), localStorage.getItem('halugraph.theme')]).toEqual(['dark', 'dark', 'light']);
    expect(createAppTheme('light').palette.background.default).toBe(colors.dark.editor);
  });
});
