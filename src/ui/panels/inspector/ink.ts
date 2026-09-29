/**
 * Text color ("ink") for a node type color on the Inspector's surface: type colors are mid-tones, so
 * they are darkened on the light theme and lightened on the dark one — just enough (same hue) to read
 * as text (WCAG AA against the panel surface).
 */
import { darken, getContrastRatio, lighten } from '@mui/material/styles';
import { resolveCssColor } from '../../components/cssColor';

/** WCAG AA contrast for normal text. */
export const MIN_INK_CONTRAST = 4.5;
const STEP = 0.05;

/**
 * `color` adjusted to read as text on `surface` (CSS keywords are read through their hex value;
 * colors that still cannot be parsed are returned as they are).
 */
export function inkOf(color: string, mode: 'light' | 'dark', surface: string): string {
  try {
    const parsed = resolveCssColor(color);
    if (getContrastRatio(parsed, surface) >= MIN_INK_CONTRAST) return color;
    let out = color;
    for (let k = STEP; k <= 1 + 1e-9; k += STEP) {
      out = mode === 'light' ? darken(parsed, Math.min(k, 1)) : lighten(parsed, Math.min(k, 1));
      if (getContrastRatio(out, surface) >= MIN_INK_CONTRAST) break;
    }
    return out;
  } catch {
    return color;
  }
}
