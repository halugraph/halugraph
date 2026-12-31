/** The drawing in the hands of a person: mouse, keyboard, screen reader, phone. It changes the view and never the program. */
import { useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { ATTO_LIMITS, type AttoFileState } from '../../../../shared/atto/contract';
import type { AttoViewActions, AttoViewProps, AttoViewState } from '../../../../shared/atto/viewContract';
import { createAppTheme } from '../../../theme';
import { AttoView } from './AttoView';
import { EMPTY, PROGRAMS, fileOf } from './testViews';

const seen = { view: EMPTY };
let actions: { [K in keyof AttoViewActions]: ReturnType<typeof vi.fn<AttoViewActions[K]>> };
// jsdom has no layout: the text beside the drawing measures its lines
beforeAll(() => {
  Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null });
});
beforeEach(() => {
  actions = { openFunction: vi.fn(), openProgram: vi.fn(), goUp: vi.fn(), markSeen: vi.fn(), tryAgain: vi.fn() };
});

function Host({ start, ...props }: Partial<AttoViewProps> & { file: AttoFileState; start: Partial<AttoViewState> }) {
  const [view, setView] = useState<AttoViewState>({ ...EMPTY, ...start });
  seen.view = view;
  return (
    <ThemeProvider theme={createAppTheme('dark')}>
      <AttoView fn={null} path={[]} phone={false} focusRequest={0} actions={actions} {...props} view={view} onView={(patch) => setView((v) => ({ ...v, ...patch }))} />
    </ThemeProvider>
  );
}
const key = (file: AttoFileState, fn: string) => file.shape.functions.find((f) => f.name === fn)!.key;
const opened = (file: AttoFileState, ...fns: string[]): Partial<AttoViewState> => ({ open: fns.map((f) => ({ path: [key(file, f)], by: 'click' as const })) });
const show = (file: AttoFileState, start: Partial<AttoViewState> = {}, props: Partial<AttoViewProps> = {}) => render(<Host file={file} start={start} {...props} />);

const tree = () => screen.getByRole('tree');
const current = () => document.getElementById(tree().getAttribute('aria-activedescendant') ?? '')?.textContent ?? null;
const said = () => screen.getAllByRole('status').at(-1)!.textContent;
const boxOf = (text: string) => [...document.querySelectorAll<HTMLElement>('[data-kind="line"], [data-kind="frame"]')].find((b) => b.textContent?.includes(text))!;

it('reads a program with the keyboard alone', async () => {
  const user = userEvent.setup();
  const file = fileOf(PROGRAMS.tour);
  show(file);
  tree().focus();
  await user.keyboard('{ArrowDown}');
  expect(current()).toMatch(/^function both/);
  await user.keyboard('{End}{ArrowUp}');
  expect(current()).toMatch(/^function fact/);
  await user.keyboard('{ArrowRight}');
  expect(screen.getByRole('treeitem', { name: /^function fact/ })).toHaveAttribute('aria-expanded', 'true');
  expect(said()).toBe('fact opened');
  await user.keyboard('{ArrowRight}');
  expect(current()).toMatch(/^takes n, any number/);
  await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
  expect(current()).toBe('line 25, return n * fact(n - 1), gives the same type as n, 1 call to open');
  await user.keyboard('{Enter}');
  expect(screen.getByRole('treeitem', { name: /^fact.*the same as above/ })).toBeInTheDocument();
  await user.keyboard(' ');
  expect(seen.view.trees).toHaveLength(1);
  await user.keyboard('{ArrowRight}{ArrowRight}');
  expect(seen.view.selected).toHaveLength(2);
  await user.keyboard('{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}');
  expect(seen.view.open.some((o) => o.path.length === 1)).toBe(false);
  await user.keyboard('{Escape}');
  expect(seen.view.selected).toBeNull();
});

it('a function and a call open in place and close again with the mouse', async () => {
  const user = userEvent.setup();
  const file = fileOf(PROGRAMS.tour);
  show(file, { ...opened(file, 'main') });
  const line = boxOf('average(10.0');
  fireEvent.click(within(line).getByLabelText('Open average here'));
  const call = document.querySelector<HTMLElement>('.atto-call')!;
  expect(call).toHaveTextContent('averagewith float, u64');
  expect(call).toHaveTextContent('the one function “average”, used in 2 places');
  fireEvent.click(within(boxOf('average(10.0')).getByLabelText('Close average'));
  expect(document.querySelector('.atto-call')).toBeNull();
});

it('a function goes to its own tab, with its use and the way there', async () => {
  const user = userEvent.setup();
  const file = fileOf(PROGRAMS.tour);
  show(file, opened(file, 'main'));
  fireEvent.click(within(boxOf('average(10.0')).getByLabelText('Open average here'));
  fireEvent.click(within(document.querySelector<HTMLElement>('.atto-call')!).getByLabelText('Open in a tab'));
  expect(actions.openFunction).toHaveBeenCalledWith(key(file, 'average'), { kind: 'use', use: expect.any(String) }, [{ fn: key(file, 'main'), use: expect.anything() }]);
  tree().focus();
  await user.keyboard('{Control>}{ArrowUp}{/Control}');
  expect(actions.goUp).toHaveBeenCalled();
});

it('one function in a tab: its path, and nothing closes it', async () => {
  const user = userEvent.setup();
  const file = fileOf(PROGRAMS.tour);
  const main = key(file, 'main');
  show(file, {}, { fn: key(file, 'average'), path: [{ fn: main, use: { kind: 'any' } }] });
  const path = within(screen.getByRole('navigation', { name: 'Path of the function' }));
  expect(path.getByText('average')).toBeInTheDocument();
  await user.click(path.getByRole('button', { name: 'main' }));
  expect(actions.openFunction).toHaveBeenCalledWith(main, { kind: 'any' }, []);
  tree().focus();
  await user.keyboard('{Home}{ArrowLeft}{Enter}');
  expect(screen.getAllByRole('treeitem').length).toBeGreaterThan(2);
});

it('the use that a person chooses gives the types', async () => {
  const user = userEvent.setup();
  const file = fileOf(PROGRAMS.tour);
  show(file, opened(file, 'total'));
  const card = document.querySelector<HTMLElement>(`[data-atto="${key(file, 'total')}"]`)!;
  fireEvent.click(within(card).getByRole('radio', { name: 'u8', hidden: true }));
  expect(screen.getByRole('treeitem', { name: /^takes n, u8/ })).toBeInTheDocument();
  fireEvent.click(within(card).getByRole('radio', { name: 'any type', hidden: true }));
  expect(screen.getByRole('treeitem', { name: /^takes n, any whole number/ })).toBeInTheDocument();
  tree().focus();
  await user.keyboard('{Home}{ArrowDown}{ArrowDown}{ArrowDown}u');
  await user.click(await screen.findByRole('menuitemradio', { name: /^int/ }));
  expect(screen.getByRole('treeitem', { name: /^takes n, int/ })).toBeInTheDocument();
});

it('E goes from error to error, opens what is closed, and the details name the causes', async () => {
  const user = userEvent.setup();
  const file = fileOf(PROGRAMS.errors);
  show(file);
  tree().focus();
  const count = file.report!.errors.length;
  for (let i = 0; i < count; i++) {
    await user.keyboard('e');
    expect(current()).toMatch(/error/);
  }
  await user.keyboard('e');
  expect(current()).toMatch(/line 5/);
  await user.click(screen.getByRole('button', { name: `${count} errors` }));
  expect(current()).toMatch(/^line 14/);
  await user.click(screen.getByRole('button', { name: /line 12: let float f = 1.5/ }));
  expect(current()).toMatch(/^line 12/);
});

it('changed types are said, walked to and seen', async () => {
  const user = userEvent.setup();
  const before = fileOf(PROGRAMS['change-before']);
  const after = fileOf(PROGRAMS['change-after'], before, before);
  show(after);
  const line = screen.getByRole('region', { name: 'Changed types' });
  expect(line).toHaveTextContent('2 types changed:');
  fireEvent.click(within(line).getByRole('button', { name: 'sum in mix was int, now float' }));
  expect(current()).toMatch(/^line 5, var sum = 0, gives float, the type was/);
  fireEvent.click(within(line).getByRole('button', { name: 'Seen' }));
  expect(actions.markSeen).toHaveBeenCalled();
});

it('a new version keeps what is open and selected, and is said once', () => {
  const file = fileOf(PROGRAMS.tour);
  const main = file.shape.functions.find((f) => f.name === 'main')!;
  const start = { ...opened(file, 'main'), selected: [main.key, main.body[3].key] };
  const r = show(file, start);
  expect(current()).toMatch(/^line 31, do print\(both/);
  r.rerender(<Host file={fileOf(PROGRAMS.tour.replace('fn both', 'fn added()\n  do print(1)\n\nfn both'), file)} start={start} />);
  expect(current()).toMatch(/^line 34, do print\(both/);
  expect(said()).toMatch(/^The file changed/);
});

it('what zooming opened stays open once something in it is selected', () => {
  const file = fileOf(PROGRAMS.tour);
  const [fact, total] = ['fact', 'total'].map((f) => key(file, f));
  show(file, { open: [{ path: [fact], by: 'zoom' }, { path: [total], by: 'zoom' }] });
  fireEvent.click(boxOf('var sum = 0'));
  expect(seen.view.open).toEqual([{ path: [fact], by: 'zoom' }, { path: [total], by: 'click' }]);
});

it('typing says that this is read only and changes nothing', async () => {
  const user = userEvent.setup();
  show(fileOf(PROGRAMS.tour));
  tree().focus();
  const before = seen.view;
  await user.keyboard('x{Delete}');
  expect(said()).toMatch(/^You can look at this program here, not change it/);
  expect(seen.view).toBe(before);
  expect(screen.getByText('Read only')).toBeInTheDocument();
});

it('on a phone: one side at a time, one tap tells, two open', async () => {
  vi.useFakeTimers();
  try {
    const file = fileOf(PROGRAMS.errors);
    show(file, opened(file, 'main'), { phone: true });
    expect(document.querySelectorAll('.atto-wires path')).toHaveLength(0);
    fireEvent.click(boxOf('let b'));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => void vi.advanceTimersByTime(400));
    expect(within(screen.getByRole('dialog')).getByText('int * float: two types, and nothing converts silently')).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
  fireEvent.click(screen.getByRole('button', { name: 'Text', hidden: true }));
  expect(seen.view.side).toBe('text');
  expect(screen.queryByRole('tree', { hidden: true })).toBeNull();
});

it('without types it draws the program and says why', async () => {
  const user = userEvent.setup();
  const file = { ...fileOf(PROGRAMS.tour), report: null, stopped: 'time' as const };
  show(file, opened(file, 'main'));
  expect(screen.getByText('Finding the types took too long, so the program is drawn without them.')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(actions.tryAgain).toHaveBeenCalled();
  expect(boxOf('average(10.0')).toBeTruthy();
});

it('what would be too much for one drawing is refused', async () => {
  const user = userEvent.setup();
  const body = Array.from({ length: 1700 }, (_, i) => `  do print(${i})`).join('\n');
  const file = fileOf(`atto core 1\nunit u\n\n${[0, 1, 2, 3].map((n) => `fn f${n}()\n${body}\n`).join('\n')}`);
  show(file, opened(file, 'f0', 'f1'));
  tree().focus();
  await user.keyboard('{End}{Enter}');
  expect(said()).toBe('That would be too much for one drawing. Open it in a tab.');
  expect(seen.view.open).toHaveLength(2);
  expect(screen.getAllByRole('treeitem').length).toBeLessThanOrEqual(200);
  expect(Number(screen.getByTestId('atto-canvas').dataset.mounted)).toBeLessThanOrEqual(ATTO_LIMITS.mounted);
}, 20_000);

it('from the tab of another function, a changed type leads to its place in the program', () => {
  const before = fileOf(PROGRAMS['change-before']);
  const after = fileOf(PROGRAMS['change-after'], before, before);
  const other = after.shape.functions.find((f) => f.name !== 'mix')!;
  show(after, {}, { fn: other.key });
  fireEvent.click(within(screen.getByRole('region', { name: 'Changed types' })).getByRole('button', { name: 'sum in mix was int, now float' }));
  const { fn, key: line } = after.changes.find((c) => c.label === 'sum')!;
  expect(actions.openProgram).toHaveBeenCalledWith([fn, line]);
});

it('a changed value: its words are marked, and it is said by its words and line', () => {
  const text = (arg: string) => `atto core 1\nunit u\n\nfn f(x)\n  return x\n\nfn main()\n  var a = 8\n  do print(f(a) + 8)\n${arg}`;
  const before = fileOf(text('  let g = ${ $0 }\n  do print(g(1))\n'));
  const after = fileOf(text('  let g = ${ $0 }\n  do print(g(1))\n').replace('print(f(a) + 8)', 'print(f(a) + 8)').replace('return x', 'return to<u8>(x)'), before, before);
  const value = after.changes.find((c) => c.what === 'value')!;
  show(after, opened(after, 'main'));
  const line = screen.getByRole('region', { name: 'Changed types' });
  expect(value).toBeDefined();
  expect(line).toHaveTextContent(/f\(a\) \+ 8 in line 9 was int, now u8/);
  expect(boxOf('print(f(a)').querySelector('.atto-w-new')).not.toBeNull();
});

it('two types that meet in a call: the call is marked, with what the function wants, and both causes', async () => {
  const user = userEvent.setup();
  const file = fileOf('atto core 1\nunit u\n\nfn area<T>(T w, T h)\n  return w * h\n\nfn main()\n  let float w = 1.5\n  let int h = 2\n  do print(area(w, h))\n');
  show(file);
  tree().focus();
  await user.keyboard('e');
  expect(current()).toMatch(/^line 10, .*error: area wants one type for w and h, and here are two: float and int/);
  const card = screen.getByTestId('atto-details');
  expect(card).toHaveTextContent('for example with to<float>(h)');
  expect(within(card).getByRole('button', { name: 'line 8: let float w = 1.5' })).toBeInTheDocument();
  expect(within(card).getByRole('button', { name: 'line 9: let int h = 2' })).toBeInTheDocument();
});

it('a line tells the types of its calls and what its conversions can lose, without opening anything', () => {
  const file = fileOf('atto core 1\nunit u\n\nfn scale(a, b)\n  return a * to<float>(b)\n\nfn main()\n  let u64 n = 3\n  do print(scale(1.5, n) + to<float>(n + 1))\n');
  show(file, opened(file, 'main'));
  fireEvent.click(boxOf('print(scale'));
  const card = screen.getByTestId('atto-details');
  expect(card).toHaveTextContent('scale: with float, u64, gives float.');
  expect(card).toHaveTextContent('to<float>(n + 1): a value can get lost here.');
  // the word itself, where no wire has a mark
  fireEvent.click(boxOf('print(scale').querySelector('.atto-w-converts--loses')!);
  expect(screen.getByTestId('atto-details')).toHaveTextContent('Converts to float: a value can get lost here.');
});

it('a call whose use has an error says the types that stand at the call', () => {
  const file = fileOf('atto core 1\nunit u\n\nfn tune(x)\n  return x * 0.5\n\nfn main()\n  let int n = 4\n  do print(tune(n))\n');
  const main = file.shape.functions[1];
  const call = main.body[1].parts[0].of[1];
  show(file, { open: [{ path: [main.key], by: 'click' }, { path: [main.key, call.key], by: 'click' }] });
  expect(document.querySelector('.atto-call')).toHaveTextContent(/tunewith int/);
  expect(document.querySelector('.atto-call')).toHaveTextContent('this use has an error');
});

it('lines without their parts are counted, and no function is called unused then', () => {
  const file = fileOf(PROGRAMS.tour);
  show({ ...file, shape: { ...file.shape, cut: 3 } });
  expect(screen.getByText(/^This program is very long. 3 lines are drawn without what is in them/)).toBeInTheDocument();
  expect(screen.queryByText('not used')).toBeNull();
});

it('names that are longer than a pattern may be, and 20,000 parameters', () => {
  const long = 'n'.repeat(40_000);
  const file = fileOf(`atto core 1\nunit u\n\nfn main()\n  let ${long} = 1\n  let g = \${ ${long}2 -> ${long}2 }\n  do print(g(${long}))\n`);
  show(file, { ...opened(file, 'main'), text: true });
  expect(boxOf('let n')).toBeTruthy();
  const wide = fileOf(`atto core 1\nunit u\n\nfn wide(${Array.from({ length: 20_000 }, (_, i) => `p${i}`).join(', ')})\n  return p0\n`);
  document.body.innerHTML = '';
  show(wide, { text: false });
  expect(document.querySelector('.atto-fn')).toHaveTextContent(/and 19,?\d+ more/);
  expect(document.querySelectorAll('*').length).toBeLessThan(1500);
}, 30_000);
