/**
 * The action editor — the most important field of the Inspector: what the node should do, in plain
 * words (markdown allowed). Large autosizing text area, Write / Preview toggle, character and word
 * count, a type-specific example as placeholder. Every keystroke is applied to the graph with a
 * coalesce key, so one typing burst is one undo step.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Box, TextField, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import AutoAwesomeOutlined from '@mui/icons-material/AutoAwesomeOutlined';
import { Markdown } from '../../components/Markdown';
import { focusInput, useFieldFocus } from './focus';
import { textStats } from './model';

export interface ActionEditorProps {
  value: string;
  onChange(text: string): void;
  /** Heading, e.g. "Action" or "Note". */
  label: string;
  /** One line under the heading. */
  hint: string;
  placeholder: string;
  /** Answer `focusInspector({ field: 'action' })` requests (default true). */
  focusable?: boolean;
}

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

/** Big multiline editor with markdown preview. */
export function ActionEditor({ value, onChange, label, hint, placeholder, focusable = true }: ActionEditorProps) {
  const [mode, setMode] = useState<'write' | 'preview'>('write');
  // The preview keeps the editor's height so toggling does not make the panel jump.
  const [previewHeight, setPreviewHeight] = useState(150);
  const fieldRef = useRef<HTMLDivElement | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const id = useId();
  const hintId = `${id}-hint`;
  const stats = textStats(value);

  useFieldFocus(
    'action',
    () => {
      setMode('write');
      setFocusTick((t) => t + 1);
    },
    focusable,
  );
  useEffect(() => {
    if (focusTick > 0) focusInput(inputRef.current, 'end');
  }, [focusTick]);

  const edit = () => {
    setMode('write');
    setFocusTick((t) => t + 1);
  };
  const onPreviewKey = (e: KeyboardEvent<HTMLDivElement>) => {
    // Keys of links inside the rendered markdown are theirs (Enter follows the link).
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      edit();
    }
  };

  return (
    <Box sx={{ px: 1.5, pt: 1, pb: 1.5 }} data-testid="action-editor" data-tour="inspector-action">
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.25 }}>
        <AutoAwesomeOutlined sx={{ fontSize: 16, color: 'primary.main' }} />
        <Typography component="label" htmlFor={id} sx={{ fontSize: 13, fontWeight: 600, flex: 1 }}>
          {label}
        </Typography>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={mode}
          onChange={(_, m: 'write' | 'preview' | null) => {
            if (m === 'write') edit();
            else if (m) {
              const h = fieldRef.current?.offsetHeight;
              if (h) setPreviewHeight(h);
              setMode(m);
            }
          }}
          aria-label={`${label} view`}
          sx={(t) => ({
            '& .MuiToggleButton-root': {
              py: 0,
              px: 1,
              height: 22,
              fontSize: 11.5,
              textTransform: 'none',
              lineHeight: 1,
              color: 'text.secondary',
              borderColor: t.palette.hlg.inputBorder,
            },
            '& .MuiToggleButton-root.Mui-selected, & .MuiToggleButton-root.Mui-selected:hover': {
              color: 'text.primary',
              fontWeight: 600,
              bgcolor: alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.3 : 0.12),
            },
          })}
        >
          <ToggleButton value="write">Write</ToggleButton>
          <ToggleButton value="preview">Preview</ToggleButton>
        </ToggleButtonGroup>
      </Box>
      <Typography id={hintId} variant="caption" component="div" sx={{ color: 'text.secondary', mb: 0.75, lineHeight: 1.35 }}>
        {hint}
      </Typography>
      {mode === 'write' ? (
        <TextField
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          multiline
          minRows={6}
          maxRows={28}
          fullWidth
          inputRef={inputRef}
          ref={fieldRef}
          slotProps={{
            htmlInput: { 'aria-label': label, 'aria-describedby': hintId, 'data-inspector-field': focusable ? 'action' : undefined, spellCheck: true },
          }}
          sx={{
            '& .MuiInputBase-root': { p: 1.25, alignItems: 'flex-start', borderRadius: 1.5 },
            '& .MuiInputBase-input': { fontSize: 13.5, lineHeight: 1.6 },
            '& .MuiInputBase-input::placeholder': { fontStyle: 'italic', opacity: 0.75 },
          }}
        />
      ) : (
        <Box
          // a region, not a button: the rendered markdown may contain links
          role="region"
          tabIndex={0}
          aria-label={`${label} preview — press Enter to edit`}
          aria-keyshortcuts="Enter"
          onDoubleClick={edit}
          onKeyDown={onPreviewKey}
          data-testid="action-preview"
          sx={{
            minHeight: previewHeight,
            boxSizing: 'border-box',
            maxHeight: 520,
            overflow: 'auto',
            p: 1.25,
            borderRadius: 1.5,
            border: 1,
            borderColor: 'hlg.inputBorder',
            bgcolor: 'hlg.input',
            cursor: 'text',
            '&:focus-visible': { outline: 1, outlineColor: 'primary.main' },
          }}
        >
          {value.trim() ? (
            <Markdown>{value}</Markdown>
          ) : (
            <Typography variant="body2" sx={{ color: 'text.secondary', fontStyle: 'italic' }}>
              Nothing written yet — double-click to start.
            </Typography>
          )}
        </Box>
      )}
      <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 0.5, color: 'text.secondary', fontSize: 11.5 }}>
        <span>Markdown supported</span>
        <span data-testid="action-stats">
          {plural(stats.chars, 'character')} · {plural(stats.words, 'word')}
        </span>
      </Box>
    </Box>
  );
}
