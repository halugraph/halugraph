/**
 * The node type as YAML (serializeNodeTypeYaml), editable. Every change that parses without errors
 * is applied to the definition right away; errors and warnings are shown inline (squiggles +
 * gutter markers) and listed below the editor (click → jump to the line).
 *
 * When the file on disk is not valid YAML (`showDiskText`), the tab loads and shows the file's own
 * text instead of the readable part, so the artist fixes the real file (nothing is applied until it
 * parses; text typed before the file arrives is never replaced). A repair whose result equals what
 * the form already had marks the type for rewrite (store.markForRewrite), so the next Save writes
 * the valid file like any other change.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import CodeMirror, { EditorView, type ReactCodeMirrorRef } from '@uiw/react-codemirror';
import { yaml } from '@codemirror/lang-yaml';
import { lintGutter, linter } from '@codemirror/lint';
import { Alert, Box, Button, Typography } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import CheckCircleOutlined from '@mui/icons-material/CheckCircleOutlined';
import ContentCopyOutlined from '@mui/icons-material/ContentCopyOutlined';
import FormatAlignLeftOutlined from '@mui/icons-material/FormatAlignLeftOutlined';
import { serializeNodeTypeYaml } from '../../../shared';
import type { NodeTypeDef } from '../../../shared/types';
import { api } from '../../api/client';
import { runCommand } from '../../commands/registry';
import { LevelIcon } from '../../notifications/LevelIcon';
import { deepEqual } from '../../state/equal';
import { useStore } from '../../state/store';
import { notify } from '../../state/ui';
import { cmTheme, toCmDiagnostics } from './codemirror';
import { applyYamlText } from './model';

export interface YamlTabProps {
  name: string;
  doc: NodeTypeDef;
  /** The file on disk has YAML errors: load and show its text (GET /api/node) instead of `doc`. */
  showDiskText?: boolean;
  onApply(def: NodeTypeDef): void;
}

/** Editable YAML view of a node type. */
export function YamlTab({ name, doc, showDiskText = false, onApply }: YamlTabProps) {
  const theme = useTheme();
  const [text, setText] = useState(() => serializeNodeTypeYaml(doc));
  /** The editor shows the (broken) file from disk, untouched so far. */
  const [diskShown, setDiskShown] = useState(false);
  /** The artist changed the text in this tab (it is no longer just a view of the doc / the file). */
  const [edited, setEdited] = useState(false);
  const touched = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  const focused = useRef(false);
  const cm = useRef<ReactCodeMirrorRef>(null);
  const labelId = useId();

  const parsed = useMemo(() => applyYamlText(text, name), [text, name]);
  const canonical = useMemo(() => serializeNodeTypeYaml(doc), [doc]);

  // The definition changed elsewhere (form, undo, reload): show it — unless the text already says
  // the same thing, or the user is in the middle of fixing a syntax error.
  useEffect(() => {
    const cur = applyYamlText(textRef.current, name);
    if (cur.ok && deepEqual(cur.value, doc)) return;
    if (!cur.ok && focused.current) return;
    setText(serializeNodeTypeYaml(doc));
    setDiskShown(false);
  }, [doc, name]);

  // A broken file: show its real text (once per mount), unless the artist already started typing.
  const docAtLoad = useRef(doc);
  docAtLoad.current = doc;
  useEffect(() => {
    if (!showDiskText) return;
    let alive = true;
    const loadedFor = docAtLoad.current;
    api.getNode(name).then(
      (res) => {
        if (!alive || touched.current || docAtLoad.current !== loadedFor) return;
        setText(res.text);
        setDiskShown(true);
      },
      () => {
        // Unreachable server: keep showing the readable part.
      },
    );
    return () => {
      alive = false;
    };
  }, [showDiskText, name]);

  const extensions = useMemo(
    () => [
      yaml(),
      EditorView.contentAttributes.of({ 'aria-labelledby': labelId }),
      linter((view) => toCmDiagnostics(view.state.doc, applyYamlText(view.state.doc.toString(), name).diagnostics), { delay: 120 }),
      lintGutter(),
      cmTheme(theme, { variant: 'code' }),
    ],
    [theme, name, labelId],
  );

  const latest = useRef({ doc, name, onApply });
  latest.current = { doc, name, onApply };
  // Stable identity: @uiw/react-codemirror reconfigures the editor whenever onChange changes.
  const onChange = useCallback((value: string) => {
    touched.current = true;
    setEdited(true);
    setDiskShown(false);
    setText(value);
    const cur = latest.current;
    const res = applyYamlText(value, cur.name);
    if (res.ok && !deepEqual(res.value, cur.doc)) cur.onApply(res.value);
  }, []);

  const jumpTo = (line?: number, column?: number) => {
    const view = cm.current?.view;
    if (!view || line === undefined) return;
    const l = view.state.doc.line(Math.min(Math.max(line, 1), view.state.doc.lines));
    const pos = Math.min(l.from + Math.max((column ?? 1) - 1, 0), l.to);
    view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    view.focus();
  };

  const errors = parsed.diagnostics.filter((d) => d.severity === 'error').length;
  const warnings = parsed.diagnostics.length - errors;
  // The broken file was repaired here, but the result is exactly what the form already had (the reader
  // recovered it all): there is nothing unsaved, so Save would leave the broken file as it is.
  // Mark it for rewrite, so Save writes the (now valid) file like any other change.
  const repairOnly = showDiskText && edited && parsed.ok && deepEqual(parsed.value, doc);
  useEffect(() => {
    if (repairOnly) useStore.getState().markForRewrite('node', name);
  }, [repairOnly, name]);
  const pendingRewrite = useStore((s) => s.nodeTypes[name]?.rewrite === true);

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <Typography id={labelId} variant="subtitle1" component="h2" sx={{ fontSize: 13.5, mr: 'auto' }}>
          nodes/{name}.yaml
        </Typography>
        <Box
          role="status"
          data-testid="yaml-status"
          sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, fontSize: 12, color: errors ? 'error.main' : 'text.secondary' }}
        >
          {errors ? (
            <>
              <LevelIcon level="error" />
              {errors === 1 ? '1 error' : `${errors} errors`} — not applied until the YAML is valid
            </>
          ) : (
            <>
              <CheckCircleOutlined sx={{ fontSize: 15, color: 'success.main' }} />
              {warnings ? `Applied · ${warnings === 1 ? '1 warning' : `${warnings} warnings`}` : 'Applied — the form is in sync'}
            </>
          )}
        </Box>
        <Button
          startIcon={<FormatAlignLeftOutlined />}
          disabled={text === canonical}
          onClick={() => setText(canonical)}
          sx={{ color: 'text.secondary' }}
        >
          Reformat
        </Button>
        <Button
          startIcon={<ContentCopyOutlined />}
          onClick={() => {
            navigator.clipboard?.writeText(text).then(
              () => notify('YAML copied to the clipboard', 'success'),
              () => notify('Could not copy to the clipboard', 'error'),
            );
          }}
          sx={{ color: 'text.secondary' }}
        >
          Copy
        </Button>
      </Box>
      {pendingRewrite && (
        <Alert
          severity="success"
          variant="outlined"
          sx={{ py: 0 }}
          action={
            <Button color="inherit" onClick={() => void runCommand('file.save')} sx={{ whiteSpace: 'nowrap' }}>
              Save
            </Button>
          }
        >
          Valid now — the form already had all of it. Save (Ctrl+S) writes the repaired file.
        </Alert>
      )}
      {diskShown && (
        <Alert severity="error" variant="outlined" sx={{ py: 0 }}>
          This is the file as it is on disk — it is not valid YAML. Fix the problems below; the form is updated as soon as the
          text is valid.
        </Alert>
      )}
      <Box
        onFocus={() => {
          focused.current = true;
        }}
        onBlur={() => {
          focused.current = false;
        }}
        sx={(t) => ({
          border: `1px solid ${errors ? t.palette.error.main : t.palette.hlg.inputBorder}`,
          borderRadius: 1,
          overflow: 'hidden',
          '&:focus-within': { borderColor: errors ? t.palette.error.main : t.palette.primary.main },
        })}
      >
        <CodeMirror
          ref={cm}
          value={text}
          onChange={onChange}
          extensions={extensions}
          theme="none"
          minHeight="320px"
          basicSetup={{ foldGutter: false, autocompletion: false, highlightActiveLine: true, closeBrackets: false }}
        />
      </Box>
      <Typography variant="caption" color="text.secondary">
        Tab indents inside the editor — press Esc, then Tab, to move on. Unknown keys are kept.
      </Typography>
      {parsed.diagnostics.length > 0 && (
        <Box component="ul" aria-label="YAML problems" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
          {parsed.diagnostics.map((d) => (
            <Box
              component="li"
              key={d.id}
              sx={{ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 12.5, borderRadius: 0.5, px: 0.5, '&:hover': { bgcolor: 'action.hover' } }}
            >
              <LevelIcon level={d.severity} />
              <Box
                component="button"
                type="button"
                onClick={() => jumpTo(d.line, d.column)}
                sx={{ all: 'unset', cursor: 'pointer', flex: 1, py: 0.25, '&:focus-visible': { outline: '1px solid', outlineColor: 'primary.main' } }}
              >
                {d.message}
                {d.line !== undefined && (
                  <Box component="span" sx={{ color: 'text.secondary', ml: 1 }}>
                    line {d.line}
                    {d.column !== undefined ? `:${d.column}` : ''}
                  </Box>
                )}
              </Box>
            </Box>
          ))}
        </Box>
      )}
    </Box>
  );
}
