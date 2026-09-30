/**
 * Node attachments (M3, spec §12) — pure helpers and graph operations. No Node/DOM APIs.
 *
 * CONTRACT STUB written by the coordinator: the signatures below are fixed for the parallel M3 engineers;
 * the shared-model engineer replaces every body (test-first). Semantics:
 *
 * - Asset files are content-addressed: `assets/<sha256[0:16]>-<sanitized original name>`. A sketch made in
 *   the built-in sketch pad is a PNG whose sanitized name ends with `.sketch.png` (editable strokes in an
 *   iTXt chunk `vibegraph-sketch`) — a PNG so that the agent's image viewer can see it.
 * - Operations are pure like §3.5: never mutate, return the SAME graph reference on a no-op / invalid
 *   request (unknown node, unknown attachment name, nothing changed), keep `extra`, keep other nodes shared.
 * - Attachment names are unique per node, compared case-insensitively; trimmed; never empty.
 */
import type { AssetInfo, Attachment, AttachmentHint, AttachmentRole, GraphDoc, GraphNode, NodeTypeDef } from './types';

const todo = (what: string): never => {
  throw new Error(`${what}: not implemented yet (M3 in progress)`);
};

/** What kind of viewer / thumbnail an attachment gets. `sketch` = a PNG named `*.sketch.png`. */
export type AttachmentKind = 'image' | 'sketch' | 'audio' | 'video' | 'text' | 'pdf' | 'other';

/**
 * Sanitize an original file name for the content-addressed path: keep letters/digits (any script),
 * `.`, `_`, `-`; spaces and other characters become `-`; collapse repeats; trim `.`/`-`; lower-case the
 * extension; cap at 80 characters keeping the extension; "file" when nothing is left; never `__proto__`.
 */
export function sanitizeAssetName(originalName: string): string {
  return todo(`sanitizeAssetName(${originalName})`);
}

/** `assets/<sha256[0:16]>-<sanitizeAssetName(originalName)>` (sha256 as lower-case hex). */
export function assetFileName(sha256: string, originalName: string): string {
  return todo(`assetFileName(${sha256}, ${originalName})`);
}

/** True for a project-relative path directly inside `assets/` with the content-address shape (no `..`, no `\\`, no subfolders). */
export function isAssetPath(file: string): boolean {
  return todo(`isAssetPath(${file})`);
}

/** Classify by MIME (and the `.sketch.png` file name convention). */
export function attachmentKind(a: { mime?: string; file?: string }): AttachmentKind {
  return todo(`attachmentKind(${a.file})`);
}

/** Whether a MIME type matches a hint's `accepts` patterns (`audio/*`, exact types; case-insensitive). No hint / no accepts → false. */
export function acceptsMime(hint: AttachmentHint | undefined, mime: string): boolean {
  return todo(`acceptsMime(${mime})`);
}

/** Default role for a new attachment: `embed` when the node type's hint says embed AND accepts the MIME type, else `reference`. */
export function defaultAttachmentRole(def: NodeTypeDef | null | undefined, mime: string): AttachmentRole {
  return todo(`defaultAttachmentRole(${mime})`);
}

/** A display name for a new attachment: `base` (file name without the hash prefix) made unique on the node with ` 2`, ` 3` … */
export function suggestAttachmentName(node: GraphNode, base: string): string {
  return todo(`suggestAttachmentName(${node.id}, ${base})`);
}

/** Append attachments to a node (names made unique with suggestAttachmentName). */
export function addAttachments(graph: GraphDoc, nodeId: string, items: Attachment[]): GraphDoc {
  return todo(`addAttachments(${nodeId}, ${items.length})`);
}

/** Change one attachment (by name): rename (kept unique; a clash → no-op), role, description, mime, or `file` (e.g. an edited sketch). */
export function updateAttachment(graph: GraphDoc, nodeId: string, name: string, patch: Partial<Attachment>): GraphDoc {
  return todo(`updateAttachment(${nodeId}, ${name}, ${Object.keys(patch).join(',')})`);
}

/** Remove one attachment (by name). The field is omitted when the list becomes empty. */
export function removeAttachment(graph: GraphDoc, nodeId: string, name: string): GraphDoc {
  return todo(`removeAttachment(${nodeId}, ${name})`);
}

/** Move an attachment to a new index within its node. */
export function moveAttachment(graph: GraphDoc, nodeId: string, name: string, toIndex: number): GraphDoc {
  return todo(`moveAttachment(${nodeId}, ${name}, ${toIndex})`);
}

/**
 * The node type to create for a file dropped on empty canvas: the first (sorted by name) non-special type
 * whose hint has role `embed` and accepts the MIME type, preferring `media/*` then `data/*`; `comment` when none.
 */
export function nodeTypeForMime(mime: string, nodeTypes: Record<string, NodeTypeDef>): string {
  return todo(`nodeTypeForMime(${mime}, ${Object.keys(nodeTypes).length})`);
}

/** Every asset referenced by the given graphs → where (graph, node id, attachment name), in graph/node order. */
export function referencedAssets(graphs: Record<string, GraphDoc>): Map<string, { graph: string; node: string; name: string }[]> {
  return todo(`referencedAssets(${Object.keys(graphs).length})`);
}

/** Files in `assets` that no graph references, sorted. */
export function unusedAssets(graphs: Record<string, GraphDoc>, assets: Record<string, AssetInfo>): string[] {
  return todo(`unusedAssets(${Object.keys(assets).length})`);
}
