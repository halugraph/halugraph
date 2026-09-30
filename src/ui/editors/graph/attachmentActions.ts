/**
 * Canvas side of attachments (M3, spec §12 Canvas): OS files dropped on a node (attach) or on empty
 * canvas (a matching node per file), pasted screenshots, and the attachment commands of the node menu.
 * Uploading and the graph edits (one undo step per gesture) live in `state/attachments.ts`; this module
 * only decides WHERE files go and selects the result.
 */
import type { Position } from '../../../shared';
import { getCommand, type Command } from '../../commands/registry';
import { attachFiles, createNodesForFiles } from '../../state/attachments';
import { docOf, select } from './actions';

/** Where pasted files go, given the selected nodes (spec §12). */
export type FilePasteTarget = { kind: 'attach'; nodeId: string } | { kind: 'create' } | { kind: 'none' };

/** Exactly one node selected → attach to it; none → a new sticky; several → none (the node paste runs). */
export function filePasteTarget(selectedNodes: readonly string[]): FilePasteTarget {
  if (selectedNodes.length === 1) return { kind: 'attach', nodeId: selectedNodes[0] };
  if (selectedNodes.length === 0) return { kind: 'create' };
  return { kind: 'none' };
}

/** Attach files to a node (one undo step) and select it. Never rejects. */
export async function dropFilesOnNode(graph: string, nodeId: string, files: readonly File[]): Promise<void> {
  try {
    await attachFiles(graph, nodeId, files);
  } catch {
    // attachFiles notifies failures itself
  }
  if (docOf(graph)?.nodes.some((n) => n.id === nodeId)) select(graph, [nodeId]);
}

/**
 * Create a node per file at `position` (flow coordinates; one undo step) and select them. `asReference`:
 * always a comment holding the file (a pasted screenshot). Never rejects; resolves with the new ids.
 */
export async function dropFilesOnCanvas(graph: string, files: readonly File[], position: Position, opts: { asReference?: boolean } = {}): Promise<string[]> {
  let ids: string[] = [];
  try {
    ids = await createNodesForFiles(graph, files, position, opts);
  } catch {
    // createNodesForFiles notifies failures itself
  }
  if (ids.length) select(graph, ids);
  return ids;
}

/** A ClipboardItem as far as we read it. */
interface ClipboardItemLike {
  readonly types: readonly string[];
  getType(type: string): Promise<Blob>;
}

const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/bmp': 'bmp' };

/**
 * Images on the system clipboard through the async Clipboard API (the menu's / palette's Paste; a
 * Ctrl+V gets them from the paste event instead). `read` is `navigator.clipboard.read` (injected for
 * tests). [] when unsupported, denied or empty.
 */
export async function clipboardImageFiles(read: (() => Promise<readonly ClipboardItemLike[]>) | undefined): Promise<File[]> {
  if (!read) return [];
  const files: File[] = [];
  try {
    for (const item of await read()) {
      const type = item.types.find((t) => t.startsWith('image/'));
      if (!type) continue;
      const blob = await item.getType(type);
      const ext = IMAGE_EXT[type] ?? (type.slice(6).replace(/[^a-z0-9]/gi, '') || 'img');
      files.push(new File([blob], `screenshot${files.length ? `-${files.length + 1}` : ''}.${ext}`, { type }));
    }
  } catch {
    // no permission / unsupported: nothing to paste as a file
  }
  return files;
}

/**
 * The attachment commands of the node menu, registered by the attachments UI (`commands/builtin.ts`,
 * category "Attachments"). They act on the single selected node, so the menu selects its node first.
 */
export const ATTACHMENT_COMMANDS = {
  attachFile: 'attachments.attachFile',
  sketch: 'attachments.sketch',
  recordAudio: 'attachments.recordAudio',
  takePhoto: 'attachments.takePhoto',
} as const;

export type AttachmentCommandKind = keyof typeof ATTACHMENT_COMMANDS;

/** The registered command for a node-menu attachment item (undefined while it is not registered). */
export function attachmentCommand(kind: AttachmentCommandKind): Command | undefined {
  return getCommand(ATTACHMENT_COMMANDS[kind]);
}
