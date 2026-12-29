/** *(mobile first)* A menu of actions: at its button, or — in the phone form — a sheet from the bottom edge under what it is about. */
import type { ReactNode } from 'react';
import { Box, Menu, MenuList, SwipeableDrawer, Typography } from '@mui/material';
import { useBackCloses } from './back';
import { usePhone } from './context';
import { COLUMN, SAFE_BOTTOM } from './theme';

export function ActionMenu({ anchorEl, label, title, onClose, children }: { anchorEl: HTMLElement | null; label: string; title: string; onClose: () => void; children: ReactNode }) {
  const { phone } = usePhone();
  const open = anchorEl !== null;
  useBackCloses(phone && open, onClose);
  if (!phone) {
    return (
      <Menu anchorEl={anchorEl} open={open} onClose={onClose} slotProps={{ list: { 'aria-label': label } }}>
        {children}
      </Menu>
    );
  }
  return (
    <SwipeableDrawer
      anchor="bottom"
      open={open}
      onOpen={() => {}}
      onClose={onClose}
      disableSwipeToOpen
      slotProps={{ paper: { 'aria-label': label, 'data-testid': 'action-sheet', sx: { maxWidth: COLUMN, mx: 'auto', borderRadius: '14px 14px 0 0', maxHeight: 'calc(100dvh - 24px)', pb: SAFE_BOTTOM, bgcolor: 'hlg.widget' } } as object }}
    >
      <Box aria-hidden="true" sx={{ width: 36, height: 4, borderRadius: 2, bgcolor: 'text.disabled', mx: 'auto', mt: 1, flexShrink: 0 }} />
      <Typography sx={{ px: 2.25, pt: 1.25, pb: 0.5, fontSize: 15, fontWeight: 600, overflowWrap: 'anywhere' }}>{title}</Typography>
      {open ? (
        <MenuList autoFocusItem aria-label={label} sx={{ overflowY: 'auto' }}>
          {children}
        </MenuList>
      ) : null}
    </SwipeableDrawer>
  );
}
