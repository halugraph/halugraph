import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { AttoFileInfo, AttoListResponse } from '../../../shared/atto/contract';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { createAppTheme } from '../../theme';
import { Explorer } from '../Explorer';

const file = (name: string, more: Partial<AttoFileInfo> = {}): AttoFileInfo => ({ name, file: `atto/${name}.atto`, bytes: 1, version: name, ...more });
const LIST: AttoListResponse = { files: [file('audio/env'), file('audio/voice'), file('main'), file('video', { refused: 'large', version: '' })], left: 0 };
const show = (atto: AttoListResponse | null) => {
  useStore.setState({ ready: true, atto });
  return render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Explorer />
    </ThemeProvider>,
  );
};
const tree = () => screen.getByRole('tree', { name: 'Programs' });
const names = () => within(tree()).getAllByRole('treeitem').map((r) => r.getAttribute('aria-label'));
let openAtto: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  openAtto = vi.spyOn(workbench, 'openAtto').mockImplementation(() => {});
});
afterEach(() => {
  useStore.setState({ atto: null, ready: false });
  vi.restoreAllMocks();
});

it('a project without atto files looks as before', () => {
  const { container, unmount } = show(null);
  const before = container.innerHTML.replace(/_r_\w+_/g, '');
  unmount();
  const now = show({ files: [], left: 0 });
  expect(now.container.innerHTML.replace(/_r_\w+_/g, '')).toBe(before);
  expect(screen.getAllByRole('tree')).toHaveLength(2);
});

it('comes with the first file and goes with the last', () => {
  show({ files: [], left: 0 });
  act(() => useStore.setState({ atto: LIST }));
  expect(names()).toEqual(['audio, folder, 2 programs', 'main', 'video, too large to show']);
  act(() => useStore.setState({ atto: { files: [], left: 0 } }));
  expect(screen.queryByRole('tree', { name: 'Programs' })).toBeNull();
});

it('keyboard: walks, opens folders and files, finds by letters', async () => {
  show(LIST);
  act(() => tree().focus());
  await userEvent.keyboard('{ArrowRight}{ArrowDown}{Enter}');
  expect(openAtto).toHaveBeenLastCalledWith('audio/env');
  await userEvent.keyboard('v');
  expect(document.getElementById(tree().getAttribute('aria-activedescendant')!)).toHaveAttribute('data-path', 'audio/voice');
  await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
  expect(names()).toHaveLength(3);
  // nothing here edits
  await userEvent.keyboard('{F2}{Delete}');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('mouse: a click selects, a double-click opens, the menu opens and copies the path', async () => {
  show(LIST);
  const main = within(tree()).getByRole('treeitem', { name: 'main' });
  await userEvent.click(main);
  expect(openAtto).not.toHaveBeenCalled();
  await userEvent.dblClick(main);
  expect(openAtto).toHaveBeenCalledWith('main');
  fireEvent.contextMenu(main);
  expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['OpenEnter', 'Copy path']);
});

it('says how many files are left out, and remembers what is closed', async () => {
  const { unmount } = show({ ...LIST, left: 3 });
  expect(tree()).toHaveTextContent('3 more files are not listed.');
  await userEvent.click(screen.getByRole('button', { name: /^Programs/ }));
  expect(screen.queryByRole('tree', { name: 'Programs' })).toBeNull();
  unmount();
  show(LIST);
  expect(screen.queryByRole('tree', { name: 'Programs' })).toBeNull();
});
