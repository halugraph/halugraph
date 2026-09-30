/**
 * Opening and saving a sketch for a node (spec §12): which document the pad starts with, and how the
 * finished PNG becomes an attachment. The store and the upload actions (state/attachments.ts) are
 * the only side effects; bytes and images come in through injectable helpers.
 */
import { suggestAttachmentName } from '../../../shared/attachments';
import type { Attachment, GraphNode } from '../../../shared/types';
import { assetUrl, attachFiles, replaceAttachmentFile } from '../../state/attachments';
import { useStore } from '../../state/store';
import { blobToImage, fetchBytes, imageToBackground, type BackgroundSource } from './dom';
import { DEFAULT_SKETCH_NAME, isSketchFileName, readSketchFile, sketchFileName, type DecodedSketchFile } from './file';
import { emptySketch, type Sketch } from './model';

export interface SketchTarget {
  graph: string;
  nodeId: string;
  /**
   * An existing attachment: a sketch (`*.sketch.png`) to edit, or any other picture to draw over — then
   * the pad starts a NEW sketch with that picture as its background ("Draw over it…"). Absent = a new
   * blank sketch.
   */
  name?: string;
}

export interface OpenedSketch {
  sketch: Sketch;
  /** Shown above the pad (repairs made while reading, "drawing over a picture" …). */
  warnings: string[];
  /** The attachment being edited (null for a new sketch). */
  editing: Attachment | null;
  /** Name for a new sketch (unique on the node) or the edited attachment's name. */
  name: string;
  /** "Draw over it…": the picture attachment drawn over (a new sketch; the picture stays). */
  drawingOver?: string;
}

/** Thrown when the pad cannot open: the node or attachment is gone, the file is unreadable. */
export class SketchOpenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SketchOpenError';
  }
}

export interface SessionDeps {
  fetchBytes: (url: string) => Promise<Uint8Array>;
  /** Decode a picture and turn it into a self-contained background (≤ 1600 px). */
  toBackground: (bytes: Uint8Array, mime: string | undefined) => Promise<BackgroundSource>;
}

export const defaultSessionDeps: SessionDeps = {
  fetchBytes: (url) => fetchBytes(url),
  toBackground: async (bytes, mime) => imageToBackground(await blobToImage(new Blob([bytes as BlobPart], { type: mime ?? 'image/png' }))),
};

/** The node, from the in-memory document (what the user sees), or null. */
export function findNode(graph: string, nodeId: string): GraphNode | null {
  return useStore.getState().graphs[graph]?.doc.nodes.find((n) => n.id === nodeId) ?? null;
}

/** The node's attachment with this name (case-insensitive, like the uniqueness rule). */
export function findAttachment(node: GraphNode, name: string): Attachment | null {
  const key = name.trim().toLowerCase();
  return node.attachments?.find((a) => a.name.trim().toLowerCase() === key) ?? null;
}

/** Load what the pad should show for a request. */
export async function openSketch(target: SketchTarget, deps: SessionDeps = defaultSessionDeps): Promise<OpenedSketch> {
  const node = findNode(target.graph, target.nodeId);
  if (!node) throw new SketchOpenError(`The node “${target.nodeId}” is not in the graph “${target.graph}” any more.`);
  if (target.name === undefined) {
    return { sketch: emptySketch(), warnings: [], editing: null, name: suggestAttachmentName(node, DEFAULT_SKETCH_NAME) };
  }
  const att = findAttachment(node, target.name);
  if (!att) throw new SketchOpenError(`“${target.nodeId}” has no attachment named “${target.name}”.`);
  let bytes: Uint8Array;
  try {
    bytes = await deps.fetchBytes(assetUrl(att.file));
  } catch (e) {
    throw new SketchOpenError(e instanceof Error ? e.message : String(e));
  }
  // A sketch file is read for its strokes; any other picture is only drawn over ("Draw over it…"), so it is
  // never parsed as PNG chunks — whatever the browser can show works (even a PNG with a bad checksum).
  const drawOver = !isSketchFileName(att.file);
  let decoded: DecodedSketchFile = { kind: 'image' };
  if (!drawOver) {
    try {
      decoded = await readSketchFile(bytes);
    } catch (e) {
      throw new SketchOpenError(`“${att.name}” cannot be opened as a sketch: ${e instanceof Error ? e.message : String(e)}.`);
    }
    if (decoded.kind === 'sketch') {
      return { sketch: decoded.sketch, warnings: decoded.warnings, editing: att, name: att.name };
    }
  }
  // The picture becomes the background at full opacity, the paper takes its size.
  if (att.mime && !att.mime.startsWith('image/')) throw new SketchOpenError(`“${att.name}” is not a picture, so it cannot be sketched on.`);
  let bg: BackgroundSource;
  try {
    bg = await deps.toBackground(bytes, att.mime);
  } catch {
    throw new SketchOpenError(`“${att.name}” is not a picture this browser can show.`);
  }
  const sketch: Sketch = {
    ...emptySketch({ width: bg.width, height: bg.height }),
    background: { src: bg.src, x: 0, y: 0, width: bg.width, height: bg.height, opacity: 1 },
  };
  if (drawOver) {
    // "Draw over it…": a NEW sketch with the picture as its background; the picture stays attached as it is
    return {
      sketch,
      warnings: [`You are drawing over “${att.name}”. Attaching makes a new sketch; “${att.name}” stays attached as it is.`],
      editing: null,
      name: suggestAttachmentName(node, `${stripExtension(att.name)} sketch`),
      drawingOver: att.name,
    };
  }
  const warning = decoded.kind === 'image' && decoded.note ? `“${att.name}”: ${decoded.note}` : 'This sketch has no editable strokes any more; its picture is the background now.';
  return { sketch, warnings: [warning], editing: att, name: att.name };
}

/** "shot one.jpg" → "shot one" (a short trailing extension only). */
function stripExtension(name: string): string {
  const base = name.trim().replace(/\.[a-z0-9]{1,5}$/i, '').trim();
  return base || name.trim() || 'picture';
}

/**
 * Save the PNG: a new sketch is uploaded and attached as `<name>.sketch.png` (reference); an edited one
 * replaces the attachment's file, keeping its name, role and description. One undo step either way.
 */
export async function saveSketch(target: SketchTarget, name: string, png: Uint8Array, editing: boolean): Promise<Attachment> {
  const fileName = sketchFileName(name);
  const blob = new Blob([png as BlobPart], { type: 'image/png' });
  if (!findNode(target.graph, target.nodeId)) {
    throw new Error(`The node “${target.nodeId}” is not in the graph “${target.graph}” any more.`);
  }
  if (editing) return replaceAttachmentFile(target.graph, target.nodeId, name, blob, fileName);
  const file = new File([blob], fileName, { type: 'image/png' });
  const [att] = await attachFiles(target.graph, target.nodeId, [file], { name: name.trim(), role: 'reference' });
  if (!att) throw new Error('The sketch was uploaded but could not be attached.');
  return att;
}

/** Problem with a new sketch's name (null when fine): empty, or taken on the node. */
export function sketchNameProblem(node: GraphNode | null, name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return 'Give the sketch a name.';
  if (trimmed.length > 120) return 'That name is too long.';
  if (node && findAttachment(node, trimmed)) return `“${node.label ?? node.id}” already has an attachment named “${trimmed}”.`;
  return null;
}
