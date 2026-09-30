/**
 * Durations of attachments (M3, spec §12) — ONE formatter for the Inspector's meta line, the canvas audio
 * chips, the viewer and the recorder's take, so a file reads the same everywhere. Pure (no React / store).
 */

function clock(total: number): string {
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/**
 * A file's length: "0.8 s" below a second (a drum hit), else "0:05", "1:02", "1:02:03" (rounded to the
 * nearest second); "0:00" for an empty file, "—" when unknown / invalid.
 */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds === 0) return '0:00';
  const tenths = Math.round(seconds * 10) / 10;
  if (tenths < 1) return `${Math.max(0.1, tenths).toFixed(1)} s`;
  return clock(Math.round(seconds));
}

/** A running counter ("0:00", "0:01" … — whole seconds rounded down), e.g. the recorder while recording. */
export function formatClock(seconds: number): string {
  return clock(Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0);
}
