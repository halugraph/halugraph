/**
 * *(brands, spec §13.18)* The launcher on a site whose brand lists its AIs: which rows there are and in which order, what is
 * preselected, the site's own AI alone, and the places that start an agent with one click. Without a list everything stays as the
 * other tests of this folder say.
 */
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { OFFERED_META, type AgentLaunchRequest, type AgentLaunchResponse } from '../../shared/api';
import type { CloudAiInfo } from '../../shared/cloudApi';
import type { AgentOffer, OfferedAi } from '../../shared/offeredAgents';
import type { AgentCli, AgentCliInfo, TerminalInfo } from '../../shared/types';
import { cloudApi } from '../cloud/client';
import { resetCloudMeForTests, useCloudMe } from '../cloud/usage';
import { StatusBar } from '../layout/StatusBar';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { resetWorkbenchForTests } from '../state/workbench';
import { resetTerminalsForTests, setTerminalDepsForTests } from '../terminal/terminals';
import { flushPromises, makeCloudMe, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { AgentLauncher } from './AgentLauncher';
import { AiStoppedNotice, resetAiStoppedForTests, useAiStoppedWatch } from './AiStoppedNotice';
import { AI_STOPPED_TITLE, HALUGRAPH_AI_READ_FIRST, HALUGRAPH_AI_SILENT, joinOffers, listedChoice, pageOffer, saveAiChoice, saveChoice, shownOffer } from './model';
import { quickStartAgent, refreshAgents, resetLauncherForTests, setLauncherFetchForTests, useMayRestart } from './state';

const initial = useStore.getState();
const ROOT = '/home/ada/my synth';
const SITE = window.location.hostname;
const AI: CloudAiInfo = { model: 'gemini-3.8-flash', usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' };
const USED_UP = { problem: { code: 'budget-user' as const, text: 'Your budget for today is used up.' } };
const cli = (id: AgentCli, patch: Partial<AgentCliInfo> = {}): AgentCliInfo => ({ id, found: true, version: '9.8.7', ...(id === 'opencode' ? { firstPrompt: false, halugraphAi: { model: AI.model } } : {}), ...patch });
const CLIS_OF: Record<OfferedAi, AgentCli> = { site: 'opencode', claude: 'claude', codex: 'codex', opencode: 'opencode' };

let launchAgent: ReturnType<typeof vi.fn>;
/** A hosted page of a site with a list: the gateway's meta (`page`), the project server's answer (`server`), the account (`me`). */
function world(o: { page?: AgentOffer; server?: AgentOffer; me?: Partial<CloudAiInfo> | null | 'pending'; agents?: AgentCliInfo[] | null; terminals?: TerminalInfo[] }) {
  if (o.page) {
    const meta = document.createElement('meta');
    meta.name = OFFERED_META;
    meta.content = o.page.join(' ');
    document.head.append(meta);
  }
  const server = o.server === undefined ? (o.page ?? null) : o.server;
  const agents = o.agents ?? [...new Set((server ?? (['claude', 'codex', 'opencode'] as const)).map((a) => CLIS_OF[a]))].map((id) => cli(id));
  setLauncherFetchForTests(() => (o.agents === null ? new Promise<Response>(() => {}) : Promise.resolve(new Response(JSON.stringify({ agents, ...(server ? { offered: server } : {}) })))));
  useStore.setState({ server: makeServerState({ project: makeProject({ root: ROOT, terminal: { available: true }, hosted: makeHosted() }), terminals: o.terminals ?? [] }) });
  if (o.me !== 'pending') useCloudMe.setState({ me: makeCloudMe(o.me === null ? {} : { ai: { ...AI, ...o.me } }) });
}
const show = (mode: 'dark' | 'light' = 'dark', extra = <AgentLauncher />) => render(<ThemeProvider theme={createAppTheme(mode)}>{extra}</ThemeProvider>);
const settled = () => act(async () => void (await flushPromises()));
const launcher = () => screen.getByTestId('agent-launcher');
const rows = () => within(launcher()).queryAllByRole('radio').map((r) => r.getAttribute('data-choice')).filter(Boolean);
const models = () => within(launcher()).queryAllByRole('radio').map((r) => r.getAttribute('data-ai')).filter(Boolean);
const toasts = () => useUi.getState().toasts.map((t) => t.message);

beforeEach(() => {
  resetTerminalsForTests();
  resetUiForTests();
  resetWorkbenchForTests();
  resetLauncherForTests();
  resetCloudMeForTests();
  resetAiStoppedForTests();
  localStorage.clear();
  useStore.setState(initial, true);
  launchAgent = vi.fn(async (r: AgentLaunchRequest): Promise<AgentLaunchResponse> => ({ terminal: { id: 't1', title: 'x', kind: 'agent', agent: r.agent, shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-10-11T10:00:00.000Z' } }));
  setTerminalDepsForTests({ api: { launchAgent, createTerminal: vi.fn(), deleteTerminal: vi.fn() } as never });
  vi.spyOn(cloudApi, 'me').mockImplementation(async () => useCloudMe.getState().me ?? new Promise(() => {}));
});
afterEach(() => {
  document.querySelectorAll(`meta[name="${OFFERED_META}"]`).forEach((m) => m.remove());
  setLauncherFetchForTests(null);
  resetCloudMeForTests();
  vi.restoreAllMocks();
});

it.each<[OfferedAi[], RegExp]>([
  [['site'], /real app\. Press Start: .+ opens in a terminal tab\./],
  [['site', 'claude'], /Pick one/],
  [['claude'], /Pick one/],
])('with %j the card says what is to do', async (page, want) => {
  world({ page });
  show();
  await settled();
  expect(launcher()).toHaveTextContent(want);
  if (page.length === 1 && page[0] === 'site') expect(launcher()).not.toHaveTextContent(/pick one/i);
});

describe('the list (pure)', () => {
  it('pageOffer: the meta of the page; without it none; an empty one offers nothing', () => {
    expect(pageOffer()).toBeNull();
    world({ page: ['site', 'codex'] });
    expect(pageOffer()).toEqual(['site', 'codex']);
    document.querySelector(`meta[name="${OFFERED_META}"]`)!.setAttribute('content', '');
    expect(pageOffer()).toEqual([]);
  });
  it.each<[AgentOffer, AgentOffer, AgentOffer]>([
    [null, null, null],
    [['claude'], null, ['claude']],
    [null, ['claude'], ['claude']],
    [['codex', 'site', 'claude'], ['claude', 'codex'], ['codex', 'claude']],
    [['site'], ['claude'], []],
  ])('joinOffers(%j, %j) = %j: what both have, in the order of the page', (page, server, want) => expect(joinOffers(page, server)).toEqual(want));
  it('shownOffer: site goes once the gateway said this account has none; not before it answered', () => {
    const offer: AgentOffer = ['site', 'claude'];
    expect(shownOffer(offer, makeCloudMe({ ai: AI }))).toBe(offer);
    expect(shownOffer(offer, null)).toBe(offer);
    expect(shownOffer(offer, makeCloudMe())).toEqual(['claude']);
    expect(shownOffer(null, makeCloudMe())).toBeNull();
  });
  it.each<[string, Partial<Parameters<typeof listedChoice>[0]>, ReturnType<typeof listedChoice>]>([
    ['the first of the list', {}, 'codex'],
    ['the first that can start now', { agents: [cli('codex', { found: false }), cli('opencode'), cli('claude')] }, 'opencode'],
    ['not the site\'s AI while it has a problem', { shown: ['site', 'claude'], siteReady: false }, 'claude'],
    ['none can start: the first', { agents: [cli('codex', { found: false }), cli('opencode', { found: false }), cli('claude', { found: false })] }, 'codex'],
    ['the remembered one', { remembered: 'claude' }, 'claude'],
    ['Manual when remembered', { remembered: 'manual' }, 'manual'],
    ['a remembered one that is not offered any more: the first', { shown: ['codex'], remembered: 'claude' }, 'codex'],
    ['OpenCode remembered with a model that is not offered any more: the first', { remembered: 'opencode', rememberedAi: 'own' }, 'codex'],
    ['OpenCode remembered with the site\'s AI', { remembered: 'opencode', rememberedAi: 'halugraph' }, 'opencode'],
    ['nothing offered', { shown: [] }, null],
  ])('listedChoice: %s', (_name, over, want) => {
    expect(listedChoice({ shown: ['codex', 'site', 'claude'], remembered: null, rememberedAi: null, agents: [cli('claude'), cli('codex'), cli('opencode')], siteReady: true, ...over })).toBe(want);
  });
});

describe('the launcher', () => {
  it.each<[readonly OfferedAi[], string[], string[]]>([
    [['codex', 'claude'], ['codex', 'claude', 'manual'], []],
    [['claude', 'site'], ['claude', 'opencode', 'manual'], []],
    [['site', 'opencode'], ['opencode', 'manual'], ['halugraph', 'own']],
    [['opencode', 'site'], ['opencode', 'manual'], ['own', 'halugraph']],
    [['opencode'], ['opencode', 'manual'], []],
    [['site'], ['opencode'], ['halugraph']],
  ])('%j: the rows %j, the models %j, the first one selected', async (page, wantRows, wantModels) => {
    world({ page });
    show();
    await settled();
    expect(rows()).toEqual(wantRows);
    expect(models()).toEqual(wantModels);
    expect(launcher()).toHaveAttribute('data-choice', wantRows[0]);
  });

  it('the first frame, before any answer, already names only what is offered', () => {
    world({ page: ['claude'], me: 'pending', agents: null });
    show();
    expect(rows()).toEqual(['claude', 'manual']);
    expect(document.body.textContent).not.toMatch(/Codex|OpenCode/);
  });

  it('the page and the project server disagree (a changed brand): only what both have', async () => {
    world({ page: ['claude', 'codex'], server: ['codex', 'opencode'] });
    show();
    await settled();
    expect(rows()).toEqual(['codex', 'manual']);
    expect(screen.getByTestId('launcher-offer-restart')).toHaveTextContent('Claude Code: restart your workspace to get it');
    expect(screen.getByRole('button', { name: 'Restart workspace' })).toBeInTheDocument();
  });

  it.each<[OfferedAi[], OfferedAi[], Parameters<typeof world>[0]['me'], string[], string | null]>([
    [['codex'], ['claude'], undefined, [], 'Codex: restart your workspace to get it'],
    [['site'], ['claude'], undefined, [], 'halugraph AI: restart your workspace to get it'],
    [['site', 'claude'], ['claude'], undefined, ['claude', 'manual'], 'halugraph AI: restart your workspace to get it'],
    [['site', 'codex', 'claude'], ['claude'], undefined, ['claude', 'manual'], 'halugraph AI and Codex: restart your workspace to get them'],
    // no budget: a restart would not bring it
    [['site', 'claude'], ['claude'], null, ['claude', 'manual'], null],
    [['claude'], ['claude', 'codex'], undefined, ['claude', 'manual'], null],
  ])('the brand says %j now, the project server still %j (account %j)', async (page, server, me, wantRows, hint) => {
    world({ page, server, me });
    show();
    await settled();
    expect(rows()).toEqual(wantRows);
    expect(screen.queryByTestId('launcher-nothing-offered')).toBeNull();
    if (hint === null) expect(screen.queryByTestId('launcher-offer-restart')).toBeNull();
    else expect(screen.getByTestId('launcher-offer-restart').querySelector('span')).toHaveTextContent(hint);
  });

  it('the brand has only the site\'s AI now, the account none, the project server the old list: not "restart"', async () => {
    world({ page: ['site'], server: ['claude'], me: null });
    show();
    await settled();
    expect(screen.queryByTestId('launcher-offer-restart')).toBeNull();
    expect(screen.getByTestId('launcher-nothing-offered')).toHaveTextContent('halugraph AI is not available to your account.');
  });

  it('the page has no list yet, the server has: the server\'s', async () => {
    world({ server: ['codex'] });
    show();
    await settled();
    expect(rows()).toEqual(['codex', 'manual']);
  });

  it('only the site\'s AI: it starts with it, never without', async () => {
    world({ page: ['site'], agents: [cli('opencode', { modelHint: 'Sign in to a model provider first.' })] });
    show();
    await settled();
    expect(launcher()).not.toHaveTextContent('Sign in to a model provider');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Start OpenCode' }));
    expect(launchAgent).toHaveBeenCalledWith(expect.objectContaining({ agent: 'opencode', ai: 'halugraph' }));
  });

  it('only the site\'s AI, and the project server cannot start it yet: Start stays off, the restart line says why', async () => {
    world({ page: ['site'], agents: [cli('opencode', { halugraphAi: undefined })] });
    show();
    await settled();
    expect(screen.getByRole('button', { name: 'Start OpenCode' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restart workspace' })).toBeInTheDocument();
  });

  it('while the gateway is asked the site\'s AI says "Checking…"; then the account has none: one quiet line', async () => {
    world({ page: ['site'], me: 'pending' });
    show();
    await settled();
    expect(launcher()).toHaveTextContent('Checking…');
    expect(screen.getByRole('button', { name: 'Start OpenCode' })).toBeDisabled();
    act(() => useCloudMe.setState({ me: makeCloudMe() }));
    expect(screen.getByTestId('launcher-nothing-offered')).toHaveTextContent(`halugraph AI is not available to your account. Ask whoever runs ${SITE}.`);
    expect(rows()).toEqual([]);
    expect(screen.queryByRole('button', { name: /^Start/ })).toBeNull();
  });

  it('the account has none of the site\'s AI: the others stay', async () => {
    world({ page: ['site', 'claude'], me: null });
    show();
    await settled();
    expect(rows()).toEqual(['claude', 'manual']);
  });

  it('the gateway does not answer: that is said, not that the account has none; Try again asks it', async () => {
    world({ page: ['site'], me: 'pending' });
    useCloudMe.setState({ me: null, error: 'offline' });
    show();
    await settled();
    expect(screen.queryByTestId('launcher-nothing-offered')).toBeNull();
    expect(rows()).toEqual(['opencode']);
    expect(screen.getByRole('button', { name: 'Start OpenCode' })).toBeDisabled();
    expect(screen.getByTestId('launcher-ai-silent')).toHaveTextContent(HALUGRAPH_AI_SILENT);
    vi.mocked(cloudApi.me).mockImplementation(async () => makeCloudMe({ ai: AI }));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    await settled();
    expect(screen.queryByTestId('launcher-ai-silent')).toBeNull();
    expect(screen.getByRole('button', { name: 'Start OpenCode' })).toBeEnabled();
  });

  it('the gateway does not answer: OpenCode still starts with the user\'s own', async () => {
    world({ page: ['site', 'opencode', 'claude'], me: 'pending', agents: [cli('opencode'), cli('claude')] });
    useCloudMe.setState({ me: null, error: 'offline' });
    show();
    await settled();
    expect(rows()).toEqual(['opencode', 'claude', 'manual']);
    expect(launcher()).toHaveAttribute('data-choice', 'opencode');
    expect(screen.getByRole('button', { name: 'Start OpenCode' })).toBeEnabled();
  });

  it('the gateway does not answer: the first AI that can start is preselected', async () => {
    world({ page: ['site', 'claude'], me: 'pending' });
    show();
    await settled();
    expect(launcher()).toHaveAttribute('data-choice', 'opencode');
    act(() => useCloudMe.setState({ error: 'offline' }));
    expect(rows()).toEqual(['opencode', 'claude', 'manual']);
    expect(launcher()).toHaveAttribute('data-choice', 'claude');
  });

  it('nothing is offered at all: one line, in both colours', async () => {
    for (const mode of ['dark', 'light'] as const) {
      world({ page: [] });
      const r = show(mode);
      await settled();
      expect(screen.getByTestId('launcher-nothing-offered')).toHaveTextContent('This site has no AI agent at the moment.');
      r.unmount();
    }
  });

  it('a used-up site AI is not preselected while another can start', async () => {
    world({ page: ['site', 'codex'], me: USED_UP });
    show();
    await settled();
    expect(launcher()).toHaveAttribute('data-choice', 'codex');
  });

  it('an AI the site no longer offers is forgotten: the first of the list', async () => {
    saveChoice(ROOT, 'claude');
    world({ page: ['codex'] });
    show();
    await settled();
    expect(launcher()).toHaveAttribute('data-choice', 'codex');
  });
});

describe('one click', () => {
  it('starts the first of the list', async () => {
    world({ page: ['codex', 'claude'] });
    await expect(quickStartAgent()).resolves.toBe('started');
    expect(launchAgent).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex' }));
  });

  it('the site\'s AI first: the card and its note come before the first start; after that one click starts it', async () => {
    world({ page: ['site', 'claude'] });
    await expect(quickStartAgent({ explain: true })).resolves.toBe('panel');
    expect(launchAgent).not.toHaveBeenCalled();
    expect(toasts()).toContain(HALUGRAPH_AI_READ_FIRST);
    saveAiChoice(ROOT, 'halugraph');
    await expect(quickStartAgent()).resolves.toBe('started');
    expect(launchAgent).toHaveBeenCalledWith(expect.objectContaining({ agent: 'opencode', ai: 'halugraph' }));
  });

  it('own AI remembered from before, only the site\'s offered now: OpenCode does not start plain', async () => {
    saveChoice(ROOT, 'opencode');
    saveAiChoice(ROOT, 'own');
    world({ page: ['site'] });
    await expect(quickStartAgent({ explain: true })).resolves.toBe('panel');
    expect(launchAgent).not.toHaveBeenCalled();
  });

  it('nothing for this account: the panel, and why', async () => {
    world({ page: ['site'], me: null });
    await expect(quickStartAgent({ explain: true })).resolves.toBe('panel');
    expect(toasts()).toContain(`halugraph AI is not available to your account. Ask whoever runs ${SITE}.`);
    expect(launchAgent).not.toHaveBeenCalled();
  });

  it('the project server still has the old list: the panel, and that a restart helps; the menu says so too', async () => {
    world({ page: ['codex'], server: ['claude'] });
    await expect(quickStartAgent({ explain: true })).resolves.toBe('panel');
    expect(toasts()).toContain('Codex: restart your workspace to get it');
    show('dark', <StatusBar />);
    await userEvent.setup().click(screen.getByTestId('status-start-agent'));
    await settled();
    const items = within(screen.getByRole('menu', { name: 'Start agent' })).getAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(['Codex: restart your workspace to get it']);
    await userEvent.setup().click(items[0]);
    expect(screen.queryByRole('menu', { name: 'Start agent' })).toBeNull();
  });

  it.each<[readonly OfferedAi[], (string | RegExp)[]]>([
    [['codex', 'claude'], [/^Codex/, /^Claude Code/, 'Manual instructions…']],
    [['site'], [/^OpenCode/]],
  ])('the status bar\'s menu for %j', async (page, want) => {
    world({ page });
    show('dark', <StatusBar />);
    await userEvent.setup().click(screen.getByTestId('status-start-agent'));
    await settled();
    const items = within(screen.getByRole('menu', { name: 'Start agent' })).getAllByRole('menuitem').map((i) => i.textContent);
    expect(items).toHaveLength(want.length);
    want.forEach((w, i) => expect(items[i]).toMatch(w));
  });
});

describe('an agent that ended or stopped', () => {
  const aiTerm: TerminalInfo = { id: 't9', title: 'OpenCode', kind: 'agent', agent: 'opencode', ai: 'halugraph', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-10-11T10:00:00.000Z' };

  it.each<[AgentOffer, boolean]>([[null, true], [['site', 'opencode'], true], [['site', 'claude'], false]])('"Use your own AI" with %j: %s, in the toast and in the panel', async (page, there) => {
    world({ page, me: USED_UP, terminals: [aiTerm] });
    renderHook(() => useAiStoppedWatch());
    show('dark', <AiStoppedNotice />);
    await waitFor(() => expect(useUi.getState().toasts.some((t) => t.title === AI_STOPPED_TITLE)).toBe(true));
    const toast = useUi.getState().toasts.find((t) => t.title === AI_STOPPED_TITLE)!;
    expect(toast.actions!.some((a) => a.label === 'Use your own AI')).toBe(there);
    expect(screen.queryByRole('button', { name: 'Use your own AI' }) !== null).toBe(there);
    expect(screen.getByRole('button', { name: 'Open terminal' })).toBeInTheDocument();
  });

  it('Restart of its tab only while the site offers it; a shell can always restart', async () => {
    world({ page: ['site', 'codex'] });
    await act(() => refreshAgents());
    const may = (info: Parameters<typeof useMayRestart>[0]) => renderHook(() => useMayRestart(info)).result.current;
    expect(may({ agent: 'opencode', ai: 'halugraph' })).toBe(true);
    expect(may({ agent: 'opencode' })).toBe(false);
    expect(may({ agent: 'claude' })).toBe(false);
    expect(may({ agent: 'codex' })).toBe(true);
    expect(may({})).toBe(true);
    expect(may(undefined)).toBe(true);
  });
});
