/**
 * Attachment commands (palette / menus, spec §12): attach a file, record audio, take a photo or sketch
 * for the selected node, and "Clean up unused attachments…". Registered in commands/builtin.ts.
 */
import { unusedAssets, type AssetInfo, type GraphDoc } from '../../shared';
import type { AssetCleanupResponse } from '../../shared/api';
import { api, ApiRequestError } from '../api/client';
import { attachFiles } from '../state/attachments';
import { emitUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { notify, showDialog } from '../state/ui';
import { openCapture } from './capture/captureState';
import { formatBytes } from './model';
import { pickFiles } from './pickFiles';
import { useUploads } from './uploads';

/** The node attachment commands act on: exactly one selected node of the active (else selected) graph. */
export function attachmentTarget(): { graph: string; nodeId: string } | null {
  const s = useStore.getState();
  const graph = s.activeGraph ?? s.selection.graph;
  if (!graph || s.selection.graph !== graph || s.selection.nodes.length !== 1 || !Object.hasOwn(s.graphs, graph)) return null;
  const nodeId = s.selection.nodes[0];
  return s.graphs[graph].doc.nodes.some((n) => n.id === nodeId) ? { graph, nodeId } : null;
}

/** Pick files and attach them to a node (one undo step). */
export async function attachFromPicker(graph: string, nodeId: string): Promise<void> {
  const files = await pickFiles({ multiple: true });
  if (files.length > 0) await attachFiles(graph, nodeId, files);
}

/** Commands for the selected node (the `when` of each is attachmentTarget() !== null). */
export function runForSelected(what: 'file' | 'audio' | 'photo' | 'sketch'): Promise<void> | void {
  const t = attachmentTarget();
  if (!t) return;
  if (what === 'file') return attachFromPicker(t.graph, t.nodeId);
  if (what === 'sketch') {
    emitUiEvent('openSketch', { graph: t.graph, nodeId: t.nodeId });
    return;
  }
  openCapture(what, t.graph, t.nodeId);
}

const cell = (v: string) => v.replace(/\s*[\r\n]+\s*/g, ' ').replace(/\|/g, '\\|');
const codeCell = (v: string) => {
  const c = cell(v);
  const longest = Math.max(0, ...(c.match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(longest + 1);
  return longest > 0 ? `${fence} ${c} ${fence}` : `${fence}${c}${fence}`;
};

/** Rows of the cleanup dialog before "…and N more". */
const LIST_LIMIT = 50;

/**
 * "Clean up unused attachments…": list the files in assets/ that neither a saved graph (the server's
 * `referencedBy`) nor an open, possibly unsaved graph references — decided with `unusedAssets` from
 * src/shared/attachments (conservative: a reference in another Unicode form or case counts as used) —
 * and no running upload-then-attach gesture brought in (pending). Confirm, check the open graphs AGAIN,
 * then delete them in one commit (POST /api/assets/cleanup with that explicit list). The server refuses
 * the whole request with a 409 for a file that may still be used (a graph file with YAML errors mentions
 * it) or a 404 for one already gone: that file is left out, the rest go, and the toast explains.
 */
export async function cleanupUnusedAttachments(): Promise<void> {
  if (useUploads.getState().uploads.length > 0) {
    // a running upload's file is not attached yet: it would look unused (and could be deleted under it)
    notify('Files are still uploading — clean up when the uploads have finished.', 'info', { title: 'Clean up attachments' });
    return;
  }
  const { assets } = await api.listAssets();
  const unreferenced = assets.filter((a) => a.referencedBy.length === 0);
  const unusedNow = unusedInMemory(unreferenced);
  const unused = unreferenced.filter((a) => unusedNow.has(a.file));
  const keptForUnsaved = unreferenced.filter((a) => !unusedNow.has(a.file) && !useStore.getState().isPendingAsset(a.file)).length;
  if (unused.length === 0) {
    notify(
      keptForUnsaved > 0
        ? `No unused attachments. ${keptForUnsaved} file${keptForUnsaved === 1 ? ' is' : 's are'} only used by unsaved changes — save to keep ${keptForUnsaved === 1 ? 'it' : 'them'}.`
        : 'No unused attachments — every file in assets/ is attached to a node.',
      'info',
      { title: 'Clean up attachments' },
    );
    return;
  }
  const total = unused.reduce((n, a) => n + a.size, 0);
  const rows = unused.slice(0, LIST_LIMIT).map((a) => `| ${codeCell(a.file.replace(/^assets\//, ''))} | ${cell(a.mime)} | ${formatBytes(a.size)} |`);
  const more = unused.length > LIST_LIMIT ? `\n\n…and ${unused.length - LIST_LIMIT} more.` : '';
  const kept = keptForUnsaved > 0 ? `\n\n${keptForUnsaved} more file${keptForUnsaved === 1 ? '' : 's'} used only by unsaved changes ${keptForUnsaved === 1 ? 'is' : 'are'} kept.` : '';
  const n = unused.length;
  const label = `Remove ${n} file${n === 1 ? '' : 's'}`;
  const res = await showDialog({
    title: 'Clean up unused attachments',
    markdown:
      `${n === 1 ? 'This file' : `These ${n} files`} in \`assets/\` ${n === 1 ? 'is' : 'are'} not attached to any node (${formatBytes(total)}):\n\n` +
      `| File | Type | Size |\n|---|---|---|\n${rows.join('\n')}${more}${kept}\n\n` +
      'Removing them makes one commit. Undo in a graph cannot bring them back (git history still has the committed ones).',
    actions: ['Cancel', label],
  });
  if (res.action !== label) return;
  // The graphs may have changed while the dialog was open (an unsaved edit attached one of these files
  // again — same bytes, same content-addressed file): check again, never delete what is in use now.
  const stillUnused = unusedInMemory(unused);
  const files = unused.map((a) => a.file).filter((f) => stillUnused.has(f));
  const reused = unused.length - files.length;
  const keptNote = reused > 0 ? ` ${reused} file${reused === 1 ? ' is' : 's are'} used again and ${reused === 1 ? 'was' : 'were'} kept.` : '';
  if (files.length === 0) {
    notify(`Nothing was removed.${keptNote}`, 'info', { title: 'Clean up attachments' });
    return;
  }
  const sent = await sendCleanup(files);
  if ('error' in sent) {
    notify(`Nothing was removed: ${sent.error.message}${sent.error.hint ? `\n${sent.error.hint}` : ''}`, 'error', { title: 'Clean up attachments' });
    return;
  }
  const { out, refused } = sent;
  useStore.getState().forgetAssets([...out.removed, ...refused.filter((r) => r.status === 404).map((r) => r.file)]);
  const freed = unused.filter((a) => out.removed.includes(a.file)).reduce((m, a) => m + a.size, 0);
  const mayBeUsed = refused.filter((r) => r.status === 409);
  const refusedNote =
    mayBeUsed.length > 0
      ? `\nKept ${mayBeUsed.length} file${mayBeUsed.length === 1 ? ' that may' : 's that may'} still be used:\n${mayBeUsed
          .slice(0, 5)
          .map((r) => `• ${r.file.replace(/^assets\//, '')}${r.hint ? ` — ${r.hint}` : ''}`)
          .join('\n')}${mayBeUsed.length > 5 ? `\n…and ${mayBeUsed.length - 5} more.` : ''}`
      : '';
  const removedText =
    out.removed.length > 0
      ? `Removed ${out.removed.length} unused file${out.removed.length === 1 ? '' : 's'} (${formatBytes(freed)})${out.commit ? ` — commit ${out.commit.slice(0, 7)}` : ''}${keptNote ? `.${keptNote}` : ''}`
      : `Nothing was removed.${keptNote}`;
  notify(`${removedText}${refusedNote}`, mayBeUsed.length > 0 ? 'warning' : out.removed.length > 0 ? 'success' : 'info', { title: 'Clean up attachments' });
}

interface Refused {
  file: string;
  status: number;
  hint?: string;
}

/**
 * POST /api/assets/cleanup with `files`. The server refuses the WHOLE request for one file it will not
 * delete (409 "<file> is still used" / "<file> may still be used", 404 "<file> does not exist"): that file
 * is left out and the rest sent again. Other errors are returned as `error`.
 */
async function sendCleanup(files: string[]): Promise<{ out: AssetCleanupResponse; refused: Refused[] } | { error: Error & { hint?: string } }> {
  const refused: Refused[] = [];
  let left = [...files];
  while (left.length > 0) {
    try {
      return { out: await api.cleanupAssets({ files: left }), refused };
    } catch (e) {
      const file = e instanceof ApiRequestError && (e.status === 409 || e.status === 404) ? refusedFile(e.message, left) : null;
      if (!file || !(e instanceof ApiRequestError)) return { error: e instanceof Error ? e : new Error(String(e)) };
      refused.push({ file, status: e.status, ...(e.hint ? { hint: e.hint } : {}) });
      left = left.filter((f) => f !== file);
    }
  }
  return { out: { removed: [], commit: null }, refused };
}

/** The file of ours a server refusal names ("<file> may still be used" …); the longest match wins. */
function refusedFile(message: string, files: readonly string[]): string | null {
  let best: string | null = null;
  for (const f of files) if (message.startsWith(`${f} `) && (!best || f.length > best.length)) best = f;
  return best;
}

/**
 * Of `candidates`, the files no open graph references right now (saved or not) — `unusedAssets` from the
 * shared model, conservative about Unicode form and case — and that are not pending (a running upload-
 * then-attach gesture brought them in; store.isPendingAsset).
 */
function unusedInMemory(candidates: readonly AssetInfo[]): ReadonlySet<string> {
  const s = useStore.getState();
  const docs: Record<string, GraphDoc> = Object.fromEntries(Object.entries(s.graphs).map(([n, g]) => [n, g.doc]));
  const record: Record<string, AssetInfo> = Object.fromEntries(candidates.map((a) => [a.file, a]));
  return new Set(unusedAssets(docs, record).filter((f) => !s.isPendingAsset(f)));
}
