/**
 * Field building blocks of the Inspector.
 *
 * - `CommitField`: a draft that is applied on Enter / blur / before a Save or Compile (ids, port
 *   names). Esc reverts. A
 *   `validate` function shows its message live; invalid drafts are never applied (blur reverts).
 *   `suggest` offers a valid replacement as a one-click fix ("Use “my_osc”"), reachable with Tab.
 *   Its input handles undo natively (`data-native-undo`), because the draft is not in the store yet.
 * - `LiveField`: bound straight to the store; every keystroke is an edit (callers pass a coalesce
 *   key so one typing burst is one undo step). Undo/redo keys go to the graph (Inspector root).
 */
import { useCallback, useId, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from 'react';
import { Box, Link, TextField, Typography } from '@mui/material';
import { useBeforeSave } from '../../state/useBeforeSave';
import { monoFont } from '../../theme';

/** Point `ref` (object or callback) at `el`. */
function assignRef<T>(ref: Ref<T> | undefined, el: T | null) {
  if (typeof ref === 'function') ref(el);
  else if (ref) (ref as { current: T | null }).current = el;
}

/** A labelled row of the property grid (label column + control). */
export function FieldRow({ label, htmlFor, children, align = 'center' }: { label: string; htmlFor?: string; children: ReactNode; align?: 'center' | 'start' }) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: '64px minmax(0, 1fr)', alignItems: align, columnGap: 1, mb: 0.75 }}>
      <Typography component="label" htmlFor={htmlFor} variant="body2" sx={{ color: 'text.secondary', pt: align === 'start' ? 0.75 : 0, userSelect: 'none' }}>
        {label}
      </Typography>
      <Box sx={{ minWidth: 0 }}>{children}</Box>
    </Box>
  );
}

export interface CommitFieldProps {
  /** Accessible name (also the grid label when `rowLabel` is not given). */
  label: string;
  value: string;
  /** Called with the (untrimmed) draft when it is valid and differs from `value`. */
  onCommit(text: string): void;
  /** Error message for a draft, or null when it is fine. */
  validate?: (text: string) => string | null;
  /** Extra help under the field when there is no error (e.g. a suggestion). */
  helper?: (text: string) => ReactNode;
  /** A valid replacement for an invalid draft, offered as a one-click fix (null: none). */
  suggest?: (text: string) => string | null;
  placeholder?: string;
  mono?: boolean;
  /** `data-inspector-field` of the input (focus requests). */
  field?: string;
  inputRef?: Ref<HTMLInputElement>;
  /** Render as a bare input (port rows) instead of a labelled grid row. */
  bare?: boolean;
  autoFocus?: boolean;
  disabled?: boolean;
}

/** A text field whose draft is applied on Enter / blur. */
export function CommitField(props: CommitFieldProps) {
  const { label, value, onCommit, validate, helper, suggest, placeholder, mono, field, inputRef, bare, autoFocus, disabled } = props;
  const [draft, setDraft] = useState<string | null>(null);
  const id = useId();
  const own = useRef<HTMLInputElement | null>(null);
  const setInput = useCallback(
    (el: HTMLInputElement | null) => {
      own.current = el;
      assignRef(inputRef, el);
    },
    [inputRef],
  );
  const text = draft ?? value;
  const error = draft !== null && validate ? validate(draft) : null;
  const fix = error !== null && draft !== null && suggest ? suggest(draft) : null;
  const applyFix = () => {
    if (fix === null) return;
    setDraft(null);
    if (fix !== value) onCommit(fix);
    own.current?.focus();
  };
  const isFixButton = (el: EventTarget | null) => el instanceof HTMLElement && el.dataset.fixFor === id;
  const helpNode =
    error !== null ? (
      <>
        {error}
        {fix !== null && (
          <>
            {' '}
            <Link
              component="button"
              type="button"
              data-fix-for={id}
              underline="always"
              // keep the focus (and the draft) in the field while clicking
              onMouseDown={(e: MouseEvent) => e.preventDefault()}
              onClick={applyFix}
              onBlur={(e: FocusEvent) => {
                if (e.relatedTarget !== own.current) setDraft(null);
              }}
              sx={{ fontSize: 'inherit', verticalAlign: 'baseline', color: 'inherit', fontWeight: 600 }}
            >
              Use “{fix}”
            </Link>
          </>
        )}
      </>
    ) : draft !== null && helper ? (
      helper(draft)
    ) : null;

  const commit = () => {
    if (draft === null) return;
    if (validate && validate(draft) !== null) return;
    if (draft !== value) onCommit(draft);
    setDraft(null);
  };
  // Save / Compile (Ctrl+S works while typing) commit a valid draft first; an invalid one stays a draft.
  useBeforeSave(commit, draft !== null);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // TextField puts the handler on its root: keys of the helper's fix button are not ours.
    if (e.target !== own.current) return;
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      commit();
    } else if (e.key === 'Escape' && draft !== null) {
      e.preventDefault();
      e.stopPropagation();
      setDraft(null);
    }
  };
  const onBlur = (e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (draft === null || isFixButton(e.relatedTarget)) return;
    if (validate && validate(draft) !== null) setDraft(null);
    else commit();
  };

  const input = (
    <TextField
      id={id}
      value={text}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      placeholder={placeholder}
      error={error !== null}
      helperText={helpNode ?? undefined}
      fullWidth
      autoFocus={autoFocus}
      disabled={disabled}
      inputRef={setInput}
      slotProps={{
        htmlInput: {
          'aria-label': label,
          'data-native-undo': 'true',
          spellCheck: false,
          autoComplete: 'off',
          ...(field ? { 'data-inspector-field': field } : {}),
        },
        formHelperText: { sx: { mx: 0, mt: 0.25, fontSize: 11.5, lineHeight: 1.35 } },
      }}
      sx={{
        '& .MuiInputBase-input': { fontFamily: mono ? monoFont : undefined, fontSize: mono ? 12.5 : 13, py: '4px', px: bare ? '5px' : 1 },
        ...(bare
          ? {
              '& .MuiOutlinedInput-root': { bgcolor: 'transparent' },
              '& .MuiOutlinedInput-root:not(:hover):not(.Mui-focused):not(.Mui-error) .MuiOutlinedInput-notchedOutline': { borderColor: 'transparent' },
            }
          : {}),
      }}
    />
  );
  if (bare) return input;
  return (
    <FieldRow label={label} htmlFor={id} align="start">
      {input}
    </FieldRow>
  );
}

export interface LiveFieldProps {
  label: string;
  value: string;
  onChange(text: string): void;
  placeholder?: string;
  multiline?: boolean;
  minRows?: number;
  maxRows?: number;
  field?: string;
  inputRef?: Ref<HTMLInputElement | HTMLTextAreaElement>;
  /** Stacked (label above) instead of a grid row. */
  stacked?: boolean;
  /** Help text under a stacked field. */
  hint?: string;
  mono?: boolean;
}

/** A text field bound directly to the store (each change is applied immediately). */
export function LiveField(props: LiveFieldProps) {
  const { label, value, onChange, placeholder, multiline, minRows, maxRows, field, inputRef, stacked, hint, mono } = props;
  const id = useId();
  const input = (
    <TextField
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      multiline={multiline}
      minRows={minRows}
      maxRows={maxRows}
      fullWidth
      inputRef={inputRef}
      slotProps={{
        htmlInput: { 'aria-label': label, ...(field ? { 'data-inspector-field': field } : {}) },
      }}
      sx={{
        '& .MuiInputBase-root': multiline ? { py: 0.75, px: 1, alignItems: 'flex-start' } : {},
        '& .MuiInputBase-input': { fontSize: 13, lineHeight: 1.5, fontFamily: mono ? monoFont : undefined, py: multiline ? 0 : '4px', px: multiline ? 0 : 1 },
      }}
    />
  );
  if (!stacked) return <FieldRow label={label} htmlFor={id}>{input}</FieldRow>;
  return (
    <Box sx={{ mb: 1.25 }}>
      <Typography component="label" htmlFor={id} variant="body2" sx={{ display: 'block', color: 'text.primary', fontWeight: 600, mb: 0.25 }}>
        {label}
      </Typography>
      {hint && (
        <Typography variant="caption" component="div" sx={{ color: 'text.secondary', mb: 0.5, lineHeight: 1.35 }}>
          {hint}
        </Typography>
      )}
      {input}
    </Box>
  );
}
