import type { TerminalInfo } from '../../shared/types';
import { resetLauncherForTests, useLauncher } from '../launcher/state';
import { makeServerState } from '../test/fixtures';
import { useStore } from '../state/store';
import { resetViewForTests, useView } from '../state/view';
import * as terminals from './terminals';
import { ensureLaunchTerminal, noteTyped, onLaunchTerminalGone, resetLaunchTerminalForTests, TYPING_REST_MS, useLaunchTerminal } from './launchTerminal';

const terminal = (running = true): TerminalInfo => ({ id: 't1', title: 'claude', kind: 'agent', agent: 'claude', shell: 'default', cols: 80, rows: 24, running, createdAt: '2026-12-29T12:00:00Z' });
const server = (connected: boolean, running = true) => useStore.setState({ server: makeServerState({ agent: { connected, waiting: connected }, terminals: [terminal(running)] }) });
const launch = (agent: 'claude' | 'opencode' = 'claude') => useLauncher.setState({ pending: { agent, startedAt: Date.now(), knownIds: [], wasConnected: false, terminalId: 't1' } });

let detach: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  detach = vi.spyOn(terminals, 'detachTerminal').mockImplementation(() => {});
  resetLauncherForTests();
  resetViewForTests();
  useView.setState({ view: 'simple' });
  useStore.setState({ server: makeServerState({}) });
  document.body.innerHTML = '<div data-terminal-id="t1"><textarea></textarea></div>';
  ensureLaunchTerminal(); // the page was loaded before there was a terminal
  server(false);
});
afterEach(() => {
  resetLaunchTerminalForTests();
  resetViewForTests();
  resetLauncherForTests();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const key = () => document.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));

it('goes once the agent is connected, and gives the keyboard back', () => {
  const back = vi.fn();
  onLaunchTerminalGone(back);
  launch();
  expect(useLaunchTerminal.getState()).toEqual({ id: 't1', agent: 'claude' });
  expect(detach).not.toHaveBeenCalled();
  document.querySelector('textarea')!.focus();
  server(true);
  expect(detach).toHaveBeenCalledExactlyOnceWith('t1');
  expect(back).toHaveBeenCalledOnce();
  expect(useLaunchTerminal.getState().id).toBeNull();
});

it('waits until nobody typed in it for a while, however often', () => {
  launch();
  key();
  server(true);
  vi.advanceTimersByTime(TYPING_REST_MS - 1);
  key();
  vi.advanceTimersByTime(TYPING_REST_MS - 1);
  expect(detach).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(detach).toHaveBeenCalledOnce();
});

it('a key of the key row counts as typed, in this terminal only', () => {
  launch();
  noteTyped('t1');
  server(true);
  vi.advanceTimersByTime(TYPING_REST_MS - 1);
  expect(detach).not.toHaveBeenCalled();
  noteTyped('t2');
  vi.advanceTimersByTime(1);
  expect(detach).toHaveBeenCalledOnce();
});

it('also after the progress was hidden', () => {
  launch();
  useLauncher.setState({ pending: null });
  server(true);
  expect(detach).toHaveBeenCalledOnce();
});

it('stays after a launch that ended, and in the full editor', () => {
  launch();
  server(false, false);
  vi.advanceTimersByTime(60_000);
  expect(detach).not.toHaveBeenCalled();
  useView.setState({ view: 'full' });
  server(true);
  expect(detach).not.toHaveBeenCalled();
  expect(useLaunchTerminal.getState().id).toBeNull();
});

describe('the page is loaded again while an agent waits in its terminal', () => {
  let show: ReturnType<typeof vi.spyOn>;
  const load = (agent: Partial<TerminalInfo> = {}, lastSeen?: string) => {
    resetLaunchTerminalForTests();
    useStore.setState({ server: makeServerState({ agent: { connected: false, waiting: false, ...(lastSeen ? { lastSeen } : {}) }, terminals: [{ ...terminal(), ...agent }] }) });
    ensureLaunchTerminal();
  };
  beforeEach(() => {
    show = vi.spyOn(terminals, 'openTerminalTab').mockImplementation(() => {});
  });

  it('it opens again, without the keyboard, and goes once the agent is connected', () => {
    load();
    expect(show).toHaveBeenCalledExactlyOnceWith('t1');
    expect(useLaunchTerminal.getState()).toEqual({ id: 't1', agent: 'claude' });
    server(true);
    expect(detach).toHaveBeenCalledExactlyOnceWith('t1');
  });

  it.each<[string, Partial<TerminalInfo>, string?]>([
    ['one that said hello', {}, '2026-12-29T12:01:00Z'],
    ['one that ended', { running: false }],
    ['OpenCode, which asks nothing', { agent: 'opencode' }],
  ])('not %s', (_n, info, lastSeen) => {
    load(info, lastSeen);
    expect(show).not.toHaveBeenCalled();
    expect(useLaunchTerminal.getState().id).toBeNull();
  });

  it('only when the page loads: not a terminal that appears later, nor after the full editor', () => {
    useStore.setState({ server: makeServerState({}) });
    resetLaunchTerminalForTests();
    ensureLaunchTerminal();
    server(false);
    useView.setState({ view: 'full' });
    load();
    useView.setState({ view: 'simple' });
    server(false);
    expect(show).not.toHaveBeenCalled();
  });
});

it('OpenCode has none', () => {
  launch('opencode');
  expect(useLaunchTerminal.getState().id).toBeNull();
});
