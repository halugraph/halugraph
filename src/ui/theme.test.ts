import { DOCK_CLASS, createAppTheme, dockviewTheme, dockviewVars, monoFont, vgTokens } from './theme';

describe('theme', () => {
  it('dark theme follows VS Code Dark Modern', () => {
    const t = createAppTheme('dark');
    expect(t.palette.mode).toBe('dark');
    expect(t.palette.background.default).toBe('#1f1f1f');
    expect(t.palette.vg.sidebar).toBe('#181818');
    expect(t.palette.vg.border).toBe('#2b2b2b');
    expect(t.palette.primary.main).toBe('#0078d4');
    expect(t.palette.vg.statusBar).toBe('#181818');
    expect(t.palette.vg.statusBarBusy).toBe('#0078d4');
  });

  it('light theme has light surfaces', () => {
    const t = createAppTheme('light');
    expect(t.palette.mode).toBe('light');
    expect(t.palette.background.default).toBe('#ffffff');
    expect(t.palette.vg.sidebar).not.toBe(vgTokens.dark.sidebar);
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
      expect(v['--dv-group-view-background-color']).toBe(t.palette.vg.editor);
      expect(v['--dv-tabs-and-actions-container-background-color']).toBe(t.palette.vg.sidebar);
      expect(v['--dv-separator-border']).toBe(t.palette.vg.border);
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
});
