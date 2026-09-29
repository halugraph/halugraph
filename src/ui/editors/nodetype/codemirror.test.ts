import { Text } from '@uiw/react-codemirror';
import type { Diagnostic } from '../../../shared/types';
import { createAppTheme } from '../../theme';
import { cmTheme, highlightStyle, toCmDiagnostics } from './codemirror';

const diag = (patch: Partial<Diagnostic>): Diagnostic => ({ id: 'x', severity: 'error', code: 'yaml-syntax', message: 'bad', source: 'yaml', ...patch });

describe('toCmDiagnostics', () => {
  const doc = Text.of(['description: hi', 'function: |', '  text', '']);

  it('maps 1-based line/column to offsets and underlines to the end of the line', () => {
    const [d] = toCmDiagnostics(doc, [diag({ line: 2, column: 3 })]);
    expect(d.from).toBe(doc.line(2).from + 2);
    expect(d.to).toBe(doc.line(2).to);
    expect(d.severity).toBe('error');
    expect(d.message).toBe('bad');
    expect(d.source).toBe('yaml-syntax');
  });

  it('clamps out-of-range lines/columns and handles missing positions', () => {
    const [a, b, c] = toCmDiagnostics(doc, [diag({ line: 99, column: 99 }), diag({ line: 0, column: 0 }), diag({})]);
    expect(a.from).toBeLessThanOrEqual(doc.length);
    expect(a.to).toBeGreaterThanOrEqual(a.from);
    expect(b.from).toBe(0);
    expect(c.from).toBe(0);
    expect(c.to).toBe(doc.line(1).to);
  });

  it('works on an empty document', () => {
    const [d] = toCmDiagnostics(Text.of(['']), [diag({ line: 1, column: 1, severity: 'warning' })]);
    expect(d).toMatchObject({ from: 0, to: 0, severity: 'warning' });
  });
});

describe('themes', () => {
  it('caches one extension per variant and palette', () => {
    const a = cmTheme(createAppTheme('dark'), { variant: 'prose' });
    expect(cmTheme(createAppTheme('dark'), { variant: 'prose' })).toBe(a);
    expect(cmTheme(createAppTheme('dark'), { variant: 'code' })).not.toBe(a);
    expect(cmTheme(createAppTheme('light'), { variant: 'prose' })).not.toBe(a);
  });

  it('builds for both modes and variants', () => {
    for (const mode of ['dark', 'light'] as const) {
      expect(highlightStyle(mode === 'dark')).toBeTruthy();
      for (const variant of ['prose', 'code'] as const) expect(cmTheme(createAppTheme(mode), { variant })).toBeTruthy();
    }
  });
});
