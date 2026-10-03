/**
 * *(M7, zip; spec §13.15, D29)* The eager door to the lazy chunk `src/ui/cloud/zip/` (the Download .zip dialog and its
 * flow). Nothing in the shared bundle imports that folder statically: `runDownloadZip` (the command
 * `cloud.downloadZip`) imports `zip/downloadFlow` with `import()` only on a hosted page, and `App.tsx` mounts
 * `zip/ZipDownloadHost` with `React.lazy` only once that happened (`useZipChunk().wanted`). Local mode never fetches
 * the chunk: the command is invisible there (`zipDownloadVisible`) and does nothing if run anyway.
 */
import { create } from 'zustand';
import { isHostedPage } from '../api/client';
import { notify } from '../state/ui';
import { currentHosted } from './hosted';
import { refuseAfterSessionEnd } from './session';

/** `wanted`: a hosted page ran the command, so `App.tsx` mounts the lazy dialog host. */
export const useZipChunk = create<{ wanted: boolean }>()(() => ({ wanted: false }));

/** The command's visibility: a page behind the gateway (its storage-scope meta, or the project says hosted). */
export function zipDownloadVisible(): boolean {
  return isHostedPage() || currentHosted() !== null;
}

/** The chunk's flow (tests replace the module through `vi.mock`). */
export const loadZipFlow = () => import('./zip/downloadFlow');

/** File → Download project as .zip… (`cloud.downloadZip`): loads the chunk on a hosted page and runs its flow. */
export async function runDownloadZip(): Promise<void> {
  if (!zipDownloadVisible()) return;
  if (refuseAfterSessionEnd()) return;
  useZipChunk.setState({ wanted: true });
  let flow: Awaited<ReturnType<typeof loadZipFlow>>;
  try {
    flow = await loadZipFlow();
  } catch (e) {
    notify(`Could not load the download dialog (${e instanceof Error ? e.message : String(e)}) — reload the page and try again.`, 'error', { title: 'Download project as .zip' });
    return;
  }
  await flow.downloadProjectZip();
}

/** Tests. */
export function resetZipChunkForTests(): void {
  useZipChunk.setState({ wanted: false });
}
