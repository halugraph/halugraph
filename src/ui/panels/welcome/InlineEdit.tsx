/**
 * Click-to-edit text (Welcome page project name / description): shows the value (click it, or the
 * pencil button, to edit); editing shows a field. Enter (or blur, or a Save / Compile) commits, Shift+Enter adds a line
 * when `multiline`, Esc cancels. Empty values are refused when `required`.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Box, IconButton, InputBase, type SxProps, type Theme } from '@mui/material';
import { useBeforeSave } from '../../state/useBeforeSave';
import EditOutlined from '@mui/icons-material/EditOutlined';

export interface InlineEditProps {
  value: string;
  onCommit(value: string): void;
  /** Accessible name of the field ("Project name"); the button is "Edit <label lower-case>". */
  label: string;
  multiline?: boolean;
  required?: boolean;
  placeholder?: ReactNode;
  disabled?: boolean;
  /** Typography of both the display and the field. */
  textSx?: SxProps<Theme>;
  /** Render the display value (e.g. as a heading). */
  renderValue?: (value: string) => ReactNode;
}

export function InlineEdit({ value, onCommit, label, multiline, required, placeholder, disabled, textSx, renderValue }: InlineEditProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const editing = draft !== null;
  const sx = Array.isArray(textSx) ? textSx : textSx ? [textSx] : [];
  const editButton = useRef<HTMLButtonElement | null>(null);
  // Enter / Esc end the edit from the keyboard: focus goes back to the edit button instead of the page
  // (a blur, i.e. clicking elsewhere, leaves the focus where the user put it)
  const refocus = useRef(false);
  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    editButton.current?.focus();
  }, [editing]);

  const commit = () => {
    if (draft === null) return;
    const next = multiline ? draft.replace(/\s+$/, '') : draft.trim();
    setDraft(null);
    if (required && next.trim() === '') return;
    if (next !== value) onCommit(next);
  };

  // Save / Compile while editing (Ctrl+S works while typing) commit the text first.
  useBeforeSave(commit, editing);

  if (editing) {
    return (
      <InputBase
        autoFocus
        multiline={multiline}
        maxRows={multiline ? 8 : undefined}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onFocus={(e) => {
          const el = e.currentTarget.querySelector('input, textarea') as HTMLInputElement | HTMLTextAreaElement | null;
          el?.select();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            refocus.current = true;
            setDraft(null);
          } else if (e.key === 'Enter' && !(multiline && e.shiftKey) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            refocus.current = true;
            commit();
          }
        }}
        inputProps={{ 'aria-label': label }}
        sx={[
          (t) => ({
            width: '100%',
            px: 0.75,
            mx: -0.75,
            borderRadius: 1,
            bgcolor: t.palette.hlg.input,
            boxShadow: `0 0 0 1px ${t.palette.primary.main}`,
            '& input, & textarea': { p: 0 },
          }),
          ...sx,
        ]}
      />
    );
  }

  const empty = value.trim() === '';
  const begin = () => {
    if (!disabled) setDraft(value);
  };
  return (
    <Box
      onClick={begin}
      sx={[
        (t) => ({
          display: 'flex',
          alignItems: 'flex-start',
          gap: 0.5,
          width: 'fit-content',
          maxWidth: '100%',
          pl: 0.75,
          pr: 0.25,
          mx: -0.75,
          borderRadius: 1,
          cursor: disabled ? 'default' : 'text',
          '& .edit-btn': { opacity: 0, transition: 'opacity 120ms', color: 'text.secondary', p: 0.25, mt: '0.1em', flexShrink: 0 },
          '&:hover': disabled ? {} : { bgcolor: t.palette.hlg.hover },
          '&:hover .edit-btn, & .edit-btn.Mui-focusVisible': { opacity: 1 },
        }),
        ...sx,
      ]}
    >
      <Box sx={{ minWidth: 0, whiteSpace: multiline ? 'pre-wrap' : 'normal', overflowWrap: 'anywhere' }}>
        {empty ? (
          <Box component="span" sx={{ color: 'text.disabled', fontStyle: 'italic' }}>
            {placeholder}
          </Box>
        ) : renderValue ? (
          renderValue(value)
        ) : (
          value
        )}
      </Box>
      {!disabled && (
        <IconButton
          ref={editButton}
          className="edit-btn"
          aria-label={`Edit ${label.toLowerCase()}`}
          onClick={(e) => {
            e.stopPropagation();
            begin();
          }}
        >
          <EditOutlined sx={{ fontSize: 15 }} />
        </IconButton>
      )}
    </Box>
  );
}
