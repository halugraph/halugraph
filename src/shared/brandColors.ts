/**
 * *(brands, spec §13.18)* A brand's colours: the keys, which ones a brand must give, how the others follow from them, and the
 * contrast rules (WCAG 2). Every colour is `#rrggbb`. Pure.
 *
 * A key added here must name its source in `DERIVED`: a brand made before the key existed still gets a full set, and never a
 * colour of halugraph's. halugraph's own colours are not here (`Brand.look` null): they stand where they always did
 * (`src/ui/theme.ts`, `src/cloud/gateway/pages.ts`).
 */

/** Without these a mode has no look: `page` is the landing page's background, `editor` the canvas's. */
export const REQUIRED_COLORS = ['page', 'editor', 'sidebar', 'widget', 'text', 'textMuted', 'accent', 'onAccent', 'border'] as const;
type RequiredColor = (typeof REQUIRED_COLORS)[number];
export type BrandMode = 'dark' | 'light';

const rgb = (hex: string): number[] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** `a` with `amount` (0…1) of `b` over it. */
export function mixColors(a: string, b: string, amount: number): string {
  const [x, y] = [rgb(a), rgb(b)];
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * amount).toString(16).padStart(2, '0')).join('')}`;
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The WCAG 2 contrast ratio, 1…21. */
export function contrastRatio(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const TEXT_CONTRAST = 4.5;
const worst = (color: string, on: readonly string[]) => Math.min(...on.map((o) => contrastRatio(color, o)));

/** `color`, moved towards white or black only as far as it must be to be read on every one of `on`. */
function readable(color: string, on: readonly string[]): string {
  const goal = worst('#ffffff', on) >= worst('#000000', on) ? '#ffffff' : '#000000';
  for (let i = 0; i < 20; i++) {
    const c = mixColors(color, goal, i / 20);
    if (worst(c, on) >= TEXT_CONTRAST) return c;
  }
  return goal;
}

type Given = Record<string, string>;
const surfaces = (c: Given) => [c.editor, c.sidebar, c.widget];
const state = (hue: string) => ({ from: 'editor', make: (c: Given) => readable(hue, surfaces(c)) });
const same = (from: string) => ({ from, make: (c: Given) => c[from] });
const mix = (from: string, to: string, amount: number) => ({ from, make: (c: Given) => mixColors(c[from], c[to], amount) });

/** Every colour a brand may leave out, with the older colour it comes from. In order: a source stands above its users. */
export const DERIVED = {
  textSecondary: mix('text', 'textMuted', 0.5),
  textDisabled: mix('textMuted', 'editor', 0.4),
  secondary: { from: 'accent', make: (c: Given) => readable(c.accent, surfaces(c)) },
  error: state('#e5484d'),
  warning: state('#d9a400'),
  info: { from: 'accent', make: (c: Given) => readable(c.accent, surfaces(c)) },
  success: state('#2f9e5b'),
  statusBar: same('sidebar'),
  statusBarBusy: { from: 'accent', make: (c: Given) => readable(c.accent, ['#ffffff']) },
  statusBarText: same('text'),
  widgetBorder: mix('border', 'text', 0.15),
  input: mix('widget', 'text', 0.05),
  inputBorder: mix('border', 'text', 0.35),
  hover: mix('widget', 'text', 0.07),
  selection: mix('widget', 'accent', 0.2),
  tabInactiveText: same('textMuted'),
  nodeBg: same('widget'),
  nodeBorder: same('widgetBorder'),
  nodeDivider: same('border'),
  minimapBg: same('sidebar'),
  canvasDots: mix('editor', 'text', 0.2),
  // the pages of the gateway (the names of LANDING_TOKENS; `accent` and `link` are the editor's)
  fg: same('text'),
  strong: same('text'),
  line: same('border'),
  card: same('widget'),
  code: same('sidebar'),
  btn: same('accent'),
  btnfg: same('onAccent'),
  muted: { from: 'textMuted', make: (c: Given) => readable(c.textMuted, [c.page, c.card, c.code]) },
  link: { from: 'accent', make: (c: Given) => readable(c.accent, [...surfaces(c), c.page, c.card, c.code]) },
  // the two accents of the wordmark, the headline and the line under it
  toneA: same('accent'),
  toneB: same('secondary'),
} as const satisfies Record<string, { from: string; make: (c: Given) => string }>;

export type BrandColor = RequiredColor | keyof typeof DERIVED;
export type BrandColors = Readonly<Record<BrandColor, string>>;
export const BRAND_COLORS: readonly BrandColor[] = [...REQUIRED_COLORS, ...(Object.keys(DERIVED) as (keyof typeof DERIVED)[])];

/** The full set of a mode from what the brand gives (every required colour, `#rrggbb`), and the keys that were derived. */
export function completeColors(given: Readonly<Partial<Record<BrandColor, string>>>): { colors: BrandColors; derived: BrandColor[] } {
  const colors: Given = { ...(given as Given) };
  const derived: BrandColor[] = [];
  for (const [key, d] of Object.entries(DERIVED)) {
    if (colors[key] !== undefined) continue;
    colors[key] = d.make(colors);
    derived.push(key as BrandColor);
  }
  return { colors: colors as unknown as BrandColors, derived };
}

const RULES: readonly { text: readonly BrandColor[]; on: readonly BrandColor[]; min: number; note?: true }[] = [
  { text: ['text', 'textSecondary', 'textMuted', 'tabInactiveText', 'link', 'accent', 'secondary', 'error', 'warning', 'info', 'success'], on: ['editor', 'sidebar', 'widget'], min: TEXT_CONTRAST },
  { text: ['text', 'textSecondary'], on: ['input', 'hover', 'nodeBg', 'selection'], min: TEXT_CONTRAST },
  { text: ['onAccent'], on: ['accent'], min: TEXT_CONTRAST },
  { text: ['fg', 'strong', 'muted', 'link'], on: ['page', 'card', 'code'], min: TEXT_CONTRAST },
  { text: ['btnfg'], on: ['btn'], min: TEXT_CONTRAST },
  { text: ['inputBorder'], on: ['editor', 'widget'], min: 3, note: true },
];

export interface ContrastProblem {
  color: BrandColor;
  on: BrandColor | 'white text';
  ratio: number;
  min: number;
  /** Only worth a word, never an error. */
  note?: true;
}

/** Every pair of a mode that is harder to read than it may be. */
export function contrastProblems(c: BrandColors): ContrastProblem[] {
  const out: ContrastProblem[] = [];
  const check = (color: BrandColor, on: ContrastProblem['on'], other: string, min: number, note?: true) => {
    const ratio = contrastRatio(c[color], other);
    if (ratio < min) out.push({ color, on, ratio: Math.floor(ratio * 100) / 100, min, ...(note ? { note } : {}) });
  };
  for (const r of RULES) for (const t of r.text) for (const on of r.on) check(t, on, c[on], r.min, r.note);
  check('statusBarBusy', 'white text', '#ffffff', TEXT_CONTRAST);
  return out;
}
