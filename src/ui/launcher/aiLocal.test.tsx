/**
 * *(the local model, spec §13.17)* In the launcher: the picker with its states, what each kind of start asks for, what is remembered, and
 * the notices. The rule behind most of it: a start is on the side the user chose, Google's or not, or there is none.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { AgentLaunchRequest, AgentLaunchResponse } from '../../shared/api';
import type { CloudAiInfo, CloudAiLocal } from '../../shared/cloudApi';
import { AI_REFUSALS } from '../../shared/halugraphAi';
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
import { AgentLauncher, LOCAL_POLL_MS } from './AgentLauncher';
import { AiStoppedNotice, resetAiStoppedForTests, useAiStopped, useAiStoppedWatch } from './AiStoppedNotice';
import { AutoStartNotice } from './AutoStartNotice';
import { resetAutoStartForTests, useAutoStartWatch } from './autoStart';
import {
  AI_LOCAL_CAPTION,
  AI_LOCAL_GONE,
  AI_LOCAL_KEY,
  AI_MODEL_LABEL,
  AI_MODELS_LOCAL_CAPTION,
  GEMINI_MODEL_LABEL,
  HALUGRAPH_AI_LOCAL_NOTE,
  HALUGRAPH_AI_MODELS_RESTART,
  HALUGRAPH_AI_NOTE,
  aiLocalLine,
  aiLocalOffered,
  aiLocalStuck,
  aiModelsChosen,
  aiStoppedHint,
  aiStoppedOf,
  aiStoppedTitle,
  loadAiLocal,
  loadAiModel,
  parseAgentsAvailable,
  saveAiChoice,
  saveAiLocal,
  saveAiModel,
  saveChoice,
} from './model';
import { halugraphAiStatusLabel, opencodeOneClick, refreshAgents, resetLauncherForTests, setLauncherFetchForTests, startAgent, startOpenCodeOneClick, useLauncher } from './state';

const initial = useStore.getState();
const ROOT = '/home/ada/my synth';
const START = '2026-12-30T10:00:00.000Z';
const [FLASH, HELIUM, LOCAL] = ['gemini-3.8-flash', 'gemini-helium', 'local-test-35b'];
const NAME = 'Test 35B';
const ready: CloudAiLocal = { model: LOCAL, name: NAME, state: 'ready' };
const ONE: CloudAiInfo = { model: FLASH, usedMicroUsd: 0, budgetMicroUsd: 5_000_000, resetsAt: '2026-12-31T00:00:00.000Z', local: ready };
const TWO: CloudAiInfo = { ...ONE, model: HELIUM, models: [{ model: HELIUM, thinking: 'medium' }, { model: FLASH, thinking: 'medium' }] };
const here = { model: FLASH, local: { model: LOCAL, name: NAME } };
const here2 = { ...here, model: HELIUM, models: [HELIUM, FLASH] };
const USED_UP = { code: 'budget-user' as const, text: 'Used up.' };
const at = (minute: string) => `2026-12-30T10:${minute}:00.000Z`;
const without = ({ local: _local, ...ai }: CloudAiInfo): CloudAiInfo => ai;
const term = (patch: Partial<TerminalInfo> = {}): TerminalInfo => ({ id: 't1', title: 'OpenCode · halugraph AI', kind: 'agent', agent: 'opencode', ai: 'halugraph', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: START, ...patch });

describe('the rules', () => {
  it('the workspace has it or not; a malformed one is left out alone', () => {
    expect(aiLocalOffered(without(ONE), here)).toBeNull();
    expect(aiLocalOffered(ONE, here)).toEqual({ ...ready, here: true });
    for (const ws of [null, { model: FLASH }, { model: FLASH, local: { model: 'local-other', name: 'Other' } }]) expect(aiLocalOffered(ONE, ws)?.here).toBe(false);
    const read = (local: unknown) => parseAgentsAvailable({ agents: [{ id: 'opencode', found: true, halugraphAi: { model: FLASH, local } }] })[0].halugraphAi;
    expect(read({ ...here.local, more: 1 })).toEqual(here);
    for (const bad of [null, 'x', { model: FLASH, name: 'x' }, { model: LOCAL }, { model: LOCAL, name: '' }]) expect(read(bad), JSON.stringify(bad)).toEqual({ model: FLASH });
  });

  it.each<[string, CloudAiInfo, { pick?: string; local: string | null; model: string | null }, [string, string | undefined]]>([
    ['nothing chosen: never the local one', ONE, { local: null, model: null }, ['gemini', FLASH]],
    ['… also when Google refuses', { ...ONE, problem: USED_UP }, { local: null, model: null }, ['gemini', FLASH]],
    ['remembered', TWO, { local: LOCAL, model: FLASH }, ['local', LOCAL]],
    ['remembered, and off: not Gemini', { ...ONE, local: { ...ready, state: 'off' } }, { local: LOCAL, model: null }, ['local', LOCAL]],
    ['Gemini picked over a remembered one', TWO, { pick: FLASH, local: LOCAL, model: null }, ['gemini', FLASH]],
    ['picked', TWO, { pick: LOCAL, local: null, model: FLASH }, ['local', LOCAL]],
    ['the site has none any more: not Gemini', without(ONE), { local: LOCAL, model: null }, ['gone', undefined]],
    ['the site has another one', { ...ONE, local: { ...ready, model: 'local-other' } }, { pick: LOCAL, local: null, model: null }, ['gone', undefined]],
  ])('chosen: %s', (_what, ai, o, want) => {
    const c = aiModelsChosen(ai, here2, o);
    expect([c.chosen, c.id]).toEqual(want);
    expect(c.model?.model).toBe(c.chosen === 'gemini' ? want[1] : undefined);
  });

  it('its line says where it runs, and first why it cannot start', () => {
    const l = { ...ready, here: true };
    const where = 'not at Google, on a computer of whoever runs halugraph.com';
    expect(aiLocalLine(l, 'halugraph.com')).toBe(`${where} · free · slower in long sessions`);
    expect(aiLocalLine({ ...l, state: 'off' }, 'halugraph.com')).toBe(`not reachable right now · ${where}`);
    expect(aiLocalLine({ ...l, state: 'starting' }, 'halugraph.com')).toBe(`is starting · ${where}`);
    expect(aiLocalLine({ ...l, here: false }, 'halugraph.com')).toBe(`restart your workspace to get it · ${where}`);
    expect(aiLocalStuck(l)).toBeNull();
    expect(aiLocalStuck({ ...l, here: false })).toBe('Test 35B: restart your workspace to get it');
    // a restart ends every terminal: not asked for while it would not help
    expect(aiLocalLine({ ...l, here: false, state: 'off' }, 'halugraph.com')).toBe(`not reachable right now · ${where}`);
    expect(aiLocalStuck({ ...l, here: false, state: 'off' })).toBe('Test 35B cannot be reached right now: the computer it runs on may be off. Your workspace also needs a restart to get it, best once it is ready.');
  });

  it('the notes: where everything goes, what a switch does, and that titles of a Gemini session go to Google', () => {
    const own = HALUGRAPH_AI_LOCAL_NOTE('halugraph.com', NAME);
    for (const part of ['**Test 35B** runs on a computer of whoever runs halugraph.com, not at Google.', 'your messages, the files it reads, the output of its commands', 'uses none of your budget', 'Nothing of a session started with it goes to Google: `/models` has no Gemini model there, and changing to Gemini takes a new start.']) expect(own).toContain(part);
    const before = HALUGRAPH_AI_NOTE('halugraph.com', FLASH, 5_000_000);
    expect(HALUGRAPH_AI_NOTE('halugraph.com', FLASH, 5_000_000, undefined, NAME)).toBe(
      `${before} A session started with Gemini goes on sending its titles to Google, also after a switch to Test 35B with \`/models\`: to keep a session off Google, start it with Test 35B.`,
    );
  });
});

describe('who was stopped', () => {
  const none = { errorAt: null, problem: null };
  const google = { code: 'upstream-quota', text: 'Google says no.', at: at('10') };
  const own = { code: 'off', text: 'Test 35B cannot be reached.', at: at('05') };
  const local = [term({ aiModel: LOCAL })];
  const withOwn = (e: typeof own): CloudAiInfo => ({ ...ONE, local: { ...ready, lastError: e } });

  it('a session of the local model: by its own refusal alone, never by a problem or an error of Google’s', () => {
    expect(aiStoppedOf({ ...ONE, problem: USED_UP, lastError: google }, local, none)).toBeNull();
    expect(aiStoppedOf({ ...withOwn(own), problem: USED_UP, lastError: google }, local, none)).toEqual({ key: `error:${own.at}`, code: 'off', text: own.text, terminalId: 't1', local: true });
    expect(aiStoppedOf(withOwn({ ...own, at: '2026-12-30T09:59:00.000Z' }), local, none)).toBeNull();
    expect(aiStoppedOf(withOwn(own), local, { ...none, errorAt: own.at })).toBeNull();
  });
  it('one started with Gemini beside one started with the local model: each only by its own side', () => {
    const both = [term({ id: 'loc', aiModel: LOCAL }), term({ id: 'gem' })];
    for (const list of [both, [...both].reverse()]) {
      expect(aiStoppedOf(withOwn(own), list, none)).toEqual({ key: `error:${own.at}`, code: 'off', text: own.text, terminalId: 'loc', local: true });
      expect(aiStoppedOf(withOwn(own), list, { ...none, errorAt: own.at })).toBeNull();
      expect(aiStoppedOf({ ...withOwn(own), lastError: google }, list, { ...none, errorAt: own.at })).toMatchObject({ code: 'upstream-quota', terminalId: 'gem', side: 'Gemini' });
      expect(aiStoppedOf({ ...ONE, problem: USED_UP }, list, none)).toMatchObject({ code: 'budget-user', terminalId: 'gem' });
    }
    // an error from before the local terminal started is not laid at the door of Gemini's
    expect(aiStoppedOf(withOwn(own), [term({ id: 'gem' }), term({ id: 'loc', aiModel: LOCAL, createdAt: at('07') })], none)).toBeNull();
  });
  it('the title says "Agent" only where it is sure whose session it was', () => {
    const title = (ai: CloudAiInfo, list: TerminalInfo[]) => aiStoppedTitle(aiStoppedOf(ai, list, none)!);
    expect(title(withOwn(own), local)).toBe('Agent stopped');
    expect(title(withOwn(own), [term()])).toBe('Test 35B stopped');
    expect(title({ ...ONE, problem: USED_UP }, [term()])).toBe('Gemini stopped');
    expect(title({ ...without(ONE), problem: USED_UP }, [term()])).toBe('Agent stopped');
  });
  it('"still works" only after a refusal that says nothing against the local model, and only while it can be used', () => {
    const option = { ...ready, here: true };
    const hint = (code: string, l = option) => aiStoppedHint({ key: 'k', code, text: '', terminalId: 't1', side: 'Gemini' }, l);
    const yes = (Object.keys(AI_REFUSALS) as string[]).filter((code) => hint(code) !== null);
    expect(yes.sort()).toEqual(['budget-request', 'budget-total', 'budget-user', 'off', 'upstream-busy', 'upstream-quota', 'upstream-rate', 'upstream-refused']);
    expect(hint('budget-user')).toBe('Test 35B still works: type /models in its terminal, if you have not switched to it already.');
    expect([hint('budget-user', { ...option, state: 'off' }), hint('budget-user', { ...option, here: false })]).toEqual([null, null]);
  });
  it('one started with Gemini: Google’s problem, then the newer of the two errors (it may have been switched)', () => {
    expect(aiStoppedOf({ ...withOwn(own), problem: USED_UP }, [term()], none)?.key).toBe('problem:budget-user');
    expect(aiStoppedOf({ ...withOwn(own), lastError: google }, [term()], none)?.code).toBe('upstream-quota');
    expect(aiStoppedOf({ ...withOwn({ ...own, at: at('20') }), lastError: google }, [term()], none)).toMatchObject({ code: 'off', local: true });
    expect(aiStoppedOf(withOwn(own), [term()], none)).toMatchObject({ code: 'off', local: true });
  });
});

// ---------------------------------------------------------------------------

let launchAgent: ReturnType<typeof vi.fn>;
let me: ReturnType<typeof vi.spyOn>;
function world(o: { ai?: CloudAiInfo; ws?: AgentCliInfo['halugraphAi']; terminals?: TerminalInfo[]; autoStart?: boolean } = {}) {
  const opencode: AgentCliInfo = { id: 'opencode', found: true, version: '1.19.6', firstPrompt: false, halugraphAi: o.ws ?? here };
  setLauncherFetchForTests(async () => new Response(JSON.stringify({ agents: [opencode], ...(o.autoStart ? { autoStart: true } : {}) })));
  useStore.setState({ server: makeServerState({ project: makeProject({ root: ROOT, terminal: { available: true }, hosted: makeHosted() }), terminals: o.terminals ?? [] }) });
  useCloudMe.setState({ me: makeCloudMe({ ai: o.ai ?? ONE }) });
}
const say = (ai: CloudAiInfo) => act(() => useCloudMe.setState({ me: makeCloudMe({ ai }) }));
const show = (node = <AgentLauncher />, mode: 'dark' | 'light' = 'dark') => render(<ThemeProvider theme={createAppTheme(mode)}>{node}</ThemeProvider>);
const settled = () => act(async () => void (await flushPromises()));
const group = () => screen.getByRole('radiogroup', { name: AI_MODEL_LABEL });
const radio = (model: string) => group().querySelector<HTMLElement>(`[data-model="${model}"]`)!;
const start = () => screen.getByRole('button', { name: 'Start OpenCode' });
const asked = () => launchAgent.mock.calls.map(([r]) => r as AgentLaunchRequest);
const toasts = () => useUi.getState().toasts;
const shown = async (o: Parameters<typeof world>[0] = {}) => {
  world(o);
  show();
  await waitFor(() => expect(group()).toBeInTheDocument());
};

beforeEach(() => {
  resetTerminalsForTests();
  resetUiForTests();
  resetWorkbenchForTests();
  resetLauncherForTests();
  resetCloudMeForTests();
  resetCloudSessionForTests();
  resetAiStoppedForTests();
  resetAutoStartForTests();
  resetViewForTests();
  localStorage.clear();
  useStore.setState(initial, true);
  useView.setState({ view: 'full' });
  launchAgent = vi.fn(async (r: AgentLaunchRequest): Promise<AgentLaunchResponse> => ({ terminal: term({ id: 'n1', ...(r.aiModel ? { aiModel: r.aiModel } : {}) }), ai: 'halugraph' }));
  setTerminalDepsForTests({ api: { launchAgent, deleteTerminal: vi.fn(async () => ({ deleted: 't1' })), createTerminal: vi.fn() } as never });
  vi.spyOn(api, 'setAutoStart').mockResolvedValue({ allowed: false });
  me = vi.spyOn(cloudApi, 'me').mockImplementation(async () => useCloudMe.getState().me ?? makeCloudMe());
});
afterEach(() => {
  vi.useRealTimers();
  setLauncherFetchForTests(null);
  resetCloudMeForTests();
  resetAutoStartForTests();
  resetViewForTests();
  vi.restoreAllMocks();
});

describe('the card', () => {
  it('one Gemini model: the group is there, the local one last and not selected; chosen, it is named in the launch and remembered', async () => {
    const user = userEvent.setup();
    await shown();
    expect(within(group()).getAllByRole('radio').map((r) => [r.textContent, r.getAttribute('aria-checked')])).toEqual([
      ['Gemini 3.8 Flashat Google · the default', 'true'],
      [`${NAME}not at Google, on a computer of whoever runs localhost · free · slower in long sessions`, 'false'],
    ]);
    expect(screen.queryByRole('radiogroup', { name: GEMINI_MODEL_LABEL })).toBeNull();
    expect(screen.getByTestId('agent-launcher')).toHaveTextContent(AI_MODELS_LOCAL_CAPTION);
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent('goes on sending its titles to Google');
    await user.click(radio(LOCAL));
    expect(screen.getByTestId('launcher-trust')).toHaveTextContent('Test 35B runs on a computer of whoever runs localhost, not at Google.');
    expect(screen.getByTestId('launcher-trust')).not.toHaveTextContent('Gemini API');
    expect(screen.getByTestId('agent-launcher')).toHaveTextContent(AI_LOCAL_CAPTION);
    expect(screen.getByTestId('agent-launcher')).not.toHaveTextContent(AI_MODELS_LOCAL_CAPTION);
    expect(screen.getByRole('radio', { name: /^halugraph AI/ })).toHaveTextContent('Test 35B, not at Google · free');
    expect(loadAiLocal(ROOT)).toBeNull();
    await user.click(start());
    expect(asked()).toMatchObject([{ agent: 'opencode', ai: 'halugraph', aiModel: LOCAL }]);
    expect(loadAiLocal(ROOT)).toBe(LOCAL);
    await waitFor(() => expect(screen.getByTestId('launcher-progress')).toHaveTextContent('Test 35B runs on a computer'));
  });

  it('Try again names it again; one that this workspace refuses starts nothing else', async () => {
    const user = userEvent.setup();
    await shown();
    await user.click(radio(LOCAL));
    launchAgent.mockRejectedValue(new Error('409'));
    await user.click(start());
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    await settled();
    expect(asked().map((r) => r.aiModel)).toEqual([LOCAL, LOCAL]);
  });

  it('a start with Gemini forgets it, and with one Gemini model still names none', async () => {
    saveAiLocal(ROOT, LOCAL);
    const user = userEvent.setup();
    await shown();
    expect(radio(LOCAL)).toHaveAttribute('aria-checked', 'true');
    await user.click(radio(FLASH));
    await user.click(start());
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).not.toHaveProperty('aiModel');
    expect(loadAiLocal(ROOT)).toBeNull();
  });

  it('several Gemini models keep their own memory beside it', async () => {
    saveAiModel(ROOT, FLASH);
    const user = userEvent.setup();
    await shown({ ai: TWO, ws: here2 });
    expect(within(group()).getAllByRole('radio').map((r) => r.dataset.model)).toEqual([HELIUM, FLASH, LOCAL]);
    expect(radio(FLASH)).toHaveAttribute('aria-checked', 'true');
    await user.click(radio(LOCAL));
    await user.click(start());
    expect([loadAiLocal(ROOT), loadAiModel(ROOT)]).toEqual([LOCAL, FLASH]);
  });

  it("a problem of Google's stops a Gemini start only, and says what still works", async () => {
    const user = userEvent.setup();
    await shown({ ai: { ...ONE, problem: USED_UP } });
    expect(radio(FLASH)).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('launcher-ai-problem')).toHaveTextContent('Used up. Test 35B still works.');
    expect(start()).toBeDisabled();
    await user.click(radio(LOCAL));
    expect(screen.queryByTestId('launcher-ai-problem')).toBeNull();
    expect(start()).toBeEnabled();
    say({ ...ONE, problem: USED_UP, local: { ...ready, state: 'off' } });
    await user.click(radio(FLASH));
    expect(screen.getByTestId('launcher-ai-problem')).toHaveTextContent(/^Used up\.$/);
  });

  it.each([['off', 'Test 35B cannot be reached right now: the computer it runs on may be off.'], ['starting', 'Test 35B is starting. That can take a few minutes.']] as const)('%s: it cannot start, says why, and Gemini can', async (state, text) => {
    const user = userEvent.setup();
    await shown({ ai: { ...ONE, local: { ...ready, state } } });
    expect(start()).toBeEnabled();
    await user.click(radio(LOCAL));
    expect(screen.getByTestId('launcher-ai-problem')).toHaveTextContent(text);
    expect(start()).toBeDisabled();
    expect(radio(LOCAL)).toHaveAttribute('aria-checked', 'true');
    await user.click(radio(FLASH));
    expect(start()).toBeEnabled();
  });

  it('while it is chosen and off the card asks again, and it can start once it is back', async () => {
    saveAiLocal(ROOT, LOCAL);
    world({ ai: { ...ONE, local: { ...ready, state: 'off' } } });
    await act(() => refreshAgents({ force: true }));
    vi.useFakeTimers();
    show();
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(start()).toBeDisabled();
    expect(within(screen.getByTestId('launcher-ai-local-state')).getByTestId('launcher-ai-problem')).toBeInTheDocument();
    expect(screen.getByTestId('launcher-ai-local-state')).toHaveAttribute('role', 'status');
    const before = me.mock.calls.length;
    const seen = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => void (await vi.advanceTimersByTimeAsync(LOCAL_POLL_MS * 2)));
    expect(me.mock.calls.length).toBe(before);
    seen.mockRestore();
    me.mockImplementation(async () => makeCloudMe({ ai: ONE }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(LOCAL_POLL_MS)));
    expect(me.mock.calls.length).toBe(before + 1);
    expect(start()).toBeEnabled();
    expect(screen.getByTestId('launcher-ai-local-state')).toHaveTextContent(/^Test 35B can be reached again\.$/);
    await act(async () => void (await vi.advanceTimersByTimeAsync(LOCAL_POLL_MS * 3)));
    expect(me.mock.calls.length).toBe(before + 1);
  });

  it('a workspace from before it: restart; Gemini can start', async () => {
    const user = userEvent.setup();
    await shown({ ws: { model: FLASH } });
    expect(radio(LOCAL)).toHaveTextContent('restart your workspace to get it');
    await user.click(radio(LOCAL));
    expect(start()).toBeDisabled();
    await user.click(within(screen.getByTestId('launcher-ai-problem')).getByRole('button', { name: 'Restart workspace' }));
    await waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Restart workspace?'));
    await user.click(radio(FLASH));
    expect(start()).toBeEnabled();
  });

  it('an older workspace while the computer is off: no restart is asked for, and the card asks again', async () => {
    const user = userEvent.setup();
    await shown({ ws: { model: FLASH }, ai: { ...ONE, local: { ...ready, state: 'off' } } });
    await user.click(radio(LOCAL));
    expect(screen.getByTestId('launcher-ai-problem')).toHaveTextContent('cannot be reached right now');
    expect(within(screen.getByTestId('launcher-ai-problem')).queryByRole('button')).toBeNull();
    say(ONE);
    expect(within(screen.getByTestId('launcher-ai-problem')).getByRole('button', { name: 'Restart workspace' })).toBeEnabled();
  });

  it("halugraph AI not in this workspace at all: Google's problem is not given as the reason while a local model is offered", async () => {
    saveAiChoice(ROOT, 'halugraph');
    world({ ai: { ...ONE, problem: USED_UP } });
    setLauncherFetchForTests(async () => new Response(JSON.stringify({ agents: [{ id: 'opencode', found: true, version: '1.19.6', firstPrompt: false }] })));
    show();
    const line = await screen.findByTestId('launcher-ai-unavailable');
    expect(line).toHaveTextContent('restart your workspace to get it');
    expect(line).not.toHaveTextContent('Used up');
  });

  it('chosen here and taken away by the site: nothing is selected and nothing starts until the user chose', async () => {
    saveAiLocal(ROOT, LOCAL);
    const user = userEvent.setup();
    await shown({ ai: without(ONE) });
    expect(within(group()).getAllByRole('radio').map((r) => [r.dataset.model, r.getAttribute('aria-checked'), r.tabIndex])).toEqual([[FLASH, 'false', 0]]);
    expect(screen.getByTestId('launcher-ai-problem')).toHaveTextContent(AI_LOCAL_GONE);
    expect(start()).toBeDisabled();
    radio(FLASH).focus();
    await user.keyboard('{ArrowUp}');
    expect(radio(FLASH)).toHaveAttribute('aria-checked', 'true');
    expect(start()).toBeEnabled();
  });

  it('no Gemini model in common: the local one is there, not selected, and can start', async () => {
    const user = userEvent.setup();
    await shown({ ai: TWO, ws: { model: 'gemini-old', local: here.local } });
    expect(radio(LOCAL)).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('launcher-ai-models-restart')).toHaveTextContent(HALUGRAPH_AI_MODELS_RESTART);
    expect(start()).toBeDisabled();
    await user.click(radio(LOCAL));
    expect(start()).toBeEnabled();
  });
});

describe('one click', () => {
  const remembered = async (o: Parameters<typeof world>[0] = {}) => {
    saveChoice(ROOT, 'opencode');
    saveAiChoice(ROOT, 'halugraph');
    saveAiLocal(ROOT, LOCAL);
    world(o);
    await act(() => refreshAgents({ force: true }));
  };
  it("starts the remembered one, also with Google's budget used up, and is called by its name", async () => {
    await remembered({ ai: { ...ONE, problem: USED_UP } });
    expect(halugraphAiStatusLabel()).toBe('OpenCode (halugraph AI, Test 35B)');
    expect(startOpenCodeOneClick()).toBe(true);
    await settled();
    expect(asked()).toMatchObject([{ aiModel: LOCAL }]);
  });
  it.each<[string, Parameters<typeof world>[0], RegExp]>([
    ['off', { ai: { ...ONE, local: { ...ready, state: 'off' } } }, /cannot be reached/],
    ['starting', { ai: { ...ONE, local: { ...ready, state: 'starting' } } }, /is starting/],
    ['not in this workspace', { ws: { model: FLASH } }, /restart your workspace/],
    ['not offered any more', { ai: without(ONE) }, /no longer offered/],
  ])('%s: it says why and starts nothing, not Gemini', async (_what, o, why) => {
    await remembered(o);
    expect(startOpenCodeOneClick()).toBe(false);
    await settled();
    expect(toasts().at(-1)!.message).toMatch(why);
    expect(launchAgent).not.toHaveBeenCalled();
    expect(loadAiLocal(ROOT)).toBe(LOCAL);
  });
  it('what is picked in the card counts across the two sides, before any start', async () => {
    saveAiChoice(ROOT, 'halugraph');
    world({ ai: TWO, ws: here2 });
    await act(() => refreshAgents({ force: true }));
    act(() => useLauncher.setState({ aiModelPicks: { [ROOT]: LOCAL } }));
    startOpenCodeOneClick();
    await settled();
    act(() => useLauncher.setState({ pending: null, aiModelPicks: { [ROOT]: FLASH } }));
    startOpenCodeOneClick();
    await settled();
    expect(asked().map((r) => r.aiModel)).toEqual([LOCAL, FLASH]);
  });
  it('without a local model nothing is new: a pick waits for Start', async () => {
    saveAiChoice(ROOT, 'halugraph');
    world({ ai: without(TWO), ws: here2 });
    await act(() => refreshAgents({ force: true }));
    act(() => useLauncher.setState({ aiModelPicks: { [ROOT]: FLASH } }));
    expect(halugraphAiStatusLabel()).toBe('OpenCode (halugraph AI)');
    expect(opencodeOneClick()).toEqual({ start: 'halugraph' });
    startOpenCodeOneClick();
    await settled();
    expect(asked().map((r) => r.aiModel)).toEqual([HELIUM]);
  });
  it('startAgent names it to any workspace', async () => {
    world({ ws: { model: FLASH } });
    await act(() => refreshAgents({ force: true }));
    await act(() => startAgent('opencode', { model: LOCAL }));
    expect(asked()).toMatchObject([{ aiModel: LOCAL }]);
  });
});

describe('the automatic start', () => {
  const Watch = () => (useAutoStartWatch(), null);
  it.each<[string, () => void, number]>([
    ['nothing chosen: Gemini, by its default', () => {}, 1],
    ['the local one chosen here: none at all', () => saveAiLocal(ROOT, LOCAL), 0],
  ])('%s', async (_what, before, count) => {
    before();
    world({ autoStart: true });
    render(<Watch />);
    await settled();
    expect(asked()).toHaveLength(count);
    for (const r of asked()) expect(r).not.toHaveProperty('aiModel');
    // the site has a single Gemini model, which forgets the choices among several, not this one
    expect(loadAiLocal(ROOT)).toBe(count === 0 ? LOCAL : null);
  });
});

it('the notice of an automatic start says where titles go: who never saw the card reads it only here', () => {
  world({ terminals: [term({ auto: true })] });
  show(<AutoStartNotice />);
  expect(screen.getByTestId('ai-auto-started-note')).toHaveTextContent('to keep a session off Google, start it with Test 35B.');
  act(() => world({ ai: without(ONE), terminals: [term({ auto: true })] }));
  expect(screen.getByTestId('ai-auto-started-note')).not.toHaveTextContent('titles');
});

describe('"Agent stopped"', () => {
  const Watch = () => (useAiStoppedWatch(), null);
  const buttons = () => within(screen.getByTestId('ai-stopped')).getAllByRole('button').map((b) => `${b.textContent}${b.className.includes('MuiButton-contained') ? '*' : ''}`);
  const view = async (o: Parameters<typeof world>[0]) => {
    world(o);
    await act(() => refreshAgents({ force: true }));
    show(<><Watch /><AiStoppedNotice /></>);
    await settled();
  };
  const off = { code: 'off', text: 'Test 35B cannot be reached.', at: at('05') };

  it("a local session stands through Google's used-up budget", async () => {
    await view({ ai: { ...ONE, problem: USED_UP }, terminals: [term({ aiModel: LOCAL })] });
    expect(screen.queryByTestId('ai-stopped')).toBeNull();
    expect(toasts()).toEqual([]);
  });
  it('its own refusal leads to the terminal; hiding it hides nothing of Google’s', async () => {
    await view({ ai: { ...ONE, problem: USED_UP, local: { ...ready, state: 'off', lastError: off } }, terminals: [term({ aiModel: LOCAL })] });
    expect(screen.getByTestId('ai-stopped')).toHaveTextContent('Agent stopped: Test 35B cannot be reached.');
    expect(buttons()).toEqual(['Open terminal*', 'Use your own AI', 'Hide']);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Hide' }));
    expect(screen.queryByTestId('ai-stopped')).toBeNull();
    expect(useAiStopped.getState().dismissed).toEqual({ errorAt: off.at, problem: null });
  });
  it('Google stopped a Gemini session: it says that the local model still works, and nothing switches', async () => {
    await view({ ai: { ...ONE, problem: USED_UP }, terminals: [term()] });
    const hint = 'Used up. Test 35B still works: type /models in its terminal, if you have not switched to it already.';
    expect(screen.getByTestId('ai-stopped')).toHaveTextContent(`Gemini stopped: ${hint}`);
    expect(toasts()[0]).toMatchObject({ title: 'Gemini stopped', message: hint });
    expect(buttons()).toEqual(['Open terminal*', 'Use your own AI', 'Hide']);
    expect(launchAgent).not.toHaveBeenCalled();
    say({ ...ONE, problem: USED_UP, local: { ...ready, state: 'off' } });
    expect(screen.getByTestId('ai-stopped')).not.toHaveTextContent('still works');
    expect(buttons()).toEqual(['Open terminal', 'Use your own AI*', 'Hide']);
  });
  it('the local model fails beside a session started with Gemini: nothing here closes that one', async () => {
    await view({ ai: { ...ONE, local: { ...ready, lastError: off } }, terminals: [term()] });
    expect(screen.getByTestId('ai-stopped')).toHaveTextContent('Test 35B stopped: Test 35B cannot be reached. It matters here only if you switched to it with /models.');
    expect(buttons()).toEqual(['Open terminal*', 'Hide']);
    expect(toasts()[0].actions?.map((a) => a.label)).toEqual(['Open terminal']);
  });
  it("hiding the local model's refusal shows Google's, which came later and stands for another terminal", async () => {
    const later = { code: 'upstream-quota', text: 'Google says no.', at: at('10') };
    await view({ ai: { ...ONE, lastError: later, local: { ...ready, lastError: off } }, terminals: [term({ id: 'loc', aiModel: LOCAL }), term({ id: 'gem' })] });
    expect(screen.getByTestId('ai-stopped')).toHaveTextContent('Agent stopped: Test 35B cannot be reached.');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Hide' }));
    expect(screen.getByTestId('ai-stopped')).toHaveTextContent('Gemini stopped: Google says no.');
  });
  it('a local model the site changed: restart the workspace', async () => {
    await view({ ai: { ...ONE, local: { ...ready, lastError: { ...off, code: 'model' } } }, terminals: [term({ aiModel: LOCAL })] });
    expect(buttons()[0]).toBe('Restart workspace*');
  });
});

it('the memory holds local ids only', () => {
  localStorage.setItem(AI_LOCAL_KEY, JSON.stringify({ projects: [['/a', FLASH], ['/b', LOCAL]] }));
  expect([loadAiLocal('/a'), loadAiLocal('/b'), loadAiLocal(undefined)]).toEqual([null, LOCAL, null]);
  saveAiLocal('/b', null);
  expect(loadAiLocal('/b')).toBeNull();
});
