import type { AssetListResponse } from '../../shared/api';
import type { Attachment } from '../../shared';
import { api, ApiRequestError } from '../api/client';
import { registerBuiltinCommands } from '../commands/builtin';
import { MENUS } from '../commands/menus';
import { __resetCommandsForTests, getCommand, isCommandEnabled, runCommand } from '../commands/registry';
import { answerDialog, graphState, openDialogs, resetAll } from '../panels/inspector/testUtils';
import * as attach from '../state/attachments';
import { onUiEvent, type UiEvents } from '../state/events';
import { useStore } from '../state/store';
import { useUi } from '../state/ui';
import { makeGraph, makeNode, makeServerState, makeHlg } from '../test/fixtures';
import { attachmentTarget, cleanupUnusedAttachments } from './actions';
import { beginUpload, endUpload, resetUploadsForTests } from './uploads';
import { useCapture } from './capture/captureState';

const H = '0123456789abcdef';
const a = (name: string): Attachment => ({ file: `assets/${H}-${name}`, name, role: 'reference', mime: 'image/png' });
const initial = useStore.getState();

function seed(opts: { selection?: string[]; active?: string | null; nodes?: ReturnType<typeof makeNode>[] } = {}) {
  const doc = makeGraph(opts.nodes ?? [makeNode('btn', 'ui/button', { attachments: [a('used.png')] }), makeNode('lbl', 'ui/label')]);
  useStore.setState(
    {
      ...initial,
      ready: true,
      server: makeServerState(),
      hlg: makeHlg(),
      hlgBase: makeHlg(),
      graphs: { main: graphState('main', doc) },
      activeGraph: opts.active === undefined ? 'main' : opts.active,
      selection: { graph: 'main', nodes: opts.selection ?? ['btn'], edges: [] },
      assets: {},
    },
    true,
  );
}

function listing(entries: { name: string; size?: number; refs?: number }[]): AssetListResponse {
  return {
    assets: entries.map((e) => ({
      file: `assets/${H}-${e.name}`,
      size: e.size ?? 1024,
      mime: 'image/png',
      sha256: 'ab'.repeat(32),
      referencedBy: Array.from({ length: e.refs ?? 0 }, () => ({ graph: 'main', node: 'btn', name: e.name })),
    })),
  };
}

const toasts = () => useUi.getState().notifications;

beforeEach(() => {
  resetAll();
  resetUploadsForTests();
  useCapture.setState({ request: null });
});
afterEach(() => vi.restoreAllMocks());

describe('attachmentTarget', () => {
  it('is the one selected node of the active graph', () => {
    seed();
    expect(attachmentTarget()).toEqual({ graph: 'main', nodeId: 'btn' });
  });
  it('null for no / several selected nodes, a vanished node, or a selection in another graph', () => {
    seed({ selection: [] });
    expect(attachmentTarget()).toBeNull();
    seed({ selection: ['btn', 'lbl'] });
    expect(attachmentTarget()).toBeNull();
    seed({ selection: ['gone'] });
    expect(attachmentTarget()).toBeNull();
    seed();
    useStore.setState({ activeGraph: 'other' });
    expect(attachmentTarget()).toBeNull();
  });
  it('falls back to the selection graph when no editor is focused', () => {
    seed({ active: null });
    expect(attachmentTarget()).toEqual({ graph: 'main', nodeId: 'btn' });
  });
});

describe('attachment commands', () => {
  let off: () => void;
  beforeEach(() => {
    __resetCommandsForTests();
    off = registerBuiltinCommands();
  });
  afterEach(() => off());

  it('node commands are enabled only with one selected node and open the right thing', async () => {
    seed({ selection: [] });
    for (const id of ['attachments.attachFile', 'attachments.recordAudio', 'attachments.takePhoto', 'attachments.sketch']) {
      expect(isCommandEnabled(getCommand(id)!), id).toBe(false);
    }
    seed();
    const sketches: UiEvents['openSketch'][] = [];
    const unsub = onUiEvent('openSketch', (p) => sketches.push(p));
    expect(await runCommand('attachments.recordAudio')).toBe(true);
    expect(useCapture.getState().request).toMatchObject({ kind: 'audio', graph: 'main', nodeId: 'btn' });
    expect(await runCommand('attachments.takePhoto')).toBe(true);
    expect(useCapture.getState().request).toMatchObject({ kind: 'photo' });
    expect(await runCommand('attachments.sketch')).toBe(true);
    expect(sketches).toEqual([{ graph: 'main', nodeId: 'btn' }]);
    unsub();
  });

  it('Attach file… opens a picker and attaches the chosen files to the selected node', async () => {
    seed();
    const spy = vi.spyOn(attach, 'attachFiles').mockResolvedValue([]);
    const f = new File(['x'], 'shot.png', { type: 'image/png' });
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      Object.defineProperty(this, 'files', { value: [f] });
      this.dispatchEvent(new Event('change'));
    });
    expect(await runCommand('attachments.attachFile')).toBe(true);
    expect(spy).toHaveBeenCalledWith('main', 'btn', [f]);
    expect(document.querySelector('[data-testid="attach-file-picker"]')).toBeNull();
  });

  it('a cancelled picker attaches nothing', async () => {
    seed();
    const spy = vi.spyOn(attach, 'attachFiles').mockResolvedValue([]);
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      this.dispatchEvent(new Event('cancel'));
    });
    await runCommand('attachments.attachFile');
    expect(spy).not.toHaveBeenCalled();
  });

  it('“Clean up unused attachments…” is in the File menu', () => {
    expect(MENUS.find((m) => m.id === 'file')!.items).toContain('attachments.cleanup');
    expect(getCommand('attachments.cleanup')!.title).toBe('Clean up unused attachments…');
  });
});

describe('cleanupUnusedAttachments', () => {
  it('lists unreferenced files (sizes), confirms, removes them in one call and reports', async () => {
    seed();
    useStore.getState().noteAssets([
      { file: `assets/${H}-old.png`, size: 2048, mime: 'image/png', sha256: 'x' },
      { file: `assets/${H}-used.png`, size: 1, mime: 'image/png', sha256: 'x' },
    ]);
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'used.png', refs: 1 }, { name: 'old.png', size: 2048 }, { name: 'tmp|x.png', size: 3 * 1024 * 1024 }]));
    const cleanup = vi.spyOn(api, 'cleanupAssets').mockResolvedValue({ removed: [`assets/${H}-old.png`, `assets/${H}-tmp|x.png`], commit: 'abcdef123456' });
    const p = cleanupUnusedAttachments();
    await vi.waitFor(() => expect(openDialogs()).toHaveLength(1));
    const { title, markdown } = answerDialog('Remove 2 files');
    expect(title).toBe('Clean up unused attachments');
    expect(markdown).toMatch(/These 2 files/);
    expect(markdown).toMatch(/`0123456789abcdef-old.png` \| image\/png \| 2\.0 KB/);
    expect(markdown).toMatch(/tmp\\\|x\.png/);
    expect(markdown).toMatch(/3\.0 MB/);
    expect(markdown).not.toMatch(/used\.png/);
    await p;
    expect(cleanup).toHaveBeenCalledWith({ files: [`assets/${H}-old.png`, `assets/${H}-tmp|x.png`] });
    expect(toasts()[0]).toMatchObject({ level: 'success' });
    expect(toasts()[0].message).toMatch(/Removed 2 unused files .* commit abcdef1/);
    expect(Object.keys(useStore.getState().assets!)).toEqual([`assets/${H}-used.png`]);
  });

  it('keeps files that only unsaved edits use, and says so', async () => {
    seed({ nodes: [makeNode('btn', 'ui/button', { attachments: [a('new.png')] })] });
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'new.png' }, { name: 'old.png' }]));
    const cleanup = vi.spyOn(api, 'cleanupAssets').mockResolvedValue({ removed: [`assets/${H}-old.png`], commit: null });
    const p = cleanupUnusedAttachments();
    await vi.waitFor(() => expect(openDialogs()).toHaveLength(1));
    const { markdown } = answerDialog('Remove 1 file');
    expect(markdown).toMatch(/This file/);
    expect(markdown).toMatch(/1 more file used only by unsaved changes is kept/);
    await p;
    expect(cleanup).toHaveBeenCalledWith({ files: [`assets/${H}-old.png`] });
    expect(toasts()[0].message).not.toMatch(/commit/);
  });

  it('cancel removes nothing', async () => {
    seed();
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'old.png' }]));
    const cleanup = vi.spyOn(api, 'cleanupAssets');
    const p = cleanupUnusedAttachments();
    await vi.waitFor(() => expect(openDialogs()).toHaveLength(1));
    answerDialog('Cancel');
    await p;
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('nothing unused → an info toast, no dialog (mentions files kept for unsaved edits)', async () => {
    seed();
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'used.png', refs: 1 }]));
    await cleanupUnusedAttachments();
    expect(openDialogs()).toHaveLength(0);
    expect(toasts()[0].message).toMatch(/No unused attachments/);
    seed({ nodes: [makeNode('btn', 'ui/button', { attachments: [a('new.png')] })] });
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'new.png' }]));
    await cleanupUnusedAttachments();
    expect(toasts()[0].message).toMatch(/only used by unsaved changes/);
  });

  // ---- review (M3)
  it('a file that an unsaved edit attaches while the dialog is open is NOT deleted (the list is checked again)', async () => {
    seed();
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'old.png' }, { name: 'gone.png' }]));
    const cleanup = vi.spyOn(api, 'cleanupAssets').mockResolvedValue({ removed: [`assets/${H}-gone.png`], commit: 'abcdef1' });
    const p = cleanupUnusedAttachments();
    await vi.waitFor(() => expect(openDialogs()).toHaveLength(1));
    // e.g. the same bytes attached again (content-addressed: the same file) before confirming
    useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'lbl' ? { ...n, attachments: [a('old.png')] } : n)) }));
    answerDialog('Remove 2 files');
    await p;
    expect(cleanup).toHaveBeenCalledWith({ files: [`assets/${H}-gone.png`] });
    expect(toasts()[0].message).toMatch(/Removed 1 unused file/);
    expect(toasts()[0].message).toMatch(/1 file is used again and was kept/);
  });

  it('all files used again by then → nothing is removed (no request)', async () => {
    seed();
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'old.png' }]));
    const cleanup = vi.spyOn(api, 'cleanupAssets');
    const p = cleanupUnusedAttachments();
    await vi.waitFor(() => expect(openDialogs()).toHaveLength(1));
    useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'lbl' ? { ...n, attachments: [a('old.png')] } : n)) }));
    answerDialog('Remove 1 file');
    await p;
    expect(cleanup).not.toHaveBeenCalled();
    expect(toasts()[0].message).toMatch(/Nothing was removed/);
  });

  it('waits for running uploads: their files are not attached yet and would look unused', async () => {
    seed();
    const list = vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'old.png' }]));
    const id = beginUpload('big.wav', 100, { graph: 'main', nodeId: 'btn' });
    await cleanupUnusedAttachments();
    expect(list).not.toHaveBeenCalled();
    expect(openDialogs()).toHaveLength(0);
    expect(toasts()[0]).toMatchObject({ level: 'info' });
    expect(toasts()[0].message).toMatch(/upload/i);
    endUpload(id);
  });

  // ---- finish (M3): the shared rule (unusedAssets: NFC / case conservative) + the server's 409s
  it('decides with unusedAssets: a file an open graph references in another Unicode form or case counts as used', async () => {
    const nfd = 'cafe\u0301.png'; // "café.png" decomposed
    const nfc = 'caf\u00e9.png';
    seed({ nodes: [makeNode('btn', 'ui/button', { attachments: [a(nfd), a('LOUD.PNG')] }), makeNode('lbl', 'ui/label')] });
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: nfc }, { name: 'loud.png' }, { name: 'old.png' }]));
    const cleanup = vi.spyOn(api, 'cleanupAssets').mockResolvedValue({ removed: [`assets/${H}-old.png`], commit: null });
    const p = cleanupUnusedAttachments();
    await vi.waitFor(() => expect(openDialogs()).toHaveLength(1));
    const { markdown } = answerDialog('Remove 1 file');
    expect(markdown).toMatch(/2 more files used only by unsaved changes are kept/);
    await p;
    expect(cleanup).toHaveBeenCalledWith({ files: [`assets/${H}-old.png`] });
  });

  it('never offers a file a running upload-then-attach gesture brought in (pending, not unused)', async () => {
    seed();
    useStore.getState().noteAssets([{ file: `assets/${H}-old.png`, size: 1, mime: 'image/png', sha256: 'o' }]);
    const end = useStore.getState().beginAssetGesture();
    useStore.getState().noteAssets([{ file: `assets/${H}-fresh.png`, size: 1, mime: 'image/png', sha256: 'f' }]);
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'old.png' }, { name: 'fresh.png' }]));
    const cleanup = vi.spyOn(api, 'cleanupAssets').mockResolvedValue({ removed: [`assets/${H}-old.png`], commit: null });
    const p = cleanupUnusedAttachments();
    await vi.waitFor(() => expect(openDialogs()).toHaveLength(1));
    const { markdown } = answerDialog('Remove 1 file');
    expect(markdown).not.toMatch(/fresh/);
    await p;
    expect(cleanup).toHaveBeenCalledWith({ files: [`assets/${H}-old.png`] });
    end();
  });

  it('a 409 "<file> may still be used" (a graph file with YAML errors mentions it): that file is skipped, the rest removed, the toast explains', async () => {
    seed();
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'old.png' }, { name: 'maybe.png' }, { name: 'tmp.png' }]));
    const maybe = `assets/${H}-maybe.png`;
    const cleanup = vi.spyOn(api, 'cleanupAssets').mockImplementation(async (body) => {
      const files = body?.files ?? [];
      if (files.includes(maybe)) {
        throw new ApiRequestError(409, { error: `${maybe} may still be used`, hint: 'graphs/broken.yaml mentions it, but that graph file cannot be read (YAML errors, or an ignored file name) — fix it first (see the Problems panel), or leave the file out.' });
      }
      return { removed: files, commit: 'abcdef1234' };
    });
    const p = cleanupUnusedAttachments();
    await vi.waitFor(() => expect(openDialogs()).toHaveLength(1));
    answerDialog('Remove 3 files');
    await p;
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(cleanup).toHaveBeenLastCalledWith({ files: [`assets/${H}-old.png`, `assets/${H}-tmp.png`] });
    const t = toasts()[0];
    expect(t.level).toBe('warning');
    expect(t.message).toMatch(/Removed 2 unused files/);
    expect(t.message).toMatch(/Kept 1 file that may still be used/);
    expect(t.message).toMatch(/maybe\.png/);
    expect(t.message).toMatch(/graphs\/broken\.yaml mentions it/);
  });

  it('every file refused (409 / 404 for one already gone) → nothing removed, explained; other errors become an error toast', async () => {
    seed();
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'maybe.png' }, { name: 'gone.png' }]));
    vi.spyOn(api, 'cleanupAssets').mockImplementation(async (body) => {
      const files = body?.files ?? [];
      if (files.includes(`assets/${H}-gone.png`)) throw new ApiRequestError(404, { error: `assets/${H}-gone.png does not exist`, hint: 'List the files with GET /api/assets — it may have been removed already.' });
      if (files.includes(`assets/${H}-maybe.png`)) throw new ApiRequestError(409, { error: `assets/${H}-maybe.png may still be used`, hint: 'fix it first' });
      return { removed: files, commit: null };
    });
    const p = cleanupUnusedAttachments();
    await vi.waitFor(() => expect(openDialogs()).toHaveLength(1));
    answerDialog('Remove 2 files');
    await p;
    expect(toasts()[0].level).toBe('warning');
    expect(toasts()[0].message).toMatch(/Nothing was removed/);
    expect(toasts()[0].message).toMatch(/Kept 1 file that may still be used/);
    expect(useStore.getState().assets).not.toHaveProperty(`assets/${H}-gone.png`);

    resetAll();
    seed();
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing([{ name: 'old.png' }]));
    vi.spyOn(api, 'cleanupAssets').mockRejectedValue(new ApiRequestError(500, { error: 'git commit failed', hint: 'check git' }));
    const q = cleanupUnusedAttachments();
    await vi.waitFor(() => expect(openDialogs()).toHaveLength(1));
    answerDialog('Remove 1 file');
    await q;
    expect(toasts()[0]).toMatchObject({ level: 'error' });
    expect(toasts()[0].message).toMatch(/git commit failed/);
  });

  it('long lists are cut in the dialog', async () => {
    seed();
    vi.spyOn(api, 'listAssets').mockResolvedValue(listing(Array.from({ length: 60 }, (_, i) => ({ name: `f${i}.png` }))));
    vi.spyOn(api, 'cleanupAssets').mockResolvedValue({ removed: [], commit: null });
    const p = cleanupUnusedAttachments();
    await vi.waitFor(() => expect(openDialogs()).toHaveLength(1));
    const { markdown } = answerDialog('Cancel');
    expect(markdown).toMatch(/…and 10 more\./);
    await p;
  });
});
