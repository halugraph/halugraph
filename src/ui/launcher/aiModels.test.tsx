/**
 * *(halugraph AI, spec §13.17 The launcher)* Several Gemini models: which ones a project offers, the group "Gemini model", what is
 * remembered, which model each kind of start asks for, and the notices. With a single model nothing of it shows.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { OFFERED_META, type AgentLaunchRequest, type AgentLaunchResponse } from '../../shared/api';
import type { CloudAiInfo, CloudAiModel } from '../../shared/cloudApi';
import type { AgentCliInfo, TerminalInfo } from '../../shared/types';
import { api } from '../api/client';
import { cloudApi } from '../cloud/client';
import { resetCloudSessionForTests } from '../cloud/session';
import { resetCloudMeForTests, useCloudMe } from '../cloud/usage';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { resetViewForTests, useView } from '../state/view';
import { resetWorkbenchForTests } from '../state/workbench';
import { resetTerminalsForTests, setTerminalDepsForTests } from '../terminal/terminals';
import { flushPromises, makeCloudMe, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { AgentLauncher } from './AgentLauncher';
import { AiStoppedNotice, resetAiStoppedForTests, useAiStoppedWatch } from './AiStoppedNotice';
import { AutoStartNotice, resetAutoNoticeForTests } from './AutoStartNotice';
import { resetAutoStartForTests, useAutoStartWatch } from './autoStart';
import {
  AI_MODEL_KEY,
  AI_MODELS_CAPTION,
  CHOICE_LIMIT,
  GEMINI_MODEL_LABEL,
  HALUGRAPH_AI_MODELS_RESTART,
  HALUGRAPH_AI_NOTE,
  aiModelBlocker,
  aiModelLine,
  aiModelsOffered,
  autoAiModel,
  autoStartModelLines,
  forgetAiModels,
  loadAiModel,
  parseAgentsAvailable,
  pickAiModel,
  saveAiChoice,
  saveAiModel,
  saveChoice,
} from './model';
import { opencodeOneClick, refreshAgents, resetLauncherForTests, setLauncherFetchForTests, startOpenCodeOneClick, useLauncher } from './state';

const initial = useStore.getState();
const ROOT = '/home/ada/my synth';
const HELIUM = 'gemini-helium';
const CARBON = 'gemini-4-carbon';
const FLASH = 'gemini-3.8-flash';
const START = '2026-12-30T10:00:00.000Z';
const helium: CloudAiModel = { model: HELIUM, thinking: 'medium', costFactor: 1 };
const carbon: CloudAiModel = { model: CARBON, thinking: 'medium', note: 'strongest reasoning', costFactor: 2.7 };
const base = { usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-12-31T00:00:00.000Z' };
const ONE: CloudAiInfo = { ...base, model: FLASH };
const TWO: CloudAiInfo = { ...base, model: HELIUM, models: [helium, carbon] };
const both = { model: HELIUM, models: [HELIUM, CARBON] };
const opencode = (halugraphAi: AgentCliInfo['halugraphAi'], patch: Partial<AgentCliInfo> = {}): AgentCliInfo => ({ id: 'opencode', found: true, version: '1.19.6', firstPrompt: false, halugraphAi, ...patch });
const aiTerm = (patch: Partial<TerminalInfo> = {}): TerminalInfo => ({ id: 't1', title: 'OpenCode · halugraph AI', kind: 'agent', agent: 'opencode', ai: 'halugraph', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: START, ...patch });

describe('which models a project offers', () => {
  const ids = (ai: CloudAiInfo, ws: AgentCliInfo['halugraphAi'] | null) => {
    const o = aiModelsOffered(ai, ws ?? null);
    return [o.listed, o.models.map((m) => m.model)];
  };
  it.each<[string, CloudAiInfo, AgentCliInfo['halugraphAi'] | null, [boolean, string[]]]>([
    ['a single model on both sides', ONE, { model: FLASH }, [false, [FLASH]]],
    ['a single model on both sides, another one: as it was before models could be listed', ONE, { model: HELIUM }, [false, [FLASH]]],
    ['two on both sides', TWO, both, [true, [HELIUM, CARBON]]],
    ["the site's order", TWO, { model: CARBON, models: [CARBON, HELIUM] }, [true, [HELIUM, CARBON]]],
    ['the workspace is older and has one of them', TWO, { model: CARBON }, [true, [CARBON]]],
    ['the workspace is older and has none of them', TWO, { model: FLASH }, [true, []]],
    ['the site went back to one of them', { ...base, model: HELIUM }, both, [true, [HELIUM]]],
    ['the site went back to another one', ONE, both, [true, []]],
    ['a list of one', { ...base, model: HELIUM, models: [helium] }, { model: HELIUM, models: [HELIUM] }, [true, [HELIUM]]],
    ['the workspace is not known yet', TWO, null, [true, [HELIUM, CARBON]]],
  ])('%s', (_what, ai, ws, want) => expect(ids(ai, ws)).toEqual(want));

  it('the workspace names its list only when it is well-formed', () => {
    const read = (ai: unknown) => parseAgentsAvailable({ agents: [{ id: 'opencode', found: true, halugraphAi: ai }] })[0].halugraphAi;
    expect(read(both)).toEqual(both);
    for (const models of [[], [CARBON, HELIUM], [HELIUM, HELIUM], [HELIUM, 'x'], 'x', null, [HELIUM, 'gemini-1', 'gemini-2', 'gemini-3', 'gemini-4']]) expect(read({ model: HELIUM, models }), JSON.stringify(models)).toEqual({ model: HELIUM });
  });

  it('the one selected: the first wanted one that is offered, else the first', () => {
    const o = aiModelsOffered(TWO, both).models;
    expect(pickAiModel(o, null, CARBON)?.model).toBe(CARBON);
    expect(pickAiModel(o, HELIUM, CARBON)?.model).toBe(HELIUM);
    expect(pickAiModel(o, FLASH, null)?.model).toBe(HELIUM);
    expect(pickAiModel([], CARBON)).toBeNull();
  });
});

describe('the model of an automatic start: what the user chose, else the default, never another one', () => {
  const blocked = (m: CloudAiModel): CloudAiModel => ({ ...m, blocked: 'user' });
  it.each<[string, CloudAiInfo, AgentCliInfo['halugraphAi'], string | null, string | null]>([
    ['nothing chosen', TWO, both, null, HELIUM],
    ['Carbon chosen', TWO, both, CARBON, CARBON],
    ['Carbon chosen, which today’s budget does not allow', { ...TWO, models: [helium, blocked(carbon)] }, both, CARBON, HELIUM],
    ['a chosen one that is gone', TWO, both, FLASH, HELIUM],
    ['the default is blocked: not the other one', { ...TWO, models: [blocked(helium), carbon] }, both, null, null],
    ['this workspace has only the dearer one', TWO, { model: CARBON }, null, null],
    ['… which was chosen', TWO, { model: CARBON }, CARBON, CARBON],
    ['no common model', TWO, { model: FLASH }, null, null],
    ['one model, with an old choice', { ...base, model: HELIUM }, both, CARBON, HELIUM],
    ['one model on both sides', ONE, { model: FLASH }, CARBON, FLASH],
  ])('%s', (_what, ai, ws, remembered, want) => expect(autoAiModel(ai, ws ?? null, remembered)).toBe(want));
});

describe('the texts', () => {
  it('a second line: its note, or the default; what it costs from 1.2 times on; blocked instead of both', () => {
    expect(aiModelLine(helium, HELIUM)).toBe('the default');
    expect(aiModelLine(carbon, HELIUM)).toBe('strongest reasoning · uses your budget about 2.7× as fast');
    expect(aiModelLine({ ...helium, note: 'for every day' }, HELIUM)).toBe('for every day');
    expect(aiModelLine({ ...carbon, note: undefined, costFactor: 1.1 }, HELIUM)).toBe('');
    expect(aiModelLine({ ...carbon, note: undefined, costFactor: 1.2 }, HELIUM)).toBe('uses your budget about 1.2× as fast');
    expect(aiModelLine({ ...carbon, blocked: 'user' }, HELIUM)).toBe('needs more budget than you have left today');
    expect(aiModelLine({ ...carbon, blocked: 'total' }, HELIUM)).toBe("needs more than is left of today's budget for everyone");
  });
  it('one click on a blocked model names one that is not', () => {
    const b = { ...carbon, blocked: 'user' as const };
    expect(aiModelBlocker(b, [helium, b])).toBe('Gemini 4 Carbon needs more budget than you have left today — choose Gemini Helium in the Agent panel.');
    expect(aiModelBlocker(b, [b])).toBe('Gemini 4 Carbon needs more budget than you have left today — choose in the Agent panel.');
    expect(aiModelBlocker(helium, [helium, b])).toBeNull();
  });
  it('the notice of an automatic start: a choice that does not fit today, and what a dearer model costs beside the one that runs', () => {
    const lines = (models: CloudAiModel[], running: string, remembered: string | null = null) => autoStartModelLines(models, running, remembered);
    const costs = 'Switching to Gemini 4 Carbon (`/models` in its terminal) uses your budget about 2.7× as fast.';
    expect(lines([helium, carbon], HELIUM)).toEqual([costs]);
    expect(lines([helium, carbon], CARBON, CARBON)).toEqual([]);
    // beside a cheaper third one: against the one that runs, not against the cheapest
    expect(lines([{ ...helium, costFactor: 2 }, { ...carbon, costFactor: 5.3 }, { model: FLASH, thinking: 'medium', costFactor: 1 }], HELIUM)).toEqual([costs]);
    expect(lines([helium, { ...carbon, costFactor: 1.1 }], HELIUM)).toEqual([]);
    expect(lines([helium, { ...carbon, costFactor: undefined }], HELIUM)).toEqual([]);
    expect(lines([helium, { ...carbon, blocked: 'user' }], HELIUM, CARBON)).toEqual(['Gemini 4 Carbon, your choice, needs more budget than you have left today.']);
    expect(lines([helium, { ...carbon, blocked: 'total' }], HELIUM, CARBON)).toEqual(["Gemini 4 Carbon, your choice, needs more than is left of today's budget for everyone."]);
    // blocked, but not the user's choice; or chosen and not blocked (chosen after the start)
    expect(lines([helium, { ...carbon, blocked: 'user' }], HELIUM)).toEqual([costs]);
    expect(lines([helium, carbon], HELIUM, CARBON)).toEqual([costs]);
    expect(lines([helium, carbon], FLASH)).toEqual([]);
  });
  it('the note: whose choice the model is, and that Google may keep parts of a session; both not for one older model', () => {
    const cache = 'does not use it to improve its products. Google may also keep parts of a session for up to 12 hours, so that repeated steps cost less. halugraph.com records';
    const chosen = HALUGRAPH_AI_NOTE('halugraph.com', CARBON, 5_000_000, 'yours');
    expect(chosen).toContain("**halugraph AI** is Gemini 4 Carbon (your choice; `/models` switches) on Google's Gemini API, paid for by halugraph.com");
    expect(chosen).toContain(cache);
    expect(HALUGRAPH_AI_NOTE('halugraph.com', HELIUM, 5_000_000, 'default')).toContain('is Gemini Helium (the default; `/models` switches) on');
    // a single Gemini 4 model is kept as long; Gemini 3.8 Flash alone reads as it always did (pinned in model.test.ts)
    expect(HALUGRAPH_AI_NOTE('halugraph.com', HELIUM, 5_000_000)).toContain(cache);
    expect(HALUGRAPH_AI_NOTE('halugraph.com', HELIUM, 5_000_000)).toContain("is Gemini Helium on Google's");
    expect(HALUGRAPH_AI_NOTE('halugraph.com', FLASH, 5_000_000)).not.toContain('12 hours');
  });
});

describe('the remembered model', () => {
  it('per project, the least recent forgotten, removable, and only Gemini names', () => {
    for (let i = 0; i <= CHOICE_LIMIT; i++) saveAiModel(`/p${i}`, CARBON);
    expect(loadAiModel('/p0')).toBeNull();
    expect(loadAiModel('/p1')).toBe(CARBON);
    saveAiModel('/p1', null);
    expect(loadAiModel('/p1')).toBeNull();
    localStorage.setItem(AI_MODEL_KEY, JSON.stringify({ projects: [['/a', 'x y'], ['/b', HELIUM], ['/c'], 7] }));
    expect([loadAiModel('/a'), loadAiModel('/b'), loadAiModel('/c'), loadAiModel(undefined)]).toEqual([null, HELIUM, null, null]);
    localStorage.setItem(AI_MODEL_KEY, 'no json');
    expect(loadAiModel('/b')).toBeNull();
  });
  it('all forgotten; a blocked storage is no error', () => {
    saveAiModel('/a', CARBON);
    saveAiModel('/b', HELIUM);
    forgetAiModels();
    expect(localStorage.getItem(AI_MODEL_KEY)).toBeNull();
    expect(() => forgetAiModels({ removeItem: () => { throw new Error('blocked'); } })).not.toThrow();
  });
  it('nothing to forget writes nothing', () => {
    saveAiModel(ROOT, null);
    expect(localStorage.getItem(AI_MODEL_KEY)).toBeNull();
  });
});

// ---------------------------------------------------------------------------

let launchAgent: ReturnType<typeof vi.fn>;
let deleteTerminal: ReturnType<typeof vi.fn>;
function world(o: { ai?: CloudAiInfo; ws?: AgentCliInfo['halugraphAi']; terminals?: TerminalInfo[]; offer?: string; autoStart?: boolean } = {}) {
  if (o.offer) {
    const meta = document.createElement('meta');
    meta.name = OFFERED_META;
    meta.content = o.offer;
    document.head.append(meta);
  }
  setLauncherFetchForTests(async () => new Response(JSON.stringify({ agents: [opencode(o.ws ?? both)], ...(o.offer ? { offered: o.offer.split(' ') } : {}), ...(o.autoStart ? { autoStart: true } : {}) })));
  useStore.setState({ server: makeServerState({ project: makeProject({ root: ROOT, terminal: { available: true }, hosted: makeHosted() }), terminals: o.terminals ?? [] }) });
  useCloudMe.setState({ me: makeCloudMe({ ai: o.ai ?? TWO }) });
}
const show = (node = <AgentLauncher />, mode: 'dark' | 'light' = 'dark') => render(<ThemeProvider theme={createAppTheme(mode)}>{node}</ThemeProvider>);
const settled = () => act(async () => void (await flushPromises()));
const group = () => screen.queryByRole('radiogroup', { name: GEMINI_MODEL_LABEL });
const radio = (model: string) => group()!.querySelector<HTMLElement>(`[data-model="${model}"]`)!;
const start = () => screen.getByRole('button', { name: 'Start OpenCode' });
const launcher = () => screen.getByTestId('agent-launcher');
const asked = () => launchAgent.mock.calls.map(([r]) => r as AgentLaunchRequest);
const toasts = () => useUi.getState().toasts;

beforeEach(() => {
  resetTerminalsForTests();
  resetUiForTests();
  resetWorkbenchForTests();
  resetLauncherForTests();
  resetCloudMeForTests();
  resetCloudSessionForTests();
  resetAiStoppedForTests();
  resetAutoStartForTests();
  resetAutoNoticeForTests();
  resetViewForTests();
  localStorage.clear();
  useStore.setState(initial, true);
  useView.setState({ view: 'full' });
  launchAgent = vi.fn(async (r: AgentLaunchRequest): Promise<AgentLaunchResponse> => ({ terminal: aiTerm({ id: 'n1', ...(r.aiModel ? { aiModel: r.aiModel } : {}) }), ai: 'halugraph' }));
  deleteTerminal = vi.fn(async () => ({ deleted: 't1' }));
  setTerminalDepsForTests({ api: { launchAgent, deleteTerminal, createTerminal: vi.fn() } as never });
  vi.spyOn(api, 'setAutoStart').mockResolvedValue({ allowed: false });
  vi.spyOn(cloudApi, 'me').mockImplementation(async () => useCloudMe.getState().me ?? makeCloudMe());
});
afterEach(() => {
  document.querySelectorAll(`meta[name="${OFFERED_META}"]`).forEach((m) => m.remove());
  setLauncherFetchForTests(null);
  resetCloudMeForTests();
  resetAutoStartForTests();
  resetViewForTests();
  vi.restoreAllMocks();
});

describe('the card', () => {
  it('one model on either side: no group, no word about models, the launch as before, nothing remembered', async () => {
    saveAiModel(ROOT, CARBON);
    world({ ai: ONE, ws: { model: FLASH } });
    show();
    await waitFor(() => expect(start()).toBeEnabled());
    expect(group()).toBeNull();
    expect(launcher()).not.toHaveTextContent(/\/models|12 hours|your choice/);
    await userEvent.setup().click(start());
    expect(asked()).toEqual([{ agent: 'opencode', ai: 'halugraph', cols: expect.any(Number), rows: expect.any(Number) }]);
    // the choice of another time is dropped, without a word
    expect(localStorage.getItem(AI_MODEL_KEY)).toBe(JSON.stringify({ projects: [] }));
    expect(toasts()).toEqual([]);
  });

  it('two: the group with its lines; the choice names itself everywhere, is remembered at Start and sent; Try again sends it again', async () => {
    const user = userEvent.setup();
    world();
    show();
    await waitFor(() => expect(group()).toBeInTheDocument());
    expect(within(group()!).getAllByRole('radio').map((r) => [r.textContent, r.getAttribute('aria-checked')])).toEqual([
      ['Gemini Heliumthe default', 'true'],
      ['Gemini 4 Carbonstrongest reasoning · uses your budget about 2.7× as fast', 'false'],
    ]);
    expect(launcher()).toHaveTextContent(AI_MODELS_CAPTION);
    // nobody chose the default
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent('is Gemini Helium (the default; /models switches) on');
    await user.click(radio(CARBON));
    expect(loadAiModel(ROOT)).toBeNull();
    expect(screen.getByRole('radiogroup', { name: 'Model for OpenCode' })).toHaveTextContent('Gemini 4 Carbon from');
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent('is Gemini 4 Carbon (your choice; /models switches) on');
    launchAgent.mockRejectedValueOnce(new Error('no'));
    await user.click(start());
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(asked().map((r) => r.aiModel)).toEqual([CARBON, CARBON]);
    expect(loadAiModel(ROOT)).toBe(CARBON);
    await waitFor(() => expect(screen.getByTestId('launcher-progress')).toHaveTextContent('is Gemini 4 Carbon (your choice'));
  });

  it("a model's line is never cut, however long the site's note is: the end says what it costs", async () => {
    world({ ai: { ...TWO, models: [helium, { ...carbon, note: 'x '.repeat(40).trim() }] } });
    show();
    await waitFor(() => expect(group()).toBeInTheDocument());
    const line = (of: HTMLElement) => getComputedStyle(of.querySelector('[title]')!);
    expect(line(radio(CARBON)).overflow).not.toBe('hidden');
    expect(line(screen.getByRole('radio', { name: /^halugraph AI/ })).overflow).toBe('hidden');
  });

  it('the remembered one is selected; one that is gone is not, and the default is', async () => {
    saveAiModel(ROOT, CARBON);
    world();
    const page = show();
    await waitFor(() => expect(radio(CARBON)).toHaveAttribute('aria-checked', 'true'));
    page.unmount();
    saveAiModel(ROOT, FLASH);
    show();
    await waitFor(() => expect(radio(HELIUM)).toHaveAttribute('aria-checked', 'true'));
    expect(toasts()).toEqual([]);
  });

  it('is there only while halugraph AI is selected; keyboard as in the other groups', async () => {
    const user = userEvent.setup();
    world();
    show();
    await waitFor(() => expect(group()).toBeInTheDocument());
    radio(HELIUM).focus();
    await user.keyboard('{ArrowDown}');
    expect(radio(CARBON)).toHaveFocus();
    expect(radio(CARBON)).toHaveAttribute('aria-checked', 'true');
    await user.keyboard('{ArrowDown}');
    expect(radio(HELIUM)).toHaveFocus();
    await user.keyboard('{End}{Home}');
    expect(radio(HELIUM)).toHaveAttribute('aria-checked', 'true');
    expect(within(group()!).getAllByRole('radio').filter((r) => r.tabIndex === 0)).toHaveLength(1);
    await user.tab({ shift: true });
    expect(screen.getByRole('radio', { name: /^halugraph AI/ })).toHaveFocus();
    await user.click(screen.getByRole('radio', { name: /^Your own AI/ }));
    expect(group()).toBeNull();
    await user.click(start());
    expect(asked()[0]).not.toHaveProperty('aiModel');
  });

  it.each([['user', 'needs more budget than you have left today'], ['total', "needs more than is left of today's budget for everyone"]] as const)('blocked by %s: it says why and does not start; the other one does', async (by, line) => {
    const user = userEvent.setup();
    world({ ai: { ...TWO, models: [helium, { ...carbon, blocked: by }] } });
    show();
    await waitFor(() => expect(group()).toBeInTheDocument());
    await user.click(radio(CARBON));
    expect(radio(CARBON)).toHaveTextContent(line);
    expect(start()).toBeDisabled();
    await user.click(radio(HELIUM));
    expect(start()).toBeEnabled();
  });

  it('no common model: it cannot start and offers the restart; Your own AI can', async () => {
    const user = userEvent.setup();
    world({ ws: { model: FLASH } });
    show(<AgentLauncher />, 'light');
    await waitFor(() => expect(screen.getByTestId('launcher-ai-models-restart')).toHaveTextContent(HALUGRAPH_AI_MODELS_RESTART));
    expect(start()).toBeDisabled();
    expect(group()).toBeNull();
    await user.click(within(launcher()).getByRole('button', { name: 'Restart workspace' }));
    await waitFor(() => expect(useUi.getState().localDialogs[0]?.markdown).toMatch(/^Restarting your workspace gives this project halugraph AI's current models\./));
    await user.click(screen.getByRole('radio', { name: /^Your own AI/ }));
    expect(screen.queryByTestId('launcher-ai-models-restart')).toBeNull();
    expect(start()).toBeEnabled();
  });

  it('an older workspace with one of the models: no group, that one is named, the launch does not name it, and a choice stays', async () => {
    saveAiModel(ROOT, CARBON);
    world({ ws: { model: HELIUM } });
    show();
    await waitFor(() => expect(start()).toBeEnabled());
    expect(group()).toBeNull();
    expect(launcher()).toHaveTextContent('Gemini Helium from');
    await userEvent.setup().click(start());
    expect(asked()[0]).not.toHaveProperty('aiModel');
    expect(loadAiModel(ROOT)).toBe(CARBON);
  });

  it('… and that one is blocked: the card says why', async () => {
    world({ ai: { ...TWO, models: [helium, { ...carbon, blocked: 'user' }] }, ws: { model: CARBON } });
    show();
    await waitFor(() => expect(screen.getByTestId('launcher-ai-problem')).toHaveTextContent('Gemini 4 Carbon needs more budget than you have left today.'));
    expect(start()).toBeDisabled();
  });

  it('a problem goes first, as with one model', async () => {
    world({ ai: { ...TWO, problem: { code: 'budget-user', text: 'Used up.' } } });
    show();
    await waitFor(() => expect(screen.getByTestId('launcher-ai-problem')).toHaveTextContent('Used up.'));
    expect(start()).toBeDisabled();
  });

  it('*(brands)* where OpenCode is not offered for itself, the group is there and does not name it', async () => {
    world({ offer: 'site' });
    show();
    await waitFor(() => expect(group()).toBeInTheDocument());
    await userEvent.setup().click(radio(CARBON));
    await userEvent.setup().click(start());
    expect(asked()[0].aiModel).toBe(CARBON);
  });
});

describe('one click', () => {
  const remembered = async (model: string | null, o: Parameters<typeof world>[0] = {}) => {
    saveChoice(ROOT, 'opencode');
    saveAiChoice(ROOT, 'halugraph');
    if (model) saveAiModel(ROOT, model);
    world(o);
    await act(() => refreshAgents({ force: true }));
  };
  it('starts the remembered model, else the default', async () => {
    await remembered(CARBON);
    expect(startOpenCodeOneClick()).toBe(true);
    await settled();
    expect(asked()[0]).toMatchObject({ ai: 'halugraph', aiModel: CARBON });
    act(() => useLauncher.setState({ pending: null }));
    saveAiModel(ROOT, FLASH);
    expect(startOpenCodeOneClick()).toBe(true);
    await settled();
    expect(asked()[1].aiModel).toBe(HELIUM);
  });
  it('a blocked one stops with the way out; no common model with the restart', async () => {
    await remembered(CARBON, { ai: { ...TWO, models: [helium, { ...carbon, blocked: 'user' }] } });
    expect(startOpenCodeOneClick()).toBe(false);
    expect(toasts().at(-1)!.message).toBe('Gemini 4 Carbon needs more budget than you have left today — choose Gemini Helium in the Agent panel.');
    await remembered(null, { ws: { model: FLASH } });
    expect(opencodeOneClick()).toEqual({ blocked: HALUGRAPH_AI_MODELS_RESTART });
    expect(launchAgent).not.toHaveBeenCalled();
  });
});

describe('the automatic start', () => {
  const Watch = () => (useAutoStartWatch(), null);
  const watch = async (o: Parameters<typeof world>[0]) => {
    world({ autoStart: true, ...o });
    render(<Watch />);
    await settled();
    return asked();
  };
  it.each<[string, string | null, Parameters<typeof world>[0], object[]]>([
    ['the chosen model', CARBON, {}, [{ aiModel: CARBON }]],
    ['nothing chosen: the default', null, {}, [{ aiModel: HELIUM }]],
    ['the chosen one is blocked: the default', CARBON, { ai: { ...TWO, models: [helium, { ...carbon, blocked: 'user' }] } }, [{ aiModel: HELIUM }]],
    ['no common model: none', null, { ws: { model: FLASH } }, []],
  ])('%s', async (_what, chosen, o, want) => {
    if (chosen) saveAiModel(ROOT, chosen);
    const got = await watch(o);
    expect(got).toHaveLength(want.length);
    if (want.length > 0) expect(got[0]).toMatchObject({ ai: 'halugraph', auto: true, ...want[0] });
    expect(loadAiModel(ROOT)).toBe(chosen);
    expect(toasts()).toEqual([]);
  });
  it('one model: the request names none, whatever was chosen once', async () => {
    saveAiModel(ROOT, CARBON);
    expect(await watch({ ai: ONE, ws: { model: FLASH } })).toEqual([{ agent: 'opencode', ai: 'halugraph', auto: true, cols: expect.any(Number), rows: expect.any(Number) }]);
    // forgotten, so that it does not start by itself once there are several again
    expect(loadAiModel(ROOT)).toBeNull();
    expect(toasts()).toEqual([]);
  });
  it('one model is forgotten also when nothing starts here, for every project', async () => {
    saveAiModel(ROOT, CARBON);
    saveAiModel('/other', CARBON);
    expect(await watch({ ai: ONE, ws: { model: FLASH }, terminals: [aiTerm()] })).toEqual([]);
    expect([loadAiModel(ROOT), loadAiModel('/other')]).toEqual([null, null]);
  });

  const notice = () => screen.getByTestId('ai-auto-started');
  it('the notice names the model when there are several, and not with one', async () => {
    world({ terminals: [aiTerm({ auto: true, aiModel: CARBON })] });
    show(<AutoStartNotice />);
    expect(notice()).toHaveTextContent('halugraph AI started by itself with Gemini 4 Carbon.');
    expect(screen.getByTestId('ai-auto-started-note')).toHaveTextContent('is Gemini 4 Carbon (your choice; /models switches) on');
    act(() => world({ terminals: [aiTerm({ auto: true, aiModel: HELIUM })] }));
    expect(notice()).toHaveTextContent('started by itself with Gemini Helium.');
    expect(screen.getByTestId('ai-auto-started-note')).toHaveTextContent('is Gemini Helium (the default; /models switches) on');
    act(() => world({ ai: ONE, terminals: [aiTerm({ auto: true })] }));
    expect(notice()).toHaveTextContent('halugraph AI started by itself.');
    expect(notice()).not.toHaveTextContent(/your choice|the default/);
  });
  const models = () => screen.queryByTestId('ai-auto-started-models');
  it('it says what a dearer model costs, also in a project that accepted halugraph AI before; nothing with one model', () => {
    saveAiChoice(ROOT, 'halugraph');
    world({ terminals: [aiTerm({ auto: true, aiModel: HELIUM })] });
    show(<AutoStartNotice />);
    expect(models()).toHaveTextContent('Switching to Gemini 4 Carbon (/models in its terminal) uses your budget about 2.7× as fast.');
    expect(screen.queryByTestId('ai-auto-started-note')).toBeNull();
    act(() => world({ ai: ONE, terminals: [aiTerm({ auto: true })] }));
    expect(models()).toBeNull();
  });
  it('it says why the chosen model did not start', () => {
    saveAiChoice(ROOT, 'halugraph');
    saveAiModel(ROOT, CARBON);
    world({ ai: { ...TWO, models: [helium, { ...carbon, blocked: 'user' }] }, terminals: [aiTerm({ auto: true, aiModel: HELIUM })] });
    show(<AutoStartNotice />, 'light');
    expect(models()).toHaveTextContent(/^Gemini 4 Carbon, your choice, needs more budget than you have left today\.$/);
  });
  it('Hide keeps the chosen model', async () => {
    saveAiModel(ROOT, CARBON);
    world({ terminals: [aiTerm({ auto: true, aiModel: HELIUM })] });
    show(<AutoStartNotice />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Hide' }));
    expect(loadAiModel(ROOT)).toBe(CARBON);
  });
});

describe('"OpenCode stopped"', () => {
  const stopped = (code: string, text: string, ai: CloudAiInfo = TWO): CloudAiInfo => ({ ...ai, lastError: { code, text, at: '2026-12-30T10:05:00.000Z' } });
  const buttons = () => within(screen.getByTestId('ai-stopped')).getAllByRole('button').map((b) => `${b.textContent}${b.className.includes('MuiButton-contained') ? '*' : ''}`);
  const Watch = () => (useAiStoppedWatch(), null);

  it('a step too dear, several models: the terminal is the way on, and opening it takes the notice away until the next one', async () => {
    world({ ai: stopped('budget-request', 'Too much.'), terminals: [aiTerm({ aiModel: CARBON })] });
    show(<><Watch /><AiStoppedNotice /></>);
    expect(buttons()).toEqual(['Open terminal*', 'Use your own AI', 'Hide']);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    await userEvent.setup().click(within(screen.getByTestId('ai-stopped')).getByRole('button', { name: 'Open terminal' }));
    expect(screen.queryByTestId('ai-stopped')).toBeNull();
    expect(toasts()).toEqual([]);
    act(() => useCloudMe.setState({ me: makeCloudMe({ ai: { ...TWO, lastError: { code: 'budget-request', text: 'Again.', at: '2026-12-30T10:06:00.000Z' } } }) }));
    expect(screen.getByTestId('ai-stopped')).toHaveTextContent('Again.');
  });
  it('… from the toast too', async () => {
    world({ ai: stopped('budget-request', 'Too much.'), terminals: [aiTerm()] });
    show(<><Watch /><AiStoppedNotice /></>);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    act(() => toasts()[0].actions![0].run());
    expect(screen.queryByTestId('ai-stopped')).toBeNull();
  });
  it('a model that is not offered any more: restart the workspace', async () => {
    world({ ai: stopped('model', 'Only others.'), ws: { model: FLASH }, terminals: [aiTerm()] });
    show(<><Watch /><AiStoppedNotice /></>);
    expect(buttons()).toEqual(['Restart workspace*', 'Open terminal', 'Use your own AI', 'Hide']);
    await waitFor(() => expect(toasts()[0]?.actions?.map((a) => a.label)).toEqual(['Restart workspace', 'Open terminal', 'Use your own AI']));
    await userEvent.setup().click(within(screen.getByTestId('ai-stopped')).getByRole('button', { name: 'Restart workspace' }));
    await waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Restart workspace?'));
  });
  it('the site went back to one model while the agent ran with a list: the same', () => {
    world({ ai: stopped('model', 'Only another.', ONE), terminals: [aiTerm({ aiModel: CARBON })] });
    show(<AiStoppedNotice />);
    expect(buttons()).toEqual(['Restart workspace*', 'Open terminal', 'Use your own AI', 'Hide']);
  });
  it('one model, and every other reason: as always', async () => {
    const usual = ['Open terminal', 'Use your own AI*', 'Hide'];
    world({ ai: stopped('budget-request', 'Too much.', ONE), ws: { model: FLASH }, terminals: [aiTerm()] });
    await act(() => refreshAgents({ force: true }));
    show(<AiStoppedNotice />);
    expect(buttons()).toEqual(usual);
    await userEvent.setup().click(within(screen.getByTestId('ai-stopped')).getByRole('button', { name: 'Open terminal' }));
    expect(screen.getByTestId('ai-stopped')).toBeInTheDocument();
    for (const [code, ai] of [['model', ONE], ['upstream-quota', TWO], ['off', TWO]] as const) {
      act(() => useCloudMe.setState({ me: makeCloudMe({ ai: stopped(code, `${code}.`, ai) }) }));
      expect(buttons(), code).toEqual(usual);
    }
  });
});
