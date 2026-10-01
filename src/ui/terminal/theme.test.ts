import { getContrastRatio } from '@mui/material/styles';
import { createAppTheme } from '../theme';
import { ANSI_DARK, ANSI_LIGHT, searchDecorations, terminalTheme, TERMINAL_MIN_CONTRAST } from './theme';

describe('terminalTheme', () => {
  for (const mode of ['dark', 'light'] as const) {
    const theme = createAppTheme(mode);
    const t = terminalTheme(theme);

    it(`${mode}: background and text follow the dock panels`, () => {
      expect(t.background).toBe(theme.palette.hlg.sidebar);
      expect(t.foreground).toBe(theme.palette.text.primary);
      expect(t.cursor).toBe(theme.palette.text.primary);
      expect(t.cursorAccent).toBe(theme.palette.hlg.sidebar);
    });

    it(`${mode}: the default text is text-grade (≥ ${TERMINAL_MIN_CONTRAST}:1)`, () => {
      expect(getContrastRatio(t.foreground!, t.background!)).toBeGreaterThanOrEqual(TERMINAL_MIN_CONTRAST);
    });

    it(`${mode}: uses the ${mode} ANSI palette with all 16 colours`, () => {
      const ansi = mode === 'dark' ? ANSI_DARK : ANSI_LIGHT;
      for (const [k, v] of Object.entries(ansi)) expect(t[k as keyof typeof t]).toBe(v);
      expect(Object.keys(ansi)).toHaveLength(16);
    });

    it(`${mode}: the chromatic ANSI colours stand out from the background (≥ 2:1 before xterm's contrast fix)`, () => {
      const chromatic = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan'] as const;
      for (const k of chromatic) expect(getContrastRatio(t[k]!, t.background!), k).toBeGreaterThanOrEqual(2);
    });

    it(`${mode}: the selection and search colours are valid CSS colours`, () => {
      for (const c of [t.selectionBackground, t.selectionInactiveBackground, ...Object.values(searchDecorations(theme))]) {
        expect(c).toMatch(/^(#[0-9a-f]{6}|rgba?\(.+\))$/i);
      }
    });
  }

  it('dark and light differ (a theme switch re-colours the terminal)', () => {
    expect(terminalTheme(createAppTheme('dark')).background).not.toBe(terminalTheme(createAppTheme('light')).background);
  });
});
