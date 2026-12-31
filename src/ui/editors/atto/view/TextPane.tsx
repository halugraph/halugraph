/** The program's text, read-only, in the colours of the drawing (docs/spec.md §15.5). What is selected on one side is marked on the other. */
import { useMemo, useRef, useEffect } from 'react';
import { Box } from '@mui/material';
import { alpha, useTheme, type Theme } from '@mui/material/styles';
import CodeMirror, { Decoration, EditorView, type Extension, type Range, type ReactCodeMirrorRef, type ViewUpdate } from '@uiw/react-codemirror';
import { monoFont } from '../../../theme';
import { nameColors } from './colors';
import type { ProgramIndex } from './programIndex';
import { textMarks, type TextRange } from './textMarks';

export interface TextPaneProps {
  text: string;
  index: ProgramIndex;
  marked: TextRange | null;
  /** The mark came from the text itself: then the text does not move. */
  own: boolean;
  phone: boolean;
  onCaret(line: number, column: number): void;
}

function looks(theme: Theme, phone: boolean): Extension {
  const { hlg, text, error, primary, mode } = theme.palette;
  const dark = mode === 'dark';
  const names = Object.fromEntries(nameColors(theme).map((c, i) => [`.atto-t-${i}`, { color: c }]));
  return EditorView.theme(
    {
      '&': { height: '100%', fontSize: phone ? '14px' : '12.5px', backgroundColor: hlg.editor, color: text.primary },
      '.cm-scroller': { fontFamily: monoFont, lineHeight: 1.6 },
      '.cm-content': { padding: '10px 0', caretColor: primary.main },
      '.cm-gutters': { backgroundColor: hlg.editor, color: hlg.textMuted, border: 'none', paddingRight: '4px' },
      '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'transparent' },
      '&.cm-focused': { outline: 'none' },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: `${alpha(primary.main, dark ? 0.35 : 0.2)} !important` },
      '.atto-t-quiet': { color: text.secondary },
      '.atto-t-type': { color: text.secondary, fontStyle: 'italic' },
      '.atto-t-makes': { fontWeight: 700 },
      '.atto-t-note': { color: text.secondary, fontStyle: 'italic' },
      '.atto-t-marked': { backgroundColor: alpha(primary.main, dark ? 0.34 : 0.17), borderRadius: '3px' },
      '.atto-t-error': { textDecoration: `underline wavy ${error.main}`, textUnderlineOffset: '3px' },
      '.atto-t-error-line': { backgroundColor: alpha(error.main, dark ? 0.12 : 0.07) },
      ...names,
    },
    { dark },
  );
}

const CLASS = { keyword: 'atto-t-quiet', type: 'atto-t-type', note: 'atto-t-note', function: 'atto-t-fn', number: '', name: '', sign: '', plain: '' } as const;

export function TextPane({ text, index, marked, own, phone, onCaret }: TextPaneProps) {
  const theme = useTheme();
  const editor = useRef<ReactCodeMirrorRef>(null);
  const lines = useMemo(() => text.split('\n'), [text]);
  const starts = useMemo(() => {
    const out = [0];
    for (const l of lines) out.push(out[out.length - 1] + l.length + 1);
    return out;
  }, [lines]);
  const at = useMemo(
    () => (line: number, column: number) => {
      const i = Math.min(Math.max(line, 1), lines.length) - 1;
      return starts[i] + Math.min(Math.max(column, 1) - 1, lines[i].length);
    },
    [lines, starts],
  );

  const colours = useMemo<Extension>(() => {
    const all: Range<Decoration>[] = [];
    for (const m of textMarks(index, lines)) {
      const cls = [m.color === undefined ? CLASS[m.cls] : `atto-t-${m.color % 8}`, m.makes ? 'atto-t-makes' : ''].filter(Boolean).join(' ');
      const [from, to] = [at(m.line, m.from), at(m.line, m.to)];
      if (cls && from < to) all.push(Decoration.mark({ class: cls }).range(from, to));
    }
    for (const e of index.errors) {
      if (e.line < 1 || e.line > lines.length) continue;
      const start = at(e.line, 1);
      all.push(Decoration.line({ class: 'atto-t-error-line' }).range(start));
      const part = index.at.get(e.node)?.part;
      const from = at(e.line, e.column);
      const to = part?.endColumn !== undefined && part.line === e.line ? at(e.line, part.endColumn) : at(e.line, lines[e.line - 1].length + 1);
      if (from < to) all.push(Decoration.mark({ class: 'atto-t-error' }).range(from, to));
    }
    return EditorView.decorations.of(Decoration.set(all, true));
  }, [index, lines, at]);
  const mark = useMemo<Extension>(() => {
    if (!marked) return [];
    const [from, to] = [at(marked.line, marked.from), at(marked.line, marked.to)];
    return from < to ? EditorView.decorations.of(Decoration.set([Decoration.mark({ class: 'atto-t-marked' }).range(from, to)])) : [];
  }, [marked, at]);
  const look = useMemo(() => looks(theme, phone), [theme, phone]);
  const extensions = useMemo(() => [look, colours, mark, EditorView.contentAttributes.of({ 'aria-label': 'Text of the program' }), EditorView.lineWrapping], [look, colours, mark]);

  useEffect(() => {
    const view = editor.current?.view;
    if (!view || !marked || own) return;
    const pos = at(marked.line, marked.from);
    if (pos <= view.state.doc.length) view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'nearest', yMargin: 60 }) });
  }, [marked, own, at]);

  const onUpdate = (u: ViewUpdate) => {
    // only what a person did, and not the selection that a new text brings
    if (!u.selectionSet || !u.transactions.some((t) => t.isUserEvent('select'))) return;
    const head = u.state.selection.main.head;
    const line = u.state.doc.lineAt(head);
    onCaret(line.number, head - line.from + 1);
  };
  return (
    <Box data-testid="atto-text" sx={{ height: '100%', overflow: 'hidden', '& .cm-theme, & .cm-editor': { height: '100%' } }}>
      <CodeMirror
        ref={editor}
        value={text}
        height="100%"
        theme="none"
        readOnly
        // on a phone it is no field, or the keyboard comes up
        editable={!phone}
        extensions={extensions}
        onUpdate={onUpdate}
        basicSetup={{ foldGutter: false, highlightActiveLine: false, highlightSelectionMatches: false, autocompletion: false, bracketMatching: false, closeBrackets: false, syntaxHighlighting: false }}
      />
    </Box>
  );
}
