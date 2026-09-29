import type { DialogEntry } from '../../../shared/types';
import { createAppStore } from '../../state/store';
import { flushPromises, makeDialog, makeFakeApi, makeServerState, T0 } from '../../test/fixtures';
import { MAX_CLOSED_DIALOGS, resetDialogHistoryForTests, trackDialogs, useDialogHistory } from './dialogHistory';

function setup(fetchDialog: (id: string) => Promise<DialogEntry>) {
  const store = createAppStore({ api: makeFakeApi(), connectWs: () => null });
  const off = trackDialogs(store, fetchDialog);
  return { store, off };
}

beforeEach(() => resetDialogHistoryForTests());

describe('dialog history', () => {
  it('records a dialog that stopped being open, with its final state from the server', async () => {
    const answered = makeDialog('d1', { state: 'answered', answer: { action: 'Yes', text: 'blue', answeredAt: '2026-09-28T12:05:00.000Z' } });
    const fetchDialog = vi.fn(async () => answered);
    const { store, off } = setup(fetchDialog);
    store.setState({ server: makeServerState({ dialogs: [makeDialog('d1')] }) });
    expect(useDialogHistory.getState().closed).toEqual([]);
    store.setState({ server: makeServerState({ dialogs: [] }) });
    await flushPromises();
    expect(fetchDialog).toHaveBeenCalledWith('d1');
    expect(useDialogHistory.getState().closed).toEqual([{ dialog: answered, closedAt: '2026-09-28T12:05:00.000Z' }]);
    off();
  });

  it('records each dialog once', async () => {
    const fetchDialog = vi.fn(async (id: string) => makeDialog(id, { state: 'cancelled' }));
    const { store, off } = setup(fetchDialog);
    store.setState({ server: makeServerState({ dialogs: [makeDialog('d1')] }) });
    store.setState({ server: makeServerState({ dialogs: [] }) });
    store.setState({ server: makeServerState({ dialogs: [makeDialog('d1')] }) });
    store.setState({ server: makeServerState({ dialogs: [] }) });
    await flushPromises();
    expect(useDialogHistory.getState().closed.map((c) => c.dialog.id)).toEqual(['d1']);
    off();
  });

  it('keeps the last known entry when the server cannot tell (e.g. restarted)', async () => {
    const { store, off } = setup(async () => {
      throw new Error('404');
    });
    store.setState({ server: makeServerState({ dialogs: [makeDialog('d1', { title: 'Pick a color' })] }) });
    store.setState({ server: makeServerState({ dialogs: [] }) });
    await flushPromises();
    const [entry] = useDialogHistory.getState().closed;
    expect(entry.dialog).toMatchObject({ id: 'd1', title: 'Pick a color' });
    expect(entry.closedAt).not.toBe('');
    off();
  });

  it('ignores a dialog that the server still reports as open', async () => {
    const { store, off } = setup(async (id) => makeDialog(id, { state: 'open' }));
    store.setState({ server: makeServerState({ dialogs: [makeDialog('d1')] }) });
    store.setState({ server: makeServerState({ dialogs: [] }) });
    await flushPromises();
    expect(useDialogHistory.getState().closed).toEqual([]);
    off();
  });

  it('does not treat a lost server state as closed dialogs', async () => {
    const fetchDialog = vi.fn(async (id: string) => makeDialog(id, { state: 'answered' }));
    const { store, off } = setup(fetchDialog);
    store.setState({ server: makeServerState({ dialogs: [makeDialog('d1')] }) });
    store.setState({ server: null });
    await flushPromises();
    expect(fetchDialog).not.toHaveBeenCalled();
    off();
  });

  it('knows dialogs that were open when tracking started', async () => {
    const store = createAppStore({ api: makeFakeApi(), connectWs: () => null });
    store.setState({ server: makeServerState({ dialogs: [makeDialog('d0')] }) });
    const fetchDialog = vi.fn(async (id: string) => makeDialog(id, { state: 'answered', answer: { action: 'OK', answeredAt: T0 } }));
    const off = trackDialogs(store, fetchDialog);
    store.setState({ server: makeServerState({ dialogs: [] }) });
    await flushPromises();
    expect(useDialogHistory.getState().closed.map((c) => c.dialog.id)).toEqual(['d0']);
    off();
  });

  it('stops after unsubscribing', async () => {
    const fetchDialog = vi.fn(async (id: string) => makeDialog(id, { state: 'answered' }));
    const { store, off } = setup(fetchDialog);
    store.setState({ server: makeServerState({ dialogs: [makeDialog('d1')] }) });
    off();
    store.setState({ server: makeServerState({ dialogs: [] }) });
    await flushPromises();
    expect(fetchDialog).not.toHaveBeenCalled();
  });

  it('keeps at most MAX_CLOSED_DIALOGS', async () => {
    const { store, off } = setup(async (id) => makeDialog(id, { state: 'cancelled' }));
    for (let i = 0; i < MAX_CLOSED_DIALOGS + 5; i++) {
      store.setState({ server: makeServerState({ dialogs: [makeDialog(`d${i}`)] }) });
      store.setState({ server: makeServerState({ dialogs: [] }) });
    }
    await flushPromises(20);
    const closed = useDialogHistory.getState().closed;
    expect(closed).toHaveLength(MAX_CLOSED_DIALOGS);
    expect(closed.at(-1)?.dialog.id).toBe(`d${MAX_CLOSED_DIALOGS + 4}`);
    off();
  });
});

describe('ensureDialogTracking', () => {
  it('installs one tracker on the app store, however often it is called', async () => {
    const { useStore } = await import('../../state/store');
    const { api } = await import('../../api/client');
    const { ensureDialogTracking } = await import('./dialogHistory');
    const getDialog = vi.spyOn(api, 'getDialog').mockResolvedValue({ dialog: makeDialog('d1', { state: 'cancelled' }) });
    const before = useStore.getState().server;
    try {
      useStore.setState({ server: makeServerState({ dialogs: [makeDialog('d1')] }) });
      ensureDialogTracking();
      ensureDialogTracking();
      useStore.setState({ server: makeServerState({ dialogs: [] }) });
      await flushPromises();
      expect(getDialog).toHaveBeenCalledTimes(1);
      expect(useDialogHistory.getState().closed).toHaveLength(1);
    } finally {
      resetDialogHistoryForTests();
      getDialog.mockRestore();
      useStore.setState({ server: before });
    }
  });
});
