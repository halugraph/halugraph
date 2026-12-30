/** *(chat first)* The guide's card at the end of the conversation. */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { LogEntry, ServerState } from '../../../shared/types';
import { __resetCommandsForTests, registerCommand } from '../../commands/registry';
import { resetLauncherForTests } from '../../launcher/state';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetViewForTests, useView } from '../../state/view';
import { resetWorkbenchForTests } from '../../state/workbench';
import { resetLaunchTerminalForTests } from '../../terminal/launchTerminal';
import { makeCompile, makeDialog, makeServerState } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { resetAutoStartForTests } from '../../launcher/autoStart';
import { useAutoStart } from '../../launcher/autoStartState';
import { CHAT_STEPS } from '../../tutorial/chatSteps';
import { __resetTutorialForTests, bootTutorial, dispatch, startChatTutorial, useTutorial } from '../../tutorial/controller';
import { loadProject } from '../../tutorial/testing';
import { AgentPanel } from '../AgentPanel';
import { resetDialogHistoryForTests } from './dialogHistory';

const initial = useStore.getState();
const said: LogEntry = { id: 'u', level: 'info', text: 'a metronome', source: 'user', createdAt: '2026-12-29T12:00:00.000Z' };
const here = { connected: true, waiting: true };
const success = makeCompile('1', { state: 'succeeded' });
let send: ReturnType<typeof vi.fn>;
let off: () => void = () => {};

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  resetDialogHistoryForTests();
  resetLauncherForTests();
  resetViewForTests();
  __resetCommandsForTests();
  __resetTutorialForTests();
  localStorage.clear();
  useStore.setState(initial, true);
  send = vi.fn(async () => {});
  useStore.setState({ sendAgentMessage: send } as never);
});
afterEach(() => {
  off();
  off = () => {};
  __resetTutorialForTests();
  resetDialogHistoryForTests();
  resetLaunchTerminalForTests();
  resetViewForTests();
  resetAutoStartForTests();
});

const setServer = (patch: Partial<ServerState>) => act(() => useStore.setState({ server: makeServerState(patch) }));
function open(server: Partial<ServerState> = {}, view: 'simple' | 'full' = 'simple') {
  useView.setState({ view });
  loadProject({ server: makeServerState(server) });
  off = bootTutorial();
  return render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <AgentPanel />
    </ThemeProvider>,
  );
}
const goTo = (id: string) => act(() => dispatch({ type: 'goto', index: CHAT_STEPS.findIndex((s) => s.id === id) }));
const card = () => screen.getByTestId('guide-card');
const box = () => screen.getByRole('textbox', { name: 'Message to the agent' });
const press = (name: string | RegExp) => userEvent.click(within(card()).getByRole('button', { name }));

it('the first visit: one card that says what it is, one box, no second title', () => {
  open();
  expect(card()).toHaveTextContent('GUIDE');
  expect(card()).toHaveTextContent('fixed text by halugraph, not the AI');
  expect(screen.getAllByRole('heading', { name: 'What do you want to make?' })).toHaveLength(1);
  expect(within(card()).queryByRole('button', { name: 'Next' })).toBeNull();
  expect(document.body).toHaveFocus();
});

it('every step says that it is fixed text', () => {
  open({ log: [said] });
  for (const s of CHAT_STEPS) {
    goTo(s.id);
    expect(card(), s.id).toHaveTextContent('fixed text by halugraph, not the AI');
    expect(within(card()).getByRole('button', { name: 'Skip the guide' })).toBeInTheDocument();
  }
});

it('an idea fills the box and sends nothing; another replaces it, but never what was typed', async () => {
  open();
  await press('A metronome with a big start button');
  expect(box()).toHaveValue('A metronome with a big start button');
  expect(box()).toHaveFocus();
  await press('A drawing pad with three brushes');
  expect(box()).toHaveValue('A drawing pad with three brushes');
  await userEvent.type(box(), ' in blue');
  await press('A metronome with a big start button');
  expect(box()).toHaveValue('A drawing pad with three brushes in blue\nA metronome with a big start button');
  expect(send).not.toHaveBeenCalled();
});

it('after the message the launcher is in the card, once; the message says that no graph was in sight', async () => {
  open();
  await userEvent.type(box(), 'a metronome{Enter}');
  await waitFor(() => expect(send).toHaveBeenCalledWith('a metronome', undefined, undefined, undefined, 'chat'));
  setServer({ log: [said], pendingEvents: 1 });
  expect(card()).toHaveTextContent('Your message is waiting');
  expect(screen.getAllByTestId('agent-launcher')).toHaveLength(1);
  expect(card()).toContainElement(screen.getByTestId('agent-launcher'));
  expect(screen.queryByRole('button', { name: 'Choose one' })).toBeNull();
  // without the guide the message still needs somebody
  await press('Skip the guide');
  expect(screen.queryByTestId('guide-card')).toBeNull();
  expect(screen.getAllByTestId('agent-launcher')).toHaveLength(1);
  expect(box()).toHaveFocus();
  setServer({ log: [said], agent: here });
  expect(screen.queryByTestId('agent-launcher')).toBeNull();
});

it('it stands after the open questions and is no part of what the log reads out', () => {
  open({ log: [said], agent: here, dialogs: [makeDialog('q', { source: 'agent', kind: 'ask', title: 'How fast?' })] });
  const log = screen.getByRole('log', { name: 'Agent timeline' });
  expect(card()).toHaveTextContent('Your message is with the AI');
  expect(log.lastElementChild).toContainElement(card());
  expect(log.lastElementChild).toHaveAttribute('aria-live', 'off');
});

it('through the explanation and back', async () => {
  open({ log: [said], agent: here, compiles: [success] });
  act(() => startChatTutorial());
  expect(card()).toHaveTextContent('Here is your app');
  await waitFor(() => expect(card()).toHaveFocus());
  await press('Show me how it works');
  expect(card()).toHaveTextContent('1 of 5');
  await waitFor(() => expect(within(card()).getByRole('button', { name: 'Next' })).toHaveFocus());
  await press('Back');
  expect(card()).toHaveTextContent('Here is your app');
  await press('That is enough for now');
  expect(screen.queryByTestId('guide-card')).toBeNull();
  expect(localStorage.getItem('halugraph.tutorial.v1')).toBe('done');
  expect(useView.getState().view).toBe('simple');
});

it('the last card leads to the full editor and offers the tour there', async () => {
  const tour = vi.fn();
  registerCommand({ id: 'help.tour', title: 'Hands-on tour', category: 'Help', run: tour });
  open({ log: [said], compiles: [success] });
  act(() => startChatTutorial());
  goTo('chat-panels');
  await press('Open the full editor');
  expect(useView.getState().view).toBe('full');
  expect(useTutorial.getState().status).toBe('idle');
  const toast = useUi.getState().toasts.find((t) => t.title === 'Want to wire one by hand?')!;
  act(() => toast.actions![0].run());
  await waitFor(() => expect(tour).toHaveBeenCalled());
});

it('in the full editor it goes on at the end of the panel, without a second launcher', () => {
  open({ log: [said] });
  act(() => startChatTutorial());
  act(() => useView.setState({ view: 'full' }));
  expect(card()).toHaveTextContent('Choose the AI');
  expect(screen.getAllByTestId('agent-launcher')).toHaveLength(1);
  expect(within(card()).queryByTestId('agent-launcher')).toBeNull();
  goTo('chat-panels');
  expect(within(card()).getByRole('button', { name: 'Done' })).toBeInTheDocument();
  expect(within(card()).queryByRole('button', { name: 'Open the full editor' })).toBeNull();
});

it('an agent started by hand that went quiet: the launcher is behind a button, below the card', async () => {
  open({ log: [said], agent: { connected: false, waiting: false, name: 'Codex', lastSeen: '2026-12-29T12:00:00.000Z' } });
  goTo('chat-talk');
  expect(card()).toHaveTextContent('Nothing heard from the agent for a while');
  expect(screen.queryByTestId('agent-launcher')).toBeNull();
  await press('Start it again');
  expect(screen.getAllByTestId('agent-launcher')).toHaveLength(1);
  expect(card()).not.toContainElement(screen.getByTestId('agent-launcher'));
});

it('*(auto start)* the launcher comes only once nothing starts by itself', () => {
  useAutoStart.setState({ phase: 'waiting', coming: null });
  open({ log: [said], pendingEvents: 1 });
  goTo('chat-connect');
  expect(card()).toHaveTextContent('Looking for an AI');
  act(() => useAutoStart.setState({ phase: 'asking' }));
  expect(card()).toHaveTextContent('halugraph AI is starting');
  expect(screen.queryByTestId('agent-launcher')).toBeNull();
  act(() => useAutoStart.setState({ phase: 'done', coming: 't1' }));
  expect(card()).toHaveTextContent('halugraph AI is starting');
  act(() => useAutoStart.setState({ phase: 'done', coming: null }));
  expect(card()).toHaveTextContent('Choose the AI');
  expect(within(card()).getByTestId('agent-launcher')).toBeInTheDocument();
});
