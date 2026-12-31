/** The tab around the drawing: what it says when there is none, and the ways between tabs. */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { AttoFileInfo } from '../../../shared/atto/contract';
import type { AttoViewProps } from '../../../shared/atto/viewContract';
import { api } from '../../api/client';
import { attoTabState, resetAttoForTests, useAtto } from '../../state/atto';
import { UNLINK_GRACE_MS, useStore } from '../../state/store';
import * as state from '../../state/workbench';
import { workbench } from '../../state/workbench';
import { Checks } from '../../test/attoChecks';
import { createAppTheme } from '../../theme';
import { AttoEditor } from './AttoEditor';
import { attoGoUp, canAttoGoUp } from './attoPath';

const drawn = vi.hoisted(() => ({ props: null as AttoViewProps | null }));
vi.mock('./view/AttoView', () => ({
  AttoView: (props: AttoViewProps) => {
    drawn.props = props;
    if (props.file.text.includes('breaks_the_drawing')) throw new Error('no drawing');
    return <div data-testid="drawing">{props.file.text}</div>;
  },
}));

const TEXT = 'atto core 1\nunit env\n\nfn half(x)\n  return x / 2\n\nfn main()\n  do print(half(3.0))\n';
let text = TEXT;
const info = (more: Partial<AttoFileInfo> = {}): AttoFileInfo => ({ name: 'env', file: 'atto/env.atto', bytes: 1, version: text, ...more });
const list = (...files: AttoFileInfo[]) => act(async () => useStore.setState({ atto: { files, left: 0 } }));
let checks: Checks;
let openAtto: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  text = TEXT;
  drawn.props = null;
  checks = new Checks(true);
  resetAttoForTests(checks);
  vi.spyOn(api, 'getAttoFile').mockImplementation(async () => ({ ...info(), text }));
  openAtto = vi.spyOn(workbench, 'openAtto').mockImplementation(() => {});
  await list(info());
});
afterEach(() => {
  vi.useRealTimers();
  resetAttoForTests();
  useStore.setState({ atto: null });
  vi.restoreAllMocks();
});

const show = async (name = 'env') => {
  const r = render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <AttoEditor name={name} />
    </ThemeProvider>,
  );
  await act(async () => {});
  return r;
};
const keyOf = (fn: string) => drawn.props!.file.shape.functions.find((f) => f.name === fn)!.key;

it('gives the drawing the file, and keeps what a person does to it when the tab closes', async () => {
  const r = await show();
  expect(drawn.props).toMatchObject({ fn: null, path: [], phone: false, file: { text: TEXT } });
  act(() => drawn.props!.onView({ selected: ['a'] }));
  act(() => drawn.props!.onView({ side: 'text' }));
  r.unmount();
  await show();
  expect(drawn.props!.view).toMatchObject({ selected: ['a'], side: 'text' });
});

it('a function: opened with its use and the way in, one step up at a time', async () => {
  await show();
  const [half, main] = [keyOf('half'), keyOf('main')];
  const use = { kind: 'use' as const, use: 'half(float)' };
  act(() => drawn.props!.actions.openFunction(half, use, [{ fn: main, use: { kind: 'any' } }]));
  expect(openAtto).toHaveBeenLastCalledWith('env', 'half');
  await show('env#half');
  expect(drawn.props).toMatchObject({ fn: half, path: [{ fn: main }], view: { uses: { [half]: use } } });
  // main has no tab: it came from the program, and no step makes a new tab
  act(() => drawn.props!.actions.goUp());
  expect(openAtto).toHaveBeenLastCalledWith('env');
  expect(attoTabState(useAtto.getState(), 'env').view).toMatchObject({ selected: [main], camera: null });
  // with a tab for main that one comes to the front
  const dock = vi.spyOn(state, 'getDockApi').mockReturnValue({ getPanel: (id: string) => (id === 'atto:env#main' ? {} : undefined) } as never);
  act(() => attoGoUp('env#half'));
  expect(openAtto).toHaveBeenLastCalledWith('env', 'main');
  dock.mockRestore();
  act(() => attoGoUp('env#main'));
  expect(openAtto).toHaveBeenLastCalledWith('env');
  expect([canAttoGoUp('env'), canAttoGoUp('env#main')]).toEqual([false, true]);
});

it('a thing in a closed function: the program opens with it selected and its function open', async () => {
  await show();
  const main = keyOf('main');
  act(() => drawn.props!.actions.openProgram([main, 'k']));
  expect(attoTabState(useAtto.getState(), 'env').view).toMatchObject({ selected: [main, 'k'], open: [{ path: [main] }] });
});

it('a version that breaks the drawing does not keep the next one away', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await show();
  text = TEXT.replaceAll('half', 'breaks_the_drawing');
  await list(info());
  expect(await screen.findByText('Drawing crashed')).toBeInTheDocument();
  text = TEXT.replace('3.0', '4.0');
  await list(info());
  expect(await screen.findByTestId('drawing')).toHaveTextContent('4.0');
});

it('a function that is gone says so and leads to the program; one with a new name is still shown', async () => {
  vi.useFakeTimers();
  await show('env#half');
  const half = keyOf('half');
  text = TEXT.replaceAll('half', 'part');
  await list(info());
  await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
  expect(drawn.props).toMatchObject({ fn: half, file: { text } });
  text = 'atto core 1\nunit env\n';
  await list(info());
  await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
  expect(screen.getByRole('heading', { name: 'Function not found' })).toBeInTheDocument();
  act(() => screen.getByRole('button', { name: 'Open the program' }).click());
  expect(openAtto).toHaveBeenLastCalledWith('env');
});

it.each([
  ['large', 'is larger than 256 KB'],
  ['not-text', 'is not a text file'],
  ['unreadable', 'cannot be read'],
] as const)('a file that is %s', async (refused, says) => {
  await list(info({ refused, version: '' }));
  await show();
  expect(screen.getByRole('heading', { name: 'This file is not shown' })).toBeInTheDocument();
  expect(screen.getByTestId('atto-notice')).toHaveTextContent(`atto/env.atto ${says}`);
  expect(screen.queryByTestId('drawing')).toBeNull();
});

it('a deleted file, and the same file back', async () => {
  vi.useFakeTimers();
  await show();
  await list();
  await act(async () => void (await vi.advanceTimersByTimeAsync(UNLINK_GRACE_MS)));
  expect(screen.getByRole('heading', { name: 'Program not found' })).toBeInTheDocument();
  await list(info());
  await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
  expect(screen.getByTestId('drawing')).toBeInTheDocument();
});

it('a file that is no atto file has its text and the error', async () => {
  text = 'hello <b>world</b>\n';
  await list(info());
  await show();
  expect(screen.getByRole('alert')).toHaveTextContent('This is not an atto program: the first line must be atto core 1.');
  expect(screen.getByLabelText('Text of the file').textContent).toBe(text);
});

it('nothing came back from the checker: the text, whose fault it is, and Try again', async () => {
  checks = new Checks();
  resetAttoForTests(checks);
  await show();
  expect(screen.getByRole('progressbar', { name: 'Loading program' })).toBeInTheDocument();
  act(() => checks.waiting.get('env')!.onStop('crash'));
  expect(screen.getByRole('alert')).toHaveTextContent('This is a fault of the checker, not of the program.');
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  act(() => void checks.run('env'));
  expect(screen.getByTestId('drawing')).toBeInTheDocument();
});

it('an example that does not exist', async () => {
  await show('example:nope');
  expect(await screen.findByRole('heading', { name: 'Program not found' })).toBeInTheDocument();
  expect(screen.getByTestId('atto-notice')).toHaveTextContent('There is no example nope.');
});
