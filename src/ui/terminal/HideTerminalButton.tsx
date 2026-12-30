/**
 * *(terminal button, spec §11.1 Hide)* **Hide**: on the tab strip of a group with a terminal in front (`layout/StripActions.tsx`) and in
 * the phone form's top bar. A minimised window's line and the word, so that nobody takes it for the ✕ that ends the session.
 */
import type { MouseEvent } from 'react';
import { Box, Button, Tooltip } from '@mui/material';
import HorizontalRule from '@mui/icons-material/HorizontalRule';
import { formatKeybinding } from '../commands/registry';
import { COLLAPSED_CLASS } from '../layout/bottomPanel';

/** The CSS container of a tab strip. */
export const STRIP_CONTAINER = 'hlg-strip';
/** Its accessible name; the word on it is part of the name. */
export const HIDE_TERMINAL = 'Hide terminal';
const tip = (back: string) => `Hide the terminal. What runs in it goes on, and ${back} shows it again`;
export const HIDE_TERMINAL_TIP = tip(formatKeybinding('Ctrl+`'));
/** A phone has no such key. */
export const HIDE_TERMINAL_TIP_PHONE = tip('More → Terminal');

/** A narrow strip needs its room for the tabs: the icon alone (the Workbench makes each strip a container). */
const NARROW_STRIP = `@container ${STRIP_CONTAINER} (max-width: 299.98px)`;

/** A press must not take the keyboard out of the terminal before the click has looked where it is. */
const keepFocus = (e: MouseEvent) => e.preventDefault();

/** `large`: for a thumb. `onHide` hears whether the button had the keyboard. */
export function HideTerminalButton({ large = false, onHide }: { large?: boolean; onHide: (hadKeyboard: boolean) => void }) {
  return (
    <Tooltip title={large ? HIDE_TERMINAL_TIP_PHONE : HIDE_TERMINAL_TIP} describeChild enterDelay={500}>
      <Button
        color="inherit"
        aria-label={HIDE_TERMINAL}
        data-testid="hide-terminal"
        onMouseDown={keepFocus}
        onClick={(e) => onHide(document.activeElement === e.currentTarget)}
        startIcon={<HorizontalRule />}
        sx={{
          flexShrink: 0,
          whiteSpace: 'nowrap',
          color: 'text.primary',
          '&.Mui-focusVisible': { outline: '1px solid', outlineColor: 'primary.main', outlineOffset: -1 },
          ...(large
            ? { ml: 'auto', height: '100%', maxHeight: 44, px: 1.25, fontSize: 14, '& .MuiButton-startIcon': { mr: 0.25, '& > svg': { fontSize: 22 } } }
            : { alignSelf: 'center', minWidth: 0, height: 22, minHeight: 0, mx: 0.5, px: 0.75, py: 0, fontSize: 12, '& .MuiButton-startIcon': { ml: 0, mr: 0.25, '& > svg': { fontSize: 16 } } }),
          // folded to its tabs, the panel shows no terminal
          [`.${COLLAPSED_CLASS} &`]: { display: 'none' },
        }}
      >
        <Box component="span" sx={{ [NARROW_STRIP]: { display: 'none' } }}>
          Hide
        </Box>
      </Button>
    </Tooltip>
  );
}
