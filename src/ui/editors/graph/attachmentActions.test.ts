import type { GraphDoc } from '../../../shared';
import { useStore } from '../../state/store';
import { attachmentCommand, clipboardImageFiles, dropFilesOnCanvas, dropFilesOnNode, filePasteTarget, ATTACHMENT_COMMANDS } from './attachmentActions';
import { registerCommand } from '../../commands/registry';
import { testFile, uiAttachmentsMock } from './test-attachments';
import { gnode, seedStore } from './test-utils';

vi.mock('../../state/attachments', async () => (await import('./test-attachments')).fakeUiAttachments());

function doc(): GraphDoc {
  return { description: '', nodes: [gnode('a'), gnode('b')] };
}

beforeEach(() => {
  seedStore({ main: doc() });
  uiAttachmentsMock().attachFiles.mockReset().mockResolvedValue([]);
  uiAttachmentsMock().createNodesForFiles.mockReset().mockResolvedValue([]);
});

describe('filePasteTarget', () => {
  it('one selected node → attach to it; nothing → a new sticky; several → none (node paste)', () => {
    expect(filePasteTarget([])).toEqual({ kind: 'create' });
    expect(filePasteTarget(['a'])).toEqual({ kind: 'attach', nodeId: 'a' });
    expect(filePasteTarget(['a', 'b'])).toEqual({ kind: 'none' });
  });
});

describe('dropFilesOnNode', () => {
  it('attaches the files to the node and selects it', async () => {
    const f = testFile('shot.png', 'image/png');
    await dropFilesOnNode('main', 'b', [f]);
    expect(uiAttachmentsMock().attachFiles).toHaveBeenCalledWith('main', 'b', [f]);
    expect(useStore.getState().selection).toMatchObject({ graph: 'main', nodes: ['b'], edges: [] });
  });

  it('does not re-select a node that vanished while uploading', async () => {
    uiAttachmentsMock().attachFiles.mockImplementation(async () => {
      useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.filter((n) => n.id !== 'b') }));
      return [];
    });
    useStore.getState().setSelection({ graph: 'main', nodes: ['a'], edges: [] });
    await dropFilesOnNode('main', 'b', [testFile('x.png', 'image/png')]);
    expect(useStore.getState().selection.nodes).toEqual(['a']);
  });

  it('never rejects (a failing upload notifies inside attachFiles)', async () => {
    uiAttachmentsMock().attachFiles.mockRejectedValue(new Error('boom'));
    await expect(dropFilesOnNode('main', 'a', [testFile('x.png', 'image/png')])).resolves.toBeUndefined();
  });
});

describe('dropFilesOnCanvas', () => {
  it('creates nodes at the point and selects them', async () => {
    uiAttachmentsMock().createNodesForFiles.mockImplementation(async () => {
      useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: [...g.nodes, gnode('image1', 'media/image')] }));
      return ['image1'];
    });
    const f = testFile('cat.jpg', 'image/jpeg');
    expect(await dropFilesOnCanvas('main', [f], { x: 10, y: 20 })).toEqual(['image1']);
    expect(uiAttachmentsMock().createNodesForFiles).toHaveBeenCalledWith('main', [f], { x: 10, y: 20 }, {});
    expect(useStore.getState().selection).toMatchObject({ graph: 'main', nodes: ['image1'] });
  });

  it('passes asReference (a pasted screenshot → a sticky)', async () => {
    await dropFilesOnCanvas('main', [testFile('s.png', 'image/png')], { x: 0, y: 0 }, { asReference: true });
    expect(uiAttachmentsMock().createNodesForFiles).toHaveBeenCalledWith('main', expect.any(Array), { x: 0, y: 0 }, { asReference: true });
  });

  it('keeps the selection when nothing was created; never rejects', async () => {
    useStore.getState().setSelection({ graph: 'main', nodes: ['a'], edges: [] });
    expect(await dropFilesOnCanvas('main', [testFile('s.png', 'image/png')], { x: 0, y: 0 })).toEqual([]);
    expect(useStore.getState().selection.nodes).toEqual(['a']);
    uiAttachmentsMock().createNodesForFiles.mockRejectedValue(new Error('x'));
    expect(await dropFilesOnCanvas('main', [testFile('s.png', 'image/png')], { x: 0, y: 0 })).toEqual([]);
  });
});

describe('clipboardImageFiles (the async Clipboard API: menus, palette)', () => {
  const item = (types: Record<string, Blob>) => ({ types: Object.keys(types), getType: async (t: string) => types[t] });

  it('turns image items into files named like a screenshot', async () => {
    const png = new Blob(['p'], { type: 'image/png' });
    const files = await clipboardImageFiles(async () => [item({ 'text/html': new Blob(['<b>']), 'image/png': png }), item({ 'text/plain': new Blob(['x']) })]);
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('screenshot.png');
    expect(files[0].type).toBe('image/png');
  });

  it('names several images uniquely and maps common types to extensions', async () => {
    const files = await clipboardImageFiles(async () => [item({ 'image/jpeg': new Blob(['j'], { type: 'image/jpeg' }) }), item({ 'image/svg+xml': new Blob(['s'], { type: 'image/svg+xml' }) })]);
    expect(files.map((f) => f.name)).toEqual(['screenshot.jpg', 'screenshot-2.svg']);
  });

  it('is [] when reading is unsupported or denied', async () => {
    expect(await clipboardImageFiles(undefined)).toEqual([]);
    expect(
      await clipboardImageFiles(async () => {
        throw new DOMException('denied', 'NotAllowedError');
      }),
    ).toEqual([]);
  });
});

describe('attachmentCommand (the Inspector / attachments UI registers the commands)', () => {
  it('is undefined while no such command is registered', () => {
    expect(attachmentCommand('attachFile')).toBeUndefined();
  });

  it('finds the registered command by its id', () => {
    for (const [kind, id] of Object.entries(ATTACHMENT_COMMANDS) as [keyof typeof ATTACHMENT_COMMANDS, string][]) {
      const off = registerCommand({ id, title: kind, category: 'Attachments', run: () => {} });
      expect(attachmentCommand(kind)?.id).toBe(id);
      off();
      expect(attachmentCommand(kind)).toBeUndefined();
    }
    expect(ATTACHMENT_COMMANDS).toEqual({ attachFile: 'attachments.attachFile', sketch: 'attachments.sketch', recordAudio: 'attachments.recordAudio', takePhoto: 'attachments.takePhoto' });
  });
});
