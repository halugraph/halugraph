/**
 * *(installers, spec §7.5, §14.2)* Welcome's **Missing on this computer** card: shown only for a missing required
 * row or agent, its words and links, **Check again** (`?refresh=1`), never in cloud mode.
 */
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { STORAGE_SCOPE_META, type DependencyReport, type DependencyRow } from '../../../shared/api';
import { DESKTOP_TEXT, dependencyRow } from '../../../shared/desktop';
import { useStore } from '../../state/store';
import { makeHosted, makeProject, makeServerState } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { DependenciesCard, loadDependencies, resetDependenciesForTests, setDependenciesFetchForTests, useDependencies } from './DependenciesCard';

const initial = useStore.getState();
const renderCard = (mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <DependenciesCard />
    </ThemeProvider>,
  );
const card = () => screen.queryByRole('region', { name: DESKTOP_TEXT.missingCardTitle });

function report(rows: DependencyRow[]): DependencyReport {
  return { rows, ok: rows.filter((r) => r.required).every((r) => r.status === 'ok'), os: 'linux', checkedAt: '2026-10-03T12:00:00.000Z' };
}
const OK_ROWS = [
  dependencyRow('node', 'linux', { status: 'ok', found: '22.20.0' }),
  dependencyRow('git', 'linux', { status: 'ok', found: '2.44.0' }),
  dependencyRow('python', 'linux', { status: 'ok', found: '3.12.4' }),
  dependencyRow('agent', 'linux', { status: 'ok', found: 'Claude Code 2.1.76' }),
];
const withRow = (row: DependencyRow) => report(OK_ROWS.map((r) => (r.id === row.id ? row : r)));

/** A fetch that answers from a queue (the last answer repeats) and records `refresh`. */
function fakeFetch(...answers: (DependencyReport | Error)[]) {
  const calls: boolean[] = [];
  const fn = vi.fn(async (refresh: boolean) => {
    calls.push(refresh);
    const a = answers.length > 1 ? answers.shift()! : answers[0];
    if (a instanceof Error) throw a;
    return a;
  });
  setDependenciesFetchForTests(fn);
  return { fn, calls };
}

beforeEach(() => {
  resetDependenciesForTests();
  useStore.setState(initial, true);
  useStore.setState({ ready: true, wsConnected: true, server: makeServerState() });
});
afterEach(() => {
  setDependenciesFetchForTests(null);
  document.head.querySelectorAll(`meta[name="${STORAGE_SCOPE_META}"]`).forEach((m) => m.remove());
});

describe('DependenciesCard', () => {
  it('a missing required row: the title, the label, why it is needed and "Get …" to the official page in a new tab', async () => {
    fakeFetch(withRow(dependencyRow('python', 'linux', { status: 'missing' })));
    renderCard();
    const region = await screen.findByRole('region', { name: DESKTOP_TEXT.missingCardTitle });
    expect(within(region).getByRole('heading', { name: DESKTOP_TEXT.missingCardTitle })).toBeInTheDocument();
    const row = region.querySelector('[data-row="python"]') as HTMLElement;
    expect(row).toHaveTextContent('Python 3.8 or newer');
    expect(row).toHaveTextContent("the agent's command-line tool for halugraph");
    const link = within(row).getByRole('link', { name: /Get Python/ });
    expect(link).toHaveAttribute('href', 'https://www.python.org/downloads/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
    // only the missing rows are listed
    expect(region.querySelectorAll('[data-row]')).toHaveLength(1);
  });

  it('nothing missing → no card (fetched once)', async () => {
    const { fn } = fakeFetch(report(OK_ROWS));
    renderCard();
    await act(async () => undefined);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(false);
    expect(card()).toBeNull();
  });

  it('the agent row alone missing → the card, with Claude Code, Codex and OpenCode', async () => {
    fakeFetch(withRow(dependencyRow('agent', 'linux', { status: 'missing' })));
    renderCard();
    const region = await screen.findByRole('region', { name: DESKTOP_TEXT.missingCardTitle });
    const row = region.querySelector('[data-row="agent"]') as HTMLElement;
    expect(row).toHaveTextContent(DESKTOP_TEXT.agentRowLabel);
    expect(within(row).getAllByRole('link').map((l) => l.textContent)).toEqual(['Get Claude Code', 'Get Codex', 'Get OpenCode']);
  });

  it('an old row says what was found; a Git Bash problem says so with the Windows link', async () => {
    fakeFetch(
      report([
        dependencyRow('node', 'windows', { status: 'ok', found: '22.20.0' }),
        dependencyRow('git', 'windows', { status: 'missing', found: '2.51.0', problem: DESKTOP_TEXT.gitBashMissing }),
        dependencyRow('python', 'windows', { status: 'old', found: '3.7.9' }),
        dependencyRow('agent', 'windows', { status: 'ok', found: 'Codex 0.159.3' }),
      ]),
    );
    renderCard('light');
    const region = await screen.findByRole('region', { name: DESKTOP_TEXT.missingCardTitle });
    const git = region.querySelector('[data-row="git"]') as HTMLElement;
    expect(git).toHaveTextContent(DESKTOP_TEXT.gitBashMissing);
    expect(within(git).getByRole('link', { name: /Get Git/ })).toHaveAttribute('href', 'https://git-scm.com/downloads/win');
    expect(region.querySelector('[data-row="python"]')).toHaveTextContent('3.7.9 is too old');
  });

  it('Check again asks the server to check again (refresh), shows the work, and the card goes once all is there', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls: boolean[] = [];
    setDependenciesFetchForTests(async (refresh) => {
      calls.push(refresh);
      if (!refresh) return withRow(dependencyRow('git', 'linux', { status: 'missing' }));
      await gate;
      return report(OK_ROWS);
    });
    renderCard();
    const region = await screen.findByRole('region', { name: DESKTOP_TEXT.missingCardTitle });
    const button = within(region).getByRole('button', { name: DESKTOP_TEXT.checkAgain });
    await userEvent.click(button);
    expect(calls).toEqual([false, true]);
    expect(button).toBeDisabled();
    expect(within(region).getByRole('progressbar')).toBeInTheDocument();
    await act(async () => {
      release();
      await gate;
    });
    expect(card()).toBeNull();
  });

  it('Check again that still finds it missing keeps the card; a failed check keeps the last report', async () => {
    const missing = withRow(dependencyRow('git', 'linux', { status: 'missing' }));
    const { calls } = fakeFetch(missing, missing, new Error('offline'));
    renderCard();
    const region = await screen.findByRole('region', { name: DESKTOP_TEXT.missingCardTitle });
    await userEvent.click(within(region).getByRole('button', { name: DESKTOP_TEXT.checkAgain }));
    expect(card()).not.toBeNull();
    await userEvent.click(within(card()!).getByRole('button', { name: DESKTOP_TEXT.checkAgain }));
    expect(calls).toEqual([false, true, true]);
    expect(card()).not.toBeNull();
    expect(within(card()!).getByRole('button', { name: DESKTOP_TEXT.checkAgain })).toBeEnabled();
  });

  it('one request at a time: a second ask while one runs is dropped', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fn = vi.fn(async () => (await gate, report(OK_ROWS)));
    setDependenciesFetchForTests(fn);
    const a = loadDependencies(false);
    const b = loadDependencies(true);
    release();
    await Promise.all([a, b]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(useDependencies.getState()).toMatchObject({ checking: false, asked: true });
  });

  it('a failing first fetch (an older server: 404) → no card, nothing thrown', async () => {
    fakeFetch(new Error('unknown API route'));
    renderCard();
    await act(async () => undefined);
    expect(card()).toBeNull();
    expect(useDependencies.getState().report).toBeNull();
  });

  it('cloud mode: never fetched, never shown (ProjectInfo.hosted, or the gateway page meta)', async () => {
    const { fn } = fakeFetch(withRow(dependencyRow('git', 'linux', { status: 'missing' })));
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted() }) }) });
    const first = renderCard();
    await act(async () => undefined);
    expect(card()).toBeNull();
    first.unmount();
    useStore.setState({ server: makeServerState() });
    const meta = document.createElement('meta');
    meta.name = STORAGE_SCOPE_META;
    meta.content = '1234567.p1';
    document.head.appendChild(meta);
    renderCard();
    await act(async () => undefined);
    expect(card()).toBeNull();
    expect(fn).not.toHaveBeenCalled();
  });

  it('waits for the project to load before asking; once per page (a remount does not ask again)', async () => {
    useStore.setState({ server: null });
    const { fn } = fakeFetch(withRow(dependencyRow('git', 'linux', { status: 'missing' })));
    const first = renderCard();
    await act(async () => undefined);
    expect(fn).not.toHaveBeenCalled();
    act(() => useStore.setState({ server: makeServerState() }));
    expect(await screen.findByRole('region', { name: DESKTOP_TEXT.missingCardTitle })).toBeInTheDocument();
    first.unmount();
    renderCard();
    expect(await screen.findByRole('region', { name: DESKTOP_TEXT.missingCardTitle })).toBeInTheDocument();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
