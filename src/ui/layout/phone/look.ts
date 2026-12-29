/**
 * *(mobile first, spec §7.1)* The sizes and styles of the phone form: the page is as large as what is visible of it and never
 * scrolls; panels and dialogs made for a mouse get targets a finger can hit and 16 px text fields (iOS zooms into smaller ones).
 * The canvas of a graph has its own (`editors/graph/touch.ts`, `TouchBar.tsx`). `html[data-phone]` is set by `page.ts`.
 */
import type { Theme } from '@mui/material/styles';

export const BAR_HEIGHT = 48;
export const NAV_HEIGHT = 56;
/** On a phone held sideways both are this high. */
export const LOW_HEIGHT = 44;
/** A phone held sideways. */
export const LOW = '@media (max-height: 480px)';
/** The conversation and More are no wider than this: with **Phone layout: Always** the window can be. */
export const COLUMN = 720;

export const SAFE = {
  top: 'env(safe-area-inset-top, 0px)',
  bottom: 'env(safe-area-inset-bottom, 0px)',
  left: 'env(safe-area-inset-left, 0px)',
  right: 'env(safe-area-inset-right, 0px)',
} as const;

/** The app's root element: what the on-screen keyboard leaves (`shared/visibleArea.ts`), and never more. */
export const phoneRootSx = {
  position: 'fixed',
  left: 0,
  right: 0,
  top: 'var(--hlg-top, 0px)',
  height: 'var(--hlg-vh, 100dvh)',
  pt: SAFE.top,
  pl: SAFE.left,
  pr: SAFE.right,
  // while somebody types everything but the text and what it answers makes room
  'html[data-keyboard] & [data-hide-typing]': { display: 'none' },
} as const;

/** The screen and, below or beside it, the guide's card (`ScreenFoot`). */
export const phoneMiddleSx = { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', [LOW]: { flexDirection: 'row' } } as const;

/** Panels that are not a canvas, and the guide's card below any screen. */
const PANEL = 'html[data-phone] :is(.hlg-panel:not([data-panel^="graph:"]), [data-tutorial-card])';
/** Menus, dialogs and pop-ups of the app; a sheet over the graph sizes its own (`components/Sheet.tsx`). */
const LAYER = 'html[data-phone] .MuiModal-root:not([data-own-back])';

/** What a mouse finds by pointing at a row, a block or a picture. */
const HOVER_ONLY = '.row-hover, .row-actions, .edit-btn, .hlg-add, .hlg-copy, .hlg-delete-stored, .hlg-port-actions, .hlg-att-more, .hlg-att-play';

const both = (rest: string) => `${PANEL} ${rest}, ${LAYER} ${rest}`;

export function phoneGlobalStyles(theme: Theme) {
  return {
    'html[data-phone]': {
      overflow: 'hidden',
      overscrollBehavior: 'none',
      // the phone's own text size counts; iOS would only blow the text up when held sideways
      WebkitTextSizeAdjust: 'auto',
      textSizeAdjust: 'auto',
      '@supports (-webkit-touch-callout: none)': { WebkitTextSizeAdjust: '100%' },
    },
    'html[data-phone] body': { overflow: 'hidden', overscrollBehavior: 'none' },
    // what scrolls inside a panel does not pull the page along at its end
    [`${PANEL} *, ${LAYER} *`]: { overscrollBehavior: 'contain' },
    [both('.MuiButton-root')]: { minHeight: 44, minWidth: 44, fontSize: 14 },
    'html[data-phone] .hlg-panel[data-panel="agent"] > *': { width: '100%', maxWidth: COLUMN, marginInline: 'auto' },
    [both(':is([role="radio"], [aria-expanded]).MuiButtonBase-root')]: { minHeight: 44 },
    [both('.MuiIconButton-root')]: { minHeight: 44, minWidth: 44 },
    [both('.MuiInputBase-root:not(.MuiInputBase-multiline)')]: { minHeight: 44 },
    [both('.MuiInputBase-input')]: { fontSize: 16 },
    [both('.cm-content')]: { fontSize: 16 },
    [both('.MuiMenuItem-root')]: { minHeight: 48, fontSize: 15, whiteSpace: 'normal' },
    [both('.MuiFormControlLabel-root')]: { minHeight: 44 },
    [both('.MuiRadio-root')]: { padding: 12 },
    [both('.MuiChip-clickable')]: { minHeight: 44, borderRadius: 22, fontSize: 14 },
    // the rows of the trees and pickers
    [`${both('[role="treeitem"]')}, ${both('[role="option"]:not(.MuiMenuItem-root)')}`]: { height: 'auto', minHeight: 44, fontSize: 14 },
    [`${PANEL} [data-section-header]`]: { height: 44 },
    // no finger hovers: what a row shows then is always there
    [`html[data-phone] :is(${HOVER_ONLY})`]: { opacity: '1 !important' },
    [`${PANEL} .tb-search`]: { height: 44, maxWidth: 'none' },
    [`${PANEL} [aria-label^="Copy commit id"]`]: { minHeight: 44, minWidth: 64 },
    [both('kbd')]: { display: 'none' },
    // links to a heading, 22 px beside it: nothing to tap by accident
    'html[data-phone] .hlg-anchor': { display: 'none' },
    [both('.MuiLink-button')]: { minHeight: 44 },
    // dialogs: the width of the phone, above the keyboard, their buttons large
    [`${LAYER} .MuiDialog-container`]: { height: 'var(--hlg-vh, 100dvh)', marginTop: 'var(--hlg-top, 0px)', paddingTop: SAFE.top, paddingBottom: SAFE.bottom },
    [`${LAYER} .MuiDialog-paper:not(.MuiDialog-paperFullScreen)`]: { margin: 12, width: 'calc(100% - 24px)', maxHeight: 'calc(100% - 24px)' },
    // the command palette and Go to…: all of the list can be scrolled above the keyboard
    [`${LAYER} .MuiDialog-paper.hlg-picker:not(.MuiDialog-paperFullScreen)`]: { top: `calc(var(--hlg-top, 0px) + ${SAFE.top} + 8px)`, margin: 0, maxHeight: `calc(var(--hlg-vh, 100dvh) - ${SAFE.top} - 16px)` },
    [`${LAYER} .hlg-picker > [role="listbox"]`]: { maxHeight: 'none', flex: '1 1 auto', minHeight: 0 },
    [`${LAYER} .MuiDialogTitle-root`]: { fontSize: 17, overflowWrap: 'anywhere' },
    [`${LAYER} .MuiDialogActions-root`]: { flexWrap: 'wrap', gap: 8, padding: '8px 16px 12px', borderTop: `1px solid ${theme.palette.divider}` },
    [`${LAYER} .MuiDialogActions-root > .MuiButton-root`]: { flex: '1 1 0', minWidth: 'max-content', margin: 0, fontSize: 15 },
    [`${LAYER} .MuiMenu-paper`]: { maxHeight: 'calc(100% - 32px)', maxWidth: 'calc(100% - 24px)' },
  };
}
