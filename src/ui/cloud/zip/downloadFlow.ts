/**
 * *(M7, zip; spec §13.15 Download .zip)* File → Download project as .zip… on a hosted project page (`cloud.downloadZip`).
 * Part of the lazy chunk `src/ui/cloud/zip/`: only `cloud/zipLoader.ts` imports it, with `import()`, on a hosted page.
 *
 * 1. Refused after the session ended (`refuseAfterSessionEnd`: the session dialog shows again).
 * 2. Pending edits are flushed; with unsaved edits it asks "You have unsaved changes. The .zip holds what is saved."
 *    — **Cancel** · **Download saved files** · **Save and download** (`file.save` through Push's `saveFirst`, stopping
 *    when anything is still unsaved).
 * 3. The dialog (`ZipDownloadHost` → `ZipDownloadDialog`) for the page's project — `pageProject()`, never
 *    `hosted.project`, which the workspace answers — checks, mints and follows the link; once the browser download
 *    started it closes with the info toast "Downloading <file> — your browser saves it."
 */
import { create } from 'zustand';
import type { CloudDownloadRequest, CloudDownloadResponse } from '../../../shared/cloudApi';
import { saveFirst } from '../../git/flows';
import { useStore } from '../../state/store';
import { notify, showDialog } from '../../state/ui';
import { cloudApi } from '../client';
import { pageProject } from '../hosted';
import { refuseAfterSessionEnd } from '../session';
import { ZIP_TEXT, zipDownloadingText } from './text';

/** The two gateway calls the dialog makes (tests inject a fake). */
export interface ZipFlowClient {
  downloadCheck(slug: string): Promise<unknown>;
  download(slug: string, req: CloudDownloadRequest): Promise<CloudDownloadResponse>;
}

interface ZipDownloadState {
  open: boolean;
  /** The page's project slug (`pageProject()`). */
  slug: string | null;
  /** A new dialog (and a new check) for every opening. */
  key: number;
}

export const useZipDownload = create<ZipDownloadState>()(() => ({ open: false, slug: null, key: 0 }));

let client: ZipFlowClient = cloudApi;

/** Tests: the gateway calls (null = the real client). */
export function setZipClientForTests(c: ZipFlowClient | null): void {
  client = c ?? cloudApi;
}

/** The dialog's callbacks for `slug`. */
export function zipCalls(slug: string): { check: () => Promise<unknown>; mint: (history: boolean) => Promise<CloudDownloadResponse> } {
  return {
    check: () => client.downloadCheck(slug),
    mint: (history) => client.download(slug, { history }),
  };
}

export function closeZipDownload(): void {
  useZipDownload.setState({ open: false });
}

/** The browser download started: close the dialog and say so. */
export function zipDownloadStarted(file: string): void {
  closeZipDownload();
  notify(zipDownloadingText(file), 'info', { title: ZIP_TEXT.projectTitle });
}

/** File → Download project as .zip… (spec §13.15 steps 1–2); never throws. */
export async function downloadProjectZip(): Promise<void> {
  if (refuseAfterSessionEnd()) return;
  const project = pageProject();
  if (!project) {
    notify(ZIP_TEXT.noProject, 'error', { title: ZIP_TEXT.projectTitle });
    return;
  }
  const store = useStore.getState();
  store.flushPendingEdits();
  if (useStore.getState().isDirty()) {
    const res = await showDialog({
      title: ZIP_TEXT.projectTitle,
      markdown: ZIP_TEXT.unsaved,
      actions: [ZIP_TEXT.cancel, ZIP_TEXT.downloadSaved, ZIP_TEXT.saveAndDownload],
    });
    if (res.action === ZIP_TEXT.saveAndDownload) {
      if (!(await saveFirst())) return;
    } else if (res.action !== ZIP_TEXT.downloadSaved) return;
    if (refuseAfterSessionEnd()) return;
  }
  useZipDownload.setState((s) => ({ open: true, slug: project.slug, key: s.key + 1 }));
}
