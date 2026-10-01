/**
 * A large markdown text field: CodeMirror (markdown mode, theme-matched, soft-wrapped) with a
 * Write / Preview toggle. Used for the four core fields of a node type.
 */
import { useCallback, useId, useMemo, useRef, useState } from 'react';
import CodeMirror, { EditorView } from '@uiw/react-codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { Box, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import { Markdown } from '../../components/Markdown';
import { cmTheme } from './codemirror';

export interface MarkdownFieldProps {
  label: string;
  hint: string;
  value: string;
  placeholder?: string;
  onChange(value: string): void;
  /** Extra element on the header row (e.g. a status chip). */
  adornment?: React.ReactNode;
  /** Stable hook for tests / tours, e.g. "function". */
  field: string;
}

/** Markdown editor with a Write / Preview toggle. */
export function MarkdownField({ label, hint, value, placeholder, onChange, adornment, field }: MarkdownFieldProps) {
  const theme = useTheme();
  const [mode, setMode] = useState<'write' | 'preview'>('write');
  const id = useId();
  const labelId = `${id}-label`;
  // @uiw/react-codemirror reconfigures the editor whenever onChange changes identity: keep it stable.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const stableOnChange = useCallback((v: string) => onChangeRef.current(v), []);
  const hintId = `${id}-hint`;

  const extensions = useMemo(
    () => [
      markdown(),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-labelledby': labelId, 'aria-describedby': hintId, 'aria-multiline': 'true' }),
      cmTheme(theme, { variant: 'prose' }),
    ],
    [theme, labelId, hintId],
  );

  return (
    <Box data-field={field} sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
      <Box sx={{ display: 'flex', alignItems: 'flex-end', gap: 1 }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography id={labelId} component="label" variant="subtitle1" sx={{ display: 'block', fontSize: 13.5 }}>
            {label}
          </Typography>
          <Typography id={hintId} variant="caption" color="text.secondary" sx={{ display: 'block', lineHeight: 1.4 }}>
            {hint}
          </Typography>
        </Box>
        {adornment}
        <ToggleButtonGroup
          size="small"
          exclusive
          value={mode}
          onChange={(_, v: 'write' | 'preview' | null) => v && setMode(v)}
          aria-label={`${label}: write or preview`}
          sx={{ '& .MuiToggleButton-root': { py: 0.125, px: 1, fontSize: 11.5, lineHeight: 1.6, textTransform: 'none' } }}
        >
          <ToggleButton value="write">Write</ToggleButton>
          <ToggleButton value="preview">Preview</ToggleButton>
        </ToggleButtonGroup>
      </Box>
      {mode === 'write' ? (
        <Box
          sx={(t) => ({
            border: `1px solid ${t.palette.hlg.inputBorder}`,
            borderRadius: 1,
            overflow: 'hidden',
            transition: 'border-color 0.12s',
            '&:hover': { borderColor: t.palette.mode === 'dark' ? '#5a5a5a' : '#a6a6a6' },
            '&:focus-within': { borderColor: t.palette.primary.main },
          })}
        >
          <CodeMirror
            value={value}
            onChange={stableOnChange}
            extensions={extensions}
            theme="none"
            placeholder={placeholder}
            minHeight="84px"
            maxHeight="460px"
            indentWithTab={false}
            basicSetup={{
              lineNumbers: false,
              foldGutter: false,
              highlightActiveLine: false,
              highlightActiveLineGutter: false,
              autocompletion: false,
              searchKeymap: false,
              closeBrackets: false,
              bracketMatching: false,
            }}
          />
        </Box>
      ) : (
        <Box
          data-testid={`preview-${field}`}
          sx={(t) => ({
            border: `1px dashed ${t.palette.hlg.inputBorder}`,
            borderRadius: 1,
            px: 1.5,
            py: 1,
            minHeight: 84,
            bgcolor: 'transparent',
          })}
        >
          {value.trim() ? (
            <Markdown>{value}</Markdown>
          ) : (
            <Typography variant="body2" color="text.secondary" sx={{ fontStyle: 'italic' }}>
              Nothing written yet.
            </Typography>
          )}
        </Box>
      )}
    </Box>
  );
}
