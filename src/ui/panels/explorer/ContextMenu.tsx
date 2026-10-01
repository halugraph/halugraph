/**
 * A small positioned context menu (MUI Menu at the pointer). Items run AFTER the menu has closed
 * and focus went back (next tick), so actions that move focus (inline rename, dialogs, editors) keep it.
 * While it closes it keeps showing the last entries (callers may already pass none).
 */
import { useState, type ReactNode } from 'react';
import { Box, ListItemIcon, ListItemText, ListSubheader, Menu, MenuItem } from '@mui/material';

export interface MenuEntry {
  id: string;
  label: string;
  icon?: ReactNode;
  /** Shortcut hint shown on the right, e.g. "F2". */
  hint?: string;
  /** Secondary text shown dimmed after the label. */
  detail?: string;
  disabled?: boolean;
  /** Draw a divider above this entry. */
  dividerBefore?: boolean;
  run(): void;
}

export interface ContextMenuProps {
  /** Viewport position; null = closed. */
  anchor: { top: number; left: number } | null;
  entries: MenuEntry[];
  onClose(): void;
  label: string;
  /** Optional header line (e.g. "Used in 2 graphs"). */
  header?: string;
}

export function ContextMenu(props: ContextMenuProps) {
  const { onClose, label } = props;
  // While the menu closes (exit animation) callers already pass no entries; keep showing the last ones
  // so the menu does not collapse to an empty box before it fades out.
  const [last, setLast] = useState<Pick<ContextMenuProps, 'anchor' | 'entries' | 'header'>>(props);
  if (props.anchor && (last.anchor !== props.anchor || last.entries !== props.entries || last.header !== props.header)) {
    setLast({ anchor: props.anchor, entries: props.entries, header: props.header });
  }
  const open = props.anchor !== null;
  const { anchor, entries, header } = open ? props : last;
  const pick = (entry: MenuEntry) => {
    onClose();
    setTimeout(() => entry.run(), 0);
  };
  const children: ReactNode[] = [];
  if (header) {
    children.push(
      <ListSubheader key="__header" sx={{ lineHeight: '26px', fontSize: 11, fontWeight: 600, bgcolor: 'transparent', color: 'text.secondary', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
        {header}
      </ListSubheader>,
    );
  }
  for (const e of entries) {
    children.push(
      <MenuItem
        key={e.id}
        data-entry={e.id}
        disabled={e.disabled}
        onClick={() => pick(e)}
        sx={(t) => (e.dividerBefore ? { position: 'relative', mt: 1, '&::before': { content: '""', position: 'absolute', top: -4.5, left: 4, right: 4, borderTop: `1px solid ${t.palette.hlg.widgetBorder}` } } : {})}
      >
        {e.icon && <ListItemIcon sx={{ '& svg': { fontSize: 16 } }}>{e.icon}</ListItemIcon>}
        <ListItemText
          primary={
            <>
              {e.label}
              {e.detail && (
                <>
                  {' '}
                  <Box component="span" sx={{ ml: 0.5, color: 'text.secondary', fontSize: 12 }}>
                    {e.detail}
                  </Box>
                </>
              )}
            </>
          }
          slotProps={{ primary: { sx: { fontSize: 13 } } }}
        />
        {e.hint && (
          <Box component="span" sx={{ ml: 3, fontSize: 12, color: 'text.secondary' }}>
            {e.hint}
          </Box>
        )}
      </MenuItem>,
    );
  }
  return (
    <Menu
      open={open}
      onClose={onClose}
      anchorReference="anchorPosition"
      anchorPosition={anchor ?? undefined}
      transitionDuration={{ enter: 80, exit: 50 }}
      slotProps={{ list: { 'aria-label': label, dense: true } }}
    >
      {children}
    </Menu>
  );
}
