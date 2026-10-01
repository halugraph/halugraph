import { createElement } from 'react';
import { render, screen } from '@testing-library/react';
import { InputBase, TextField } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { DOCK_CLASS, createAppTheme, dockviewTheme, dockviewVars, monoFont, hlgTokens } from './theme';

describe('theme', () => {
  it('dark theme follows VS Code Dark Modern', () => {
    const t = createAppTheme('dark');
    expect(t.palette.mode).toBe('dark');
    expect(t.palette.background.default).toBe('#1f1f1f');
    expect(t.palette.hlg.sidebar).toBe('#181818');
    expect(t.palette.hlg.border).toBe('#2b2b2b');
    expect(t.palette.primary.main).toBe('#0078d4');
    expect(t.palette.hlg.statusBar).toBe('#181818');
    expect(t.palette.hlg.statusBarBusy).toBe('#0078d4');
  });

  it('light theme has light surfaces', () => {
    const t = createAppTheme('light');
    expect(t.palette.mode).toBe('light');
    expect(t.palette.background.default).toBe('#ffffff');
    expect(t.palette.hlg.sidebar).not.toBe(hlgTokens.dark.sidebar);
  });

  it('is compact and uses Inter/system fonts; exports a monospace stack', () => {
    const t = createAppTheme('dark');
    expect(t.typography.fontFamily).toMatch(/^Inter/);
    expect(t.typography.fontSize).toBe(13);
    expect(t.components?.MuiButton?.defaultProps?.size).toBe('small');
    expect(t.components?.MuiTextField?.defaultProps?.size).toBe('small');
    expect(monoFont).toMatch(/monospace$/);
  });

  it('maps dockview CSS variables to the palette in both modes', () => {
    for (const mode of ['dark', 'light'] as const) {
      const t = createAppTheme(mode);
      const v = dockviewVars(t);
      expect(v['--dv-group-view-background-color']).toBe(t.palette.hlg.editor);
      expect(v['--dv-tabs-and-actions-container-background-color']).toBe(t.palette.hlg.sidebar);
      expect(v['--dv-separator-border']).toBe(t.palette.hlg.border);
      expect(v['--dv-activegroup-visiblepanel-tab-color']).toBe(t.palette.text.primary);
      expect(v['--dv-active-sash-color']).toBe(t.palette.primary.main);
    }
  });

  it('builds a dockview theme object carrying the mode and our class', () => {
    expect(dockviewTheme('dark')).toMatchObject({ colorScheme: 'dark' });
    expect(dockviewTheme('dark').className).toContain('dockview-theme-dark');
    expect(dockviewTheme('light').className).toContain('dockview-theme-light');
    expect(dockviewTheme('light').className).toContain(DOCK_CLASS);
  });

  // A long placeholder in a narrow field (Problems filter at 1280 px, sidebar searches) ended in a cut
  // word ("…node, cod"); single-line inputs end overflowing text with an ellipsis instead.
  it('single-line inputs end overflowing text (and placeholders) with an ellipsis', () => {
    render(
      createElement(
        ThemeProvider,
        { theme: createAppTheme('dark') },
        createElement(InputBase, { placeholder: 'Filter — text, graph, node, code', inputProps: { 'aria-label': 'base' } }),
        createElement(TextField, { placeholder: 'Search node types…', slotProps: { htmlInput: { 'aria-label': 'field' } } }),
      ),
    );
    for (const name of ['base', 'field']) expect(getComputedStyle(screen.getByRole('textbox', { name })).textOverflow).toBe('ellipsis');
  });

  // Status colours are used as TEXT too (problem counts, Explorer names with problems, "1 question",
  // toolbar badges), so they need the WCAG AA text contrast (4.5:1) on every surface they sit on.
  it.each(['dark', 'light'] as const)('status colours are readable as text on the %s surfaces (WCAG AA)', (mode) => {
    const t = createAppTheme(mode);
    const surfaces = { editor: t.palette.hlg.editor, sidebar: t.palette.hlg.sidebar, widget: t.palette.hlg.widget };
    for (const status of ['error', 'warning', 'info', 'success'] as const) {
      for (const [name, bg] of Object.entries(surfaces)) {
        const ratio = contrast(t.palette[status].main, bg);
        expect(ratio, `${mode} ${status}.main ${t.palette[status].main} on ${name} ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb colour: ${hex}`);
  const [r, g, b] = m.slice(1).map((h) => {
    const c = parseInt(h, 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two #rrggbb colours. */
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

