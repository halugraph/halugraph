/**
 * Which capture dialog is open ("Record audio", "Take photo") and for which node. Opened from the
 * Inspector's Attachments section and the command palette; rendered by the attachments host.
 */
import { create } from 'zustand';

export type CaptureKind = 'audio' | 'photo';

export interface CaptureRequest {
  kind: CaptureKind;
  graph: string;
  nodeId: string;
  /** Changes per request (a new request remounts the dialog). */
  seq: number;
}

export const useCapture = create<{ request: CaptureRequest | null }>()(() => ({ request: null }));

let seq = 0;

/** Open a capture dialog for a node (replaces an open one). */
export function openCapture(kind: CaptureKind, graph: string, nodeId: string): void {
  useCapture.setState({ request: { kind, graph, nodeId, seq: ++seq } });
}

/** Close the capture dialog. */
export function closeCapture(): void {
  useCapture.setState({ request: null });
}

/** The user-facing message for a getUserMedia / MediaRecorder failure. */
export function mediaErrorMessage(e: unknown, device: 'microphone' | 'camera'): string {
  const name = typeof e === 'object' && e !== null && 'name' in e ? String((e as { name: unknown }).name) : '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return `The browser blocked the ${device}. Allow it for this page (the icon at the left of the address bar), then try again.`;
    case 'NotFoundError':
    case 'OverconstrainedError':
      return `No ${device} was found. Connect one and try again.`;
    case 'NotReadableError':
    case 'AbortError':
      return `The ${device} is busy or could not be started — is another app using it?`;
    case 'Unsupported':
      return `This browser cannot use the ${device} here. Recording needs a recent browser and a page on localhost or https.`;
    default: {
      const msg = e instanceof Error ? e.message : String(e);
      return `The ${device} could not be started${msg ? `: ${msg}` : '.'}`;
    }
  }
}

/** navigator.mediaDevices.getUserMedia, or a rejection named "Unsupported". */
export function getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  if (!md || typeof md.getUserMedia !== 'function') {
    const err = new Error('getUserMedia is not available');
    err.name = 'Unsupported';
    return Promise.reject(err);
  }
  return md.getUserMedia(constraints);
}

/** Stop every track of a stream (null-safe). */
export function stopStream(stream: MediaStream | null | undefined): void {
  for (const t of stream?.getTracks() ?? []) t.stop();
}

/** The first recording MIME type this browser's MediaRecorder supports (WebM/Opus preferred, spec §12). */
export function pickRecorderMime(isSupported: (mime: string) => boolean): string {
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']) {
    try {
      if (isSupported(m)) return m;
    } catch {
      // some browsers throw for unknown types
    }
  }
  return '';
}

/** File extension for a recorded MIME type. */
export function extensionForMime(mime: string): string {
  const m = mime.toLowerCase();
  if (m.startsWith('audio/webm') || m.startsWith('video/webm')) return 'webm';
  if (m.startsWith('audio/ogg')) return 'ogg';
  if (m.startsWith('audio/mp4')) return 'm4a';
  if (m.startsWith('image/jpeg')) return 'jpg';
  if (m.startsWith('image/png')) return 'png';
  return 'bin';
}

/** A file name from what the user typed: trimmed, path characters removed, "recording" when empty, `.ext` added once. */
export function captureFileName(input: string, fallback: string, ext: string): string {
  const base = input.trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/^\.+/, '') || fallback;
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

/** RMS level (0…1) of time-domain samples, scaled so speech sits around the middle of a meter. */
export function levelOf(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  const rms = Math.sqrt(sum / samples.length);
  return Math.min(1, rms * 3.2);
}
