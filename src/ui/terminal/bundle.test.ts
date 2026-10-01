/**
 * xterm.js must stay out of the main bundle (spec §11: lazy-loaded on the first terminal, ~106 KB
 * gzipped): only type imports of `@xterm/*` in app code, and the bundle module is only imported
 * dynamically (loadXterm.ts). Checked on the sources, so it needs no build.
 */
const sources = import.meta.glob(['../**/*.ts', '../**/*.tsx', '!../**/*.test.ts', '!../**/*.test.tsx'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/** Static (non-type) import / export-from statements of a module. */
function staticImports(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/^\s*(import|export)\s+(?!type\b)([^'"]*?)\s*from\s*['"]([^'"]+)['"]/gm)) out.push(m[3]);
  for (const m of code.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) out.push(m[1]);
  return out;
}

describe('xterm stays lazy', () => {
  it('finds the sources', () => {
    expect(Object.keys(sources).some((p) => p.endsWith('/TerminalView.tsx'))).toBe(true);
    expect(Object.keys(sources).some((p) => p.endsWith('/Workbench.tsx'))).toBe(true);
    expect(Object.keys(sources).length).toBeGreaterThan(100);
    expect(Object.keys(sources).some((p) => p.endsWith('/xtermBundle.ts'))).toBe(true);
  });

  it('only xtermBundle.ts imports @xterm/* at run time', () => {
    const offenders: string[] = [];
    for (const [path, code] of Object.entries(sources)) {
      if (path.endsWith('/xtermBundle.ts')) continue;
      for (const spec of staticImports(code)) if (spec.startsWith('@xterm/')) offenders.push(`${path}: ${spec}`);
    }
    expect(offenders).toEqual([]);
  });

  it('nothing imports xtermBundle statically; loadXterm imports it dynamically', () => {
    const offenders: string[] = [];
    for (const [path, code] of Object.entries(sources)) {
      for (const spec of staticImports(code)) if (/xtermBundle$/.test(spec)) offenders.push(path);
    }
    expect(offenders).toEqual([]);
    const loader = Object.entries(sources).find(([p]) => p.endsWith('/loadXterm.ts'))![1];
    expect(loader).toMatch(/import\(\s*['"]\.\/xtermBundle['"]\s*\)/);
  });

  it('the fake xterm used by tests is never imported by app code', () => {
    const offenders = Object.entries(sources)
      .filter(([p]) => !p.endsWith('/fakeXterm.ts'))
      .filter(([, code]) => staticImports(code).some((s) => /fakeXterm$/.test(s)))
      .map(([p]) => p);
    expect(offenders).toEqual([]);
  });
});
