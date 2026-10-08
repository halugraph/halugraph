import { act, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { MAX_VISIBLE_TOASTS, notify, resetUiForTests, updateToast, useUi } from '../state/ui';
import { createAppTheme } from '../theme';
import { TOAST_AUTO_HIDE_MS, Toasts } from './Toasts';

const renderToasts = () =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Toasts />
    </ThemeProvider>,
  );

beforeEach(() => {
  resetUiForTests();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('Toasts — stacking and placement', () => {
  it('sit below dialogs, menus and the tutorial card (never over a dialog footer)', () => {
    renderToasts();
    act(() => void notify('hello', 'info'));
    const stack = screen.getByLabelText('Notifications');
    const z = Number(getComputedStyle(stack).zIndex);
    const theme = createAppTheme('dark');
    expect(z).toBeLessThan(theme.zIndex.modal);
    expect(z).toBeLessThan(theme.zIndex.modal - 40); // the tutorial card
    expect(z).toBeGreaterThan(theme.zIndex.modal - 50); // …but above the tutorial's dimming
    expect(z).toBeGreaterThan(theme.zIndex.appBar);
  });

  it('bottom-right by default; another corner while the tutorial card / spotlight is there', () => {
    renderToasts();
    act(() => void notify('hello', 'info'));
    const stack = screen.getByLabelText('Notifications');
    expect(stack).toHaveAttribute('data-corner', 'bottom-right');
    act(() => useUi.getState().setToastAvoid([{ x: window.innerWidth - 400, y: window.innerHeight - 320, width: 400, height: 320 }]));
    expect(stack).toHaveAttribute('data-corner', 'bottom-left');
    expect(stack.style.left).toBe('16px');
    act(() => useUi.getState().setToastAvoid([]));
    expect(stack).toHaveAttribute('data-corner', 'bottom-right');
  });

  it('keeps clear of marked elements (row actions) at the bottom right, and comes back once they are gone', () => {
    const buttons = document.createElement('div');
    buttons.setAttribute('data-toast-avoid', '');
    buttons.getBoundingClientRect = () => ({ left: window.innerWidth - 200, top: window.innerHeight - 200, width: 150, height: 180, x: 0, y: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;
    document.body.appendChild(buttons);
    renderToasts();
    act(() => void notify('Build ready', 'success'));
    const stack = screen.getByLabelText('Notifications');
    expect(stack).toHaveAttribute('data-corner', 'bottom-left');
    buttons.remove();
    act(() => void vi.advanceTimersByTime(1000)); // re-measured while toasts are up (panels switch, lists scroll)
    expect(stack).toHaveAttribute('data-corner', 'bottom-right');
  });

  it('a tutorial card outranks row actions', () => {
    const buttons = document.createElement('div');
    buttons.setAttribute('data-toast-avoid', '');
    buttons.getBoundingClientRect = () => ({ left: window.innerWidth - 200, top: window.innerHeight - 200, width: 150, height: 180, x: 0, y: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;
    document.body.appendChild(buttons);
    try {
      renderToasts();
      act(() => void notify('Build ready', 'success'));
      // the tutorial covers every corner except bottom-right → bottom-right, over the buttons
      const W = window.innerWidth;
      const H = window.innerHeight;
      act(() => useUi.getState().setToastAvoid([{ x: 0, y: 0, width: W, height: H / 2 }, { x: 0, y: H / 2, width: W / 2, height: H / 2 }]));
      expect(screen.getByLabelText('Notifications')).toHaveAttribute('data-corner', 'bottom-right');
    } finally {
      buttons.remove();
    }
  });

  it('stops re-measuring once the last toast is gone (no timers left behind)', () => {
    renderToasts();
    act(() => void notify('hi', 'success'));
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS + 10));
    expect(screen.queryByLabelText('Notifications')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('setToastAvoid ignores equal rect lists (no re-render loop)', () => {
    act(() => useUi.getState().setToastAvoid([{ x: 1, y: 2, width: 3, height: 4 }]));
    const before = useUi.getState();
    act(() => useUi.getState().setToastAvoid([{ x: 1, y: 2, width: 3, height: 4 }]));
    expect(useUi.getState()).toBe(before);
  });
});

describe('Toasts', () => {
  it('renders toasts with title and message', () => {
    renderToasts();
    act(() => void notify('Build 1 ready', 'success', { title: 'Compile' }));
    expect(screen.getByText('Build 1 ready')).toBeInTheDocument();
    expect(screen.getByText('Compile')).toBeInTheDocument();
  });

  it('auto-hides non-error toasts after 6 s', () => {
    renderToasts();
    act(() => void notify('hello', 'info'));
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS - 10));
    expect(screen.getByText('hello')).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(20));
    expect(useUi.getState().toasts).toHaveLength(0);
    expect(TOAST_AUTO_HIDE_MS).toBe(6000);
  });

  it('(M7) a progress toast shows a spinner and stays; its result then hides like any toast', () => {
    renderToasts();
    let id = '';
    act(() => void (id = notify('Pushing to origin/main…', 'info', { title: 'Push', progress: true })));
    expect(screen.getByRole('progressbar', { name: 'In progress' })).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS * 3));
    expect(screen.getByText('Pushing to origin/main…')).toBeInTheDocument();
    act(() => updateToast(id, { message: 'Pushed 2 commits', level: 'success', progress: false }));
    expect(screen.queryByRole('progressbar')).toBeNull();
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS + 10));
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('(agent compiles) a persist toast never auto-hides — also after updateToast relabels it — until it is closed', () => {
    renderToasts();
    let id = '';
    act(() => void (id = notify('Compile c1 uses the files on disk — your unsaved changes to graph "main" are not in it.', 'warning', { title: 'Compile c1 leaves out your unsaved changes', persist: true })));
    expect(useUi.getState().toasts[0]).toMatchObject({ persist: true, level: 'warning' });
    expect(useUi.getState().notifications[0]).toMatchObject({ persist: true });
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS * 20));
    expect(screen.getByText('Compile c1 leaves out your unsaved changes')).toBeInTheDocument();
    act(() => updateToast(id, { title: 'Compile c1 was built without your unsaved changes' }));
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS * 20));
    expect(screen.getByText('Compile c1 was built without your unsaved changes')).toBeInTheDocument();
    expect(useUi.getState().toasts[0].persist).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('a toast without persist has no persist field (contracts stay additive)', () => {
    act(() => void notify('hello', 'info'));
    expect('persist' in useUi.getState().toasts[0]).toBe(false);
  });

  it('pauses auto-hide while the keyboard focus is inside a toast (its actions stay reachable)', () => {
    renderToasts();
    act(() => void notify('The agent requested a compile of "main"', 'info', { actions: [{ label: 'Cancel compile', run: () => {} }] }));
    const button = screen.getByRole('button', { name: 'Cancel compile' });
    act(() => button.focus());
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS * 3));
    expect(screen.getByRole('button', { name: 'Cancel compile' })).toBeInTheDocument();
    act(() => button.blur());
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS + 10));
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('(agent compiles) hides again when the focused action is removed (updateToast: the compile ended) — no blur comes', () => {
    renderToasts();
    let id = '';
    act(() => void (id = notify('Compile c1 is queued.', 'info', { title: 'The agent requested a compile of "main"', actions: [{ label: 'Cancel compile', run: () => {} }] })));
    const button = screen.getByRole('button', { name: 'Cancel compile' });
    act(() => button.focus());
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS * 2));
    act(() => updateToast(id, { actions: [] })); // the compile ended: Cancel compile goes, and the focus with it
    expect(screen.queryByRole('button', { name: 'Cancel compile' })).toBeNull();
    expect(screen.getByText('Compile c1 is queued.')).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS + 10));
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('stays paused when updateToast changes a toast while the focus is still inside it', () => {
    renderToasts();
    let id = '';
    act(() => void (id = notify('Compile c1 is queued.', 'info', { actions: [{ label: 'Cancel compile', run: () => {} }] })));
    act(() => screen.getByRole('button', { name: /dismiss/i }).focus());
    act(() => updateToast(id, { actions: [] }));
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS * 3));
    expect(screen.getByText('Compile c1 is queued.')).toBeInTheDocument();
  });

  it('(agent compiles) an action relabelled in place keeps the keyboard focus, and the pause holds', () => {
    renderToasts();
    let id = '';
    const runs: string[] = [];
    const actions = (first: string) => [
      { label: first, run: () => void runs.push(first) },
      { label: 'Keep it', run: () => void runs.push('Keep it') },
    ];
    act(() => void (id = notify('Compile c1 uses the files on disk.', 'warning', { actions: actions('Save and compile again') })));
    const button = screen.getByRole('button', { name: 'Save and compile again' });
    act(() => button.focus());
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS * 2));
    // the compile ended: the same action, a new label (updateToast) — the focus stays on it, not on the page body
    act(() => updateToast(id, { title: 'Compile c1 was built without your unsaved changes', actions: actions('Save and compile') }));
    const relabelled = screen.getByRole('button', { name: 'Save and compile' });
    expect(relabelled).toBe(button);
    expect(document.activeElement).toBe(relabelled);
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS * 3));
    expect(screen.getByText('Compile c1 uses the files on disk.')).toBeInTheDocument();
    // the button runs the new action
    fireEvent.click(relabelled);
    expect(runs).toEqual(['Save and compile']);
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('(agent compiles) the focus on another action stays there when its neighbour is relabelled', () => {
    renderToasts();
    let id = '';
    const actions = (first: string) => [{ label: first, run: () => {} }, { label: 'Keep it', run: () => {} }];
    act(() => void (id = notify('Compile c1 uses the files on disk.', 'warning', { actions: actions('Save and compile again') })));
    const keep = screen.getByRole('button', { name: 'Keep it' });
    act(() => keep.focus());
    act(() => updateToast(id, { actions: actions('Save and compile') }));
    expect(document.activeElement).toBe(keep);
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS * 3));
    expect(screen.getByText('Compile c1 uses the files on disk.')).toBeInTheDocument();
  });

  it('keeps errors until dismissed', () => {
    renderToasts();
    act(() => void notify('boom', 'error'));
    act(() => void vi.advanceTimersByTime(60_000));
    expect(screen.getByText('boom')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('pauses auto-hide while hovered', () => {
    renderToasts();
    act(() => void notify('hover me', 'warning'));
    const el = screen.getByText('hover me').closest('[role="status"]')!;
    fireEvent.mouseEnter(el);
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS * 2));
    expect(screen.getByText('hover me')).toBeInTheDocument();
    fireEvent.mouseLeave(el);
    act(() => void vi.advanceTimersByTime(TOAST_AUTO_HIDE_MS + 10));
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('runs toast actions and dismisses the toast', () => {
    const run = vi.fn();
    renderToasts();
    act(() => void notify('graph main changed on disk', 'warning', { actions: [{ label: 'Reload', run }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(run).toHaveBeenCalled();
    expect(useUi.getState().toasts).toHaveLength(0);
  });

  it('announces errors assertively (role alert) and other levels politely (role status)', () => {
    renderToasts();
    act(() => {
      notify('fyi', 'info');
      notify('careful', 'warning');
      notify('bad', 'error');
    });
    expect(screen.getByText('fyi').closest('[role]')).toHaveAttribute('role', 'status');
    expect(screen.getByText('careful').closest('[role]')).toHaveAttribute('role', 'status');
    expect(screen.getByText('bad').closest('[role]')).toHaveAttribute('role', 'alert');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it(`shows at most ${MAX_VISIBLE_TOASTS}`, () => {
    renderToasts();
    act(() => {
      for (let i = 0; i < 8; i++) notify(`t${i}`, 'error');
    });
    expect(screen.getAllByRole('alert')).toHaveLength(MAX_VISIBLE_TOASTS);
    expect(screen.queryByText('t0')).toBeNull();
    expect(screen.getByText('t7')).toBeInTheDocument();
  });
});
