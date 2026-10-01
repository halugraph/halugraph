/**
 * CodeMirror 6 look for the node type editor: an editor theme built from the MUI palette (so it
 * matches the dark and the light theme) plus a syntax highlight style for markdown and YAML, and a
 * helper that turns halugraph diagnostics into CodeMirror lint diagnostics.
 */
import { EditorView, type Extension, type Text } from '@uiw/react-codemirror';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Diagnostic as CmDiagnostic } from '@codemirror/lint';
import { tags as t } from '@lezer/highlight';
import { alpha, type Theme } from '@mui/material/styles';
import type { Diagnostic } from '../../../shared/types';
import { monoFont, uiFont } from '../../theme';

/** Syntax colors (VS Code Dark+/Light+ flavoured). */
function syntaxColors(dark: boolean) {
  return dark
    ? { heading: '#569cd6', key: '#9cdcfe', string: '#ce9178', number: '#b5cea8', keyword: '#569cd6', comment: '#6a9955', link: '#3794ff', code: '#d7ba7d', meta: '#808080', quote: '#8b949e' }
    : { heading: '#0451a5', key: '#0451a5', string: '#a31515', number: '#098658', keyword: '#0000ff', comment: '#008000', link: '#006ab1', code: '#795e26', meta: '#8a8a8a', quote: '#6a737d' };
}

/** Highlight style for markdown + YAML. */
export function highlightStyle(dark: boolean): HighlightStyle {
  const c = syntaxColors(dark);
  return HighlightStyle.define([
    { tag: t.heading, color: c.heading, fontWeight: '600' },
    { tag: t.strong, fontWeight: '700' },
    { tag: t.emphasis, fontStyle: 'italic' },
    { tag: t.strikethrough, textDecoration: 'line-through' },
    { tag: [t.link, t.url], color: c.link },
    { tag: t.monospace, color: c.code, fontFamily: monoFont },
    { tag: t.quote, color: c.quote, fontStyle: 'italic' },
    { tag: [t.processingInstruction, t.meta, t.contentSeparator], color: c.meta },
    { tag: [t.propertyName, t.definition(t.propertyName)], color: c.key },
    { tag: [t.string, t.special(t.string)], color: c.string },
    { tag: [t.number, t.integer, t.float], color: c.number },
    { tag: [t.bool, t.null, t.keyword, t.atom], color: c.keyword },
    { tag: [t.comment, t.lineComment, t.blockComment], color: c.comment, fontStyle: 'italic' },
    { tag: [t.punctuation, t.separator, t.bracket, t.squareBracket, t.brace], color: c.meta },
    { tag: [t.labelName, t.typeName, t.tagName], color: c.keyword },
    { tag: t.invalid, color: dark ? '#f85149' : '#e51400' },
  ]);
}

export interface CmThemeOptions {
  /** 'prose' = UI font (markdown fields), 'code' = monospace + gutters (YAML). */
  variant: 'prose' | 'code';
}

const themeCache = new Map<string, Extension>();

/**
 * Editor chrome + highlighting that follow the MUI theme. Cached per variant + palette colors: every
 * EditorView.theme() call mounts new CSS rules, so editors share one extension per look.
 */
export function cmTheme(theme: Theme, opts: CmThemeOptions): Extension {
  const p = theme.palette;
  const key = [opts.variant, p.mode, p.primary.main, p.text.primary, p.hlg.input, p.hlg.inputBorder, p.hlg.widget].join('|');
  let ext = themeCache.get(key);
  if (!ext) {
    ext = buildTheme(theme, opts);
    themeCache.set(key, ext);
  }
  return ext;
}

function buildTheme(theme: Theme, { variant }: CmThemeOptions): Extension {
  const p = theme.palette;
  const dark = p.mode === 'dark';
  const hlg = p.hlg;
  const chrome = EditorView.theme(
    {
      '&': {
        color: p.text.primary,
        backgroundColor: hlg.input,
        fontSize: variant === 'code' ? '12.5px' : '13px',
        borderRadius: '4px',
      },
      '&.cm-focused': { outline: 'none' },
      '.cm-scroller': {
        fontFamily: variant === 'code' ? monoFont : uiFont,
        lineHeight: variant === 'code' ? '1.55' : '1.6',
      },
      '.cm-content': { padding: variant === 'code' ? '8px 0' : '8px 2px', caretColor: p.primary.main },
      '.cm-line': { padding: variant === 'code' ? '0 10px 0 6px' : '0 10px' },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: p.text.primary, borderLeftWidth: '2px' },
      '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
        backgroundColor: `${alpha(p.primary.main, dark ? 0.4 : 0.22)} !important`,
      },
      '.cm-activeLine': { backgroundColor: alpha(p.text.primary, dark ? 0.04 : 0.035) },
      '.cm-gutters': {
        backgroundColor: hlg.input,
        color: hlg.textMuted,
        borderRight: `1px solid ${hlg.inputBorder}`,
        fontFamily: monoFont,
        fontSize: '11.5px',
      },
      '.cm-activeLineGutter': { backgroundColor: alpha(p.text.primary, dark ? 0.06 : 0.05), color: p.text.primary },
      '.cm-placeholder': { color: hlg.textMuted, fontStyle: 'italic' },
      '.cm-matchingBracket': { backgroundColor: alpha(p.primary.main, 0.25), outline: 'none' },
      '.cm-searchMatch': { backgroundColor: alpha(p.warning.main, 0.35) },
      '.cm-tooltip': {
        backgroundColor: hlg.widget,
        color: p.text.primary,
        border: `1px solid ${hlg.widgetBorder}`,
        borderRadius: '4px',
        fontFamily: uiFont,
        fontSize: '12px',
      },
      '.cm-diagnostic': { padding: '4px 8px' },
      '.cm-diagnostic-error': { borderLeftColor: p.error.main },
      '.cm-diagnostic-warning': { borderLeftColor: p.warning.main },
      '.cm-diagnostic-info': { borderLeftColor: p.info.main },
      '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: `underline wavy ${p.error.main}`, textUnderlineOffset: '3px' },
      '.cm-lintRange-warning': { backgroundImage: 'none', textDecoration: `underline wavy ${p.warning.main}`, textUnderlineOffset: '3px' },
      '.cm-panels': { backgroundColor: hlg.sidebar, color: p.text.primary, borderColor: hlg.border },
      '.cm-panel input, .cm-panel button': { fontFamily: uiFont, fontSize: '12px' },
    },
    { dark },
  );
  return [chrome, syntaxHighlighting(highlightStyle(dark))];
}

/** Map halugraph diagnostics (1-based line/column) to CodeMirror lint diagnostics on `doc`. */
export function toCmDiagnostics(doc: Text, diagnostics: readonly Diagnostic[]): CmDiagnostic[] {
  return diagnostics.map((d) => {
    const lineNo = Math.min(Math.max(d.line ?? 1, 1), doc.lines);
    const line = doc.line(lineNo);
    const from = Math.min(line.from + Math.max((d.column ?? 1) - 1, 0), line.to);
    // Underline to the end of the line (at least one character when the line is not empty).
    const to = d.line === undefined ? line.to : Math.max(line.to, Math.min(from + 1, doc.length));
    return { from, to: Math.max(to, from), severity: d.severity, message: d.message, source: d.code };
  });
}
