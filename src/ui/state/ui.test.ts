import {
  DIALOG_DISMISSED,
  MAX_VISIBLE_TOASTS,
  THEME_STORAGE_KEY,
  notify,
  readStoredTheme,
  resetUiForTests,
  showDialog,
  updateToast,
  useUi,
} from './ui';

beforeEach(() => {
  localStorage.clear();
  resetUiForTests();
});

describe('notify', () => {
  it('adds a toast and a history entry, returns the id', () => {
    const id = notify('Saved', 'success');
    const s = useUi.getState();
    expect(s.toasts).toHaveLength(1);
    expect(s.toasts[0]).toMatchObject({ id, message: 'Saved', level: 'success', source: 'local' });
    expect(s.notifications[0].id).toBe(id);
    expect(s.unread).toBe(1);
  });

  it('defaults to info level', () => {
    notify('hello');
    expect(useUi.getState().toasts[0].level).toBe('info');
  });

  it('keeps at most MAX_VISIBLE_TOASTS visible, dropping the oldest, but keeps full history', () => {
    for (let i = 0; i < MAX_VISIBLE_TOASTS + 3; i++) notify(`n${i}`);
    const s = useUi.getState();
    expect(s.toasts).toHaveLength(MAX_VISIBLE_TOASTS);
    expect(s.toasts[0].message).toBe('n3');
    expect(s.toasts.at(-1)!.message).toBe(`n${MAX_VISIBLE_TOASTS + 2}`);
    expect(s.notifications).toHaveLength(MAX_VISIBLE_TOASTS + 3);
    expect(s.notifications[0].message).toBe(`n${MAX_VISIBLE_TOASTS + 2}`); // newest first
  });

  it('de-duplicates by explicit id (e.g. server notifications)', () => {
    notify('Build ready', 'success', { id: 'srv-1', source: 'agent' });
    notify('Build ready', 'success', { id: 'srv-1', source: 'agent' });
    expect(useUi.getState().toasts).toHaveLength(1);
    expect(useUi.getState().notifications).toHaveLength(1);
  });

  it('dismissToast removes only the toast; history remains', () => {
    const id = notify('x');
    useUi.getState().dismissToast(id);
    expect(useUi.getState().toasts).toHaveLength(0);
    expect(useUi.getState().notifications).toHaveLength(1);
  });

  it('markNotificationsRead and clearNotifications', () => {
    notify('a');
    notify('b');
    useUi.getState().markNotificationsRead();
    expect(useUi.getState().unread).toBe(0);
    useUi.getState().clearNotifications();
    expect(useUi.getState().notifications).toHaveLength(0);
  });

  it('caps notification history', () => {
    for (let i = 0; i < 250; i++) notify(`n${i}`);
    expect(useUi.getState().notifications.length).toBeLessThanOrEqual(200);
  });

  it('keeps toast actions', () => {
    const run = vi.fn();
    notify('graph changed on disk', 'warning', { actions: [{ label: 'Reload', run }] });
    useUi.getState().toasts[0].actions![0].run();
    expect(run).toHaveBeenCalled();
  });
});

describe('showDialog', () => {
  it('queues a local dialog and resolves with the answer', async () => {
    const p = showDialog({ title: 'Name?', markdown: 'Give a name', actions: ['Cancel', 'Create'], input: { placeholder: 'name' } });
    const d = useUi.getState().localDialogs[0];
    expect(d).toMatchObject({ title: 'Name?', markdown: 'Give a name', actions: ['Cancel', 'Create'] });
    useUi.getState().resolveLocalDialog(d.id, { action: 'Create', text: 'synth' });
    await expect(p).resolves.toEqual({ action: 'Create', text: 'synth' });
    expect(useUi.getState().localDialogs).toHaveLength(0);
  });

  it('defaults actions to ["OK"] and input to null', async () => {
    const p = showDialog({ title: 'Hi', markdown: '' });
    const d = useUi.getState().localDialogs[0];
    expect(d.actions).toEqual(['OK']);
    expect(d.input).toBeNull();
    useUi.getState().resolveLocalDialog(d.id, { action: DIALOG_DISMISSED });
    await expect(p).resolves.toEqual({ action: '' });
  });

  it('several dialogs are queued in order and resolved independently', async () => {
    const p1 = showDialog({ title: 'one', markdown: '' });
    const p2 = showDialog({ title: 'two', markdown: '' });
    const [d1, d2] = useUi.getState().localDialogs;
    useUi.getState().resolveLocalDialog(d2.id, { action: 'OK' });
    useUi.getState().resolveLocalDialog(d1.id, { action: 'OK', text: 'x' });
    await expect(p1).resolves.toEqual({ action: 'OK', text: 'x' });
    await expect(p2).resolves.toEqual({ action: 'OK' });
  });

  it('resolving an unknown id is a no-op; resolving twice resolves once', async () => {
    const p = showDialog({ title: 'x', markdown: '' });
    const d = useUi.getState().localDialogs[0];
    useUi.getState().resolveLocalDialog('nope', { action: 'OK' });
    expect(useUi.getState().localDialogs).toHaveLength(1);
    useUi.getState().resolveLocalDialog(d.id, { action: 'A' });
    useUi.getState().resolveLocalDialog(d.id, { action: 'B' });
    await expect(p).resolves.toEqual({ action: 'A' });
  });
});

describe('hidden dialogs (Later)', () => {
  it('hide / unhide', () => {
    useUi.getState().hideDialog('d1');
    useUi.getState().hideDialog('d1');
    useUi.getState().hideDialog('d2');
    expect(useUi.getState().hiddenDialogs).toEqual(['d1', 'd2']);
    useUi.getState().unhideDialogs();
    expect(useUi.getState().hiddenDialogs).toEqual([]);
  });

  it('unhideDialog(id) shows one postponed dialog again and keeps the others hidden', () => {
    useUi.getState().hideDialog('d1');
    useUi.getState().hideDialog('d2');
    useUi.getState().unhideDialog('d1');
    expect(useUi.getState().hiddenDialogs).toEqual(['d2']);
    const before = useUi.getState();
    useUi.getState().unhideDialog('nope');
    expect(useUi.getState()).toBe(before); // no change, no re-render
  });
});

describe('theme', () => {
  it('toggles and persists the theme mode', () => {
    expect(useUi.getState().themeMode).toBe('dark');
    useUi.getState().toggleTheme();
    expect(useUi.getState().themeMode).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    useUi.getState().setThemeMode('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('readStoredTheme falls back to dark for missing / invalid values or storage errors', () => {
    expect(readStoredTheme()).toBe('dark');
    localStorage.setItem(THEME_STORAGE_KEY, 'purple');
    expect(readStoredTheme()).toBe('dark');
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    expect(readStoredTheme()).toBe('light');
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(readStoredTheme()).toBe('dark');
    spy.mockRestore();
  });

  it('survives a storage that throws on write', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(() => useUi.getState().toggleTheme()).not.toThrow();
    spy.mockRestore();
  });
});

describe('overlays', () => {
  it('opens one overlay at a time with an optional initial query', () => {
    useUi.getState().openOverlay('palette');
    expect(useUi.getState().overlay).toBe('palette');
    useUi.getState().openOverlay('quickOpen', '>');
    expect(useUi.getState().overlay).toBe('quickOpen');
    expect(useUi.getState().overlayQuery).toBe('>');
    useUi.getState().closeOverlay();
    expect(useUi.getState().overlay).toBeNull();
  });
});

describe('progress toasts (M7: push / pull / restart)', () => {
  it('a progress toast is marked and updated in place, in the toast list and the history', () => {
    const id = notify('Pushing…', 'info', { title: 'Push', progress: true });
    expect(useUi.getState().toasts[0]).toMatchObject({ id, progress: true });
    updateToast(id, { message: 'Uploading 3.1 MB…' });
    expect(useUi.getState().toasts[0]).toMatchObject({ id, message: 'Uploading 3.1 MB…', progress: true, title: 'Push' });
    updateToast(id, { message: 'Pushed', level: 'success', progress: false, actions: [{ label: 'Open', run: () => {} }] });
    const t = useUi.getState().toasts[0];
    expect(t).toMatchObject({ id, message: 'Pushed', level: 'success', progress: false });
    expect(t.actions?.map((a) => a.label)).toEqual(['Open']);
    expect(useUi.getState().notifications[0]).toMatchObject({ id, message: 'Pushed', level: 'success' });
    expect(useUi.getState().toasts).toHaveLength(1);
  });

  it('a result for a toast the user dismissed comes back; progress lines do not', () => {
    const id = notify('Pushing…', 'info', { progress: true });
    useUi.getState().dismissToast(id);
    updateToast(id, { message: 'still going' });
    expect(useUi.getState().toasts).toHaveLength(0);
    updateToast(id, { message: 'Pushed', level: 'success', progress: false });
    expect(useUi.getState().toasts).toHaveLength(1);
    expect(useUi.getState().toasts[0].message).toBe('Pushed');
  });

  it('an unknown id is a no-op', () => {
    updateToast('nope', { message: 'x', progress: false });
    expect(useUi.getState().toasts).toHaveLength(0);
    expect(useUi.getState().notifications).toHaveLength(0);
  });
});
