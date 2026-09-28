/**
 * Keyboard shortcuts overlay (Help → Keyboard shortcuts, Ctrl+/): global command bindings from the
 * registry plus the graph canvas keys and mouse gestures of spec §7.3.
 */
import { Box, Dialog, DialogContent, DialogTitle, IconButton, Typography } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import { commandKeys, formatKeybinding, useCommands } from '../commands/registry';
import { useUi } from '../state/ui';

/** Open the shortcuts overlay. */
export function openShortcuts(): void {
  useUi.getState().openOverlay('shortcuts');
}

export const CANVAS_SHORTCUTS: Array<[string, string]> = [
  ['Delete / Backspace', 'Delete selection'],
  ['Ctrl+Z · Ctrl+Shift+Z / Ctrl+Y', 'Undo · Redo'],
  ['Ctrl+C · Ctrl+X · Ctrl+V', 'Copy · Cut · Paste'],
  ['Ctrl+D', 'Duplicate'],
  ['Ctrl+A', 'Select all'],
  ['Space / Tab / double-click', 'Quick-add a node'],
  ['F2', 'Rename node id'],
  ['Ctrl+G', 'Extract selection to subgraph'],
  ['F / Ctrl+0', 'Fit view'],
  ['Arrows (Shift)', 'Nudge 10 px (50 px)'],
  ['Enter', 'Edit the action in the Inspector'],
  ['Esc', 'Clear selection / cancel'],
];

export const MOUSE_GESTURES: Array<[string, string]> = [
  ['Middle- or right-drag', 'Pan'],
  ['Wheel', 'Zoom'],
  ['Drag from a port', 'New wire (drop on empty canvas → quick-add)'],
  ['Shift+drag / right-drag a port', 'Move all wires of that port'],
  ['Right-click', 'Context menu'],
];

function Keys({ children }: { children: string }) {
  return (
    <Box
      component="kbd"
      sx={(t) => ({
        fontFamily: 'inherit',
        fontSize: 11.5,
        px: 0.75,
        py: 0.125,
        borderRadius: 0.75,
        border: `1px solid ${t.palette.vg.widgetBorder}`,
        bgcolor: t.palette.vg.editor,
        whiteSpace: 'nowrap',
      })}
    >
      {children}
    </Box>
  );
}

function Section({ title, rows }: { title: string; rows: Array<[string, string]> }) {
  return (
    <Box sx={{ mb: 2 }}>
      <Typography variant="overline" color="text.secondary">
        {title}
      </Typography>
      <Box sx={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto', columnGap: 2, rowGap: 0.5, alignItems: 'center' }}>
        {rows.map(([a, b]) => (
          <Box key={`${a}-${b}`} sx={{ display: 'contents' }}>
            <Typography variant="body2">{b}</Typography>
            <Box sx={{ justifySelf: 'end' }}>
              <Keys>{a}</Keys>
            </Box>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

export function ShortcutsDialog() {
  const open = useUi((s) => s.overlay === 'shortcuts');
  const close = useUi((s) => s.closeOverlay);
  const commands = useCommands();
  const global: Array<[string, string]> = commands
    .filter((c) => c.keyScope !== 'canvas' && commandKeys(c).length > 0)
    .map((c) => [commandKeys(c).map((k) => formatKeybinding(k)).join(' / '), `${c.category}: ${c.title}`]);

  return (
    <Dialog open={open} onClose={close} maxWidth="md" fullWidth aria-labelledby="vg-shortcuts-title">
      <DialogTitle id="vg-shortcuts-title" sx={{ display: 'flex', alignItems: 'center' }}>
        <Box sx={{ flex: 1 }}>Keyboard shortcuts</Box>
        <IconButton aria-label="Close" onClick={close}>
          <CloseIcon fontSize="small" />
        </IconButton>
      </DialogTitle>
      <DialogContent sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, columnGap: 4 }}>
        <Section title="Global" rows={global} />
        <Box>
          <Section title="Graph canvas" rows={CANVAS_SHORTCUTS} />
          <Section title="Mouse" rows={MOUSE_GESTURES} />
        </Box>
      </DialogContent>
    </Dialog>
  );
}
