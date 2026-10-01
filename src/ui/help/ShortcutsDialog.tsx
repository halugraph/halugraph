/**
 * Keyboard shortcuts overlay (Help → Keyboard shortcuts, Ctrl+/): every command with keybindings from
 * the registry plus the graph canvas keys and mouse gestures of spec §7.3 — searchable, grouped,
 * rendered as <kbd> keys, platform-aware (⌘ on macOS).
 */
import { useEffect, useId, useMemo, useState } from 'react';
import { Box, Dialog, DialogContent, DialogTitle, IconButton, InputAdornment, Link, TextField, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import Close from '@mui/icons-material/Close';
import MouseOutlined from '@mui/icons-material/MouseOutlined';
import Search from '@mui/icons-material/Search';
import { HighlightedText } from '../components/Picker';
import { INPUT_SAFE_BINDINGS } from '../commands/keybindings';
import { IS_MAC, formatKeybinding, useCommands } from '../commands/registry';
import { useUi } from '../state/ui';
import { workbench } from '../state/workbench';
import { monoFont } from '../theme';
import { buildShortcuts, filterShortcuts, type Combo, type KeyToken, type ShortcutEntry, type ShortcutGroup } from './shortcuts';

export { CANVAS_KEYS, MOUSE_GESTURES } from './shortcuts';

/** Docs page with the full keyboard & mouse reference (docs/user/keyboard-and-mouse.md). */
export const SHORTCUTS_DOCS_PAGE = 'keyboard-and-mouse';

/** Up to this many results are shown in one column (two columns would split them far from their keys). */
const ONE_COLUMN_MAX_ROWS = 8;

/** Open the shortcuts overlay. */
export function openShortcuts(): void {
  useUi.getState().openOverlay('shortcuts');
}

function Key({ token }: { token: KeyToken }) {
  if (token.kind === 'mouse') {
    return (
      <Box
        component="span"
        sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, fontSize: 12, color: 'text.secondary', whiteSpace: 'nowrap' }}
      >
        <MouseOutlined sx={{ fontSize: 14 }} aria-hidden="true" />
        {token.text}
      </Box>
    );
  }
  return (
    <Box
      component="kbd"
      sx={(t) => ({
        fontFamily: monoFont,
        fontSize: 11.5,
        lineHeight: '18px',
        minWidth: 20,
        textAlign: 'center',
        px: 0.75,
        borderRadius: 0.75,
        border: `1px solid ${t.palette.hlg.widgetBorder}`,
        borderBottomWidth: 2,
        bgcolor: t.palette.hlg.editor,
        color: 'text.primary',
        whiteSpace: 'nowrap',
        boxShadow: `inset 0 -1px 0 ${alpha(t.palette.text.primary, 0.06)}`,
      })}
    >
      {token.text}
    </Box>
  );
}

function ComboView({ combo, isMac }: { combo: Combo; isMac: boolean }) {
  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: isMac ? 0.25 : 0.375 }}>
      {combo.map((t, i) => (
        <Box component="span" key={i} sx={{ display: 'inline-flex', alignItems: 'center', gap: isMac ? 0.25 : 0.375 }}>
          {i > 0 && !isMac && (
            <Box component="span" aria-hidden="true" sx={{ color: 'text.disabled', fontSize: 11 }}>
              +
            </Box>
          )}
          {i > 0 && isMac && t.kind === 'mouse' && (
            <Box component="span" aria-hidden="true" sx={{ color: 'text.disabled', fontSize: 11 }}>
              +
            </Box>
          )}
          <Key token={t} />
        </Box>
      ))}
    </Box>
  );
}

function Row({ entry, isMac }: { entry: ShortcutEntry; isMac: boolean }) {
  const label = entry.combos.map((c) => c.map((t) => t.text).join(isMac ? '' : '+')).join(' or ');
  return (
    <Box
      component="li"
      data-testid="shortcut-row"
      aria-label={`${entry.title}: ${label}`}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        minHeight: 28,
        px: 1,
        mx: -1,
        borderRadius: 1,
        '&:hover': { bgcolor: 'action.hover' },
      }}
    >
      <Typography variant="body2" component="span" sx={{ flex: 1, minWidth: 0, fontSize: 12.5, color: 'text.primary' }}>
        <HighlightedText text={entry.title} indices={entry.highlight ?? []} />
      </Typography>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 0.75, maxWidth: '62%' }}>
        {entry.combos.map((combo, i) => (
          <Box component="span" key={i} sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
            {i > 0 && (
              <Box component="span" sx={{ color: 'text.disabled', fontSize: 11 }}>
                or
              </Box>
            )}
            <ComboView combo={combo} isMac={isMac} />
          </Box>
        ))}
      </Box>
    </Box>
  );
}

function Group({ group, isMac }: { group: ShortcutGroup; isMac: boolean }) {
  const headingId = useId();
  return (
    <Box component="section" aria-labelledby={headingId} sx={{ breakInside: 'avoid', mb: 2 }}>
      <Typography id={headingId} component="h3" variant="overline" sx={{ display: 'block', color: 'text.secondary', mb: 0.25 }}>
        {group.title}
      </Typography>
      <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0 }}>
        {group.entries.map((e) => (
          <Row key={e.id} entry={e} isMac={isMac} />
        ))}
      </Box>
    </Box>
  );
}

export interface ShortcutsDialogProps {
  /** Format for macOS (default: detected). */
  isMac?: boolean;
}

/** The shortcuts overlay (open while `ui.overlay === 'shortcuts'`). */
export function ShortcutsDialog({ isMac = IS_MAC }: ShortcutsDialogProps) {
  const open = useUi((s) => s.overlay === 'shortcuts');
  const close = useUi((s) => s.closeOverlay);
  const commands = useCommands();
  const [query, setQuery] = useState('');
  const titleId = useId();

  useEffect(() => {
    if (open) setQuery('');
  }, [open]);

  const groups = useMemo(() => (open ? buildShortcuts(commands, isMac) : []), [open, commands, isMac]);
  const shown = useMemo(() => filterShortcuts(groups, query), [groups, query]);
  const count = shown.reduce((n, g) => n + g.entries.length, 0);
  const typingKeys = INPUT_SAFE_BINDINGS.map((b) => formatKeybinding(b, isMac)).join(', ');

  return (
    <Dialog
      open={open}
      onClose={close}
      maxWidth="md"
      fullWidth
      aria-labelledby={titleId}
      slotProps={{ paper: { sx: { height: 'min(84vh, 760px)' } } }}
    >
      <DialogTitle id={titleId} sx={{ display: 'flex', alignItems: 'center', gap: 1, pb: 1 }}>
        <Box sx={{ flex: 1 }}>Keyboard shortcuts</Box>
        <IconButton aria-label="Close" onClick={close}>
          <Close fontSize="small" />
        </IconButton>
      </DialogTitle>
      <Box sx={{ px: 2, pb: 1.5 }}>
        <TextField
          autoFocus
          fullWidth
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={`Search — e.g. save, ${formatKeybinding('Ctrl+S', isMac)}, pan`}
          slotProps={{
            htmlInput: { 'aria-label': 'Search shortcuts' },
            input: {
              startAdornment: (
                <InputAdornment position="start">
                  <Search sx={{ fontSize: 18 }} />
                </InputAdornment>
              ),
            },
          }}
        />
      </Box>
      <DialogContent dividers sx={{ pt: 1.5 }}>
        <Box role="status" aria-live="polite" sx={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
          {query.trim() ? `${count} shortcut${count === 1 ? '' : 's'} found` : ''}
        </Box>
        {shown.length === 0 ? (
          <Typography variant="body2" sx={{ color: 'text.secondary', textAlign: 'center', mt: 4 }}>
            No shortcuts match “{query.trim()}”.
          </Typography>
        ) : (
          <Box
            data-testid="shortcut-groups"
            data-columns={count <= ONE_COLUMN_MAX_ROWS ? '1' : '2'}
            sx={{ columnCount: count <= ONE_COLUMN_MAX_ROWS ? 1 : { xs: 1, md: 2 }, columnGap: 4 }}
          >
            {shown.map((g) => (
              <Group key={g.title} group={g} isMac={isMac} />
            ))}
          </Box>
        )}
      </DialogContent>
      <Box sx={{ px: 2, py: 1, display: 'flex', gap: 2, flexWrap: 'wrap', color: 'text.secondary', fontSize: 11.5 }}>
        <span>{isMac ? '⌘ is the Command key.' : 'Ctrl means ⌘ Cmd on macOS.'}</span>
        <span>While typing in a text field only {typingKeys} work.</span>
        <Box component="span" sx={{ flex: 1 }} />
        <Link
          component="button"
          type="button"
          onClick={() => {
            close();
            workbench.openDocs(SHORTCUTS_DOCS_PAGE);
          }}
          sx={{ fontSize: 11.5, textDecoration: 'none', '&:hover': { textDecoration: 'underline' } }}
        >
          Full reference
        </Link>
      </Box>
    </Dialog>
  );
}
