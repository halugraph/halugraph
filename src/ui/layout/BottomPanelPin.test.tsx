import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Box } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { MENU_CHECKS } from '../commands/menus';
import { createAppTheme } from '../theme';
import type { ThemeMode } from '../state/ui';
import { AUTO_COLLAPSE_STORAGE_KEY, resetBottomPanelForTests, setAutoCollapse, toggleAutoCollapse, useBottomPanel } from './autoCollapse';
import { BottomPanelPin, PIN_LABEL, PIN_TIP_PINNED, PIN_TIP_UNPINNED } from './BottomPanelPin';

function renderPin(groupId = '10', mode: ThemeMode = 'dark') {
  return render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <input data-testid="elsewhere" />
      <BottomPanelPin group={{ id: groupId }} />
      <Box data-testid="quiet" sx={{ color: 'text.secondary' }} />
      <Box data-testid="accent" sx={{ color: 'primary.main' }} />
    </ThemeProvider>,
  );
}

const pin = () => screen.getByRole('button', { name: PIN_LABEL });

beforeEach(() => {
  localStorage.clear();
  resetBottomPanelForTests();
  useBottomPanel.setState({ pinGroup: '10' });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetBottomPanelForTests();
});

describe('BottomPanelPin: shown only on the bottom area’s strip', () => {
  it('renders nothing on any other group (editors, side bars) nor without a bottom area', () => {
    renderPin('7');
    expect(screen.queryByRole('button', { name: PIN_LABEL })).toBeNull();
    act(() => useBottomPanel.setState({ pinGroup: null }));
    expect(screen.queryByRole('button', { name: PIN_LABEL })).toBeNull();
  });

  it('appears and goes away as the bottom area changes (the controller names its group)', () => {
    renderPin('10');
    expect(pin()).toBeInTheDocument();
    act(() => useBottomPanel.setState({ pinGroup: '12' }));
    expect(screen.queryByRole('button', { name: PIN_LABEL })).toBeNull();
    act(() => useBottomPanel.setState({ pinGroup: '10' }));
    expect(pin()).toBeInTheDocument();
  });
});

describe('BottomPanelPin: pinned = the panel stays open (auto-collapse off), like Visual Studio', () => {
  it('pinned by default: a pressed toggle button with a stable name, the upright pin and the "Pinned" tooltip text', () => {
    renderPin();
    expect(pin()).toHaveAttribute('aria-pressed', 'true');
    expect(pin()).toHaveAccessibleName(PIN_LABEL);
    expect(pin()).toHaveAccessibleDescription(PIN_TIP_PINNED);
    expect(screen.getByTestId('PushPinIcon')).toBeInTheDocument();
    expect(screen.queryByTestId('PushPinOutlinedIcon')).toBeNull();
    expect(PIN_TIP_PINNED).toBe('Pinned: the panel stays open — click to auto-hide it');
    expect(PIN_TIP_UNPINNED).toBe('Auto-hide: the panel folds away while you work elsewhere — click to keep it open');
    expect(PIN_LABEL).toBe('Keep the bottom panel open');
  });

  it('a click unpins it (auto-collapse on, remembered) and shows the pin on its side; another click pins it again', async () => {
    const user = userEvent.setup();
    renderPin();
    await user.click(pin());
    expect(useBottomPanel.getState().autoCollapse).toBe(true);
    expect(localStorage.getItem(AUTO_COLLAPSE_STORAGE_KEY)).toBe('1');
    expect(pin()).toHaveAttribute('aria-pressed', 'false');
    expect(pin()).toHaveAccessibleName(PIN_LABEL); // the name never changes, only the pressed state
    const sideways = screen.getByTestId('PushPinOutlinedIcon');
    expect(getComputedStyle(sideways).transform).toBe('rotate(90deg)');
    expect(screen.queryByTestId('PushPinIcon')).toBeNull();
    await user.click(pin());
    expect(useBottomPanel.getState().autoCollapse).toBe(false);
    expect(localStorage.getItem(AUTO_COLLAPSE_STORAGE_KEY)).toBe('0');
    expect(pin()).toHaveAttribute('aria-pressed', 'true');
  });

  it('one source of truth with View → Auto-collapse bottom panel: each follows the other', async () => {
    const user = userEvent.setup();
    renderPin();
    act(() => toggleAutoCollapse()); // what the View menu item runs
    expect(pin()).toHaveAttribute('aria-pressed', 'false');
    act(() => setAutoCollapse(false));
    expect(pin()).toHaveAttribute('aria-pressed', 'true');
    await user.click(pin());
    expect(MENU_CHECKS['view.autoCollapseBottom'].checked()).toBe(true);
    await user.click(pin());
    expect(MENU_CHECKS['view.autoCollapseBottom'].checked()).toBe(false);
  });

  it('shows the tooltip of its state on hover', async () => {
    const user = userEvent.setup();
    renderPin();
    await user.hover(pin());
    expect(await screen.findByRole('tooltip')).toHaveTextContent(PIN_TIP_PINNED);
    await user.unhover(pin());
    act(() => setAutoCollapse(true));
    await user.hover(pin());
    expect(await screen.findByRole('tooltip', {}, { timeout: 2000 })).toHaveTextContent(PIN_TIP_UNPINNED);
  });
});

describe('BottomPanelPin: keyboard and focus', () => {
  it('is reachable with Tab; Enter and Space toggle it', async () => {
    const user = userEvent.setup();
    renderPin();
    screen.getByTestId('elsewhere').focus();
    await user.tab();
    expect(pin()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(useBottomPanel.getState().autoCollapse).toBe(true);
    await user.keyboard(' ');
    expect(useBottomPanel.getState().autoCollapse).toBe(false);
  });

  for (const mode of ['dark', 'light'] as const) {
    it(`${mode}: keyboard focus shows a ring in the accent colour (the theme turns ripples off, so nothing else would)`, async () => {
      const user = userEvent.setup();
      renderPin('10', mode);
      expect(getComputedStyle(pin()).outlineStyle).not.toBe('solid');
      screen.getByTestId('elsewhere').focus();
      await user.tab();
      expect(pin()).toHaveFocus();
      expect(pin()).toHaveClass('Mui-focusVisible');
      const s = getComputedStyle(pin());
      expect(s.outlineStyle).toBe('solid');
      expect(s.outlineWidth).toBe('1px');
      expect(s.outlineColor).toBe(getComputedStyle(screen.getByTestId('accent')).color);
    });
  }

  it('a mouse click leaves the keyboard focus where it was (typing in a terminal goes on)', async () => {
    const user = userEvent.setup();
    renderPin();
    const field = screen.getByTestId('elsewhere');
    field.focus();
    await user.click(pin());
    expect(useBottomPanel.getState().autoCollapse).toBe(true);
    expect(field).toHaveFocus();
  });
});

describe('BottomPanelPin: quiet, fits the 30 px strip', () => {
  for (const mode of ['dark', 'light'] as const) {
    it(`${mode}: secondary text colour pinned, the accent colour unpinned`, () => {
      renderPin('10', mode);
      expect(getComputedStyle(pin()).color).toBe(getComputedStyle(screen.getByTestId('quiet')).color);
      act(() => setAutoCollapse(true));
      expect(getComputedStyle(pin()).color).toBe(getComputedStyle(screen.getByTestId('accent')).color);
    });
  }

  it('is a small fixed-size button that never shrinks (MUI: flex 0 0 auto; the tabs overflow before it does)', () => {
    renderPin();
    const s = getComputedStyle(pin());
    expect(s.width).toBe('24px');
    expect(s.height).toBe('24px');
    expect(s.flexShrink).toBe('0');
  });
});
