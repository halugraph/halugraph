/**
 * Attachment actions shared by the Inspector, the canvas, the viewer and the sketch pad (M3, spec §12).
 *
 * - Uploads go to `PUT /api/assets?name=` (raw bytes, `application/octet-stream` unless the file's own type
 *   is not CORS-safelisted) through `api.uploadAsset` in api/client.ts. Every upload is tracked with byte
 *   progress in `attachments/uploads.ts` (the attachments host shows a progress card for slow ones) and
 *   merged into `store.assets` as soon as it is stored (`noteAssets`), so the new attachment never flashes
 *   as `missing-attachment`.
 * - Graph edits go through store.updateGraph with the pure ops from src/shared/attachments.ts; one user
 *   gesture = ONE undo step (e.g. dropping 3 files = one step). Uploading happens first; a failed upload
 *   changes nothing for that file and notifies (the error + hint). The files that did upload are attached.
 * - Roles default via defaultAttachmentRole(node type def, mime) unless opts.role is given.
 * - Errors: `attachFiles` / `createNodesForFiles` never reject (they notify and resolve with what was
 *   done, possibly []), so fire-and-forget callers are safe. `uploadAsset` and `replaceAttachmentFile`
 *   reject (`replaceAttachmentFile` after notifying), so the sketch pad can stay open on a failure.
 * - Files above BIG_ATTACHMENT_BYTES (10 MB) get a warning toast: every version stays in git history.
 * - Each of attachFiles / replaceAttachmentFile / createNodesForFiles is an *asset gesture*
 *   (store.beginAssetGesture): files it brings into `assets` are pending until its attach lands, so the
 *   Problems panel never flashes them as `unused-asset` and clean-up never offers them.
 */
import type { AssetUploadResponse } from '../../shared/api';
import {
  COMMENT_TYPE,
  addAttachments,
  addNode,
  createNode,
  isMap,
  defaultAttachmentRole,
  nodeTypeForMime,
  updateAttachment,
  type Attachment,
  type AttachmentRole,
  type GraphDoc,
  type GraphNode,
  type NodeTypeDef,
  type Position,
} from '../../shared';
import { api, ApiRequestError } from '../api/client';
import { BIG_ATTACHMENT_BYTES, formatBytes } from '../attachments/model';
import { typeDefIn } from './mapRules';
import { COMMENT_MIN_SIZE } from '../editors/graph/convert';
import { beginUpload, endUpload, progressUpload } from '../attachments/uploads';
import { useStore } from './store';
import { notify } from './ui';
import { say } from '../brand';

export interface AttachOptions {
  role?: AttachmentRole;
  /** Display name for a single file (default: the file's name). */
  name?: string;
  description?: string;
}

/** Uploads running at the same time for one gesture. */
const UPLOAD_CONCURRENCY = 3;
/** Grid of nodes created for several dropped files: columns and spacing (flow px). */
const DROP_COLUMNS = 4;
const DROP_DX = 260;
const DROP_DY = 180;

/** URL the UI uses to show / play an asset: `/api/assets/<file name>` (the part after `assets/`, URI-encoded). */
export function assetUrl(file: string): string {
  return api.assetFileUrl(file);
}

/** Upload one blob; `name` is the original file name (used for the content-addressed name). */
export async function uploadAsset(blob: Blob, name: string): Promise<AssetUploadResponse> {
  return track(blob, name, undefined);
}

/** Largest file the server takes (`ProjectInfo.maxAttachmentBytes`), when it says so. */
function uploadLimit(): number | undefined {
  const max = useStore.getState().server?.project.maxAttachmentBytes;
  return typeof max === 'number' && Number.isFinite(max) && max > 0 ? max : undefined;
}

/** The server's 413, before sending a byte: a file over the limit is refused locally. */
function tooBig(size: number, max: number): ApiRequestError {
  return new ApiRequestError(413, {
    error: `the file (${formatBytes(size)}) is larger than the attachment limit of ${formatBytes(max)}`,
    hint: say('Attach a smaller file (compress the audio / video, scale the image down), or start halugraph with a higher limit: --max-attachment-mb <n> (or HALUGRAPH_MAX_ATTACHMENT_MB).'),
  });
}

/** Whether an upload failed because the user cancelled it (no error toast for those). */
function isCancelled(e: unknown): boolean {
  return e instanceof ApiRequestError && e.aborted;
}

async function track(blob: Blob, name: string, target: { graph: string; nodeId: string } | undefined): Promise<AssetUploadResponse> {
  const max = uploadLimit();
  if (max !== undefined && blob.size > max) throw tooBig(blob.size, max);
  const abort = new AbortController();
  const id = beginUpload(name, blob.size, target, abort);
  try {
    const res = await api.uploadAsset(blob, name, { onProgress: (loaded, total) => progressUpload(id, loaded, total), signal: abort.signal });
    useStore.getState().noteAssets([res]);
    return res;
  } finally {
    endUpload(id);
  }
}

function errorText(e: unknown): string {
  const err = e instanceof Error ? e : new Error(String(e));
  const hint: unknown = (err as Error & { hint?: unknown }).hint;
  return typeof hint === 'string' && hint ? `${err.message}\n${hint}` : err.message || 'upload failed';
}

function notifyFailures(failures: { name: string; error: unknown }[]): void {
  if (failures.length === 0) return;
  if (failures.length === 1) {
    notify(`“${failures[0].name}” could not be attached: ${errorText(failures[0].error)}`, 'error', { title: 'Attachment not added' });
    return;
  }
  const lines = failures.map((f) => `• ${f.name}: ${errorText(f.error).split('\n')[0]}`);
  const hint = errorText(failures[0].error).split('\n').slice(1).join('\n');
  notify(`${failures.length} files could not be attached:\n${lines.join('\n')}${hint ? `\n${hint}` : ''}`, 'error', { title: 'Attachments not added' });
}

function warnBig(done: readonly { res: AssetUploadResponse; name: string }[]): void {
  const big = done.filter((d) => d.res.size > BIG_ATTACHMENT_BYTES);
  if (big.length === 0) return;
  const what = big.length === 1 ? `“${big[0].name}” is ${formatBytes(big[0].res.size)}` : `${big.length} files are over ${formatBytes(BIG_ATTACHMENT_BYTES)}`;
  notify(`${what}. Every version of an attachment stays in the project’s git history, so big files make it grow — consider Git LFS (see the Attachments docs).`, 'warning', {
    title: 'Big attachment',
  });
}

type Uploaded = { file: File; name: string; res: AssetUploadResponse };

/** Upload `files` (a few at a time), in order; failures are collected, not thrown. */
async function uploadAll(files: readonly File[], target?: { graph: string; nodeId: string }): Promise<{ done: Uploaded[]; failures: { name: string; error: unknown }[] }> {
  const results: ({ ok: true; value: Uploaded } | { ok: false; name: string; error: unknown })[] = new Array(files.length);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const i = next++;
      const file = files[i];
      const name = file.name || 'file';
      try {
        results[i] = { ok: true, value: { file, name, res: await track(file, name, target) } };
      } catch (error) {
        results[i] = { ok: false, name, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, files.length) }, worker));
  const done: Uploaded[] = [];
  const failures: { name: string; error: unknown }[] = [];
  for (const r of results) {
    if (r.ok) done.push(r.value);
    else if (!isCancelled(r.error)) failures.push({ name: r.name, error: r.error });
  }
  return { done, failures };
}

function findNode(graph: string, nodeId: string): { doc: GraphDoc; node: GraphNode; def: NodeTypeDef | undefined } | null {
  const s = useStore.getState();
  if (!Object.hasOwn(s.graphs, graph)) return null;
  const doc = s.graphs[graph].doc;
  const node = doc.nodes.find((n) => n.id === nodeId);
  if (!node) return null;
  const def = typeDefIn(s, doc, node.type);
  return { doc, node, def };
}

function goneMessage(graph: string, nodeId: string): string {
  return `The node “${nodeId}” is no longer in graph “${graph}”, so the file was not attached. It stays in assets/ until you clean up unused attachments.`;
}

/** Upload files and attach them to a node as one undo step; resolves with the attachments added. */
export async function attachFiles(graph: string, nodeId: string, files: readonly File[], opts: AttachOptions = {}): Promise<Attachment[]> {
  if (files.length === 0) return [];
  if (!findNode(graph, nodeId)) {
    notify(goneMessage(graph, nodeId), 'warning', { title: 'Attachment not added' });
    return [];
  }
  return inAssetGesture(() => attachUploaded(graph, nodeId, files, opts));
}

/**
 * Run an upload-then-attach gesture: the files it uploads are pending (not `unused-asset`, not offered
 * for clean-up) until it has finished — the attach lands at its end (store.beginAssetGesture).
 */
async function inAssetGesture<T>(run: () => Promise<T>): Promise<T> {
  const end = useStore.getState().beginAssetGesture();
  try {
    return await run();
  } finally {
    end();
  }
}

async function attachUploaded(graph: string, nodeId: string, files: readonly File[], opts: AttachOptions): Promise<Attachment[]> {
  const { done, failures } = await uploadAll(files, { graph, nodeId });
  notifyFailures(failures);
  if (done.length === 0) return [];
  // The graph may have changed while uploading: look the node up again.
  const found = findNode(graph, nodeId);
  if (!found) {
    notify(goneMessage(graph, nodeId), 'warning', { title: 'Attachment not added' });
    return [];
  }
  const items: Attachment[] = done.map((d) => ({
    file: d.res.file,
    name: (files.length === 1 && opts.name?.trim()) || d.name,
    role: opts.role ?? defaultAttachmentRole(found.def, d.res.mime),
    mime: d.res.mime,
    ...(opts.description?.trim() ? { description: opts.description } : {}),
  }));
  const before = found.node.attachments ?? [];
  useStore.getState().updateGraph(graph, (g) => addAttachments(g, nodeId, items));
  const after = findNode(graph, nodeId)?.node.attachments ?? [];
  const added = after.length > before.length ? after.slice(before.length) : [];
  warnBig(done);
  return added;
}

/** Replace an attachment's file (e.g. an edited sketch) keeping its name, role and description; one undo step. */
export async function replaceAttachmentFile(graph: string, nodeId: string, name: string, blob: Blob, fileName: string): Promise<Attachment> {
  return inAssetGesture(() => replaceUploaded(graph, nodeId, name, blob, fileName));
}

async function replaceUploaded(graph: string, nodeId: string, name: string, blob: Blob, fileName: string): Promise<Attachment> {
  const lower = name.toLowerCase();
  const current = () => findNode(graph, nodeId)?.node.attachments?.find((a) => a.name.toLowerCase() === lower);
  const fail = (message: string): never => {
    notify(message, 'error', { title: 'Attachment not replaced' });
    throw new Error(message);
  };
  if (!current()) fail(`“${name}” is no longer attached to “${nodeId}”.`);
  let res: AssetUploadResponse;
  try {
    res = await track(blob, fileName || name, { graph, nodeId });
  } catch (e) {
    if (!isCancelled(e)) notify(`“${fileName || name}” could not be uploaded: ${errorText(e)}`, 'error', { title: 'Attachment not replaced' });
    throw e;
  }
  const att = current();
  if (!att) return fail(`“${name}” was removed from “${nodeId}” while uploading; the new file stays in assets/ until you clean up unused attachments.`);
  if (att.file !== res.file || att.mime !== res.mime) {
    useStore.getState().updateGraph(graph, (g) => updateAttachment(g, nodeId, att.name, { file: res.file, mime: res.mime }));
  }
  warnBig([{ res, name: fileName || name }]);
  return current() ?? { ...att, file: res.file, mime: res.mime };
}

/**
 * Files dropped on empty canvas: upload, then create one node per file at `position` (offset for several)
 * with the type from nodeTypeForMime and the file attached (embed where accepted, else reference on a
 * comment); one undo step; resolves with the new node ids (selected by the caller).
 * *(maps)* On a map every file becomes a comment. `asReference: true` (an image pasted with nothing selected): always a `comment` node holding the file as
 * a reference — "a sticky with a screenshot".
 */
export async function createNodesForFiles(graph: string, files: readonly File[], position: Position, opts: { asReference?: boolean } = {}): Promise<string[]> {
  if (files.length === 0 || !Object.hasOwn(useStore.getState().graphs, graph)) return [];
  return inAssetGesture(() => createNodesUploaded(graph, files, position, opts));
}

async function createNodesUploaded(graph: string, files: readonly File[], position: Position, opts: { asReference?: boolean }): Promise<string[]> {
  const { done, failures } = await uploadAll(files);
  notifyFailures(failures);
  const s = useStore.getState();
  if (done.length === 0 || !Object.hasOwn(s.graphs, graph)) return [];
  const defs = Object.fromEntries(Object.entries(s.nodeTypes).map(([n, d]) => [n, d.doc]));
  const sticky = opts.asReference || isMap(s.graphs[graph].doc);
  const taken = new Set(s.graphs[graph].doc.nodes.map((n) => n.id));
  const nodes: GraphNode[] = done.map((d, i) => {
    const type = sticky ? COMMENT_TYPE : nodeTypeForMime(d.res.mime, defs);
    const def = Object.hasOwn(defs, type) ? defs[type] : undefined;
    const at = { x: position.x + (i % DROP_COLUMNS) * DROP_DX, y: position.y + Math.floor(i / DROP_COLUMNS) * DROP_DY };
    const node = createNode(type, def, { existingIds: taken, position: at });
    taken.add(node.id);
    const role: AttachmentRole = type === COMMENT_TYPE ? 'reference' : defaultAttachmentRole(def, d.res.mime);
    node.attachments = [{ file: d.res.file, name: d.name.trim() || 'file', role, mime: d.res.mime }];
    const size = sticky ? stickySize(d.res.width, d.res.height) : undefined;
    if (size) node.size = size;
    return node;
  });
  useStore.getState().updateGraph(graph, (g) => nodes.reduce((acc, n) => addNode(acc, n), g));
  const now = new Set(useStore.getState().graphs[graph]?.doc.nodes.map((n) => n.id) ?? []);
  warnBig(done);
  return nodes.map((n) => n.id).filter((id) => now.has(id));
}

/** Longest side of the picture in a new screenshot sticky (flow px), and the sticky's padding around it. */
const STICKY_IMAGE_MAX = 320;
const STICKY_PAD = 6;

/**
 * Size of a new "sticky with a screenshot" so the picture fits without letterboxing: the long side is
 * STICKY_IMAGE_MAX (never upscaled), plus the sticky's padding, at least the minimum comment size.
 * undefined when the dimensions are unknown (the default comment size is used).
 */
function stickySize(width: number | undefined, height: number | undefined): { width: number; height: number } | undefined {
  if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined;
  const scale = Math.min(STICKY_IMAGE_MAX / width, STICKY_IMAGE_MAX / height, 1);
  return {
    width: Math.max(COMMENT_MIN_SIZE.width, Math.round(width * scale) + 2 * STICKY_PAD),
    height: Math.max(COMMENT_MIN_SIZE.height, Math.round(height * scale) + 2 * STICKY_PAD),
  };
}

/** The files of a drop / paste (DataTransfer.files, plus clipboard items of kind 'file'); [] when none. */
export function filesFromDataTransfer(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return [];
  const files = dt.files ? Array.from(dt.files) : [];
  if (files.length > 0) return files;
  // Some pastes only expose their files as items (and `files` then is empty).
  const out: File[] = [];
  for (const item of dt.items ? Array.from(dt.items) : []) {
    if (item.kind !== 'file') continue;
    const f = item.getAsFile();
    if (f) out.push(f);
  }
  return out;
}

/** Whether a drag carries OS files (types include "Files") — for drop-target highlighting during dragover. */
export function dragHasFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt || !dt.types) return false;
  return Array.from(dt.types).includes('Files');
}
