/**
 * Source view of a graph (spec §7.3): the YAML file (serializeGraphYaml of the in-memory doc) in a
 * theme-matched CodeMirror editor. Edits are applied on Ctrl/Cmd+Enter, blur, or right before a
 * Save / Compile (store beforeSave flush) when they parse without errors (one undo step); parse problems are listed in a bar
 * with their line numbers. Unapplied text is a draft (`sourceDrafts.ts`): changes to the graph from elsewhere do not
 * overwrite it, applying it merges them, and it is still there when the view was hidden meanwhile.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { alpha, useTheme, type Theme } from '@mui/material/styles';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import CodeMirror, { EditorView, Prec, keymap, type Extension, type ReactCodeMirrorRef, type ViewUpdate } from '@uiw/react-codemirror';
import { yaml } from '@codemirror/lang-yaml';
import { syntaxHighlighting } from '@codemirror/language';
import { highlightStyle } from '../nodetype/codemirror';
import { parseSource, serializeGraphYaml, type Diagnostic } from './sourceModel';
import { applyDraft, setDraft, takeDraft, useSourceDrafts } from './sourceDrafts';
import { useStore } from '../../state/store';
import { useBeforeSave } from '../../state/useBeforeSave';
import { monoFont } from '../../theme';

const highlighting = new Map<boolean, Extension>();

/** YAML colors that suit the editor background (shared with the node type editor: same palette). */
function yamlHighlighting(dark: boolean): Extension {
  let ext = highlighting.get(dark);
  if (!ext) highlighting.set(dark, (ext = syntaxHighlighting(highlightStyle(dark))));
  return ext;
}

function editorTheme(theme: Theme): Extension {
  const hlg = theme.palette.hlg;
  const dark = theme.palette.mode === 'dark';
  return EditorView.theme(
    {
      '&': { height: '100%', fontSize: '12.5px', backgroundColor: hlg.editor, color: theme.palette.text.primary },
      '.cm-scroller': { fontFamily: monoFont, lineHeight: 1.55 },
      '.cm-content': { caretColor: theme.palette.primary.main, padding: '8px 0' },
      '.cm-gutters': { backgroundColor: hlg.editor, color: hlg.textMuted, border: 'none', paddingRight: '4px' },
      '.cm-activeLine': { backgroundColor: alpha(theme.palette.text.primary, dark ? 0.04 : 0.035) },
      '.cm-activeLineGutter': { backgroundColor: 'transparent', color: theme.palette.text.primary },
      '&.cm-focused': { outline: 'none' },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: `${alpha(theme.palette.primary.main, dark ? 0.35 : 0.22)} !important` },
      '.cm-cursor': { borderLeftColor: theme.palette.primary.main },
      '.cm-foldPlaceholder': { backgroundColor: 'transparent', border: `1px solid ${hlg.widgetBorder}`, color: hlg.textMuted },
      '.cm-panels': { backgroundColor: hlg.sidebar, color: theme.palette.text.primary },
      '.cm-searchMatch': { backgroundColor: alpha(theme.palette.warning.main, 0.3) },
    },
    { dark },
  );
}

export interface SourceViewProps {
  graph: string;
  /** Called after an apply / Esc so the caller can move focus. */
  onDone?(): void;
}

/** YAML source editor of one graph. */
export function SourceView({ graph }: SourceViewProps) {
  const theme = useTheme();
  const doc = useStore((s) => s.graphs[graph]?.doc);
  const docDirty = useStore((s) => s.graphs[graph]?.dirty ?? false);
  const serialized = useMemo(() => (doc ? serializeGraphYaml(doc) : ''), [doc]);
  const draft = useSourceDrafts((s) => s.drafts.get(graph));
  const text = draft?.text ?? serialized;
  const [problems, setProblems] = useState<Diagnostic[]>(() => (draft ? parseSource(draft.text, graph).diagnostics : []));
  const [applied, setApplied] = useState(false);
  const cmRef = useRef<ReactCodeMirrorRef>(null);
  const staleBase = draft !== undefined && serialized !== draft.base;

  // problems belong to the text on screen: gone when that follows the graph again
  const lastSerialized = useRef(serialized);
  useEffect(() => {
    if (lastSerialized.current !== serialized && !draft && !applied) setProblems([]);
    lastSerialized.current = serialized;
  }, [serialized, draft, applied]);

  const onChange = useCallback(
    (value: string, update: ViewUpdate) => {
      // the text before this change, not the graph's: while somebody types, the editor takes a new text with a delay
      const base = useSourceDrafts.getState().drafts.get(graph)?.base ?? update.startState.doc.toString();
      setDraft(graph, value === base ? null : { text: value, base, clash: false });
    },
    [graph],
  );

  const apply = useCallback(() => {
    if (!useSourceDrafts.getState().drafts.has(graph)) return;
    const result = applyDraft(graph);
    setProblems(result.diagnostics);
    if (result.applied) setApplied(true);
  }, [graph]);

  // Save / Compile (Ctrl+S works while typing here) apply the edited text first.
  useBeforeSave(apply, draft !== undefined);

  useEffect(() => {
    if (!applied) return;
    const t = setTimeout(() => setApplied(false), 1600);
    return () => clearTimeout(t);
  }, [applied]);

  const discard = () => {
    setDraft(graph, null);
    setProblems([]);
  };

  const extensions = useMemo(
    () => [
      yaml(),
      editorTheme(theme),
      yamlHighlighting(theme.palette.mode === 'dark'),
      EditorView.lineWrapping,
      Prec.highest(
        keymap.of([
          { key: 'Mod-Enter', run: () => (apply(), true) },
          // Apply, then let Save continue (note: the global Save listener runs first — see docs).
          { key: 'Mod-s', run: () => (apply(), false) },
        ]),
      ),
      EditorView.domEventHandlers({ blur: () => void apply() }),
    ],
    [theme, apply],
  );

  const errors = problems.filter((d) => d.severity === 'error');
  const warnings = problems.filter((d) => d.severity !== 'error');

  if (!doc) return null;
  return (
    <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }} data-testid="graph-source">
      <Box
        sx={(t) => ({
          display: 'flex',
          alignItems: 'center',
          gap: 1,
          px: 1.5,
          height: 28,
          flex: 'none',
          fontSize: 12,
          color: 'text.secondary',
          borderBottom: `1px solid ${t.palette.hlg.border}`,
          bgcolor: t.palette.hlg.sidebar,
        })}
      >
        <Typography variant="caption" noWrap sx={{ color: 'text.secondary', minWidth: 0, ...(draft?.clash ? { display: 'none' } : {}) }}>
          {applied ? 'Applied ✓' : draft ? 'Edited — Ctrl+Enter or click outside to apply' : `graphs/${graph}.yml${docDirty ? ' · includes unsaved changes' : ''}`}
        </Typography>
        <Box sx={{ flex: 1 }} />
        {staleBase && !draft.clash && (
          <Typography variant="caption" sx={{ color: 'warning.main' }}>
            The graph changed meanwhile.
          </Typography>
        )}
        {draft?.clash && (
          <Typography role="alert" variant="caption" noWrap sx={{ color: 'warning.main', minWidth: 0 }}>
            Not applied: the graph changed in the same places.
          </Typography>
        )}
        {draft && (
          <Button size="small" onClick={discard} sx={{ height: 22, flexShrink: 0 }}>
            Discard edits
          </Button>
        )}
        {draft && (
          <Button size="small" variant="contained" onClick={() => (draft.clash ? takeDraft(graph) : apply())} sx={{ height: 22, flexShrink: 0 }}>
            {draft.clash ? 'Use my text' : 'Apply'}
          </Button>
        )}
      </Box>
      <Box sx={{ flex: 1, minHeight: 0, overflow: 'hidden', '& .cm-theme, & .cm-editor': { height: '100%' } }}>
        <CodeMirror
          ref={cmRef}
          value={text}
          height="100%"
          theme="none"
          extensions={extensions}
          onChange={onChange}
          basicSetup={{ highlightActiveLine: true, foldGutter: true, autocompletion: false }}
          aria-label={`YAML source of graph ${graph}`}
        />
      </Box>
      {problems.length > 0 && (
        <Box
          role="alert"
          aria-label="YAML problems"
          sx={(t) => ({
            flex: 'none',
            maxHeight: 120,
            overflowY: 'auto',
            borderTop: `1px solid ${t.palette.hlg.border}`,
            bgcolor: alpha(errors.length ? t.palette.error.main : t.palette.warning.main, 0.08),
            px: 1.5,
            py: 0.75,
          })}
        >
          {[...errors, ...warnings].map((d) => (
            <Box key={d.id} sx={{ display: 'flex', gap: 0.75, alignItems: 'flex-start', fontSize: 12, py: 0.125 }}>
              {d.severity === 'error' ? <ErrorOutlined sx={{ fontSize: 15, color: 'error.main', mt: '1px' }} /> : <WarningAmberOutlined sx={{ fontSize: 15, color: 'warning.main', mt: '1px' }} />}
              <Box component="span" sx={{ fontFamily: monoFont, color: 'text.secondary', flex: 'none' }}>
                {d.line !== undefined ? `${d.line}:${d.column ?? 1}` : ''}
              </Box>
              <span>{d.message}</span>
            </Box>
          ))}
          {errors.length > 0 && (
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              Not applied — fix the errors (or discard your edits).
            </Typography>
          )}
        </Box>
      )}
    </Box>
  );
}
