/**
 * VS Code-style inline name editor for tree rows (create / rename): the text is pre-selected, the
 * validation message shows live under the field, Enter commits (when valid), Escape cancels, and
 * leaving the field commits a valid change or cancels. Keys never leak to the tree.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Box, InputBase } from '@mui/material';
import { alpha } from '@mui/material/styles';

const SHAKE = {
  '0%, 100%': { transform: 'translateX(0)' },
  '25%': { transform: 'translateX(-3px)' },
  '75%': { transform: 'translateX(3px)' },
};

export interface InlineNameInputProps {
  /** Initial text (selected on mount). */
  initial: string;
  /** Accessible label, e.g. "New graph name". */
  label: string;
  placeholder?: string;
  /** Error message for the current text, or null when it can be committed. */
  validate(text: string): string | null;
  /** Commit a valid text (`how`: Enter or leaving the field). */
  onCommit(text: string, how: 'key' | 'blur'): void;
  onCancel(how: 'key' | 'blur'): void;
}

export function InlineNameInput({ initial, label, placeholder, validate, onCommit, onCancel }: InlineNameInputProps) {
  const [text, setText] = useState(initial);
  const [shake, setShake] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const errorId = useId();
  const error = validate(text);
  // An untouched prefill that is already taken would be noisy; show the message once the user types
  // or tries to commit.
  const [touched, setTouched] = useState(false);
  const showError = error !== null && (touched || text !== initial);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const finish = (commit: boolean, how: 'key' | 'blur') => {
    if (done.current) return;
    if (commit) {
      if (error !== null) return;
      done.current = true;
      onCommit(text, how);
    } else {
      done.current = true;
      onCancel(how);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    // Enter / Escape that end an IME composition belong to the IME (keyCode 229: Safari).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (error !== null) {
        setTouched(true);
        setShake((n) => n + 1);
        return;
      }
      finish(true, 'key');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false, 'key');
    }
  };

  const onBlur = () => {
    if (error === null && text !== initial) finish(true, 'blur');
    else finish(false, 'blur');
  };

  return (
    <Box sx={{ position: 'relative', flex: 1, minWidth: 0 }}>
      <InputBase
        inputRef={inputRef}
        value={text}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onDragStart={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        fullWidth
        slotProps={{
          input: {
            'aria-label': label,
            'aria-invalid': showError,
            spellCheck: false,
            autoComplete: 'off',
            ...(showError ? { 'aria-describedby': errorId } : {}),
          },
        }}
        sx={(t) => ({
          fontSize: 13,
          height: 20,
          px: 0.5,
          borderRadius: 0.5,
          bgcolor: t.palette.hlg.input,
          border: `1px solid ${showError ? t.palette.error.main : t.palette.primary.main}`,
          '& input': { p: 0 },
          // Alternate two identical keyframes so every rejected Enter replays the shake.
          animation: shake ? `hlg-inline-shake-${shake % 2} 0.25s` : undefined,
          '@keyframes hlg-inline-shake-0': SHAKE,
          '@keyframes hlg-inline-shake-1': SHAKE,
        })}
      />
      {showError && (
        <Box
          id={errorId}
          role="alert"
          sx={(t) => ({
            position: 'absolute',
            top: '100%',
            left: 0,
            width: 'max(100%, 190px)',
            maxWidth: 300,
            zIndex: 3,
            px: 0.75,
            py: 0.5,
            fontSize: 12,
            lineHeight: 1.35,
            whiteSpace: 'normal',
            color: t.palette.text.primary,
            bgcolor: t.palette.mode === 'dark' ? '#5a1d1d' : '#f2dede',
            border: `1px solid ${t.palette.error.main}`,
            borderTop: 0,
            boxShadow: `0 4px 10px ${alpha('#000', t.palette.mode === 'dark' ? 0.4 : 0.12)}`,
          })}
        >
          {error}
        </Box>
      )}
    </Box>
  );
}
