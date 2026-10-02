/**
 * Preview panel helpers (pure): which URL the frame shows for a build selection, device presets and
 * the scale that fits a device frame into the panel.
 */
import type { CompileRecord, ServerState } from '../../../shared/types';
import { latestPreviewUrl, previewBaseOf } from '../../state/selectors';
import { compilePreviewUrl, succeededCompiles } from '../compiles/model';

export type DeviceId = 'responsive' | 'phone' | 'tablet' | 'desktop';

export interface Size {
  width: number;
  height: number;
}

export const DEVICE_IDS: readonly DeviceId[] = ['responsive', 'phone', 'tablet', 'desktop'];

export const DEVICES: Record<DeviceId, { label: string; size: Size | null }> = {
  responsive: { label: 'Responsive', size: null },
  phone: { label: 'Phone', size: { width: 390, height: 844 } },
  tablet: { label: 'Tablet', size: { width: 820, height: 1180 } },
  desktop: { label: 'Desktop', size: { width: 1440, height: 900 } },
};

export function isDeviceId(v: unknown): v is DeviceId {
  return typeof v === 'string' && (DEVICE_IDS as readonly string[]).includes(v);
}

export interface PreviewTarget {
  /** 'latest' or the compile id actually shown. */
  build: string;
  url: string;
  /** The compile record for a specific build (null for latest). */
  compile: CompileRecord | null;
}

/**
 * The URL the preview frame shows: `<previewBaseUrl>latest/`, or a succeeded compile's own build.
 * An unknown / not (yet) previewable selection falls back to latest.
 */
export function previewTarget(server: ServerState | null, build: string): PreviewTarget | null {
  if (!server) return null;
  if (build !== 'latest') {
    const rec = server.compiles.find((c) => c.id === build);
    const url = rec ? compilePreviewUrl(rec, previewBaseOf(server) ?? server.project.previewBaseUrl) : null;
    if (rec && url) return { build, url, compile: rec };
  }
  const latest = latestPreviewUrl(server);
  return latest ? { build: 'latest', url: latest, compile: null } : null;
}

/**
 * Whether the Preview has something to show for `build`: a succeeded build and a usable (http(s)) preview URL.
 * The panel's frame, its on / off toggle and the command `run.togglePreview` all follow it.
 */
export function canShowPreview(server: ServerState | null, build: string): boolean {
  return !!server && succeededCompiles(server.compiles).length > 0 && previewTarget(server, build) !== null;
}

/** Scale (≤ 1, ≥ 0.1) that fits `device` into `avail` minus `padding` on every side. */
export function fitScale(avail: Size, device: Size, padding: number): number {
  const w = (avail.width - padding * 2) / device.width;
  const h = (avail.height - padding * 2) / device.height;
  const s = Math.min(1, w, h);
  return Number.isFinite(s) ? Math.max(0.1, s) : 1;
}
