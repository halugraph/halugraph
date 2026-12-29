/**
 * *(brands, spec §13.18)* The tokens of the theme from a brand's colours, where halugraph has its own (`theme.ts`). Pure.
 */
import { contrastRatio, mixColors, type BrandColors, type BrandMode } from '../shared/brandColors';
import type { HlgTokens } from './theme';

/** White or black, whichever is easier to read on the hardest of `on`. */
export function readableOn(...on: string[]): string {
  const worst = (c: string) => Math.min(...on.map((x) => contrastRatio(c, x)));
  return worst('#ffffff') >= worst('#000000') ? '#ffffff' : '#000000';
}

/** `main` under the pointer: moved away from the text that stands on it, so that the text is never harder to read. */
export const hoverOf = (main: string, text: string): string => mixColors(main, readableOn(text), 0.14);

export function brandTokens(c: BrandColors, mode: BrandMode): HlgTokens {
  const deeper = mode === 'dark' ? '#000000' : c.text;
  return {
    editor: c.editor,
    sidebar: c.sidebar,
    border: c.border,
    statusBar: c.statusBar,
    statusBarBusy: c.statusBarBusy,
    statusBarText: c.statusBarText,
    widget: c.widget,
    widgetBorder: c.widgetBorder,
    input: c.input,
    inputBorder: c.inputBorder,
    hover: c.hover,
    selection: c.selection,
    textMuted: c.textMuted,
    tabInactiveText: c.tabInactiveText,
    inputHoverBorder: mixColors(c.inputBorder, c.text, 0.3),
    nodeHoverBorder: mixColors(c.nodeBorder, c.text, 0.3),
    node: c.nodeBg,
    nodeBorder: c.nodeBorder,
    nodeDivider: c.nodeDivider,
    nodeUnknown: mixColors(c.nodeBg, c.text, 0.06),
    nodePicture: mixColors(c.nodeBg, deeper, mode === 'dark' ? 0.2 : 0.04),
    canvasDots: c.canvasDots,
    minimap: c.minimapBg,
    minimapNode: c.nodeBorder,
    docLink: c.link,
    docCode: c.code,
    well: mixColors(c.editor, deeper, mode === 'dark' ? 0.3 : 0.08),
    thumbnail: mixColors(c.sidebar, deeper, mode === 'dark' ? 0.1 : 0.03),
    terminalSelection: mixColors(c.sidebar, c.accent, mode === 'dark' ? 0.4 : 0.3),
    terminalSelectionInactive: mixColors(c.sidebar, c.text, 0.18),
    art: { a: c.toneA, b: mixColors(c.toneA, c.toneB, 0.5), c: c.toneB, good: c.success, note: c.warning },
    onArt: readableOn(c.info, c.secondary),
    onError: readableOn(c.error),
    onWarning: readableOn(c.warning),
    onInfo: readableOn(c.info),
    onSuccess: readableOn(c.success),
  };
}
