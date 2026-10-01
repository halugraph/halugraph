/**
 * xterm colours from the MUI theme (spec §11: dark and light, live). The background and text follow
 * the dock panels (`hlg.sidebar`, `text.primary`); the 16 ANSI colours are VS Code's terminal palettes
 * for dark and light backgrounds. `TERMINAL_MIN_CONTRAST` makes xterm lighten / darken any foreground
 * that would be hard to read on its background (a program's yellow-on-white stays legible).
 */
import type { ITheme } from '@xterm/xterm';
import { alpha, type Theme } from '@mui/material/styles';

/** xterm `minimumContrastRatio` (WCAG AA for text). */
export const TERMINAL_MIN_CONTRAST = 4.5;

type Ansi = Pick<
  ITheme,
  | 'black'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'
  | 'brightBlack'
  | 'brightRed'
  | 'brightGreen'
  | 'brightYellow'
  | 'brightBlue'
  | 'brightMagenta'
  | 'brightCyan'
  | 'brightWhite'
>;

/** VS Code's default terminal ANSI colours on dark backgrounds. */
export const ANSI_DARK: Required<Ansi> = {
  black: '#000000',
  red: '#cd3131',
  green: '#0dbc79',
  yellow: '#e5e510',
  blue: '#2472c8',
  magenta: '#bc3fbc',
  cyan: '#11a8cd',
  white: '#e5e5e5',
  brightBlack: '#666666',
  brightRed: '#f14c4c',
  brightGreen: '#23d18b',
  brightYellow: '#f5f543',
  brightBlue: '#3b8eea',
  brightMagenta: '#d670d6',
  brightCyan: '#29b8db',
  brightWhite: '#e5e5e5',
};

/** VS Code's default terminal ANSI colours on light backgrounds. */
export const ANSI_LIGHT: Required<Ansi> = {
  black: '#000000',
  red: '#cd3131',
  green: '#00bc00',
  yellow: '#949800',
  blue: '#0451a5',
  magenta: '#bc05bc',
  cyan: '#0598bc',
  white: '#555555',
  brightBlack: '#666666',
  brightRed: '#cd3131',
  brightGreen: '#14ce14',
  brightYellow: '#a3a700',
  brightBlue: '#0451a5',
  brightMagenta: '#bc05bc',
  brightCyan: '#0598bc',
  brightWhite: '#a5a5a5',
};

/** The xterm theme for a MUI theme. */
export function terminalTheme(theme: Theme): ITheme {
  const dark = theme.palette.mode === 'dark';
  const background = theme.palette.hlg.sidebar;
  const foreground = theme.palette.text.primary;
  return {
    ...(dark ? ANSI_DARK : ANSI_LIGHT),
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground: dark ? alpha('#264f78', 0.95) : alpha('#add6ff', 0.9),
    selectionInactiveBackground: dark ? alpha('#3a3d41', 0.9) : alpha('#e5ebf1', 0.9),
    scrollbarSliderBackground: alpha(dark ? '#797979' : '#646464', 0.4),
    scrollbarSliderHoverBackground: alpha(dark ? '#646464' : '#646464', 0.7),
    scrollbarSliderActiveBackground: alpha(dark ? '#bfbfbf' : '#000000', 0.4),
    overviewRulerBorder: theme.palette.hlg.border,
  };
}

/** Search match decorations (addon-search) that read on the terminal background. */
export function searchDecorations(theme: Theme) {
  const dark = theme.palette.mode === 'dark';
  return {
    matchBackground: dark ? '#623315' : '#f8c9ab',
    matchBorder: dark ? '#623315' : '#f8c9ab',
    matchOverviewRuler: dark ? '#d18616' : '#d18616',
    activeMatchBackground: dark ? '#9e6a03' : '#f2b62c',
    activeMatchBorder: dark ? '#ffd33d' : '#a8750d',
    activeMatchColorOverviewRuler: dark ? '#ffd33d' : '#a8750d',
  };
}
