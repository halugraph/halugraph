/**
 * *(brands, spec §13.18)* A brand's look on the gateway's own pages: the colour tokens that stand in for halugraph's
 * (`LANDING_TOKENS`, the plain pages' first two lines), the shapes and the font. Every value was checked by the pack reader (colours `#rrggbb`, whole pixels, a plain font name);
 * nothing else of a pack gets into a style. Pure.
 */
import type { BrandLook } from '../../shared/brand';
import type { BrandColors, BrandMode } from '../../shared/brandColors';

const TOKENS = { bg: 'page', fg: 'fg', strong: 'strong', muted: 'muted', link: 'link', btn: 'btn', btnfg: 'btnfg', line: 'line', accent: 'accent', card: 'card', code: 'code', a: 'toneA', b: 'toneB', shot: 'editor' } as const;

const tokens = (c: BrandColors) => Object.entries(TOKENS).map(([name, key]) => `--${name}: ${c[key]};`).join(' ');

/** `color-scheme` of the brand's modes, the first one first. */
export const colorScheme = (look: BrandLook): string => look.modes.join(' ');

/** The `:root` lines of every page: one mode always, or both by the browser's preference. */
export function tokensCss(look: BrandLook): string {
  const [first, second] = look.modes;
  const root = `  :root { color-scheme: ${colorScheme(look)}; ${tokens(look.colors[first]!)} }`;
  return second === undefined ? root : `${root}\n  @media (prefers-color-scheme: ${second}) { :root { ${tokens(look.colors[second]!)} } }`;
}

/** The start colour of each mode: the `theme-color` tags. */
export function themeColors(look: BrandLook): { mode: BrandMode; color: string }[] {
  return look.modes.map((mode) => ({ mode, color: look.colors[mode]!.page }));
}

/** What the landing page adds after its own rules: the font, the shapes, the wordmark's tones and the parts only a brand has. */
export function landingBrandCss(look: BrandLook, assets: BrandAssets): string {
  const { button, card } = look.shape;
  return `${assets.font === null ? '' : `
  @font-face { font-family: "${look.fontFamily}"; src: url("${assets.font}") format("woff2"); font-display: swap; }
  body { font-family: "${look.fontFamily}", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }`}
  body { position: relative; min-height: 100vh; }
  .backdrop { position: absolute; inset: 0; z-index: -1; overflow: hidden; pointer-events: none; }
  .top { gap: .75rem; }
  .top .home { margin-left: auto; }
  .brand img { display: block; height: 1.75rem; width: auto; max-width: 14rem; }
  .wordmark { white-space: pre-wrap; }
  .a { color: var(--a); }
  .b { color: var(--b); }
  .badge { padding: 0 .55rem; border: 1px solid var(--line); border-radius: 999px; color: var(--muted); font-size: .75rem; line-height: 1.6; text-decoration: none; }
  .sub { grid-column: 1 / -1; margin: 0 0 1rem; font-size: 1.15rem; color: var(--strong); }
  a.button { border-radius: ${button}px; }
  a.button.second { background: transparent; color: var(--link); box-shadow: inset 0 0 0 1px var(--link); }
  .shot { background: var(--shot); }
  .shot, .platforms li { border-radius: ${card}px; }
`;
}

/** The addresses of a pack's files, and its style sheet. */
export interface BrandAssets {
  font: string | null;
  logo: string | null;
  css: string | null;
}

export const NO_BRAND_ASSETS: BrandAssets = { font: null, logo: null, css: null };
