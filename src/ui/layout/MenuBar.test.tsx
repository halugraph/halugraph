import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { registerBuiltinCommands } from '../commands/builtin';
import { __resetCommandsForTests } from '../commands/registry';
import { useStore } from '../state/store';
import { notify, resetUiForTests, useUi } from '../state/ui';
import { workbench } from '../state/workbench';
import { makeCompile, makeGraph, makeServerState, makeHlg } from '../test/fixtures';
import { createAppTheme } from '../theme';
import type { AgentPresence } from '../../shared/types';
import { MenuBar, agentChipTip } from './MenuBar';
import { resetGitForTests, useGit } from '../git/state';
import { pushTooltip } from '../git/PushButton';
import { resetPublishForTests } from '../cloud/publish';
import { resetCloudMeForTests, useCloudMe } from '../cloud/usage';
import { makeCloudMe, makeHosted, makeProject } from '../test/fixtures';
import { makeGitOperation, makeGitRemoteInfo } from '../test/fixtures';
import { resetBottomPanelForTests, setAutoCollapse, useBottomPanel } from './autoCollapse';

const initial = useStore.getState();
let unregister: () => void;

const renderBar = () =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <MenuBar />
    </ThemeProvider>,
  );

beforeEach(() => {
  __resetCommandsForTests();
  resetUiForTests();
  resetBottomPanelForTests();
  useStore.setState(initial, true);
  useStore.setState({ hlg: makeHlg({ name: 'Space Synth' }), server: makeServerState(), ready: true });
  unregister = registerBuiltinCommands();
});
afterEach(() => {
  unregister();
  vi.restoreAllMocks();
});

describe('MenuBar', () => {
  it('shows the logo, project name and the five menus', () => {
    renderBar();
    const bar = document.querySelector('[data-tour="menubar"]') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(within(bar).getByText('halugraph')).toBeInTheDocument();
    expect(within(bar).getByText('Space Synth')).toBeInTheDocument();
    for (const m of ['File', 'Edit', 'View', 'Run', 'Help']) expect(screen.getByRole('button', { name: m })).toBeInTheDocument();
  });

  it('opens a menu with command titles and shortcuts, and runs the clicked item', async () => {
    const user = userEvent.setup();
    const save = vi.fn(async () => ({ commit: null, message: '', written: [], deleted: [] }));
    useStore.setState({ save });
    renderBar();
    await user.click(screen.getByRole('button', { name: 'File' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText('New graph…')).toBeInTheDocument();
    expect(within(menu).getByText('Save with message…')).toBeInTheDocument();
    const saveItem = within(menu).getByRole('menuitem', { name: /^Save\s*Ctrl\+S$/ });
    expect(saveItem).toHaveTextContent('Ctrl+S');
    await user.click(saveItem);
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('disabled commands are disabled menu items', async () => {
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole('button', { name: 'Run' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: /Cancel compile/ })).toHaveAttribute('aria-disabled', 'true');
    expect(within(menu).getByRole('menuitem', { name: /^Compile\s*F5$/ })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('View menu lists every panel plus reset layout and theme toggle', async () => {
    const user = userEvent.setup();
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    renderBar();
    await user.click(screen.getByRole('button', { name: 'View' }));
    const menu = await screen.findByRole('menu');
    for (const t of ['Explorer', 'Library', 'Inspector', 'Preview', 'Problems', 'Agent', 'Compiles', 'History', 'Welcome', 'Reset layout']) {
      expect(within(menu).getByRole('menuitem', { name: new RegExp(`^${t}`) })).toBeInTheDocument();
    }
    await user.click(within(menu).getByRole('menuitem', { name: /^Problems/ }));
    await waitFor(() => expect(showPanel).toHaveBeenCalledWith('problems'));
  });

  it('View → Auto-collapse bottom panel is a checkable item that shows whether it is on', async () => {
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole('button', { name: 'View' }));
    let menu = await screen.findByRole('menu');
    let item = within(menu).getByRole('menuitemcheckbox', { name: /^Auto-collapse bottom panel/ });
    expect(item).toHaveAttribute('aria-checked', 'false');
    expect(within(item).queryByTestId('menu-check')).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: /^Reset layout/ })).not.toHaveAttribute('aria-checked');
    await user.click(item);
    await waitFor(() => expect(useBottomPanel.getState().autoCollapse).toBe(true));
    await user.click(screen.getByRole('button', { name: 'View' }));
    menu = await screen.findByRole('menu');
    item = within(menu).getByRole('menuitemcheckbox', { name: /^Auto-collapse bottom panel/ });
    expect(item).toHaveAttribute('aria-checked', 'true');
    expect(within(item).getByTestId('menu-check')).toBeInTheDocument();
    // a change while the menu is open shows at once
    act(() => setAutoCollapse(false));
    expect(item).toHaveAttribute('aria-checked', 'false');
  });

  it('Escape closes the menu; hovering another menu button switches menus', async () => {
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole('button', { name: 'File' }));
    expect(await screen.findByRole('menu')).toBeInTheDocument();
    await user.hover(screen.getByRole('button', { name: 'Help' }));
    await waitFor(() => expect(within(screen.getByRole('menu')).getByText('About halugraph')).toBeInTheDocument());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it('ArrowDown on a focused menu button opens its menu (keyboard users)', async () => {
    const user = userEvent.setup();
    renderBar();
    screen.getByRole('button', { name: 'Edit' }).focus();
    await user.keyboard('{ArrowDown}');
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText('Command palette…')).toBeInTheDocument();
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  });

  it('closing a menu with Escape returns focus to its button', async () => {
    const user = userEvent.setup();
    renderBar();
    await user.click(screen.getByRole('button', { name: 'Run' }));
    await screen.findByRole('menu');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Run' }));
  });

  it('save button shows a dirty indicator when there are unsaved changes', () => {
    renderBar();
    const btn = document.querySelector('[data-tour="save-button"]') as HTMLElement;
    expect(within(btn).queryByLabelText('unsaved changes')).toBeNull();
    act(() => {
      useStore.getState().createGraph('fresh', makeGraph());
    });
    expect(within(btn).getByLabelText('unsaved changes')).toBeInTheDocument();
  });

  it('save button: another dot while something on disk has no commit; unsaved changes come first', () => {
    renderBar();
    act(() => useStore.setState({ server: makeServerState({ uncommitted: true }) }));
    expect(screen.getByTestId('save-dot')).toHaveAccessibleName('changes not committed yet');
    act(() => void useStore.getState().createGraph('fresh', makeGraph()));
    expect(screen.getByTestId('save-dot')).toHaveAccessibleName('unsaved changes');
  });

  it('compile button shows a spinner while a compile is queued or running', () => {
    renderBar();
    const btn = document.querySelector('[data-tour="compile-button"]') as HTMLElement;
    expect(btn).toHaveTextContent('Compile');
    expect(within(btn).queryByRole('progressbar')).toBeNull();
    act(() => useStore.setState({ server: makeServerState({ compiles: [makeCompile('c1', { state: 'queued' })] }) }));
    expect(within(btn).getByRole('progressbar')).toBeInTheDocument();
    expect(btn).toHaveTextContent(/Queued/);
    act(() => useStore.setState({ server: makeServerState({ compiles: [makeCompile('c1', { state: 'running' })] }) }));
    expect(btn).toHaveTextContent(/Compiling/);
    act(() => useStore.setState({ server: makeServerState({ compiles: [makeCompile('c1', { state: 'succeeded' })] }) }));
    expect(within(btn).queryByRole('progressbar')).toBeNull();
  });

  it('compile button reports the running compile even when newer ones are queued', () => {
    useStore.setState({ server: makeServerState({ compiles: [makeCompile('c2', { state: 'queued' }), makeCompile('c1', { state: 'running' })] }) });
    renderBar();
    expect(document.querySelector('[data-tour="compile-button"]')).toHaveTextContent(/Compiling/);
  });

  it('compile button runs the compile command', async () => {
    const user = userEvent.setup();
    const compile = vi.fn(async () => makeCompile('c1'));
    useStore.setState({ compile, server: makeServerState({ agent: { connected: true, waiting: true } }) });
    renderBar();
    await user.click(document.querySelector('[data-tour="compile-button"]') as HTMLElement);
    await waitFor(() => expect(compile).toHaveBeenCalled());
  });

  it('agent chip reflects presence and opens the Agent panel', async () => {
    const user = userEvent.setup();
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    renderBar();
    expect(screen.getByTestId('agent-chip')).toHaveTextContent('No agent');
    act(() => useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: true } }) }));
    expect(screen.getByTestId('agent-chip')).toHaveTextContent('Agent waiting');
    act(() => useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: false, name: 'claude' } }) }));
    expect(screen.getByTestId('agent-chip')).toHaveTextContent('claude connected');
    await user.click(screen.getByTestId('agent-chip'));
    expect(showPanel).toHaveBeenCalledWith('agent');
  });

  // *(M6, spec §6.5)* the chip's tooltip says how the agent is connected — the same sentence as the status
  // bar's agent item (panels/agent/transport.tsx); the chip's label stays as it was
  it.each<[string, AgentPresence | undefined, string]>([
    ['no agent', undefined, 'No agent connected — open the Agent panel to see how to start one'],
    ['waiting over MCP', { connected: true, waiting: true, name: 'Claude Code', transport: 'mcp' }, 'Claude Code is connected via MCP. It is waiting for work.'],
    ['working over MCP', { connected: true, waiting: false, name: 'Codex', transport: 'mcp' }, 'Codex is connected via MCP. It is working; new requests wait in its queue.'],
    ['waiting over the client, unnamed', { connected: true, waiting: true, transport: 'cli' }, 'The agent is connected via the command-line client. It is waiting for work.'],
    ['working over the client, blank name', { connected: true, waiting: false, name: '  ', transport: 'cli' }, 'The agent is connected via the command-line client. It is working; new requests wait in its queue.'],
    // a dropped agent keeps its last transport on the server: no word about it
    ['a dropped MCP agent', { connected: false, waiting: false, name: 'Claude Code', transport: 'mcp' }, 'No agent connected — open the Agent panel to see how to start one'],
    // an older server (no transport) or a value outside the contract: the M5 wording
    ['waiting, transport unknown', { connected: true, waiting: true, name: 'Claude Code' }, 'The agent is connected and waiting for work'],
    ['working, transport unknown', { connected: true, waiting: false }, 'The agent is connected (working)'],
    ['a transport outside the contract', JSON.parse('{"connected":true,"waiting":true,"transport":"http"}') as AgentPresence, 'The agent is connected and waiting for work'],
  ])('agent chip tooltip: %s', (_label, agent, tip) => {
    expect(agentChipTip(agent)).toBe(tip);
  });

  it('agent chip: hovering it shows how the agent is connected; the label stays the presence', async () => {
    const user = userEvent.setup();
    useStore.setState({ server: makeServerState({ agent: { connected: true, waiting: true, name: 'Claude Code', transport: 'mcp' } }) });
    renderBar();
    const chip = screen.getByTestId('agent-chip');
    expect(chip).toHaveTextContent(/^Claude Code waiting$/);
    expect(chip).toHaveAttribute('data-transport', 'mcp');
    await user.hover(chip);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Claude Code is connected via MCP. It is waiting for work.');
    // the agent left: the chip forgets the transport (the server keeps the last one)
    act(() => useStore.setState({ server: makeServerState({ agent: { connected: false, waiting: false, name: 'Claude Code', transport: 'mcp' } }) }));
    expect(chip).toHaveTextContent('No agent');
    expect(chip).not.toHaveAttribute('data-transport');
  });

  it('has a notification bell with the unread count and a theme toggle', async () => {
    const user = userEvent.setup();
    renderBar();
    act(() => void notify('hi'));
    expect(screen.getByLabelText(/notifications/i)).toHaveTextContent('1');
    const before = useUi.getState().themeMode;
    await user.click(screen.getByLabelText(/theme/i));
    expect(useUi.getState().themeMode).not.toBe(before);
  });
});

describe('Push button (M7, spec §13.8)', () => {
  beforeEach(() => resetGitForTests());
  afterEach(() => resetGitForTests());

  it('sits between Save and Compile and says where a push goes', async () => {
    useGit.setState({ info: makeGitRemoteInfo() });
    renderBar();
    const push = screen.getByTestId('push-button');
    expect(push).toBeEnabled();
    expect(push).toHaveAccessibleName('Push');
    const order = [...document.querySelectorAll('[data-tour="save-button"], [data-testid="push-button"], [data-tour="compile-button"]')].map(
      (el) => el.getAttribute('data-tour') ?? el.getAttribute('data-testid'),
    );
    expect(order).toEqual(['save-button', 'push-button', 'compile-button']);
  });

  it('is disabled without git, and says why', () => {
    useGit.setState({ info: null, error: { code: 'no-git', status: 409, message: 'git is not installed on this computer' } });
    renderBar();
    expect(screen.getByTestId('push-button')).toBeDisabled();
    expect(screen.getByTestId('push-button')).toHaveAccessibleName('Push — git is not installed on this computer');
  });

  it('(M7) is disabled once the cloud session ended, and says why', async () => {
    const session = await import('../cloud/session');
    try {
      useGit.setState({ info: makeGitRemoteInfo() });
      renderBar();
      expect(screen.getByTestId('push-button')).toBeEnabled();
      act(() => session.reportSessionEnd('workspace-stopped'));
      expect(screen.getByTestId('push-button')).toBeDisabled();
      expect(screen.getByTestId('push-button')).toHaveAccessibleName('Push — Your workspace stopped — reload to start it');
    } finally {
      session.resetCloudSessionForTests();
    }
  });

  it('shows a spinner while a push runs', () => {
    useGit.setState({ info: makeGitRemoteInfo(), running: makeGitOperation() });
    renderBar();
    expect(screen.getByTestId('push-button')).toBeDisabled();
    expect(screen.getByLabelText('Push or pull in progress')).toBeInTheDocument();
  });

  it('tooltips', () => {
    expect(pushTooltip(null, 'origin/main', false, false)).toBe('Push your saved commits to origin/main');
    expect(pushTooltip(null, null, true, false)).toBe('Push to GitHub — pick a repository first');
    expect(pushTooltip(null, null, false, false)).toBe('Push your saved commits (to a git remote)');
    expect(pushTooltip('This project is not a git repository.', null, false, false)).toBe('This project is not a git repository.');
    expect(pushTooltip(null, 'x', false, true)).toBe('A push or pull is running');
  });
});

describe('Publish button (Publishing, spec §13.13)', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    resetPublishForTests();
    resetCloudMeForTests();
    resetGitForTests();
  });

  it('sits between Push and Compile on a hosted page whose gateway publishes, and nowhere else', () => {
    useGit.setState({ info: makeGitRemoteInfo() });
    renderBar();
    expect(screen.queryByTestId('publish-button')).toBeNull(); // local mode
    act(() => {
      window.history.replaceState(null, '', '/skmp/my-synth/');
      useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted({ publishUrl: 'https://skmp.halugraph.cc/my-synth/' }) }) }) });
      useCloudMe.setState({ me: makeCloudMe(), error: null });
    });
    expect(screen.queryByTestId('publish-button')).toBeNull(); // the gateway does not publish (HostedInfo never decides)
    act(() => useCloudMe.setState({ me: makeCloudMe({ publish: { domain: 'halugraph.cc', siteUrl: 'https://skmp.halugraph.cc/', maxSites: 10, maxSiteBytes: 100 * 2 ** 20, maxSiteFiles: 5000, usedBytes: 0, sites: [] } }) }));
    expect(screen.getByTestId('publish-button')).toBeEnabled();
    expect(screen.getByTestId('publish-button')).toHaveAccessibleName('Publish');
    const order = [...document.querySelectorAll('[data-testid="push-button"], [data-testid="publish-button"], [data-tour="compile-button"]')].map((el) =>
      el.matches('[data-tour="compile-button"]') ? 'compile-button' : el.getAttribute('data-testid'),
    );
    expect(order).toEqual(['push-button', 'publish-button', 'compile-button']);
  });
});
