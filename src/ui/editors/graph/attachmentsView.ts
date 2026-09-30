/**
 * What the canvas shows of a node's attachments (M3, spec §12 Canvas): the paperclip badge, the
 * thumbnail (first image or sketch), inline audio rows, drop targets for OS files. Pure helpers,
 * memoized per attachments array so node components get stable values.
 */
import { attachmentKind, type AssetInfo, type Attachment, type AttachmentRole } from '../../../shared';
import { formatDuration as formatSharedDuration } from '../../attachments/duration';

/** Audio attachments that get an inline play row on a node (the rest are counted). */
export const MAX_INLINE_AUDIO = 2;

/** How many names the badge tooltip / screen-reader summary lists before "and N more". */
const SUMMARY_NAMES = 5;

export interface CanvasAttachmentView {
  count: number;
  /** First image or sketch — the node's thumbnail, a comment's main content. */
  visual: Attachment | null;
  /** Audio attachments with an inline play button (at most MAX_INLINE_AUDIO). */
  audios: Attachment[];
  /** Further audio attachments not shown inline. */
  moreAudios: number;
}

const EMPTY: CanvasAttachmentView = Object.freeze({ count: 0, visual: null, audios: [], moreAudios: 0 }) as CanvasAttachmentView;
const views = new WeakMap<readonly Attachment[], CanvasAttachmentView>();

/** The canvas view of a node's attachments (the same object for the same list). */
export function canvasAttachmentView(list: readonly Attachment[] | undefined): CanvasAttachmentView {
  if (!list || list.length === 0) return EMPTY;
  const hit = views.get(list);
  if (hit) return hit;
  let visual: Attachment | null = null;
  const audios: Attachment[] = [];
  let audioCount = 0;
  for (const a of list) {
    const kind = attachmentKind({ mime: a.mime?.toLowerCase(), file: a.file });
    if (!visual && (kind === 'image' || kind === 'sketch')) visual = a;
    if (kind === 'audio') {
      audioCount++;
      if (audios.length < MAX_INLINE_AUDIO) audios.push(a);
    }
  }
  const view: CanvasAttachmentView = { count: list.length, visual, audios, moreAudios: audioCount - audios.length };
  views.set(list, view);
  return view;
}

/** Long form of a role (menus, tooltips). */
export function roleLabel(role: AttachmentRole): string {
  return role === 'embed' ? 'embedded in the app' : 'reference for the agent';
}

/** The display name of an attachment (its file name without the hash prefix when it has none). */
export function attachmentDisplayName(a: Attachment): string {
  const name = a.name?.trim();
  if (name) return name;
  const base = a.file.slice(a.file.lastIndexOf('/') + 1);
  return base.replace(/^[0-9a-f]{16}-/, '') || base;
}

/** "2 attachments: layout (reference), kick (embed)" — badge label and screen-reader text. */
export function attachmentSummary(list: readonly Attachment[]): string {
  if (list.length === 0) return 'No attachments';
  const names = list.slice(0, SUMMARY_NAMES).map((a) => `${attachmentDisplayName(a)} (${a.role === 'embed' ? 'embed' : 'reference'})`);
  const more = list.length - names.length;
  return `${list.length} attachment${list.length === 1 ? '' : 's'}: ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** The shared duration text ("0.8 s", "0:05", "1:02:03"; attachments/duration.ts); '' when unknown. */
export function formatDuration(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec) || sec < 0) return '';
  return formatSharedDuration(sec);
}

/** Server facts (size, dimensions, duration) of an asset file from `store.assets` (keyed by project path). */
export function assetInfoOf(assets: Readonly<Record<string, AssetInfo>> | null | undefined, file: string): AssetInfo | undefined {
  return assets && Object.hasOwn(assets, file) ? assets[file] : undefined;
}

/** Identity of one inline audio player (one plays at a time across the app). */
export function audioKey(graph: string, nodeId: string, name: string): string {
  return JSON.stringify([graph, nodeId, name]);
}

/** Where files dragged over `target` would go: a node (attach), the canvas (create nodes), or nowhere. */
export type FileDropTarget = { kind: 'node'; nodeId: string } | { kind: 'canvas' };

/** The file drop target under an element of the canvas root (panels, minimap and controls are not targets). */
export function fileDropTargetAt(target: Element | null, root: Element): FileDropTarget | null {
  if (!target || !root.contains(target)) return null;
  const node = target.closest<HTMLElement>('.react-flow__node');
  if (node && root.contains(node) && node.dataset.id) return { kind: 'node', nodeId: node.dataset.id };
  if (target.closest('.react-flow__panel, .react-flow__controls, .react-flow__minimap')) return null;
  return { kind: 'canvas' };
}
