/** *(mobile first)* The whole app in the phone form. */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../App';
import { registerBuiltinCommands } from '../../commands/builtin';
import { __resetCommandsForTests, runCommand } from '../../commands/registry';
import { TOAST_AUTO_HIDE_MS } from '../../notifications/Toasts';
import { resetDialogHistoryForTests } from '../../panels/agent/dialogHistory';
import type { GraphState } from '../../state/store';
import { useStore } from '../../state/store';
import { notify, resetUiForTests, useUi } from '../../state/ui';
import { resetViewForTests, useView } from '../../state/view';
import { getDockApi, resetWorkbenchForTests, workbench } from '../../state/workbench';
import { makeCompile, makeDialog, makeGraph, makeHlg, makeNode, makeServerState } from '../../test/fixtures';
import { CHAT_STEPS } from '../../tutorial/chatSteps';
import { __resetTutorialForTests, dispatch, startChatTutorial, useTutorial } from '../../tutorial/controller';
import { resetPhoneShellForTests, showScreen, usePhoneShell } from './shell';

const initial = useStore.getState();
const app = makeGraph([makeNode('start', 'ui/button'), makeNode('app', 'output')]);
const graph = (name: string, doc = app, dirty = false): GraphState => ({ name, doc, base: doc, dirty, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null });

beforeEach(() => {
  localStorage.clear();
  __resetCommandsForTests();
  resetUiForTests();
  resetWorkbenchForTests();
  resetPhoneShellForTests();
  useStore.setState(initial, true);
  resetViewForTests();
  resetDialogHistoryForTests();
  __resetTutorialForTests();
});
afterEach(() => {
  document.querySelectorAll('meta[name^="halugraph-"], meta[name="viewport"]').forEach((m) => m.remove());
  resetViewForTests();
  vi.useRealTimers();
});

type Server = Parameters<typeof makeServerState>[0];
async function open(view: 'simple' | 'full' = 'full', server: Server = {}, graphs = [graph('main')]) {
  registerBuiltinCommands();
  useStore.setState({ ready: true, wsConnected: true, hlg: makeHlg({ name: 'Space Synth' }), graphs: Object.fromEntries(graphs.map((g) => [g.name, g])), server: makeServerState(server) });
  useView.setState({ view });
  useView.getState().choosePhoneLayout('always');
  render(<App />);
  await waitFor(() => expect(getDockApi()).not.toBeNull());
  await waitFor(() => expect(getDockApi()!.getPanel('agent')).toBeDefined());
}
const setServer = (server: Server) => act(async () => useStore.setState({ server: makeServerState(server) }));
const on = () => usePhoneShell.getState().panel;
const go = (s: Parameters<typeof showScreen>[0]) => act(async () => showScreen(s));
const nav = () => screen.queryByRole('navigation', { name: 'Screens' });
const screens = () => within(nav()!).getAllByRole('button').map((b) => b.dataset.screen);

describe('bars', () => {
  it('replace the menu bar and the status bar; the chat is the first screen', async () => {
    await open();
    expect(document.querySelector('[data-tour="menubar"], [data-tour="statusbar"]')).toBeNull();
    expect(within(screen.getByTestId('phone-bar')).getByRole('heading', { name: 'Space Synth' })).toBeInTheDocument();
    expect(on()).toBe('agent');
    expect(screens()).toEqual(['chat', 'graph', 'preview', 'more']);
    expect(document.documentElement).toHaveAttribute('data-phone');
    await act(async () => useView.getState().choosePhoneLayout('never'));
    expect(document.documentElement).not.toHaveAttribute('data-phone');
    expect(document.querySelector('[data-tour="menubar"]')).not.toBeNull();
  });

  it('the bottom bar shows its screens and which one is on', async () => {
    await open();
    for (const [name, panel] of [['Graph', 'graph:main'], ['Preview', 'preview'], ['More', 'more'], ['Chat', 'agent']]) {
      await userEvent.click(within(nav()!).getByRole('button', { name: new RegExp(`^${name}`) }));
      expect(on()).toBe(panel);
      expect(within(nav()!).getByRole('button', { name: new RegExp(`^${name}`) })).toHaveAttribute('aria-current', 'page');
    }
  });

  it('simple: More is in the top bar until there is a graph, then the bottom bar comes', async () => {
    await open('simple', {}, []);
    expect(nav()).toBeNull();
    await userEvent.click(screen.getByTestId('phone-more'));
    expect(on()).toBe('more');
    await userEvent.click(screen.getByTestId('phone-back'));
    expect(on()).toBe('agent');
    await setServer({ compiles: [makeCompile('1', { state: 'succeeded' })] });
    await waitFor(() => expect(nav()).not.toBeNull());
    expect(screens()).toEqual(expect.arrayContaining(['chat', 'preview', 'more']));
    expect(screen.queryByTestId('phone-more')).toBeNull();
  });

  it('Save is there while there is something to save, Compile for the graph on screen', async () => {
    await open('full', {}, [graph('main'), graph('fx/echo')]);
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
    await act(async () => useStore.setState({ graphs: { main: graph('main', app, true), 'fx/echo': graph('fx/echo') } }));
    expect(screen.getByRole('button', { name: 'Save, unsaved changes' })).toBeInTheDocument();
    const compile = vi.fn(async () => undefined);
    useStore.setState({ compile } as never);
    await act(async () => workbench.openGraph('fx/echo'));
    await userEvent.click(within(screen.getByTestId('phone-bar')).getByRole('button', { name: 'Compile' }));
    await waitFor(() => expect(compile).toHaveBeenCalled());
    expect(JSON.stringify(compile.mock.calls[0])).toContain('fx/echo');
  });

  it('in the cloud one tap leads back to the dashboard; locally there is none', async () => {
    await open();
    expect(screen.queryByTestId('phone-dashboard')).toBeNull();
  });

  it('the dashboard link of a hosted page', async () => {
    const meta = document.createElement('meta');
    meta.name = 'halugraph-storage-scope';
    meta.content = 'ada/space';
    document.head.append(meta);
    await open();
    expect(screen.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', expect.stringMatching(/^(https?:\/\/[^/]+)?\/$/));
  });
});

describe('Back', () => {
  const depth = () => (history.state as { hlgDepth?: number } | null)?.hlgDepth ?? 0;

  it('from a panel to More, from there to the chat, and then it leaves the page', async () => {
    await open();
    await act(async () => workbench.showPanel('problems'));
    expect(screen.getByRole('heading', { name: 'Problems' })).toBeInTheDocument();
    await waitFor(() => expect(depth()).toBe(2));
    await act(async () => history.back());
    await waitFor(() => expect(on()).toBe('more'));
    await act(async () => history.back());
    await waitFor(() => expect(on()).toBe('agent'));
    await waitFor(() => expect(depth()).toBe(0));
  });

  it('from the graph to the chat', async () => {
    await open();
    await go('graph');
    await waitFor(() => expect(depth()).toBe(1));
    await act(async () => history.back());
    await waitFor(() => expect(on()).toBe('agent'));
  });
});

describe('what comes by itself', () => {
  const ask = makeDialog('d1', { title: 'Question from the agent', markdown: '## How **fast** should it start?\nMore about it.', source: 'agent', state: 'open' });

  it('a question of the agent opens nothing: a line leads to it, and goes in the chat', async () => {
    await open();
    await go('graph');
    await setServer({ dialogs: [ask] });
    expect(screen.queryByRole('dialog')).toBeNull();
    const line = await screen.findByLabelText('Notifications');
    expect(line).toHaveTextContent('The AI has a question');
    expect(line).toHaveTextContent('How fast should it start?');
    expect(line).not.toHaveTextContent('More about it');
    expect(on()).toBe('graph:main');
    await userEvent.click(within(line).getByRole('button', { name: 'Answer' }));
    expect(on()).toBe('agent');
    expect(useUi.getState().toasts).toEqual([]);
    expect(screen.getByTestId('dialog-card')).toBeInTheDocument();
  });

  it('one that came in the chat makes no line there, but one when the user leaves without an answer', async () => {
    await open();
    await setServer({ dialogs: [ask] });
    expect(screen.getByTestId('dialog-card')).toBeInTheDocument();
    expect(useUi.getState().toasts).toEqual([]);
    await go('graph');
    expect(await screen.findByLabelText('Notifications')).toHaveTextContent('How fast should it start?');
    await setServer({ dialogs: [] });
    await waitFor(() => expect(screen.queryByLabelText('Notifications')).toBeNull());
  });

  it('the line of a question comes back each time the user leaves without an answer, and stays away once closed', async () => {
    await open();
    await go('graph');
    await setServer({ dialogs: [ask] });
    await go('chat');
    expect(useUi.getState().toasts).toEqual([]);
    await go('graph');
    expect(useUi.getState().toasts).toHaveLength(1);
    act(() => useUi.getState().dismissToast('phone-ask-d1'));
    await setServer({ dialogs: [ask, makeDialog('d2', { source: 'agent', state: 'open' })] });
    expect(useUi.getState().toasts.map((t) => t.id)).toEqual(['phone-ask-d2']);
    expect(useUi.getState().notifications.filter((n) => n.id === 'phone-ask-d1')).toHaveLength(1);
  });

  it('that line goes with the phone form: the desktop asks in a dialog', async () => {
    await open();
    await go('graph');
    await setServer({ dialogs: [ask] });
    expect(useUi.getState().toasts).toHaveLength(1);
    await act(async () => useView.getState().choosePhoneLayout('never'));
    expect(useUi.getState().toasts).toEqual([]);
  });

  it('a dot marks what came after the user left the chat, by the clock of the server', async () => {
    const said = (id: string, createdAt: string) => ({ id, createdAt, source: 'agent', level: 'info', message: id }) as never;
    await open('full', { log: [said('1', '2001-01-01T00:00:00Z')] }); // years behind this browser
    await go('graph');
    expect(screen.queryByTestId('nav-dot-chat')).toBeNull();
    await setServer({ log: [said('1', '2001-01-01T00:00:00Z'), said('2', '2001-01-01T00:00:05Z')] });
    expect(screen.getByTestId('nav-dot-chat')).toBeInTheDocument();
    await go('chat');
    await go('graph');
    expect(screen.queryByTestId('nav-dot-chat')).toBeNull();
  });

  it('one notification at a time, in the flow above the screen; it stays under a finger', async () => {
    await open();
    vi.useFakeTimers();
    act(() => void notify('first', 'info'));
    act(() => void notify('second', 'info'));
    const line = screen.getByLabelText('Notifications');
    expect(line).toHaveAttribute('data-corner', 'phone');
    expect(within(line).getByText('first')).not.toBeVisible();
    expect(within(line).getByText('second')).toBeVisible();
    act(() => void window.dispatchEvent(new Event('pointerdown')));
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS + 10));
    expect(useUi.getState().toasts).toEqual([]);
    expect(screen.getByLabelText('Notifications')).toBeInTheDocument();
    act(() => void window.dispatchEvent(new Event('pointerup')));
    act(() => void vi.advanceTimersByTime(60));
    expect(screen.queryByLabelText('Notifications')).toBeNull();
  });

  it('a tour that was begun waits without a card; the invitation is an item of the chat', async () => {
    await open('simple');
    act(() => useTutorial.setState({ status: 'running', chapter: 'tour', index: 2 } as never));
    expect(document.querySelector('[data-tutorial-card], [data-testid="tutorial-card"]')).toBeNull();
    expect(useView.getState().view).toBe('simple');
    act(() => useTutorial.setState({ status: 'idle', invite: true } as never));
    const invitation = screen.getByTestId('tutorial-invitation');
    expect(invitation.closest('[data-tour="agent"]')).not.toBeNull();
    expect(getComputedStyle(invitation).position).not.toBe('fixed');
  });
});

describe('More', () => {
  it('leads to every panel, and to the commands that can run', async () => {
    await open();
    await go('more');
    const more = screen.getByTestId('more-panel');
    for (const name of ['Explorer', 'Library', 'Problems', 'Compiles', 'History', 'Welcome', 'Terminal']) expect(within(more).getByRole('button', { name })).toBeInTheDocument();
    expect(within(more).queryByText(/Hands-on tour|Keyboard shortcuts/)).toBeNull();
    await userEvent.click(within(more).getByRole('button', { name: 'History' }));
    expect(on()).toBe('history');
  });

  it('the settings: simple view, phone layout, zoom', async () => {
    await open();
    await go('more');
    await userEvent.click(screen.getByRole('switch', { name: 'Simple view' }));
    expect(useView.getState().view).toBe('simple');
    expect(on()).toBe('more');
    await userEvent.click(screen.getByRole('switch', { name: 'Allow zoom' }));
    expect(localStorage.getItem('halugraph.zoom.v1')).not.toBeNull();
    expect(document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? '').not.toContain('user-scalable=no');
    await userEvent.click(screen.getByRole('radio', { name: 'Never' }));
    expect(useView.getState().form).toBe('desk');
  });

  it('nobody is stuck: the dialog is also a command', async () => {
    await open();
    await act(async () => useView.getState().choosePhoneLayout('never'));
    await act(async () => void runCommand('view.phoneLayout'));
    const dialog = await screen.findByRole('dialog', { name: 'Phone layout' });
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Always' }));
    expect(useView.getState().form).toBe('phone');
  });
});

describe('the message box by touch', () => {
  const box = () => screen.getByRole('textbox', { name: 'Message to the agent' });
  let send: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    send = vi.fn(async () => undefined);
    useStore.setState({ sendAgentMessage: send } as never);
  });

  it('Enter starts a line, the button sends', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({ ...real(q), matches: q === '(pointer: coarse)' })) as typeof window.matchMedia;
    try {
      await open();
      await userEvent.type(box(), 'a synth{Enter}with a slider');
      expect(send).not.toHaveBeenCalled();
      expect(box()).toHaveValue('a synth\nwith a slider');
      await userEvent.click(screen.getByRole('button', { name: /^Send/ }));
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      window.matchMedia = real;
    }
  });

  it('with a mouse in a narrow window Enter sends', async () => {
    await open();
    await userEvent.type(box(), 'a synth{Enter}');
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('the guide', () => {
  const built = { compiles: [makeCompile('1', { state: 'succeeded' })] } as const;
  const guide = () => screen.getAllByTestId('guide-card');

  it('its card stands on the screen it speaks of, and once', async () => {
    await open('simple', { compiles: [...built.compiles] });
    await act(async () => startChatTutorial());
    await act(async () => dispatch({ type: 'goto', index: CHAT_STEPS.findIndex((s) => s.id === 'chat-graph') }));
    await waitFor(() => expect(on()).toBe('graph:main'));
    expect(guide()).toHaveLength(1);
    expect(guide()[0].closest('[data-tour="agent"]')).toBeNull();
    await go('chat');
    expect(guide()).toHaveLength(1);
  });

  it('ends on More, with one button; then everything is in the bottom bar', async () => {
    await open('simple', { compiles: [...built.compiles] });
    await act(async () => startChatTutorial());
    await act(async () => dispatch({ type: 'goto', index: CHAT_STEPS.length - 1 }));
    await waitFor(() => expect(on()).toBe('more'));
    expect(screen.queryByRole('button', { name: 'Open the full editor' })).toBeNull();
    await userEvent.click(within(guide()[0]).getByRole('button', { name: 'Done' }));
    expect(useTutorial.getState().status).toBe('idle');
    expect(useView.getState().view).toBe('full');
    expect(screens()).toEqual(['chat', 'graph', 'preview', 'more']);
  });
});
