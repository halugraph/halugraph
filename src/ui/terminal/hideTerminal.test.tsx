/** *(terminal button, spec §11.1 Hide)* The whole app: hiding and showing the terminal in the three arrangements. */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TerminalInfo } from '../../shared/types';
import { App } from '../App';
import { registerBuiltinCommands } from '../commands/builtin';
import { __resetCommandsForTests, runCommand } from '../commands/registry';
import { resetBottomPanelForTests } from '../layout/autoCollapse';
import { COLLAPSED_CLASS } from '../layout/bottomPanel';
import { resetPhoneShellForTests, usePhoneShell } from '../layout/phone/shell';
import { useStore } from '../state/store';
import { resetUiForTests } from '../state/ui';
import { resetViewForTests, useView, type View } from '../state/view';
import { getDockApi, resetWorkbenchForTests, workbench } from '../state/workbench';
import { makeGraph, makeHlg, makeNode, makeProject, makeServerState } from '../test/fixtures';
import { __resetTutorialForTests } from '../tutorial/controller';
import { FakeTerminal, resetFakeXterm } from './fakeXterm';
import { closeTerminal, hideTerminals, resetTerminalsForTests, setTerminalDepsForTests, showTerminal, useTerminalUi } from './terminals';

vi.mock('./loadXterm', async () => {
  const m = await import('./fakeXterm');
  return { loadXterm: () => Promise.resolve(m.fakeXtermModule) };
});
vi.mock('./connection', async (importOriginal) => {
  const m = await import('./fakeXterm');
  return { ...(await importOriginal<typeof import('./connection')>()), connectTerminal: m.makeFakeConnect().connect };
});

const initial = useStore.getState();
const confirm = vi.fn(async () => 'Cancel');
const deleteTerminal = vi.fn(async (id: string) => ({ deleted: id }));
const shell = (id: string, patch: Partial<TerminalInfo> = {}): TerminalInfo => ({ id, title: id, kind: 'shell', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-09-30T12:00:00Z', ...patch });
const server = (terminals: TerminalInfo[], pid = 100) => makeServerState({ project: makeProject({ pid, terminal: { available: true } }), terminals });
const setTerminals = (terminals: TerminalInfo[], pid?: number) => act(async () => useStore.setState({ server: server(terminals, pid) }));

async function open(view: View, terminals: TerminalInfo[], phone = false) {
  registerBuiltinCommands();
  const doc = makeGraph([makeNode('start', 'ui/button'), makeNode('app', 'output')]);
  useStore.setState({
    ready: true,
    wsConnected: true,
    hlg: makeHlg({ name: 'Space Synth' }),
    graphs: { main: { name: 'main', doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null } },
    server: server(terminals),
  });
  useView.setState({ view });
  useView.getState().choosePhoneLayout(phone ? 'always' : 'never');
  render(<App />);
  await waitFor(() => expect(getDockApi()?.getPanel('agent')).toBeDefined());
}
const dock = () => getDockApi()!;
const tabs = () => dock().panels.map((p) => p.id).filter((id) => id.startsWith('terminal:'));
const front = (id: string) => dock().getPanel(id)!.group.activePanel?.id === id;
const show = (id: string) => act(async () => void showTerminal(id));
const button = () => screen.getByTestId('part-terminal');
const hides = () => screen.queryAllByRole('button', { name: 'Hide terminal' });
const typing = () => document.activeElement?.closest('[data-terminal-id]')?.getAttribute('data-terminal-id') ?? null;

beforeEach(() => {
  for (const [side, px] of [['clientWidth', 800], ['clientHeight', 300]] as const)
    vi.spyOn(HTMLElement.prototype, side, 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-terminal-id') ? px : 0;
    });
  localStorage.clear();
  __resetCommandsForTests();
  resetUiForTests();
  resetWorkbenchForTests();
  resetPhoneShellForTests();
  resetBottomPanelForTests();
  resetTerminalsForTests();
  resetFakeXterm();
  useStore.setState(initial, true);
  resetViewForTests();
  __resetTutorialForTests();
  confirm.mockClear();
  deleteTerminal.mockClear();
  setTerminalDepsForTests({ confirm, api: { deleteTerminal, createTerminal: vi.fn(), launchAgent: vi.fn() } as never });
});
afterEach(() => {
  // hiding neither asks nor ends anything
  expect(confirm).not.toHaveBeenCalled();
  expect(deleteTerminal).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  resetViewForTests();
});

describe('simple view: the Terminal button', () => {
  it('comes with the first session, says whether it is on screen, and puts the same one away and back', async () => {
    await open('simple', []);
    expect(screen.queryByTestId('part-terminal')).toBeNull();
    await setTerminals([shell('t1')]);
    expect(button()).toHaveAccessibleName('Terminal');
    expect(button()).toHaveAttribute('aria-pressed', 'false');
    const user = userEvent.setup();
    await user.click(button());
    expect(tabs()).toEqual(['terminal:t1']);
    expect(button()).toHaveAttribute('aria-pressed', 'true');
    expect(button()).toHaveFocus();
    await user.click(button());
    expect(tabs()).toEqual([]);
    expect(button()).toHaveAttribute('aria-pressed', 'false');
    await user.click(button());
    expect(tabs()).toEqual(['terminal:t1']);
    await setTerminals([]);
    expect(screen.queryByTestId('part-terminal')).toBeNull();
  });

  it('its tooltip says Show or Hide', async () => {
    await open('simple', [shell('t1')]);
    const user = userEvent.setup();
    await user.hover(button());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Show the terminal');
    await user.click(button());
    await user.unhover(button());
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    await user.hover(button());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Hide the terminal');
  });

  it('several: all go, all come back in their order, with the same one in front', async () => {
    await open('simple', [shell('t1'), shell('t2'), shell('t3')]);
    await show('t1');
    await show('t2');
    await show('t1');
    const user = userEvent.setup();
    await user.click(button());
    expect(tabs()).toEqual([]);
    await user.click(button());
    expect(tabs()).toEqual(['terminal:t1', 'terminal:t2']); // t3 was not on screen
    expect(front('terminal:t1')).toBe(true);
  });

  it('a terminal behind another tab is not on screen: the button brings it to the front', async () => {
    await open('simple', [shell('t1')]);
    await show('t1');
    await act(async () => void dock().addPanel({ id: 'problems', component: 'problems', title: 'Problems', position: { referencePanel: 'terminal:t1', direction: 'within' } }));
    expect(button()).toHaveAttribute('aria-pressed', 'false');
    await userEvent.setup().click(button());
    expect(front('terminal:t1')).toBe(true);
    expect(button()).toHaveAttribute('aria-pressed', 'true');
  });

  it('a session that ended meanwhile does not come back; the others do', async () => {
    await open('simple', [shell('t1'), shell('t2')]);
    await show('t1');
    await show('t2');
    const user = userEvent.setup();
    await user.click(button());
    await setTerminals([shell('t1')]);
    await user.click(button());
    expect(tabs()).toEqual(['terminal:t1']);
  });

  it('a terminal that ended with the server can be hidden and shown too: its Restart is not lost', async () => {
    await open('simple', [shell('t1')]);
    await show('t1');
    await setTerminals([], 101);
    expect(useTerminalUi.getState().ended).toEqual({ t1: 'server-restarted' });
    const user = userEvent.setup();
    await user.click(button());
    expect(tabs()).toEqual([]);
    await setTerminals([], 101);
    await user.click(button());
    expect(tabs()).toEqual(['terminal:t1']);
    await act(async () => void (await closeTerminal('t1')));
    expect(screen.queryByTestId('part-terminal')).toBeNull();
  });

  it('… also through the full editor without a saved layout, and its Reset layout', async () => {
    await open('simple', [shell('t1')]);
    await show('t1');
    await setTerminals([], 101);
    const user = userEvent.setup();
    await user.click(button());
    await act(async () => useView.getState().setView('full'));
    expect(tabs()).toEqual(['terminal:t1']);
    await act(async () => void hideTerminals());
    expect(tabs()).toEqual([]);
    await act(async () => workbench.resetLayout());
    expect(tabs()).toEqual(['terminal:t1']);
    await act(async () => useView.getState().setView('simple'));
    await user.click(button());
    expect(tabs()).toEqual(['terminal:t1']);
  });

  it('what was hidden and shown again is forgotten: later the button shows the one used last', async () => {
    await open('simple', [shell('t1'), shell('t2')]);
    await show('t1');
    const user = userEvent.setup();
    await user.click(button());
    await user.click(button());
    await act(async () => useView.getState().setView('full'));
    await show('t2');
    await act(async () => useTerminalUi.setState({ lastFocused: 't2' }));
    await act(async () => useView.getState().setView('simple'));
    expect(tabs()).toEqual([]);
    await user.click(button());
    expect(tabs()).toEqual(['terminal:t2']);
  });

  it('hidden on its strip while somebody types in it: the message box has the keyboard', async () => {
    await open('simple', [shell('t1')]);
    await show('t1');
    await waitFor(() => expect(FakeTerminal.instances).toHaveLength(1));
    await show('t1');
    await waitFor(() => expect(typing()).toBe('t1'));
    await userEvent.setup().click(hides()[0]);
    expect(tabs()).toEqual([]);
    expect(screen.getByRole('textbox', { name: 'Message to the agent' })).toHaveFocus();
  });
});

describe('full editor: the button on the tab strip', () => {
  it('is there while a terminal is in front, takes the terminals away and leaves the other tabs; Ctrl+` brings them back', async () => {
    await open('full', [shell('t1'), shell('t2')]);
    act(() => workbench.showPanel('problems'));
    expect(hides()).toEqual([]);
    await show('t2');
    expect(hides()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Close t2' })).toBeInTheDocument();
    await userEvent.setup().click(hides()[0]);
    expect(tabs()).toEqual([]);
    expect(dock().getPanel('problems')).toBeDefined();
    await setTerminals([shell('t1'), shell('t2')]); // the next state does not bring them back
    expect(tabs()).toEqual([]);
    await act(async () => void (await runCommand('view.terminal')));
    expect(tabs()).toEqual(['terminal:t1', 'terminal:t2']);
    expect(front('terminal:t2')).toBe(true);
    await waitFor(() => expect(typing()).toBe('t2'));
  });

  it('by keyboard, the focus goes back to where the user was before', async () => {
    await open('full', [shell('t1')]);
    act(() => workbench.showPanel('agent'));
    await show('t1');
    await waitFor(() => expect(FakeTerminal.instances).toHaveLength(1));
    hides()[0].focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(tabs()).toEqual([]);
    expect(document.activeElement?.closest('.hlg-panel')).toHaveAttribute('data-panel', 'agent');
  });

  it('the hidden ones come back although another terminal is open elsewhere', async () => {
    await open('full', [shell('t1'), shell('t2')]);
    act(() => dock().getPanel('terminal:t2')!.api.moveTo({ group: dock().getPanel('agent')!.group }));
    await show('t1');
    const strip = dock().getPanel('terminal:t1')!.group.element;
    await userEvent.setup().click(within(strip).getByRole('button', { name: 'Hide terminal' }));
    expect(tabs()).toEqual(['terminal:t2']);
    await act(async () => void (await runCommand('view.terminal')));
    expect(tabs().sort()).toEqual(['terminal:t1', 'terminal:t2']);
    await waitFor(() => expect(typing()).toBe('t1'));
  });

  it('is not offered on a folded bottom panel, where no terminal is on screen', async () => {
    await open('full', [shell('t1')]);
    await show('t1');
    expect(hides()).toHaveLength(1);
    act(() => dock().getPanel('terminal:t1')!.group.element.classList.add(COLLAPSED_CLASS));
    expect(hides()).toHaveLength(0);
  });
});

describe('phone: the button in the top bar', () => {
  it('stands on a terminal only, leads to the chat, and More shows the same one again', async () => {
    await open('full', [shell('t1')], true);
    expect(hides()).toEqual([]);
    await show('t1');
    expect(usePhoneShell.getState().panel).toBe('terminal:t1');
    const user = userEvent.setup();
    // no keys there: the way back is another one
    expect(within(screen.getByTestId('phone-bar')).getByRole('button', { name: 'Hide terminal' })).toHaveAccessibleDescription(/goes on, and More → Terminal shows it again/);
    await user.click(within(screen.getByTestId('phone-bar')).getByRole('button', { name: 'Hide terminal' }));
    expect(usePhoneShell.getState().panel).toBe('agent');
    expect(tabs()).toEqual([]);
    expect(hides()).toEqual([]);
    await act(async () => void (await runCommand('view.terminal')));
    expect(usePhoneShell.getState().panel).toBe('terminal:t1');
  });
});
