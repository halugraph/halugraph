import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../theme';
import { Sheet, keyboardArea } from './Sheet';

function show(onClose = vi.fn(), open = true) {
  const ui = (o: boolean) => (
    <ThemeProvider theme={createAppTheme('dark')}>
      <button type="button">outside</button>
      <Sheet open={o} label="Inspector" title="start" onClose={onClose}>
        <input aria-label="field" />
        <button type="button">inside</button>
      </Sheet>
    </ThemeProvider>
  );
  const utils = render(ui(open));
  return { onClose, set: (o: boolean) => utils.rerender(ui(o)) };
}

const grip = () => screen.getByRole('button', { name: 'Full height' });
const drag = (el: Element, from: number, to: number) => {
  fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientY: from });
  fireEvent.pointerMove(el, { pointerId: 1, clientY: (from + to) / 2 });
  fireEvent.pointerMove(el, { pointerId: 1, clientY: to });
  fireEvent.pointerUp(el, { pointerId: 1, clientY: to });
  fireEvent.click(el);
};

describe('Sheet', () => {
  it('is a named dialog; opening it focuses no text field (that would bring up the keyboard)', () => {
    show();
    const dialog = screen.getByRole('dialog', { name: 'Inspector' });
    expect(dialog).toHaveTextContent('start');
    expect(screen.getByLabelText('field')).not.toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('Done, Esc and a tap beside it close it', async () => {
    const user = userEvent.setup();
    const { onClose } = show();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);
    await user.click(document.querySelector('.MuiBackdrop-root')!);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('nothing of it is in the page while it is closed', async () => {
    const { set } = show();
    set(false);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a press on the grip switches between part and full height', async () => {
    const user = userEvent.setup();
    show();
    expect(grip()).toHaveAttribute('aria-pressed', 'false');
    await user.click(grip());
    expect(grip()).toHaveAttribute('aria-pressed', 'true');
    await user.click(grip());
    expect(grip()).toHaveAttribute('aria-pressed', 'false');
  });

  it('dragging up makes it full, down smaller, and down again closes it; a small move does nothing', () => {
    const { onClose } = show();
    drag(grip(), 400, 200);
    expect(grip()).toHaveAttribute('aria-pressed', 'true');
    drag(grip(), 100, 300);
    expect(grip()).toHaveAttribute('aria-pressed', 'false');
    expect(onClose).not.toHaveBeenCalled();
    drag(grip(), 400, 430);
    expect(onClose).not.toHaveBeenCalled();
    drag(grip(), 400, 600);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('typing in it makes it full height', () => {
    show();
    act(() => screen.getByRole('button', { name: 'inside' }).focus());
    expect(grip()).toHaveAttribute('aria-pressed', 'false');
    act(() => screen.getByLabelText('field').focus());
    expect(grip()).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('keyboardArea', () => {
  const area = (page: number, height: number, offsetTop = 0, scale = 1) => keyboardArea(page, { height, offsetTop, scale });
  it('an open keyboard lifts the sheet over it and leaves the height above', () => {
    expect(area(800, 500)).toEqual({ bottom: 300, height: 500 });
    expect(area(800, 500, 100)).toEqual({ bottom: 200, height: 500 });
  });
  it('nothing without a keyboard, zoomed in, or where the browser does not say', () => {
    expect(area(800, 800)).toBeNull();
    expect(area(800, 799.6)).toBeNull();
    expect(area(800, 400, 0, 2)).toBeNull();
    expect(keyboardArea(800, null)).toBeNull();
  });
});

describe('the field in use', () => {
  const real = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  afterEach(() => {
    if (real) Object.defineProperty(window, 'visualViewport', real);
    else delete (window as { visualViewport?: unknown }).visualViewport;
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('is brought into sight when the keyboard takes its place, and after the sheet has grown', () => {
    const vv = Object.assign(new EventTarget(), { height: 0, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 800, configurable: true });
    const seen: Element[] = [];
    Element.prototype.scrollIntoView = function () {
      seen.push(this);
    };
    try {
      vv.height = 800;
      show();
      expect(seen).toEqual([]);
      const field = screen.getByLabelText('field');
      act(() => field.focus());
      seen.length = 0;
      vv.height = 400;
      act(() => void vv.dispatchEvent(new Event('resize')));
      expect(seen).toEqual([field]);
      fireEvent.transitionEnd(screen.getByRole('dialog'), { propertyName: 'height' });
      expect(seen).toEqual([field, field]);
      act(() => screen.getByRole('button', { name: 'inside' }).focus());
      vv.height = 350;
      act(() => void vv.dispatchEvent(new Event('resize')));
      expect(seen).toHaveLength(2);
    } finally {
      delete (document.documentElement as { clientHeight?: unknown }).clientHeight;
    }
  });
});
