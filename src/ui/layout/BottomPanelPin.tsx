/**
 * The pin at the far right of the bottom area's tab strip (dockview's right header-actions slot; spec §7.1), like
 * Visual Studio's tool windows: **pinned** (the pin upright) = the panel stays open = View → Auto-collapse bottom
 * panel off; **unpinned** (the pin on its side) = auto-hide on. A click toggles that one setting (`useBottomPanel`)
 * and does nothing else: it never collapses or expands the panel by itself (turning the setting off expands it —
 * the setting's own rule). It shows only on the group the controller names (`pinGroup`: the bottom area's
 * rightmost group), also while the area is collapsed, so a collapsed panel can be pinned open again.
 *
 * A toggle button with a stable name and `aria-pressed` (pressed = pinned), reachable with Tab; a mouse click
 * leaves the keyboard focus where it was (a terminal keeps it).
 */
import type { MouseEvent } from 'react';
import { IconButton, Tooltip } from '@mui/material';
import PushPin from '@mui/icons-material/PushPin';
import PushPinOutlined from '@mui/icons-material/PushPinOutlined';
import { toggleAutoCollapse, useBottomPanel } from './autoCollapse';

/** The pin's accessible name (never changes; `aria-pressed` says whether it is pinned). */
export const PIN_LABEL = 'Keep the bottom panel open';
/** Tooltip while pinned (auto-collapse off). */
export const PIN_TIP_PINNED = 'Pinned: the panel stays open — click to auto-hide it';
/** Tooltip while unpinned (auto-collapse on). */
export const PIN_TIP_UNPINNED = 'Auto-hide: the panel folds away while you work elsewhere — click to keep it open';

/** A press must not move the keyboard focus (out of a terminal): the click alone changes the setting. */
const keepFocus = (e: MouseEvent) => e.preventDefault();

const BUTTON_SX = {
  width: 24,
  height: 24,
  alignSelf: 'center',
  mx: 0.5,
  p: 0,
  borderRadius: 1,
  '& .MuiSvgIcon-root': { fontSize: 15 },
  // the theme turns ripples off: without this, a keyboard user would not see the focus on it
  '&.Mui-focusVisible': { outlineWidth: 1, outlineStyle: 'solid', outlineColor: 'primary.main', outlineOffset: -1 },
} as const;

/**
 * dockview's right header-actions component (given every group; renders only on the pin group). Its props are a
 * subset of `IDockviewHeaderActionsProps`.
 */
export function BottomPanelPin({ group }: { group: { id: string } }) {
  const shown = useBottomPanel((s) => s.pinGroup === group.id);
  const pinned = !useBottomPanel((s) => s.autoCollapse);
  if (!shown) return null;
  return (
    <Tooltip title={pinned ? PIN_TIP_PINNED : PIN_TIP_UNPINNED} describeChild enterDelay={500}>
      <IconButton
        aria-label={PIN_LABEL}
        aria-pressed={pinned}
        data-testid="bottom-panel-pin"
        size="small"
        onMouseDown={keepFocus}
        onClick={toggleAutoCollapse}
        sx={{ ...BUTTON_SX, color: pinned ? 'text.secondary' : 'primary.main' }}
      >
        {pinned ? <PushPin /> : <PushPinOutlined sx={{ transform: 'rotate(90deg)' }} />}
      </IconButton>
    </Tooltip>
  );
}
