import { useState } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { Dialog, Menu, MenuItem } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../../theme';
import { Sheet } from '../../components/Sheet';
import { installModalBack } from './modalBack';

const depth = () => (history.state as { hlgDepth?: number } | null)?.hlgDepth ?? 0;
const back = () => act(async () => void history.back());

let off = () => {};
beforeEach(() => {
  history.pushState({ page: 1 }, '');
  off = installModalBack();
});
afterEach(() => off());

function Layers({ busy = false }: { busy?: boolean }) {
  const [dialog, setDialog] = useState(true);
  const [menu, setMenu] = useState(true);
  return (
    <>
      <Dialog open={dialog} onClose={() => !busy && setDialog(false)}>
        a dialog
      </Dialog>
      <Menu open={menu} anchorEl={document.body} onClose={() => setMenu(false)}>
        <MenuItem>an item</MenuItem>
      </Menu>
    </>
  );
}

it('Back closes the menu, then the dialog, and then leaves', async () => {
  render(<Layers />);
  await waitFor(() => expect(depth()).toBe(2));
  await back();
  await waitFor(() => expect(screen.queryByText('an item')).toBeNull());
  expect(screen.getByText('a dialog')).toBeInTheDocument();
  await back();
  await waitFor(() => expect(screen.queryByText('a dialog')).toBeNull());
  await waitFor(() => expect(depth()).toBe(0));
});

it('one that may not close now stays, with its entry', async () => {
  render(<Layers busy />);
  await waitFor(() => expect(depth()).toBe(2));
  await back();
  await waitFor(() => expect(screen.queryByText('an item')).toBeNull());
  await waitFor(() => expect(depth()).toBe(1));
  await back();
  await waitFor(() => expect(depth()).toBe(1), { timeout: 2000 });
  expect(screen.getByText('a dialog')).toBeInTheDocument();
});

it('a sheet has one entry, its own; and nothing is left when the phone form goes', async () => {
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Sheet open label="Inspector" title="Edit" onClose={() => {}}>
        text
      </Sheet>
    </ThemeProvider>,
  );
  render(<Layers />);
  await waitFor(() => expect(depth()).toBe(3));
  off();
  await waitFor(() => expect(depth()).toBe(1));
});
