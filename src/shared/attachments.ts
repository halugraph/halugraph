/**
 * Node attachments (M3, spec §12) — pure helpers and graph operations. No Node/DOM APIs.
 *
 * - Asset files are content-addressed: `assets/<sha256[0:16]>-<sanitized original name>`. A sketch made in
 *   the built-in sketch pad is a PNG whose sanitized name ends with `.sketch.png` (editable strokes in an
 *   iTXt chunk `halugraph-sketch`) — a PNG so that the agent's image viewer can see it.
 * - Operations are pure like §3.5: never mutate, return the SAME graph reference on a no-op / invalid
 *   request (unknown node, unknown attachment name, nothing changed), keep `extra`, keep other nodes shared.
 *   They act on the FIRST node with the given id (links resolve to it too). Attachment names are looked up
 *   by their key (an exact match wins).
 * - Attachment names are unique per node by their key — trimmed, NFC, ignoring case: the key the app runtime's
 *   `ctx.attachment(name)` matches with; one line; never empty.
 *
 * Asset names (`sanitizeAssetName`): NFC; the last path segment only; letters / marks / digits of any script,
 * `.`, `_`, `-` are kept, everything else becomes `-`; runs of `-` and of `.` collapse; `.`/`-` are trimmed;
 * the extension (the last `.xyz`, 1–16 letters/digits) is lower-cased; a leading dot is a dot file, not an
 * extension; "file" when nothing is left (`🎉.png` → `file.png`); Windows device names (CON, PRN, AUX, NUL,
 * COM0–9, LPT0–9, also before a dot) get a `_` prefix, as does `__proto__`; at most 80 characters AND
 * 200 UTF-8 bytes (so `<hash16>-<name>` stays far below the 255-byte file-name limit), keeping the
 * extension. Idempotent.
 *
 * Asset paths (`isAssetPath`) are checked STRICTLY because the agent and the server open these paths:
 * `assets/` + 16 lower-case hex + `-` + a name of letters / marks / digits / `.` / `_` / `-` that does not
 * start or end with `.` / `-`, has no `..`, and fits a file name (≤ 255 UTF-8 bytes). Anything else —
 * traversal, backslashes, absolute paths, subfolders, NUL / control / format characters (RTL overrides,
 * zero-width), spaces, `%` (percent-encoding is never decoded: `%2e%2e` is rejected as a plain `%`) — is not
 * an asset path.
 */
import { HASH_PREFIX, derivedAttachmentName, nameKey, oneLine, originalName, parseRole, uniqueAttachmentName } from './attachmentRules';
import { Draft } from './graphDraft';
import {
  ASSETS_DIR,
  SPECIAL_TYPES,
  type AssetInfo,
  type Attachment,
  type AttachmentHint,
  type AttachmentRole,
  type GraphDoc,
  type GraphNode,
  type NodeTypeDef,
} from './types';
import { compareStrings, getOwn } from './util';

/** What kind of viewer / thumbnail an attachment gets. `sketch` = a PNG named `*.sketch.png`. */
export type AttachmentKind = 'image' | 'sketch' | 'audio' | 'video' | 'text' | 'pdf' | 'other';

// ---------------------------------------------------------------------------
// asset names and paths
// ---------------------------------------------------------------------------

const MAX_NAME_CHARS = 80;
const MAX_NAME_BYTES = 200;
const MAX_FILE_NAME_BYTES = 255;
const EXTENSION = /\.([\p{L}\p{N}]{1,16})$/u;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

function utf8Length(s: string): number {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

/** The longest prefix of `s` (whole code points) with at most `chars` characters and `bytes` UTF-8 bytes. */
function truncate(s: string, chars: number, bytes: number): string {
  let out = '';
  let count = 0;
  let size = 0;
  for (const ch of s) {
    const b = utf8Length(ch);
    if (count + 1 > chars || size + b > bytes) break;
    out += ch;
    count++;
    size += b;
  }
  return out;
}

const trimSeparators = (s: string) => s.replace(/^[.-]+|[.-]+$/g, '');

/** Lower-case the extension of a sanitized name. */
function lowerExtension(name: string): string {
  const m = EXTENSION.exec(name);
  return m && m.index > 0 ? `${name.slice(0, m.index)}.${m[1].toLowerCase()}` : name;
}

/**
 * Sanitize an original file name for the content-addressed path: keep letters/digits (any script),
 * `.`, `_`, `-`; spaces and other characters become `-`; collapse repeats; trim `.`/`-`; lower-case the
 * extension; cap at 80 characters keeping the extension; "file" when nothing is left; never `__proto__`.
 * (Details in the module header: NFC, last path segment, Windows device names, a 200-byte cap.)
 */
export function sanitizeAssetName(originalName: string): string {
  // one pass is almost always final; a cut at the caps can leave a tail ("-.p") that the next pass reads
  // differently, so repeat to the fixed point (idempotence; converges in a few passes as names only shrink)
  let name = sanitizeOnce(typeof originalName === 'string' ? originalName : '');
  for (let i = 0; i < 8; i++) {
    const again = sanitizeOnce(name);
    if (again === name) break;
    name = again;
  }
  return name;
}

function sanitizeOnce(text: string): string {
  const segments = text.normalize('NFC').split(/[\\/]/).filter((s) => s !== '');
  let s = (segments[segments.length - 1] ?? '')
    .replace(/[^\p{L}\p{M}\p{N}._-]/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/[.-]+$/, '');
  let ext = '';
  const m = EXTENSION.exec(s);
  if (m && m.index > 0) {
    ext = m[1].toLowerCase();
    s = s.slice(0, m.index);
  }
  let stem = trimSeparators(s);
  if (stem === '') stem = 'file';
  if (WINDOWS_DEVICE.test(stem.split('.')[0]) || (stem === '__proto__' && ext === '')) stem = `_${stem}`;
  const suffix = ext ? `.${ext}` : '';
  stem = trimSeparators(truncate(stem, MAX_NAME_CHARS - suffix.length, MAX_NAME_BYTES - suffix.length));
  if (stem === '') stem = 'file';
  // a cut can leave a short ".xyz" tail on the stem, which a second pass would read as the extension
  return lowerExtension(`${stem}${suffix}`).normalize('NFC');
}

/** `assets/<sha256[0:16]>-<sanitizeAssetName(originalName)>` (sha256 as lower-case hex). Throws on a non-hex digest. */
export function assetFileName(sha256: string, originalName: string): string {
  const hash = typeof sha256 === 'string' ? sha256.toLowerCase() : '';
  if (!/^[0-9a-f]{16,}$/.test(hash)) throw new RangeError(`assetFileName: not a sha256 hex digest: ${JSON.stringify(sha256)}`);
  return `${ASSETS_DIR}/${hash.slice(0, 16)}-${sanitizeAssetName(originalName)}`;
}

const ASSET_PATH = /^assets\/[0-9a-f]{16}-(?![.-])[\p{L}\p{M}\p{N}._-]+$/u;

/** True for a project-relative path directly inside `assets/` with the content-address shape (no `..`, no `\\`, no subfolders). */
export function isAssetPath(file: string): boolean {
  if (typeof file !== 'string' || !ASSET_PATH.test(file)) return false;
  if (file.includes('..') || /[.-]$/.test(file)) return false;
  return utf8Length(file) - ASSETS_DIR.length - 1 <= MAX_FILE_NAME_BYTES;
}

// ---------------------------------------------------------------------------
// kinds, MIME types, roles
// ---------------------------------------------------------------------------

/** Lower-case `type/subtype` without parameters; "" for anything else. */
function essence(mime: unknown): string {
  if (typeof mime !== 'string') return '';
  return mime.split(';')[0].trim().toLowerCase();
}

const EXTENSION_KINDS: Record<string, AttachmentKind> = {};
for (const [kind, exts] of [
  ['image', 'png jpg jpeg gif webp svg bmp avif ico apng tif tiff heic'],
  ['audio', 'mp3 wav wave ogg oga opus flac m4a aac weba aif aiff'], // not mid / midi: a score, not a sound (kindOfMime)
  ['video', 'mp4 webm mov m4v ogv mkv avi'],
  ['pdf', 'pdf'],
  ['text', 'txt md markdown csv tsv json jsonl yaml yml toml xml html htm css js mjs ts tsx jsx glsl frag vert wgsl svelte vue ini log'],
] as [AttachmentKind, string][]) {
  for (const ext of exts.split(' ')) EXTENSION_KINDS[ext] = kind;
}

const TEXT_APPLICATION = new Set(['application/json', 'application/xml', 'application/javascript', 'application/x-javascript', 'application/ecmascript', 'application/x-yaml', 'application/yaml', 'application/toml', 'application/x-sh', 'application/sql', 'application/graphql']);

function kindOfMime(mime: string): AttachmentKind | undefined {
  if (mime === '' || mime === 'application/octet-stream') return undefined;
  const [type, subtype = ''] = mime.split('/');
  if (type === 'image') return 'image';
  // MIDI is a score the browser cannot play (no waveform / play button): a plain file
  if (type === 'audio') return /^(x-|sp-)?midi?$/.test(subtype) ? 'other' : 'audio';
  if (type === 'video') return 'video';
  if (type === 'text') return 'text';
  if (mime === 'application/pdf') return 'pdf';
  if (TEXT_APPLICATION.has(mime) || subtype.endsWith('+json') || subtype.endsWith('+xml')) return 'text';
  return 'other';
}

/** Classify by MIME (and the `.sketch.png` file name convention). */
export function attachmentKind(a: { mime?: string; file?: string }): AttachmentKind {
  const mime = essence(a?.mime);
  const name = typeof a?.file === 'string' ? originalName(a.file).toLowerCase() : '';
  if (name.endsWith('.sketch.png') && (mime === '' || mime === 'image/png' || mime === 'application/octet-stream')) return 'sketch';
  const byMime = kindOfMime(mime);
  if (byMime) return byMime;
  const ext = /\.([^.]+)$/.exec(name)?.[1];
  return (ext && getOwn(EXTENSION_KINDS, ext)) || 'other';
}

/** How specifically `pattern` matches `mime`: 2 exact, 1 `type/*`, 0 `*` / `*\/*`, -1 no match. */
function matchRank(pattern: string, mime: string): number {
  const p = essence(pattern);
  if (p === '*' || p === '*/*') return 0;
  if (p.endsWith('/*') && p.length > 2) return mime.startsWith(p.slice(0, -1)) ? 1 : -1;
  return p === mime ? 2 : -1;
}

/** Best match rank of a hint for a MIME type (-1: not accepted). */
function acceptRank(hint: AttachmentHint | undefined, mime: string): number {
  const m = essence(mime);
  if (!/^[^/\s]+\/[^/\s]+$/.test(m) || !Array.isArray(hint?.accepts)) return -1;
  let best = -1;
  for (const pattern of hint.accepts) if (typeof pattern === 'string') best = Math.max(best, matchRank(pattern, m));
  return best;
}

/** Whether a MIME type matches a hint's `accepts` patterns (`audio/*`, exact types; case-insensitive). No hint / no accepts → false. */
export function acceptsMime(hint: AttachmentHint | undefined, mime: string): boolean {
  return acceptRank(hint, mime) >= 0;
}

/** Default role for a new attachment: `embed` when the node type's hint says embed AND accepts the MIME type, else `reference`. */
export function defaultAttachmentRole(def: NodeTypeDef | null | undefined, mime: string): AttachmentRole {
  const hint = def?.attachments;
  return hint?.role === 'embed' && acceptsMime(hint, mime) ? 'embed' : 'reference';
}

// ---------------------------------------------------------------------------
// names and ops
// ---------------------------------------------------------------------------

function takenNames(list: readonly Attachment[] | undefined): Set<string> {
  return new Set((list ?? []).map((a) => nameKey(a.name)));
}

/** A display name for a new attachment: `base` (file name without the hash prefix) made unique on the node with ` 2`, ` 3` … (before the extension). */
export function suggestAttachmentName(node: GraphNode, base: string): string {
  const clean = oneLine(typeof base === 'string' ? base : '').replace(/^assets\//, '').replace(HASH_PREFIX, '');
  return uniqueAttachmentName(clean, takenNames(node?.attachments));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Index of the attachment called `name` (exact match first, then case-insensitive), or -1. */
function findAttachment(list: readonly Attachment[], name: string): number {
  if (typeof name !== 'string') return -1;
  const exact = list.findIndex((a) => a.name === name);
  if (exact >= 0) return exact;
  const key = nameKey(name.trim());
  return list.findIndex((a) => nameKey(a.name) === key);
}

/** Replace the attachment list of the first node `nodeId` (an empty list removes the field). */
function withAttachments(graph: GraphDoc, nodeId: string, change: (list: readonly Attachment[], node: GraphNode) => Attachment[] | null): GraphDoc {
  const d = new Draft(graph);
  const i = d.indexOf(nodeId);
  if (i < 0) return graph;
  const node = d.nodes[i];
  const next = change(node.attachments ?? [], node);
  if (next === null) return graph;
  const { attachments: _old, ...rest } = node;
  d.replaceAt(i, next.length ? { ...rest, attachments: next } : rest);
  return d.finish();
}

function copyExtra(extra: unknown): Record<string, unknown> | undefined {
  return isRecord(extra) && Object.keys(extra).length ? (JSON.parse(JSON.stringify(extra)) as Record<string, unknown>) : undefined;
}

/** Append attachments to a node (names made unique with suggestAttachmentName). Items without a `file` are skipped. */
export function addAttachments(graph: GraphDoc, nodeId: string, items: Attachment[]): GraphDoc {
  if (!Array.isArray(items)) return graph;
  return withAttachments(graph, nodeId, (list) => {
    const taken = takenNames(list);
    const counters = new Map<string, number>();
    const added: Attachment[] = [];
    for (const item of items) {
      if (!isRecord(item) || typeof item.file !== 'string' || item.file.trim() === '') continue;
      const file = item.file.trim();
      const wanted = typeof item.name === 'string' ? oneLine(item.name) : '';
      const name = wanted ? uniqueAttachmentName(wanted, taken, counters) : derivedAttachmentName(file, taken, counters);
      taken.add(nameKey(name));
      const a: Attachment = { file, name, role: parseRole(item.role) ?? 'reference' };
      if (typeof item.mime === 'string') a.mime = item.mime;
      if (typeof item.description === 'string') a.description = item.description;
      const extra = copyExtra(item.extra);
      if (extra) a.extra = extra;
      added.push(a);
    }
    return added.length ? [...list, ...added] : null;
  });
}

/** Change one attachment (by name): rename (kept unique; a clash → no-op), role, description, mime, or `file` (e.g. an edited sketch). */
export function updateAttachment(graph: GraphDoc, nodeId: string, name: string, patch: Partial<Attachment>): GraphDoc {
  if (!isRecord(patch)) return graph;
  return withAttachments(graph, nodeId, (list) => {
    const at = findAttachment(list, name);
    if (at < 0) return null;
    const next: Attachment = { ...list[at] };
    const has = (key: keyof Attachment) => Object.prototype.hasOwnProperty.call(patch, key);
    if (typeof patch.name === 'string' && oneLine(patch.name) !== '') {
      const newName = oneLine(patch.name);
      if (newName === '__proto__' || list.some((a, i) => i !== at && nameKey(a.name) === nameKey(newName))) return null;
      next.name = newName;
    }
    const role = parseRole(patch.role);
    if (role) next.role = role;
    if (typeof patch.file === 'string' && patch.file.trim() !== '') next.file = patch.file.trim();
    for (const key of ['mime', 'description'] as const) {
      if (!has(key)) continue;
      const v = patch[key];
      if (typeof v === 'string' && !(key === 'description' && v === '')) next[key] = v;
      else if (v === undefined || v === '') delete next[key];
    }
    if (has('extra')) {
      const extra = copyExtra(patch.extra);
      if (extra) next.extra = extra;
      else delete next.extra;
    }
    const out = [...list];
    out[at] = next;
    return out;
  });
}

/** Remove one attachment (by name). The field is omitted when the list becomes empty. */
export function removeAttachment(graph: GraphDoc, nodeId: string, name: string): GraphDoc {
  return withAttachments(graph, nodeId, (list) => {
    const at = findAttachment(list, name);
    return at < 0 ? null : list.filter((_, i) => i !== at);
  });
}

/** Move an attachment to a new index within its node (an index outside the list → no-op). */
export function moveAttachment(graph: GraphDoc, nodeId: string, name: string, toIndex: number): GraphDoc {
  return withAttachments(graph, nodeId, (list) => {
    const at = findAttachment(list, name);
    if (at < 0 || !Number.isInteger(toIndex) || toIndex < 0 || toIndex >= list.length || toIndex === at) return null;
    const out = [...list];
    const [moved] = out.splice(at, 1);
    out.splice(toIndex, 0, moved);
    return out;
  });
}

// ---------------------------------------------------------------------------
// project level
// ---------------------------------------------------------------------------

function tier(type: string): number {
  return type.startsWith('media/') ? 0 : type.startsWith('data/') ? 1 : 2;
}

/**
 * The node type to create for a file dropped on empty canvas: the first (sorted by name) non-special type
 * whose hint has role `embed` and accepts the MIME type, preferring `media/*` then `data/*`; `comment` when none.
 * Within a tier the more specific pattern wins (an exact type over `type/*`). A catch-all pattern (`*` /
 * `*\/*`) never claims a drop: it lets a type accept any embed (no attachment-role-mismatch) while "anything
 * else" still becomes a `comment` holding the file as a reference (spec §12).
 */
export function nodeTypeForMime(mime: string, nodeTypes: Record<string, NodeTypeDef>): string {
  let best: { type: string; tier: number; rank: number } | null = null;
  for (const type of Object.keys(nodeTypes ?? {}).sort(compareStrings)) {
    if ((SPECIAL_TYPES as readonly string[]).includes(type)) continue;
    const hint = getOwn(nodeTypes, type)?.attachments;
    if (hint?.role !== 'embed') continue;
    const rank = acceptRank(hint, mime);
    if (rank < 1) continue; // a catch-all (`*/*`) accepts any embed but never claims a drop (anything else → comment)
    const t = tier(type);
    if (!best || t < best.tier || (t === best.tier && rank > best.rank)) best = { type, tier: t, rank };
  }
  return best ? best.type : 'comment';
}

/**
 * Every asset referenced by the given graphs → where (graph, node id, attachment name), in graph/node order
 * (graphs sorted by name). Only valid asset paths (isAssetPath) are listed — anything else is reported by
 * the validator (`invalid-attachment-path`) and must never be opened.
 */
export function referencedAssets(graphs: Record<string, GraphDoc>): Map<string, { graph: string; node: string; name: string }[]> {
  const out = new Map<string, { graph: string; node: string; name: string }[]>();
  for (const graph of Object.keys(graphs ?? {}).sort(compareStrings)) {
    for (const node of getOwn(graphs, graph)?.nodes ?? []) {
      for (const a of node.attachments ?? []) {
        if (!isAssetPath(a.file)) continue;
        let refs = out.get(a.file);
        if (!refs) out.set(a.file, (refs = []));
        refs.push({ graph, node: node.id, name: a.name });
      }
    }
  }
  return out;
}

/**
 * Compare key of an asset path that errs on the side of "the same file": NFC and lower case (what macOS /
 * Windows file systems treat alike). Used wherever "is this file used?" decides a deletion (unusedAssets,
 * the server's cleanup and save).
 */
export function looseAssetKey(file: string): string {
  return file.normalize('NFC').toLowerCase();
}

/**
 * Files in `assets` that no graph references, sorted. Conservative, because "Clean up unused attachments"
 * deletes these: a file referenced in another Unicode form (NFD) or case counts as used, since a
 * normalization- / case-insensitive file system opens it through that reference.
 */
export function unusedAssets(graphs: Record<string, GraphDoc>, assets: Record<string, AssetInfo>): string[] {
  const used = new Set([...referencedAssets(graphs).keys()].map(looseAssetKey));
  return Object.keys(assets ?? {})
    .filter((f) => !used.has(looseAssetKey(f)))
    .sort(compareStrings);
}
