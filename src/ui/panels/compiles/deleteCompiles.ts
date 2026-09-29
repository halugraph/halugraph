/**
 * Deleting compiles from the Compiles panel (spec §5.6 "Seeded compile folders": every compile keeps a
 * full app/, so old ones can be deleted): one compile ("Delete compile") or the old ones in bulk
 * ("Delete old compiles…", keeping the newest N successful builds). Both ask first and list exactly what
 * goes; the server refuses (409) what may not go (active compiles, the latest build, a seed being copied).
 *
 * `DELETE /api/compiles/<id>` is called through `requestDeleteCompile` (the shared `api.deleteCompile`). The server broadcasts a fresh state; the record is also
 * dropped from the store right away, and a Preview pinned to it goes back to "latest".
 */
import type { CompileDeleteResponse } from '../../../shared/api';
import type { CompileRecord } from '../../../shared/types';
import { api, createApiClient, type FetchLike } from '../../api/client';
import { useStore } from '../../state/store';
import { notify, showDialog } from '../../state/ui';
import { usePreviewUi } from '../preview/previewState';
import { KEEP_SUCCEEDED_DEFAULT, deleteBlockReason, oldCompilesToDelete, parseKeepCount } from './model';

/** Most compiles listed by name in the bulk confirmation (the rest are counted). */
export const MAX_LISTED = 25;

/** DELETE /api/compiles/<id> → CompileDeleteResponse via the shared API client; HTTP errors throw ApiRequestError (message + hint). */
export function requestDeleteCompile(id: string, fetchImpl?: FetchLike): Promise<CompileDeleteResponse> {
  return (fetchImpl ? createApiClient({ fetch: fetchImpl }) : api).deleteCompile(id);
}

/** Drop a deleted compile from the store now (the server's state broadcast follows) and unpin it from Preview. */
function forget(id: string): void {
  useStore.setState((s) => (s.server ? { server: { ...s.server, compiles: s.server.compiles.filter((c) => c.id !== id) } } : s));
  if (usePreviewUi.getState().build === id) usePreviewUi.getState().setBuild('latest');
}

function errorText(e: unknown): string {
  const err = e as Error & { hint?: unknown };
  return `${err.message || String(e)}${typeof err.hint === 'string' ? `\n${err.hint}` : ''}`;
}

function current(): CompileRecord[] {
  return useStore.getState().server?.compiles ?? [];
}

function describe(c: CompileRecord): string {
  const summary = c.summary ? ` — ${c.summary.replace(/\s+/g, ' ').slice(0, 80)}` : '';
  return `\`${c.id}\` · ${c.graph} · ${c.state}${summary}`;
}

/** "Delete compile": confirm, then delete one compile. */
export async function deleteCompileWithConfirm(rec: CompileRecord): Promise<void> {
  const blocked = deleteBlockReason(rec, current());
  if (blocked) {
    notify(blocked, 'info', { title: `Compile ${rec.id} cannot be deleted` });
    return;
  }
  const res = await showDialog({
    title: `Delete compile ${rec.id}?`,
    markdown: `Deletes its folder \`agents/compiles/${rec.id}/\` (snapshot, app, plan and build log) and its build \`agents/compiles/build/${rec.id}/\`. This cannot be undone.\n\n${describe(rec)}`,
    actions: ['Keep', 'Delete compile'],
  });
  if (res.action !== 'Delete compile') return;
  try {
    await requestDeleteCompile(rec.id);
    forget(rec.id);
    notify(`Compile ${rec.id} deleted`, 'info');
  } catch (e) {
    notify(errorText(e), 'error', { title: 'Could not delete the compile' });
  }
}

/**
 * "Delete old compiles…": lists what goes when the newest N successful builds are kept (N editable in the
 * dialog — a changed N shows the new list first, nothing is deleted that was not listed), then deletes
 * them one by one. Returns the ids that were deleted.
 */
export async function deleteOldCompilesWithConfirm(): Promise<string[]> {
  let keep = KEEP_SUCCEEDED_DEFAULT;
  for (;;) {
    const doomed = oldCompilesToDelete(current(), keep);
    if (doomed.length === 0) {
      notify(`Nothing to delete: only the newest ${keep} successful build${keep === 1 ? '' : 's'}, the latest build and active compiles are left.`, 'info');
      return [];
    }
    const listed = doomed.slice(0, MAX_LISTED).map((c) => `- ${describe(c)}`);
    if (doomed.length > MAX_LISTED) listed.push(`- …and ${doomed.length - MAX_LISTED} more`);
    const action = `Delete ${doomed.length} compile${doomed.length === 1 ? '' : 's'}`;
    const res = await showDialog({
      title: 'Delete old compiles?',
      markdown: [
        `Keeps the newest **${keep}** successful build${keep === 1 ? '' : 's'}, the latest build and every compile that is still active. Deletes these ${doomed.length} compile${doomed.length === 1 ? '' : 's'} — their folders in \`agents/compiles/\` and their builds. This cannot be undone.`,
        '',
        ...listed,
        '',
        'To keep a different number of successful builds, change it below and press **Update list**.',
      ].join('\n'),
      actions: ['Cancel', 'Update list', action],
      input: { placeholder: 'successful builds to keep', default: String(keep) },
    });
    const wanted = parseKeepCount(res.text);
    if (res.action === 'Update list' || (res.action === action && wanted !== null && wanted !== keep)) {
      if (wanted === null) notify(`"${res.text ?? ''}" is not a number of builds — keeping ${keep}.`, 'warning');
      else keep = wanted;
      continue; // show the list for the new number before deleting anything
    }
    if (res.action !== action) return [];
    const deleted: string[] = [];
    const failed: string[] = [];
    for (const c of doomed) {
      try {
        await requestDeleteCompile(c.id);
        forget(c.id);
        deleted.push(c.id);
      } catch (e) {
        failed.push(`${c.id}: ${errorText(e)}`);
      }
    }
    if (deleted.length) notify(`Deleted ${deleted.length} old compile${deleted.length === 1 ? '' : 's'}`, 'info');
    if (failed.length) notify(failed.join('\n'), 'error', { title: `${failed.length} compile${failed.length === 1 ? '' : 's'} could not be deleted` });
    return deleted;
  }
}
