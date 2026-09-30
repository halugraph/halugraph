/** Renders the open capture dialog ("Record audio" / "Take photo"), if any (attachments host). */
import { AudioRecorderDialog } from './AudioRecorderDialog';
import { closeCapture, useCapture } from './captureState';
import { PhotoDialog } from './PhotoDialog';

/** The capture dialog of the current request. */
export function CaptureHost() {
  const req = useCapture((s) => s.request);
  if (!req) return null;
  if (req.kind === 'audio') return <AudioRecorderDialog key={req.seq} graph={req.graph} nodeId={req.nodeId} onClose={closeCapture} />;
  return <PhotoDialog key={req.seq} graph={req.graph} nodeId={req.nodeId} onClose={closeCapture} />;
}
