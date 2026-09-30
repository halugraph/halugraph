/**
 * Attachment actions shared by the Inspector, the canvas, the viewer and the sketch pad (M3, spec §12).
 *
 * CONTRACT STUB written by the coordinator: signatures are fixed for the parallel M3 engineers; the
 * attachments-UI engineer replaces every body (test-first). Semantics:
 *
 * - Uploads go to `PUT /api/assets?name=` (raw bytes, `application/octet-stream` unless the file's own type
 *   is not CORS-safelisted) through `api.uploadAsset` in api/client.ts.
 * - Graph edits go through store.updateGraph with the pure ops from src/shared/attachments.ts; one user
 *   gesture = ONE undo step (e.g. dropping 3 files = one step). Uploading happens first; a failed upload
 *   changes nothing and notifies (the error + hint).
 * - Roles default via defaultAttachmentRole(node type def, mime) unless opts.role is given.
 */
import type { AssetUploadResponse } from '../../shared/api';
import type { Attachment, AttachmentRole, Position } from '../../shared/types';

const todo = (what: string): never => {
  throw new Error(`${what}: not implemented yet (M3 in progress)`);
};

export interface AttachOptions {
  role?: AttachmentRole;
  /** Display name for a single file (default: the file's name). */
  name?: string;
  description?: string;
}

/** URL the UI uses to show / play an asset: `/api/assets/<file name>` (the part after `assets/`, URI-encoded). */
export function assetUrl(file: string): string {
  return todo(`assetUrl(${file})`);
}

/** Upload one blob; `name` is the original file name (used for the content-addressed name). */
export async function uploadAsset(blob: Blob, name: string): Promise<AssetUploadResponse> {
  return todo(`uploadAsset(${name}, ${blob.size})`);
}

/** Upload files and attach them to a node as one undo step; resolves with the attachments added. */
export async function attachFiles(graph: string, nodeId: string, files: readonly File[], opts?: AttachOptions): Promise<Attachment[]> {
  return todo(`attachFiles(${graph}, ${nodeId}, ${files.length}, ${JSON.stringify(opts ?? {})})`);
}

/** Replace an attachment's file (e.g. an edited sketch) keeping its name, role and description; one undo step. */
export async function replaceAttachmentFile(graph: string, nodeId: string, name: string, blob: Blob, fileName: string): Promise<Attachment> {
  return todo(`replaceAttachmentFile(${graph}, ${nodeId}, ${name}, ${fileName}, ${blob.size})`);
}

/**
 * Files dropped on empty canvas: upload, then create one node per file at `position` (offset for several)
 * with the type from nodeTypeForMime and the file attached (embed where accepted, else reference on a
 * comment); one undo step; resolves with the new node ids (selected by the caller).
 * `asReference: true` (an image pasted with nothing selected): always a `comment` node holding the file as
 * a reference — "a sticky with a screenshot".
 */
export async function createNodesForFiles(graph: string, files: readonly File[], position: Position, opts?: { asReference?: boolean }): Promise<string[]> {
  return todo(`createNodesForFiles(${graph}, ${files.length}, ${position.x},${position.y}, ${opts?.asReference ?? false})`);
}

/** The files of a drop / paste (DataTransfer.files, plus clipboard items of kind 'file'); [] when none. */
export function filesFromDataTransfer(dt: DataTransfer | null | undefined): File[] {
  return todo(`filesFromDataTransfer(${dt ? 'dt' : 'null'})`);
}

/** Whether a drag carries OS files (types include "Files") — for drop-target highlighting during dragover. */
export function dragHasFiles(dt: DataTransfer | null | undefined): boolean {
  return todo(`dragHasFiles(${dt ? 'dt' : 'null'})`);
}
