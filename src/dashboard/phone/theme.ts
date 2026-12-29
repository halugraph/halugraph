/**
 * *(mobile first)* The dashboard's theme in its phone form, over the project UI's (`src/ui/theme.ts`): targets of at least
 * 44 px, 16 px text fields (iOS zooms into smaller ones), full-screen dialogs with their buttons at the bottom, tables as
 * cards (each cell names its column with `data-label`), hints on a tap instead of on hover, toasts under the top bar.
 * There are no breakpoints: with **Phone layout: Always** a wide window gets the same page.
 */
import { createTheme, type Components, type Theme } from '@mui/material/styles';

export const HEADER_HEIGHT = 52;
export const NAV_HEIGHT = 56;
/** The phone form's column: centred when the window is wider. */
export const COLUMN = 640;
/** A phone held sideways. */
export const LOW = '@media (max-height: 480px)';

export const SAFE_BOTTOM = 'env(safe-area-inset-bottom, 0px)';
/** Left and right space that centres {@link COLUMN} and keeps clear of a notch. */
export const sidePadding = (side: 'left' | 'right', least = 16) => `max(${least}px, calc((100% - ${COLUMN}px) / 2), env(safe-area-inset-${side}, 0px))`;

/** The `sx` of a page's `main` in the phone form. */
export const phoneMain = { pl: sidePadding('left', 12), pr: sidePadding('right', 12), pt: 1.5 } as const;

/** The page itself: no bounce at its ends, and the phone's own text size (iOS would only blow the text up when held sideways). */
export const PHONE_PAGE = {
  overscrollBehavior: 'none',
  WebkitTextSizeAdjust: 'auto',
  textSizeAdjust: 'auto',
  '@supports (-webkit-touch-callout: none)': { WebkitTextSizeAdjust: '100%' },
} as const;

const sides = { paddingLeft: sidePadding('left'), paddingRight: sidePadding('right') };
/** A small control's press area: 44 px high, whatever it looks like. */
const press = { content: '""', position: 'absolute', left: 0, right: 0, top: '50%', height: 44, transform: 'translateY(-50%)' } as const;

const components: Components<Theme> = {
  MuiButton: { styleOverrides: { root: { minHeight: 44, minWidth: 44, paddingInline: 14, fontSize: 14 }, sizeSmall: { fontSize: 14 } } },
  MuiIconButton: { styleOverrides: { root: { minWidth: 44, minHeight: 44 } } },
  MuiMenuItem: { styleOverrides: { root: { minHeight: 48, fontSize: 16, marginInline: 8, '& .MuiTypography-root': { fontSize: 16 } } } },
  MuiOutlinedInput: { styleOverrides: { root: { minHeight: 48, fontSize: 16 }, input: { fontSize: 16 } } },
  MuiInputLabel: { styleOverrides: { root: { fontSize: 16, '&:not(.MuiInputLabel-shrink)': { transform: 'translate(14px, 12px) scale(1)' } } } },
  MuiFormHelperText: { styleOverrides: { root: { fontSize: 13 } } },
  MuiRadio: { styleOverrides: { root: { padding: 12 } } },
  MuiCheckbox: { styleOverrides: { root: { padding: 12 } } },
  MuiFormControlLabel: { styleOverrides: { root: { minHeight: 44 }, label: { fontSize: 15 } } },
  MuiChip: { styleOverrides: { root: { '&.MuiChip-clickable': { position: 'relative', overflow: 'visible' }, '&.MuiChip-clickable::after': press } } },
  // a link that stands alone says `data-thumb`; one within a sentence keeps the line's height
  MuiLink: { styleOverrides: { root: { '&[data-thumb]': { position: 'relative' }, '&[data-thumb]::after': press } } },
  MuiTooltip: { defaultProps: { enterDelay: 0, enterTouchDelay: 0, leaveTouchDelay: 5000 } },
  MuiAlert: {
    styleOverrides: {
      root: { flexWrap: 'wrap' },
      message: { flex: '1 1 180px', minWidth: 0, overflowWrap: 'anywhere' },
      action: { paddingTop: 0, paddingLeft: 0, marginRight: 0, alignItems: 'center' },
    },
  },
  MuiSnackbar: {
    styleOverrides: {
      root: {
        left: 'max(8px, env(safe-area-inset-left, 0px))',
        right: 'max(8px, env(safe-area-inset-right, 0px))',
        transform: 'none',
        '& > .MuiPaper-root': { flex: 1, maxWidth: COLUMN, alignItems: 'center' },
      },
      // the page's toasts go under the top bar, away from the thumb; one with Undo stays above the bottom bar
      anchorOriginBottomCenter: { bottom: 'auto', top: `calc(${HEADER_HEIGHT + 8}px + env(safe-area-inset-top, 0px))` },
      anchorOriginBottomLeft: { bottom: `calc(${NAV_HEIGHT + 8}px + ${SAFE_BOTTOM})` },
    },
  },
  MuiDialog: {
    defaultProps: { fullScreen: true },
    styleOverrides: {
      paperFullScreen: { position: 'absolute', top: 'var(--hlg-top, 0px)', height: 'var(--hlg-vh, 100dvh)', border: 0 },
    },
  },
  MuiDialogTitle: { styleOverrides: { root: { ...sides, fontSize: 18, paddingTop: `calc(14px + env(safe-area-inset-top, 0px))`, overflowWrap: 'anywhere', [LOW]: { paddingTop: 8, paddingBottom: 6 } } } },
  MuiDialogContent: { styleOverrides: { root: { ...sides, '& .MuiTypography-root': { fontSize: 14 } } } },
  MuiDialogActions: {
    styleOverrides: {
      root: ({ theme }) => ({
        ...sides,
        borderTop: `1px solid ${theme.palette.divider}`,
        paddingTop: 10,
        paddingBottom: `calc(10px + ${SAFE_BOTTOM})`,
        gap: 8,
        flexWrap: 'wrap',
        '& > .MuiBox-root': { display: 'none' }, // a spacer between the desktop's buttons
        '& > .MuiButton-root': { flex: '1 1 0', minWidth: 'max-content', minHeight: 48, margin: 0, fontSize: 15 },
        '& > .MuiButton-text': { border: `1px solid ${theme.palette.hlg.widgetBorder}` },
        [LOW]: { paddingTop: 6, paddingBottom: `calc(6px + ${SAFE_BOTTOM})`, '& > .MuiButton-root': { flex: '1 1 0', minWidth: 'max-content', minHeight: 44, margin: 0, fontSize: 15 } },
      }),
    },
  },
  MuiTableContainer: { styleOverrides: { root: { '&&': { overflow: 'visible', maxHeight: 'none' } } } },
  MuiTable: {
    styleOverrides: {
      root: ({ theme }) => ({
        // a table of a few narrow columns says `data-compact` and stays one
        '&&:not([data-compact])': {
          display: 'block',
          minWidth: 0,
          '& thead': { display: 'none' },
          '& tbody': { display: 'block' },
          '& tr': { display: 'block', padding: '10px 16px', borderTop: `1px solid ${theme.palette.divider}` },
          '& tbody tr:first-of-type': { borderTop: 0 },
          '& td': { display: 'block', padding: '3px 0', border: 0, whiteSpace: 'normal', textAlign: 'left', minWidth: 0, maxWidth: 'none', fontSize: 14, overflowWrap: 'anywhere' },
          '& td:empty': { display: 'none' },
          '& td[data-label]': { display: 'grid', gridTemplateColumns: '104px minmax(0, 1fr)', columnGap: 8, alignItems: 'baseline', justifyItems: 'start' },
          '& td[data-label] > *': { gridColumn: 2 },
          '& td[data-label]::before': { content: 'attr(data-label)', gridColumn: 1, gridRow: 1, fontSize: 12.5, color: theme.palette.text.secondary },
          '& td[data-label] > .MuiBox-root': { width: '100%' },
        },
      }),
    },
  },
};

const breakpoints = createTheme({ breakpoints: { values: { xs: 0, sm: 1e5, md: 1e5 + 1, lg: 1e5 + 2, xl: 1e5 + 3 } } }).breakpoints;

export function phoneTheme(base: Theme): Theme {
  return { ...base, breakpoints, components: createTheme({ components: base.components }, { components }).components };
}
