import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { Mock } from 'vitest';
import type { CommitInfo } from '../../../shared/types';
import { emitUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { makeServerState } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { HistoryPanel } from '../HistoryPanel';

const initial = useStore.getState();

const commit = (n: number, patch: Partial<CommitInfo> = {}): CommitInfo => ({
  sha: `${n}`.repeat(40).slice(0, 40),
  short: `${n}`.repeat(7),
  message: `Save: graphs g${n}`,
  author: 'halugraph',
  date: new Date(Date.now() - n * 3_600_000).toISOString(),
  ...patch,
});

let refresh: Mock<() => Promise<void>>;

beforeEach(() => {
  resetUiForTests();
  useStore.setState(initial, true);
  refresh = vi.fn(async () => {});
  useStore.setState({ ready: true, server: makeServerState({ head: '1111111' }), refreshHistory: refresh });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const renderPanel = (mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <HistoryPanel />
    </ThemeProvider>,
  );

describe('HistoryPanel', () => {
  it('has the tour root and refreshes on mount', async () => {
    renderPanel();
    expect(document.querySelector('[data-tour="history"]')).not.toBeNull();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('shows an empty state once loaded', async () => {
    renderPanel();
    expect(await screen.findByText('No commits yet.')).toBeInTheDocument();
    expect(screen.getByText(/every save \(ctrl\+s\) is a git commit/i)).toBeInTheDocument();
  });

  it('shows a loading state while the first refresh runs', async () => {
    let done: () => void = () => {};
    refresh.mockImplementation(() => new Promise<void>((r) => (done = r)));
    renderPanel();
    expect(screen.getByText('Loading history…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh history' })).toBeDisabled();
    await act(async () => done());
    expect(screen.queryByText('Loading history…')).toBeNull();
  });

  it('lists commits: subject, short sha, author, relative time, HEAD', async () => {
    useStore.setState({ history: [commit(1), commit(2, { author: 'Ada Lovelace', message: 'Add reverb' })] });
    renderPanel();
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Save: graphs g1');
    expect(items[0]).toHaveTextContent('1111111');
    expect(items[0]).toHaveTextContent('HEAD');
    expect(items[0]).toHaveTextContent('1 h ago');
    expect(items[1]).toHaveTextContent('Ada Lovelace');
    expect(items[1]).toHaveTextContent('AL');
    expect(items[1]).not.toHaveTextContent('HEAD');
    expect(screen.getByText('2 commits · every save is a commit')).toBeInTheDocument();
  });

  it('groups commits by day', () => {
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    const yesterday = new Date(today.getTime() - 86_400_000);
    useStore.setState({
      history: [commit(1, { date: today.toISOString() }), commit(2, { date: yesterday.toISOString() }), commit(3, { date: yesterday.toISOString() })],
    });
    renderPanel();
    expect(screen.getByRole('heading', { name: 'Today' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { name: 'Yesterday' })).toHaveLength(1);
    // one list per day, named by its heading; lists only contain commits
    expect(within(screen.getByRole('list', { name: 'Today' })).getAllByRole('listitem')).toHaveLength(1);
    const yesterdayList = screen.getByRole('list', { name: 'Yesterday' });
    expect(within(yesterdayList).getAllByRole('listitem')).toHaveLength(2);
    expect(within(yesterdayList).queryByText('Yesterday')).toBeNull();
    // the timeline line joins commits of the same day only
    const lines = (item: HTMLElement) => item.querySelectorAll('[data-timeline-line]').length;
    const [t1] = within(screen.getByRole('list', { name: 'Today' })).getAllByRole('listitem');
    const [y1, y2] = within(yesterdayList).getAllByRole('listitem');
    expect([lines(t1), lines(y1), lines(y2)]).toEqual([0, 1, 0]);
  });

  it('handles a day that comes back later in the log (unique sections, no key warnings)', () => {
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    const older = new Date(today.getTime() - 3 * 86_400_000).toISOString();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    useStore.setState({ history: [commit(1, { date: today.toISOString() }), commit(2, { date: older }), commit(3, { date: today.toISOString() }), commit(4, { date: 'bad' }), commit(5, { date: 'bad' })] });
    renderPanel();
    expect(screen.getAllByRole('heading', { name: 'Today' })).toHaveLength(2);
    expect(screen.getAllByRole('list')).toHaveLength(4);
    expect(within(screen.getByRole('list', { name: 'Unknown date' })).getAllByRole('listitem')).toHaveLength(2);
    expect(error).not.toHaveBeenCalled();
  });

  it('shows the message body on hover', async () => {
    useStore.setState({ history: [commit(1, { message: 'Title line\n\nThe longer body.' })] });
    renderPanel();
    await userEvent.hover(screen.getByText('Title line'));
    expect(await screen.findByRole('tooltip', {}, { timeout: 2000 })).toHaveTextContent('The longer body.');
  });

  it('copies the full commit id', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    useStore.setState({ history: [commit(1)] });
    renderPanel();
    await userEvent.click(screen.getByRole('button', { name: 'Copy commit id 1111111' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('1'.repeat(40)));
    await waitFor(() => expect(useUi.getState().toasts.at(-1)?.message).toBe('Copied commit 1111111'));
  });

  it('refreshes on demand and after saving', async () => {
    renderPanel();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'Refresh history' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    act(() => emitUiEvent('saved', { commit: 'abc', message: 'Save' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(3));
  });

  it('refreshes when the server reports a new HEAD it does not list yet (e.g. a commit made in a terminal)', async () => {
    useStore.setState({ history: [commit(1)] });
    renderPanel();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    // Same HEAD in a new state object: nothing to do.
    act(() => useStore.setState({ server: makeServerState({ head: '1111111' }) }));
    // HEAD moved to a commit the list does not start with: refresh.
    act(() => useStore.setState({ server: makeServerState({ head: 'abcdef0' }) }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    // The refreshed list starts with HEAD: no further refreshes (no loop).
    act(() => useStore.setState({ history: [commit(1, { sha: 'abcdef0'.padEnd(40, '0'), short: 'abcdef0' }), commit(1)] }));
    act(() => useStore.setState({ server: makeServerState({ head: 'abcdef0' }) }));
    // (a refresh would have been called synchronously inside act: effects are flushed there)
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('follows store updates', async () => {
    renderPanel();
    await screen.findByText('No commits yet.');
    act(() => useStore.setState({ history: [commit(5)] }));
    expect(within(screen.getByRole('listitem')).getByText('Save: graphs g5')).toBeInTheDocument();
  });

  it('keeps relative times fresh', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useStore.setState({ history: [commit(0, { date: new Date(Date.now() - 10_000).toISOString() })] });
    renderPanel();
    expect(screen.getByRole('listitem')).toHaveTextContent('just now');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(screen.getByRole('listitem')).toHaveTextContent('2 min ago');
  });

  it('marks a full history page', () => {
    useStore.setState({ history: Array.from({ length: 50 }, (_, i) => commit(i + 1, { sha: `sha${i}`, short: `s${i}` })) });
    renderPanel();
    expect(screen.getByText('50+ commits · every save is a commit')).toBeInTheDocument();
  });

  it('renders odd data without crashing (empty message, bad date, unicode author)', () => {
    useStore.setState({ history: [commit(1, { message: '', date: 'not a date', author: 'Zoë 🎨' })] });
    renderPanel('light');
    expect(screen.getByRole('listitem')).toHaveTextContent('(no message)');
    expect(screen.getByText('Unknown date')).toBeInTheDocument();
  });
});

describe('the last pushed commit (M7, spec §13.8)', () => {
  const git = () => import('../../git/state');
  afterEach(async () => (await git()).resetGitForTests());

  it('marks the commit of the last push, with where and when in its tooltip', async () => {
    const { useGit } = await git();
    const { makeGitRemoteInfo } = await import('../../test/fixtures');
    const commits = [commit(1), commit(2), commit(3)];
    useStore.setState({ history: commits });
    useGit.setState({
      info: makeGitRemoteInfo({ lastPush: { pushed: true, remote: 'origin', branch: 'main', from: null, to: commits[1].sha, at: new Date().toISOString() } }),
    });
    renderPanel('light');
    const marks = screen.getAllByTestId('history-pushed');
    expect(marks).toHaveLength(1);
    expect(marks[0].closest('[data-sha]')).toHaveAttribute('data-sha', commits[1].sha);
    expect(marks[0]).toHaveTextContent('PUSHED');
    expect(marks[0]).toHaveAccessibleName(/^Last pushed to origin\/main/);
  });

  it('no mark without a push, or when the pushed commit is not listed', async () => {
    const { useGit } = await git();
    const { makeGitRemoteInfo } = await import('../../test/fixtures');
    useStore.setState({ history: [commit(1)] });
    useGit.setState({ info: makeGitRemoteInfo() });
    renderPanel();
    expect(screen.queryByTestId('history-pushed')).toBeNull();
    act(() => useGit.setState({ info: makeGitRemoteInfo({ lastPush: { pushed: true, remote: 'origin', branch: 'main', from: null, to: 'f'.repeat(40), at: 'x' } }) }));
    expect(screen.queryByTestId('history-pushed')).toBeNull();
  });
});
