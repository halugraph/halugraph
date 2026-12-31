/** *(atto view, spec §15.4, §15.7)* Tabs of atto programs in the dock: full, simple, phone; stored layouts; renamed files; Go to. */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AttoListResponse } from '../../shared/atto/contract';
import type { GraphDoc } from '../../shared/types';
import { App } from '../App';
import { api } from '../api/client';
import { registerBuiltinCommands } from '../commands/builtin';
import { __resetCommandsForTests, runCommand } from '../commands/registry';
import { attoTabState, resetAttoForTests, useAtto } from '../state/atto';
import type { GraphState } from '../state/store';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { availableParts, isNewProject, programToOpen, resetViewForTests, useView } from '../state/view';
import { getDockApi, resetWorkbenchForTests, workbench } from '../state/workbench';
import { Checks } from '../test/attoChecks';
import { makeGraph, makeHlg, makeNode, makeServerState } from '../test/fixtures';
import { LAYOUT_STORAGE_KEY, isValidLayout } from './persistence';
import { resetPhoneShellForTests, showScreen, usePhoneShell } from './phone/shell';

const initial = useStore.getState();
const TEXT = 'atto core 1\nunit env\n\nfn half(x)\n  return x / 2\n\nfn main()\n  do print(half(3.0))\n';
const list = (...names: string[]): AttoListResponse => ({ files: names.map((name) => ({ name, file: `atto/${name}.atto`, bytes: 1, version: 'v1' })), left: 0 });
const graph = (name: string, doc: GraphDoc): GraphState => ({ name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null });
const EMPTY = makeGraph([makeNode('app', 'output', { action: '' })]);
const REAL = makeGraph([makeNode('start', 'ui/button'), makeNode('app', 'output')]);

beforeEach(() => {
  localStorage.clear();
  __resetCommandsForTests();
  resetUiForTests();
  resetWorkbenchForTests();
  resetPhoneShellForTests();
  useStore.setState(initial, true);
  resetViewForTests();
  resetAttoForTests(new Checks(true));
  vi.spyOn(api, 'getAttoFile').mockImplementation(async (name) => ({ ...list(name).files[0], text: TEXT }));
});
afterEach(() => {
  resetViewForTests();
  resetAttoForTests();
  vi.restoreAllMocks();
});

async function open(how: 'full' | 'simple' | 'phone', atto: AttoListResponse | null, main = EMPTY) {
  registerBuiltinCommands();
  useStore.setState({ ready: true, wsConnected: true, hlg: makeHlg(), graphs: { main: graph('main', main) }, server: makeServerState(), atto });
  useView.setState({ view: how === 'phone' ? 'simple' : how });
  useView.getState().choosePhoneLayout(how === 'phone' ? 'always' : 'never');
  const r = render(<App />);
  await waitFor(() => expect(getDockApi()?.getPanel('agent')).toBeDefined());
  await act(async () => getDockApi()!.layout(1440, 800));
  return r;
}
const ids = () => getDockApi()!.panels.map((p) => p.id).sort();
const run = (fn: () => void) => act(async () => fn());
const panel = () => usePhoneShell.getState().panel;

it('a program and its functions are tabs with short titles, and leave the active graph alone', async () => {
  await open('full', list('audio/env'));
  await run(() => workbench.openGraph('main'));
  await run(() => workbench.openAtto('audio/env'));
  await run(() => workbench.openAtto('audio/env', 'half'));
  await run(() => workbench.openAtto('audio/env', 'half'));
  expect(ids().filter((id) => id.startsWith('atto:'))).toEqual(['atto:audio/env', 'atto:audio/env#half']);
  expect(getDockApi()!.getPanel('atto:audio/env')!.title).toBe('env');
  expect(getDockApi()!.getPanel('atto:audio/env#half')!.title).toBe('half');
  expect(useStore.getState().activeGraph).toBe('main');
  const layout = getDockApi()!.toJSON();
  expect(isValidLayout(layout)).toBe(true);
});

it('a stored layout brings the tabs back', async () => {
  const r = await open('full', list('env'));
  await run(() => workbench.openAtto('env', 'half'));
  localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(getDockApi()!.toJSON()));
  r.unmount();
  resetWorkbenchForTests();
  await open('full', list('env'));
  expect(ids()).toContain('atto:env#half');
});

it('a renamed file keeps its tabs, in their place, and what was open in them', async () => {
  await open('full', list('env'));
  await run(() => workbench.openAtto('env', 'half'));
  await run(() => workbench.openAtto('env'));
  await waitFor(() => expect(useAtto.getState().docs.env.file?.report).toBeTruthy());
  await run(() => useStore.setState({ atto: list('voice') }));
  await waitFor(() => expect(ids().filter((id) => id.startsWith('atto:'))).toEqual(['atto:voice', 'atto:voice#half']));
  expect(getDockApi()!.activePanel?.id).toBe('atto:voice');
  expect(useAtto.getState().docs.voice.state).toBe('ready');
});

describe('simple view', () => {
  it('a project without programs: nothing changes; with one, Graph is offered', () => {
    const facts = { server: makeServerState(), hlg: makeHlg(), graphs: { main: graph('main', EMPTY) }, activeGraph: null };
    for (const atto of [undefined, null, list()]) {
      expect(availableParts({ ...facts, atto })).toEqual([]);
      expect(isNewProject({ ...facts, atto })).toBe(true);
      expect(programToOpen({ ...facts, atto })).toBeNull();
    }
    expect(availableParts({ ...facts, atto: list('env') })).toEqual(['graph']);
    expect(programToOpen({ ...facts, atto: list('env', 'main') })).toBe('main');
    // graphs come first
    expect(programToOpen({ ...facts, graphs: { main: graph('main', REAL) }, atto: list('env') })).toBeNull();
    expect(programToOpen({ ...facts, activeGraph: 'main', atto: list('env') })).toBeNull();
  });

  it('opening a program turns Graph on without the Inspector; a graph brings that; hiding closes both', async () => {
    await open('simple', list('env'));
    expect(ids()).toEqual(['agent']);
    await run(() => workbench.openAtto('env'));
    expect(ids()).toEqual(['agent', 'atto:env']);
    expect(useView.getState().shown).toEqual(['graph']);
    await run(() => workbench.openGraph('main'));
    expect(ids()).toEqual(['agent', 'atto:env', 'graph:main', 'inspector']);
    expect(getDockApi()!.activePanel?.id).toBe('graph:main');
    await run(() => useView.getState().setPart('graph', false));
    expect(ids()).toEqual(['agent']);
  });

  it('the Graph button opens the program while there is no other graph', async () => {
    await open('simple', list('env'));
    await userEvent.click(screen.getByRole('button', { name: 'Graph' }));
    expect(ids()).toEqual(['agent', 'atto:env']);
  });
});

describe('phone', () => {
  it('programs are under Graph; the bar has the name and the way up; Graph comes back to the program', async () => {
    await open('phone', list('env'));
    await run(() => showScreen('graph'));
    expect(panel()).toBe('atto:env');
    const bar = () => within(screen.getByTestId('phone-bar'));
    expect(bar().getByRole('heading', { name: 'env' })).toBeInTheDocument();
    expect(bar().queryByRole('button', { name: 'Compile' })).toBeNull();
    await run(() => workbench.openAtto('env', 'half'));
    expect(bar().getByRole('heading', { name: 'half' })).toBeInTheDocument();
    await userEvent.click(bar().getByRole('button', { name: 'One step up' }));
    expect(panel()).toBe('atto:env');
    expect(attoTabState(useAtto.getState(), 'env').view.selected).toHaveLength(1);
    await run(() => workbench.openAtto('env', 'half'));
    await run(() => showScreen('chat'));
    await run(() => showScreen('graph'));
    expect(panel()).toBe('atto:env#half');
    await run(() => workbench.openGraph('main'));
    await run(() => showScreen('chat'));
    await run(() => showScreen('graph'));
    expect(panel()).toBe('graph:main');
  });
});

it('Go to lists programs, and speaks of them only when there are some', async () => {
  await open('full', null);
  await run(() => useUi.getState().openOverlay('quickOpen'));
  expect(await screen.findByPlaceholderText('Go to graph or node type… (type > for commands)')).toBeInTheDocument();
  await run(() => useStore.setState({ atto: list('audio/env') }));
  await userEvent.type(screen.getByPlaceholderText('Go to graph, program or node type… (type > for commands)'), 'aenv{Enter}');
  await waitFor(() => expect(ids()).toContain('atto:audio/env'));
});

it('an example opens in a project without programs', async () => {
  await open('full', null);
  await run(() => void runCommand('help.attoExample'));
  expect(ids()).toContain('atto:example:same');
  expect(getDockApi()!.getPanel('atto:example:same')!.title).toBe('same');
  await waitFor(() => expect(useAtto.getState().docs['example:same']?.file?.report).toBeTruthy());
});
