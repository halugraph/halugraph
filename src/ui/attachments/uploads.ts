/**
 * Uploads in flight (M3): what `uploadAsset` is sending, with byte progress, so the UI can show it
 * (`UploadProgress` in the attachments host, the Inspector's section) while everything stays usable.
 */
import { create } from 'zustand';

export interface UploadEntry {
  id: string;
  /** Original file name. */
  name: string;
  loaded: number;
  total: number;
  /** Where the file goes, when known (the Inspector shows the uploads of its node). */
  target?: { graph: string; nodeId: string };
}

export interface UploadsState {
  uploads: UploadEntry[];
}

export const useUploads = create<UploadsState>()(() => ({ uploads: [] }));

let seq = 0;
/** How to stop each running upload (kept outside the store: not state to render). */
const aborters = new Map<string, AbortController>();

/**
 * Start tracking an upload; returns its id. Pass the upload's AbortController to make it cancellable
 * (`cancelUpload`, the ✕ of the progress card and of the Inspector's uploading rows).
 */
export function beginUpload(name: string, total: number, target?: UploadEntry['target'], abort?: AbortController): string {
  const id = `upload-${++seq}`;
  if (abort) aborters.set(id, abort);
  const entry: UploadEntry = { id, name, loaded: 0, total, ...(target ? { target } : {}) };
  useUploads.setState((s) => ({ uploads: [...s.uploads, entry] }));
  return id;
}

/** Update the progress of an upload (ignored for unknown ids). */
export function progressUpload(id: string, loaded: number, total: number): void {
  useUploads.setState((s) => {
    if (!s.uploads.some((u) => u.id === id)) return s;
    return { uploads: s.uploads.map((u) => (u.id === id ? { ...u, loaded: Math.min(loaded, total), total } : u)) };
  });
}

/** Stop tracking an upload (done or failed). */
export function endUpload(id: string): void {
  aborters.delete(id);
  useUploads.setState((s) => (s.uploads.some((u) => u.id === id) ? { uploads: s.uploads.filter((u) => u.id !== id) } : s));
}

/** Whether an upload can be cancelled (it was started with an AbortController). */
export function canCancelUpload(id: string): boolean {
  return aborters.has(id);
}

/** Cancel a running upload: nothing is stored, nothing is attached, no error is shown. Unknown ids are ignored. */
export function cancelUpload(id: string): void {
  aborters.get(id)?.abort();
}

/** Cancel every running upload. */
export function cancelAllUploads(): void {
  for (const a of [...aborters.values()]) a.abort();
}

/** Overall progress 0…1 of a list of uploads (by bytes; 0 for an empty list). */
export function overallProgress(list: readonly UploadEntry[]): number {
  const total = list.reduce((n, u) => n + u.total, 0);
  if (total <= 0) return 0;
  return Math.min(1, list.reduce((n, u) => n + u.loaded, 0) / total);
}

/** Test helper. */
export function resetUploadsForTests(): void {
  aborters.clear();
  useUploads.setState({ uploads: [] });
}
