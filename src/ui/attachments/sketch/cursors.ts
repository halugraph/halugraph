/**
 * CSS cursors of the sketch pad: pens show their real tip size (in screen pixels) as a ring that stays
 * visible on white and dark paper.
 */
import type { Tool } from './model';

/** A ring cursor of the given on-screen diameter (clamped to 4…96 px), hot spot in the centre. */
export function brushCursor(diameter: number): string {
  const d = Math.max(4, Math.min(96, Math.round(diameter)));
  const size = d + 4;
  const c = size / 2;
  const r = d / 2;
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='${size}' height='${size}'>` +
    `<circle cx='${c}' cy='${c}' r='${r}' fill='none' stroke='white' stroke-width='3'/>` +
    `<circle cx='${c}' cy='${c}' r='${r}' fill='none' stroke='black' stroke-width='1.2'/>` +
    `<circle cx='${c}' cy='${c}' r='0.9' fill='black'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${Math.round(c)} ${Math.round(c)}, crosshair`;
}

/** The stage cursor for a tool; `tipOnScreen` = the brush diameter in screen px (pen / marker). */
export function toolCursor(tool: Tool, tipOnScreen: number): string {
  switch (tool) {
    case 'pen':
    case 'marker':
      return brushCursor(tipOnScreen);
    case 'eraser':
      return 'none';
    case 'text':
      return 'text';
    case 'select':
      return 'default';
    default:
      return 'crosshair';
  }
}
