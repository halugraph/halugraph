/**
 * *(M7, zip; spec §13.15)* The hosted project page's Download .zip dialog: `ZipDownloadDialog` on the store of
 * `downloadFlow.ts`. The default export is what `App.tsx` loads lazily (`React.lazy`), and only once a hosted page ran
 * the command (`cloud/zipLoader.ts`): local mode never fetches this chunk.
 */
import { useMemo } from 'react';
import { closeZipDownload, useZipDownload, zipCalls, zipDownloadStarted } from './downloadFlow';
import { ZIP_TEXT } from './text';
import { ZipDownloadDialog } from './ZipDownloadDialog';

export default function ZipDownloadHost() {
  const open = useZipDownload((s) => s.open);
  const slug = useZipDownload((s) => s.slug);
  const key = useZipDownload((s) => s.key);
  const calls = useMemo(() => (slug ? zipCalls(slug) : null), [slug]);
  if (!slug || !calls) return null;
  return <ZipDownloadDialog key={key} open={open} title={ZIP_TEXT.projectTitle} check={calls.check} mint={calls.mint} onClose={closeZipDownload} onStarted={zipDownloadStarted} />;
}
