/**
 * Global attachment overlays (M3, spec §12), mounted ONCE in the app shell next to the dialog host:
 * the viewer (`openAttachment` events), the capture dialogs (record audio / take photo), the upload
 * progress card and the sketch pad (`openSketch` events; lazy-loaded). Commands and the Inspector open them through events / small stores, so they work from
 * anywhere (palette, canvas, Problems). It also installs the app-wide guard against OS files dropped
 * outside every drop target (`fileDropGuard.ts`).
 */
import { useEffect } from 'react';
import { CaptureHost } from './capture/CaptureHost';
import { SketchPadHost } from './sketch/SketchPadHost';
import { installFileDropGuard } from './fileDropGuard';
import { UploadProgress } from './UploadProgress';
import { AttachmentViewer } from './Viewer';

/** Everything global of the attachments UI. */
export function AttachmentsHost() {
  useEffect(() => installFileDropGuard(window), []);
  return (
    <>
      <AttachmentViewer />
      <CaptureHost />
      <UploadProgress />
      <SketchPadHost />
    </>
  );
}
