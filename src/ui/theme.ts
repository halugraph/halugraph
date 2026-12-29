/**
 * MUI theme (VS Code "Dark Modern" / "Light Modern" look, compact density) plus the dockview
 * CSS-variable mapping so the docking workbench matches the MUI palette in both modes.
 *
 * Extra design tokens live in `theme.palette.hlg` (editor/sidebar/border/status bar colors …). *(brands, spec §13.18)* On a site
 * with a brand they are the brand's (`brandTokens.ts`): a colour of the page's own look is a token, never written where it is used.
 */
import { alpha, createTheme, type Theme } from '@mui/material/styles';
import type { DockviewTheme } from 'dockview-react';
import type { BrandLook } from '../shared/brand';
import { BRAND } from './brand';
import { brandTokens, hoverOf, readableOn } from './brandTokens';
import type { ThemeMode } from './state/ui';

export interface HlgTokens {
  /** Editor / canvas background. */
  editor: string;
  /** Side bars, panels, menu bar, tab strips. */
  sidebar: string;
  border: string;
  statusBar: string;
  /** Status bar background while something is busy. */
  statusBarBusy: string;
  statusBarText: string;
  /** Menus, dialogs, palette. */
  widget: string;
  widgetBorder: string;
  input: string;
  inputBorder: string;
  hover: string;
  selection: string;
  textMuted: string;
  /** Tab text of inactive tabs. */
  tabInactiveText: string;
  /** A field's border under the pointer, and a node's. */
  inputHoverBorder: string;
  nodeHoverBorder: string;
  /** The canvas. */
  node: string;
  nodeBorder: string;
  nodeDivider: string;
  /** The header of a node whose type is not known. */
  nodeUnknown: string;
  /** Behind a picture on a node. */
  nodePicture: string;
  canvasDots: string;
  minimap: string;
  minimapNode: string;
  /** In the guide: a link, and behind a listing. */
  docLink: string;
  docCode: string;
  /** Around the Preview at a fixed size. */
  well: string;
  /** Behind an example's small graph. */
  thumbnail: string;
  /** Marked text in a terminal, and while it has no focus. */
  terminalSelection: string;
  terminalSelectionInactive: string;
  /** The colours of the marks, drawings and accents that belong to the product. */
  art: { a: string; b: string; c: string; good: string; note: string };
  /** Text and icons on the gradient of `info` and `secondary`, and on the state colours. */
  onArt: string;
  onError: string;
  onWarning: string;
  onInfo: string;
  onSuccess: string;
}

declare module '@mui/material/styles' {
  interface Palette {
    hlg: HlgTokens;
  }
  interface PaletteOptions {
    hlg?: HlgTokens;
  }
}

const systemFont = "Inter, 'Segoe UI', system-ui, -apple-system, BlinkMacSystemFont, Roboto, 'Helvetica Neue', Arial, sans-serif";
/** A brand's font stands before the page's own. */
const fontOf = (look: BrandLook | null) => (look?.fontFamily ? `"${look.fontFamily}", ${systemFont}` : systemFont);
export const uiFont = fontOf(BRAND.look);
export const monoFont = "'JetBrains Mono', 'Cascadia Code', 'Fira Code', 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace";

const ART = { a: '#3794ff', b: '#8a7cf0', c: '#c586c0', good: '#2ea043', note: '#e2b93d' };

/** halugraph's own look. */
export const hlgTokens: Record<ThemeMode, HlgTokens> = {
  dark: {
    editor: '#1f1f1f',
    sidebar: '#181818',
    border: '#2b2b2b',
    statusBar: '#181818',
    statusBarBusy: '#0078d4',
    statusBarText: '#cccccc',
    widget: '#202020',
    widgetBorder: '#454545',
    input: '#313131',
    inputBorder: '#3c3c3c',
    hover: '#2a2d2e',
    selection: 'rgba(0, 120, 212, 0.28)',
    textMuted: '#8b949e',
    tabInactiveText: '#9d9d9d',
    inputHoverBorder: '#5a5a5a',
    nodeHoverBorder: '#5a5a5a',
    node: '#262626',
    nodeBorder: '#3a3a3a',
    nodeDivider: '#333',
    nodeUnknown: '#303030',
    nodePicture: '#1c1c1c',
    canvasDots: '#3a3a3a',
    minimap: '#181818',
    minimapNode: '#3a3a3a',
    docLink: '#4daafc',
    docCode: '#181818',
    well: '#141414',
    thumbnail: '#171717',
    terminalSelection: alpha('#264f78', 0.95),
    terminalSelectionInactive: alpha('#3a3d41', 0.9),
    art: ART,
    onArt: '#fff',
    onError: '#fff',
    onWarning: '#1f1f1f',
    onInfo: '#fff',
    onSuccess: '#fff',
  },
  light: {
    editor: '#ffffff',
    sidebar: '#f8f8f8',
    border: '#e5e5e5',
    statusBar: '#f8f8f8',
    statusBarBusy: '#005fb8',
    statusBarText: '#3b3b3b',
    widget: '#ffffff',
    widgetBorder: '#d4d4d4',
    input: '#ffffff',
    inputBorder: '#cecece',
    hover: '#f0f0f0',
    selection: 'rgba(0, 95, 184, 0.14)',
    textMuted: '#767676',
    tabInactiveText: '#616161',
    inputHoverBorder: '#a6a6a6',
    nodeHoverBorder: '#b8b8b8',
    node: '#ffffff',
    nodeBorder: '#d6d6d6',
    nodeDivider: '#ececec',
    nodeUnknown: '#f0f0f0',
    nodePicture: '#f5f5f5',
    canvasDots: '#cfcfcf',
    minimap: '#f3f3f3',
    minimapNode: '#d0d0d0',
    docLink: '#005fb8',
    docCode: '#f6f8fa',
    well: '#ececec',
    thumbnail: '#f3f3f3',
    terminalSelection: alpha('#add6ff', 0.9),
    terminalSelectionInactive: alpha('#e5ebf1', 0.9),
    art: ART,
    onArt: '#fff',
    onError: '#fff',
    onWarning: '#fff',
    onInfo: '#fff',
    onSuccess: '#fff',
  },
};

/** Create the app theme for a mode; a brand that has only the other one gets that. */
export function createAppTheme(wanted: ThemeMode, look: BrandLook | null = BRAND.look): Theme {
  const mode = look === null || look.colors[wanted] ? wanted : look.modes[0];
  const own = look?.colors[mode];
  const hlg = own ? brandTokens(own, mode) : hlgTokens[mode];
  const dark = mode === 'dark';
  const accent = own?.accent ?? (dark ? '#0078d4' : '#005fb8');
  const text = own?.text ?? (dark ? '#cccccc' : '#3b3b3b');
  const textSecondary = own?.textSecondary ?? (dark ? '#9d9d9d' : '#616161');
  const states = own
    ? { secondary: own.secondary, error: own.error, warning: own.warning, info: own.info, success: own.success, disabled: own.textDisabled }
    : {
        secondary: dark ? '#c586c0' : '#af00db',
        // Light: text-grade status colours (≥ 4.5:1 on the editor / sidebar / widget surfaces, see
        // theme.test.ts) — they colour problem counts and Explorer names, not just icons.
        error: dark ? '#f85149' : '#d1242f',
        warning: dark ? '#cca700' : '#9a6700',
        info: dark ? '#3794ff' : '#0969da',
        success: dark ? '#2ea043' : '#1a7f37',
        disabled: dark ? '#6e6e6e' : '#a0a0a0',
      };
  /** The brand's corners; a field of several lines and a card stay boxes, however round a button is. */
  const corners = look && { button: look.shape.button, input: look.shape.input, area: Math.min(look.shape.input, 16), card: Math.min(look.shape.card, 24) };
  /** A button on a colour: its text as the brand's contrast rules want it, also under the pointer (`dark`). */
  const on = (main: string, contrastText: string) => (own ? { main, contrastText, dark: hoverOf(main, contrastText) } : { main });

  const onState = { error: hlg.onError, warning: hlg.onWarning, info: hlg.onInfo, success: hlg.onSuccess };

  return createTheme({
    palette: {
      mode,
      primary: own ? on(accent, own.onAccent) : { main: accent, contrastText: '#ffffff' },
      secondary: own ? on(own.secondary, readableOn(own.secondary)) : { main: states.secondary },
      error: on(states.error, hlg.onError),
      warning: on(states.warning, hlg.onWarning),
      info: on(states.info, hlg.onInfo),
      success: on(states.success, hlg.onSuccess),
      background: { default: hlg.editor, paper: hlg.widget },
      text: { primary: text, secondary: textSecondary, disabled: states.disabled },
      divider: hlg.border,
      action: { hover: hlg.hover, selected: hlg.selection },
      hlg,
    },
    shape: { borderRadius: 4 },
    spacing: 8,
    typography: {
      fontFamily: fontOf(look),
      fontSize: 13,
      htmlFontSize: 16,
      button: { textTransform: 'none', fontWeight: 500 },
      h6: { fontSize: 15, fontWeight: 600 },
      subtitle1: { fontSize: 13, fontWeight: 600 },
      subtitle2: { fontSize: 12, fontWeight: 600 },
      body1: { fontSize: 13 },
      body2: { fontSize: 12 },
      caption: { fontSize: 11 },
      overline: { fontSize: 11, fontWeight: 600, letterSpacing: '0.06em', lineHeight: 1.6 },
    },
    components: {
      MuiCssBaseline: {
        styleOverrides: {
          'html, body, #root': { height: '100%' },
          body: {
            backgroundColor: hlg.editor,
            overflow: 'hidden',
            WebkitFontSmoothing: 'antialiased',
            fontFeatureSettings: "'cv11', 'ss01'",
          },
          '*': { scrollbarWidth: 'thin', scrollbarColor: `${alpha(textSecondary, 0.35)} transparent` },
          '*::-webkit-scrollbar': { width: 10, height: 10 },
          '*::-webkit-scrollbar-thumb': {
            backgroundColor: alpha(textSecondary, 0.3),
            border: '2px solid transparent',
            backgroundClip: 'content-box',
            borderRadius: 6,
          },
          '*::-webkit-scrollbar-thumb:hover': { backgroundColor: alpha(textSecondary, 0.5) },
          '*::-webkit-scrollbar-corner': { background: 'transparent' },
          '::selection': { backgroundColor: alpha(accent, 0.4) },
          'code, kbd, pre, samp': { fontFamily: monoFont },
        },
      },
      MuiPaper: { styleOverrides: { root: { backgroundImage: 'none' }, ...(corners ? { outlined: { borderRadius: corners.card } } : {}) } },
      // a button takes the browser's font, also for the plain words in it
      MuiButtonBase: { defaultProps: { disableRipple: true }, ...(own ? { styleOverrides: { root: { fontFamily: fontOf(look) } } } : {}) },
      MuiButton: {
        defaultProps: { size: 'small', disableElevation: true },
        styleOverrides: {
          root: { borderRadius: corners?.button ?? 4, paddingInline: 10, minHeight: 26, lineHeight: 1.4 },
          sizeSmall: { fontSize: 12.5 },
        },
      },
      MuiIconButton: {
        defaultProps: { size: 'small' },
        styleOverrides: { root: { borderRadius: corners?.button ?? 4, padding: 4, '&:hover': { backgroundColor: hlg.hover } } },
      },
      MuiToolbar: { defaultProps: { variant: 'dense' } },
      MuiTextField: { defaultProps: { size: 'small', variant: 'outlined' } },
      // a text or placeholder wider than a narrow field ends in "…", not in a cut word
      MuiInputBase: { styleOverrides: { input: { textOverflow: 'ellipsis' } } },
      MuiOutlinedInput: {
        styleOverrides: {
          root: {
            backgroundColor: hlg.input,
            ...(corners ? { borderRadius: corners.input, '&.MuiInputBase-multiline': { borderRadius: corners.area } } : {}),
            fontSize: 13,
            '& .MuiOutlinedInput-notchedOutline': { borderColor: hlg.inputBorder },
            '&:hover .MuiOutlinedInput-notchedOutline': { borderColor: hlg.inputHoverBorder },
            '&.Mui-focused .MuiOutlinedInput-notchedOutline': { borderColor: accent, borderWidth: 1 },
          },
          input: { paddingTop: 6, paddingBottom: 6 },
        },
      },
      MuiInputLabel: { styleOverrides: { root: { fontSize: 13 } } },
      MuiList: { defaultProps: { dense: true } },
      MuiListItemButton: { styleOverrides: { root: { '&:hover': { backgroundColor: hlg.hover } } } },
      MuiListItemIcon: { styleOverrides: { root: { minWidth: 28, color: 'inherit' } } },
      MuiMenu: {
        styleOverrides: {
          paper: {
            border: `1px solid ${hlg.widgetBorder}`,
            boxShadow: dark ? '0 6px 20px rgba(0,0,0,0.5)' : '0 6px 20px rgba(0,0,0,0.15)',
            minWidth: 200,
            ...(corners ? { borderRadius: Math.min(corners.card, 12) } : {}),
          },
          list: { paddingBlock: 4 },
        },
      },
      MuiMenuItem: {
        defaultProps: { dense: true },
        styleOverrides: {
          root: {
            fontSize: 13,
            minHeight: 26,
            marginInline: 4,
            borderRadius: 4,
            paddingInline: 10,
            '&:hover': { backgroundColor: alpha(accent, dark ? 0.35 : 0.12) },
            '&.Mui-focusVisible': { backgroundColor: alpha(accent, dark ? 0.35 : 0.12) },
          },
        },
      },
      MuiTooltip: {
        defaultProps: { enterDelay: 500, disableInteractive: true },
        styleOverrides: {
          tooltip: {
            fontSize: 12,
            backgroundColor: hlg.widget,
            color: text,
            border: `1px solid ${hlg.widgetBorder}`,
            boxShadow: '0 2px 8px rgba(0,0,0,0.35)',
          },
        },
      },
      MuiDialog: {
        styleOverrides: {
          paper: {
            backgroundColor: hlg.widget,
            border: `1px solid ${hlg.widgetBorder}`,
            boxShadow: dark ? '0 12px 40px rgba(0,0,0,0.6)' : '0 12px 40px rgba(0,0,0,0.18)',
            ...(corners ? { borderRadius: corners.card } : {}),
          },
        },
      },
      MuiDialogTitle: { styleOverrides: { root: { fontSize: 14, fontWeight: 600, padding: '12px 16px' } } },
      MuiDialogContent: { styleOverrides: { root: { padding: '4px 16px 12px' } } },
      MuiDialogActions: { styleOverrides: { root: { padding: '8px 16px 12px', gap: 4 } } },
      MuiChip: { defaultProps: { size: 'small' }, styleOverrides: { root: { fontSize: 11.5, height: 20 } } },
      MuiDivider: { styleOverrides: { root: { borderColor: hlg.border } } },
      MuiLinearProgress: { styleOverrides: { root: { height: 2 } } },
      MuiTab: { styleOverrides: { root: { minHeight: 30, textTransform: 'none', fontSize: 12.5 } } },
      MuiTabs: { styleOverrides: { root: { minHeight: 30 } } },
      MuiBadge: { styleOverrides: { badge: { fontSize: 10, height: 16, minWidth: 16, padding: '0 4px' } } },
      MuiAlert: {
        styleOverrides: { root: { fontSize: 13, alignItems: 'flex-start' } },
        ...(own ? { variants: (['error', 'warning', 'info', 'success'] as const).map((s) => ({ props: { variant: 'filled' as const, severity: s }, style: { backgroundColor: states[s], color: onState[s] } })) } : {}),
      },
      MuiSnackbarContent: { styleOverrides: { root: { fontSize: 13 } } },
    },
  });
}

/** Class added to the dockview root (next to the stock theme class) to scope our overrides. */
export const DOCK_CLASS = 'hlg-dock';

/** dockview theme object for a mode: stock base variables + our overrides (see dockviewVars). */
export function dockviewTheme(mode: ThemeMode): DockviewTheme {
  return {
    name: `halugraph-${mode}`,
    className: `dockview-theme-${mode} ${DOCK_CLASS}`,
    colorScheme: mode,
    gap: 0,
    dndTabIndicator: 'line',
  };
}

/** dockview CSS variables derived from the MUI palette. */
export function dockviewVars(theme: Theme): Record<string, string> {
  const p = theme.palette;
  const hlg = p.hlg;
  return {
    '--dv-group-view-background-color': hlg.editor,
    '--dv-tabs-and-actions-container-background-color': hlg.sidebar,
    '--dv-tabs-and-actions-container-height': '30px',
    '--dv-tabs-and-actions-container-font-size': '12.5px',
    '--dv-activegroup-visiblepanel-tab-background-color': hlg.editor,
    '--dv-activegroup-hiddenpanel-tab-background-color': hlg.sidebar,
    '--dv-inactivegroup-visiblepanel-tab-background-color': hlg.editor,
    '--dv-inactivegroup-hiddenpanel-tab-background-color': hlg.sidebar,
    '--dv-tab-divider-color': hlg.border,
    '--dv-activegroup-visiblepanel-tab-color': p.text.primary,
    '--dv-activegroup-hiddenpanel-tab-color': hlg.tabInactiveText,
    '--dv-inactivegroup-visiblepanel-tab-color': hlg.tabInactiveText,
    '--dv-inactivegroup-hiddenpanel-tab-color': alpha(hlg.tabInactiveText, 0.8),
    '--dv-separator-border': hlg.border,
    '--dv-paneview-header-border-color': hlg.border,
    '--dv-paneview-active-outline-color': p.primary.main,
    '--dv-sash-color': 'transparent',
    '--dv-active-sash-color': p.primary.main,
    '--dv-drag-over-background-color': alpha(p.primary.main, 0.18),
    '--dv-drag-over-border-color': p.primary.main,
    '--dv-edge-dock-indicator-color': p.primary.main,
    '--dv-icon-hover-background-color': hlg.hover,
    '--dv-tabs-container-scrollbar-color': alpha(p.text.secondary, 0.4),
    '--dv-scrollbar-background-color': alpha(p.text.secondary, 0.3),
    '--dv-floating-box-shadow': p.mode === 'dark' ? '0 8px 32px rgba(0,0,0,0.55)' : '0 8px 32px rgba(0,0,0,0.18)',
    '--dv-floating-border': `1px solid ${hlg.widgetBorder}`,
    '--dv-floating-titlebar-background-color': hlg.sidebar,
  };
}

/** Global CSS (for MUI <GlobalStyles>) that applies the dockview variables + tab polish. */
export function dockviewGlobalStyles(theme: Theme) {
  const p = theme.palette;
  const scope = `.dockview-theme-dark.${DOCK_CLASS}, .dockview-theme-light.${DOCK_CLASS}`;
  return {
    [scope]: { ...dockviewVars(theme), fontFamily: theme.typography.fontFamily },
    [`.${DOCK_CLASS} .dv-tabs-and-actions-container`]: { borderBottom: `1px solid ${p.hlg.border}` },
    [`.${DOCK_CLASS} .dv-tab`]: { paddingInline: 0 },
    [`.${DOCK_CLASS} .dv-groupview.dv-active-group > .dv-tabs-and-actions-container .dv-tab.dv-active-tab`]: {
      boxShadow: `inset 0 1px 0 ${p.primary.main}`,
    },
    [`.${DOCK_CLASS} .dv-groupview.dv-inactive-group > .dv-tabs-and-actions-container .dv-tab.dv-active-tab`]: {
      boxShadow: `inset 0 1px 0 ${alpha(p.text.secondary, 0.35)}`,
    },
    [`.${DOCK_CLASS} .dv-sash`]: { transition: 'background-color 0.15s ease 0.2s' },
    // Tab context menu (may be mounted outside the dock element).
    '.dv-context-menu': {
      backgroundColor: `${p.hlg.widget} !important`,
      color: p.text.primary,
      border: `1px solid ${p.hlg.widgetBorder}`,
      borderRadius: 4,
      boxShadow: p.mode === 'dark' ? '0 6px 20px rgba(0,0,0,0.5)' : '0 6px 20px rgba(0,0,0,0.15)',
      fontFamily: theme.typography.fontFamily,
      fontSize: 13,
    },
    [`.${DOCK_CLASS} .dv-sash:hover`]: { backgroundColor: p.primary.main },
  };
}
