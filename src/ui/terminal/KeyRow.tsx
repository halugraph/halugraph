/**
 * The keys a phone's keyboard does not have, below a terminal (spec §11.1 *By touch*). They never take the keyboard's focus, so
 * they neither open nor close it. `Ctrl` holds for the next key, also one typed on the keyboard; `Scroll` makes one finger scroll.
 */
import type { ReactNode } from 'react';
import { useState } from 'react';
import { Box, Button, ButtonBase, Dialog, DialogActions, DialogContent, DialogTitle, TextField } from '@mui/material';
import { MODAL_KEYSCOPE_PROPS } from '../commands/keybindings';
import type { RowKey } from './touchKeys';

export interface KeyRowProps {
  ctrl: boolean;
  scrolls: boolean;
  /** Show how menus are used. */
  hint: boolean;
  onKey(key: RowKey): void;
  onCtrl(): void;
  onScrolls(): void;
  onPaste(): void;
}

const KEYS: Record<RowKey, [string, string]> = {
  escape: ['Esc', 'Escape'],
  tab: ['Tab', 'Tab'],
  left: ['←', 'Left'],
  up: ['↑', 'Up'],
  down: ['↓', 'Down'],
  right: ['→', 'Right'],
  enter: ['Enter', 'Enter'],
};

function Key({ name, pressed, onPress, children }: { name: string; pressed?: boolean; onPress(): void; children: ReactNode }) {
  return (
    <ButtonBase
      aria-label={name}
      aria-pressed={pressed}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPress}
      sx={(t) => ({
        height: 44,
        minWidth: 0,
        fontSize: 15,
        color: 'text.primary',
        bgcolor: 'hlg.sidebar',
        '&:active': { bgcolor: 'action.selected' },
        '&.Mui-focusVisible': { outline: `2px solid ${t.palette.primary.main}`, outlineOffset: -2 },
        ...(pressed ? { bgcolor: 'primary.main', color: 'primary.contrastText', '&:active': { bgcolor: 'primary.dark' } } : {}),
      })}
    >
      {children}
    </ButtonBase>
  );
}

export function KeyRow({ ctrl, scrolls, hint, onKey, onCtrl, onScrolls, onPaste }: KeyRowProps) {
  const key = (k: RowKey) => (
    <Key key={k} name={KEYS[k][1]} onPress={() => onKey(k)}>
      {KEYS[k][0]}
    </Key>
  );
  return (
    <Box role="toolbar" aria-label="Terminal keys" data-testid="terminal-keys" sx={(t) => ({ flexShrink: 0, containerType: 'inline-size', borderTop: `1px solid ${t.palette.hlg.border}`, userSelect: 'none', touchAction: 'manipulation' })}>
      {hint && (
        <Box data-testid="terminal-swipe-hint" data-hide-typing="" sx={{ px: 1.25, py: 0.5, fontSize: 13, color: 'text.secondary' }}>
          Swipe up or down to move in menus.
        </Box>
      )}
      <Box
        sx={(t) => ({
          display: 'grid',
          gridTemplateColumns: 'repeat(5, minmax(0, 1fr))',
          '@container (min-width: 449px)': { gridTemplateColumns: 'repeat(10, minmax(0, 1fr))' },
          gap: '1px',
          bgcolor: t.palette.hlg.border,
        })}
      >
        {key('escape')}
        {key('tab')}
        <Key name="Ctrl" pressed={ctrl} onPress={onCtrl}>
          Ctrl
        </Key>
        <Key name="Paste" onPress={onPaste}>
          Paste
        </Key>
        <Key name="Swipe scrolls" pressed={scrolls} onPress={onScrolls}>
          Scroll
        </Key>
        {(['left', 'up', 'down', 'right', 'enter'] as const).map(key)}
      </Box>
    </Box>
  );
}

/** Where the browser keeps the clipboard from the page: the phone's own Paste works in a text field. */
export function PasteDialog({ onPaste, onClose }: { onPaste(text: string): void; onClose(): void }) {
  const [text, setText] = useState('');
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="xs" aria-labelledby="terminal-paste-title" slotProps={{ root: MODAL_KEYSCOPE_PROPS }} onKeyDown={(e) => e.stopPropagation()}>
      <DialogTitle id="terminal-paste-title">Paste into the terminal</DialogTitle>
      <DialogContent>
        <TextField
          autoFocus
          fullWidth
          multiline
          minRows={2}
          maxRows={6}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Paste here"
          helperText="Hold a finger on the field and choose Paste."
          slotProps={{ htmlInput: { 'aria-label': 'Text to paste', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false }, input: { sx: { fontSize: 16 } } }}
        />
      </DialogContent>
      <DialogActions sx={{ '& .MuiButton-root': { minHeight: 44, minWidth: 72 } }}>
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="contained"
          disabled={text === ''}
          onClick={() => {
            onPaste(text);
            onClose();
          }}
        >
          Paste
        </Button>
      </DialogActions>
    </Dialog>
  );
}
