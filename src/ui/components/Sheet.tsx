/**
 * A sheet from the bottom edge, for touch: a panel that shares the screen with what it is about (spec §7.3 *By touch*).
 *
 * It covers {@link SHEET_SHARE} of the height; the grip, a drag of the header, or typing in it makes it full height. Done,
 * a drag down, a tap beside it, Esc and the browser's Back close it. It stays above the on-screen keyboard also where
 * the browser does not resize the page for it (iOS), and the field in use stays in sight. In it text is 16 px, or iOS zooms in, and targets are 44 px.
 */
import { useCallback, useEffect, useRef, useState, type FocusEvent, type PointerEvent, type ReactNode } from 'react';
import { Box, Button, Drawer } from '@mui/material';
import type { SxProps, Theme } from '@mui/material/styles';
import { isTextInputTarget } from '../commands/keybindings';
import { useBackCloses } from './backCloses';

/** The part of the height a sheet covers before it is made full height. */
export const SHEET_SHARE = 0.6;
/** On a phone held sideways a share of the height is too little: at least this much (px), if there is room. */
const MIN_HEIGHT = 360;
/** Travel (px) of the header that changes the height, or closes. */
const DRAG_PX = 60;
/** Travel (px) up to which a press on the grip is a tap. */
const TAP_PX = 6;

/** Text and targets of the desktop's panels at the size a finger and iOS need. */
const TOUCH_SIZES: SxProps<Theme> = {
  '&& input, && textarea, && select, && .MuiInputBase-root, && .cm-content': { fontSize: 16 },
  // room for the frame of a field that is scrolled to the edge
  '&& input, && textarea, && .cm-line': { scrollMarginBlock: 14 },
  '&& button, && [role="button"], && .MuiInputBase-root': { minHeight: 44 },
  '&& .MuiIconButton-root': { minWidth: 44 },
};

/** Where a sheet goes while the keyboard covers the page: px from the bottom, and the height left. Null without one. */
export function keyboardArea(pageHeight: number, vv: Pick<VisualViewport, 'height' | 'offsetTop' | 'scale'> | null | undefined): { bottom: number; height: number } | null {
  // zoomed in, the visible part is small without any keyboard
  if (!vv || vv.scale > 1.01) return null;
  const bottom = Math.round(pageHeight - vv.offsetTop - vv.height);
  return bottom > 0 ? { bottom, height: Math.round(vv.height) } : null;
}

function useKeyboardArea(open: boolean): { bottom: number; height: number } | null {
  const [area, setArea] = useState<{ bottom: number; height: number } | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!open || !vv) return;
    const update = () => {
      const next = keyboardArea(document.documentElement.clientHeight, vv);
      setArea((old) => (old?.bottom === next?.bottom && old?.height === next?.height ? old : next));
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, [open]);
  return area;
}

/** Bring the field in use, in a long text the line of the caret, into what is left of the sheet. */
function showField(sheet: HTMLElement | null): void {
  const field = document.activeElement;
  if (!sheet || !field || !sheet.contains(field) || !isTextInputTarget(field)) return;
  const caret = field instanceof HTMLElement && field.isContentEditable ? window.getSelection()?.focusNode : null;
  const line = caret instanceof Element ? caret : caret?.parentElement;
  (line && field.contains(line) ? line : field).scrollIntoView?.({ block: 'nearest' });
}

export interface SheetProps {
  open: boolean;
  /** The name for screen readers. */
  label: string;
  title: ReactNode;
  onClose(): void;
  children: ReactNode;
}

export function Sheet({ open, label, title, onClose, children }: SheetProps) {
  const [full, setFull] = useState(false);
  /** Travel of the drag in progress (px, down is positive). */
  const [dragged, setDragged] = useState<number | null>(null);
  const press = useRef<{ y: number; id: number } | null>(null);
  const wasDrag = useRef(false);
  const keyboard = useKeyboardArea(open);
  const paper = useRef<HTMLDivElement | null>(null);
  const keepInSight = useCallback(() => showField(paper.current), []);
  useEffect(keepInSight, [keepInSight, keyboard, full]);
  useBackCloses(open, onClose);
  useEffect(() => {
    if (open) setFull(false);
  }, [open]);

  const travel = (e: PointerEvent) => (press.current?.id === e.pointerId ? e.clientY - press.current.y : 0);
  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    press.current = { y: e.clientY, id: e.pointerId };
    wasDrag.current = false;
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!press.current) return;
    if (Math.abs(travel(e)) > TAP_PX) wasDrag.current = true;
    if (wasDrag.current) setDragged(travel(e));
  };
  const onPointerUp = (e: PointerEvent) => {
    const by = travel(e);
    press.current = null;
    setDragged(null);
    if (by < -DRAG_PX) setFull(true);
    else if (by > DRAG_PX) {
      if (full) setFull(false);
      else onClose();
    }
  };
  const onPointerCancel = () => {
    press.current = null;
    setDragged(null);
  };
  const onFocus = (e: FocusEvent) => {
    if (isTextInputTarget(e.target)) setFull(true);
  };

  const area = keyboard ? `${keyboard.height}px` : '100dvh';
  const most = `calc(${area} - max(8px, env(safe-area-inset-top, 0px)))`;
  const rest = full ? most : `min(max(calc(${area} * ${SHEET_SHARE}), ${MIN_HEIGHT}px), ${most})`;

  return (
    <Drawer
      anchor="bottom"
      open={open}
      onClose={onClose}
      slotProps={{
        root: { 'data-own-back': '' } as object,
        paper: {
          ref: paper,
          onTransitionEnd: (e: { propertyName: string; target: EventTarget }) => {
            if (e.propertyName === 'height' && e.target === paper.current) keepInSight();
          },
          role: 'dialog',
          'aria-modal': true,
          'aria-label': label,
          style: { height: dragged ? `min(calc(${rest} - ${dragged}px), ${most})` : rest, bottom: keyboard?.bottom ?? 0 },
          sx: {
            maxWidth: 640,
            mx: 'auto',
            maxHeight: 'none',
            borderRadius: '14px 14px 0 0',
            overflow: 'hidden',
            bgcolor: 'hlg.sidebar',
            backgroundImage: 'none',
            // with the keyboard at once: the field is brought into sight right after
            transition: dragged === null && !keyboard ? 'height .18s ease' : 'none',
            '@media (prefers-reduced-motion: reduce)': { transition: 'none' },
          },
        },
        // light: the sheet is about what is above it
        backdrop: { sx: { bgcolor: 'rgba(0, 0, 0, .28)' } },
      }}
    >
      <Box
        sx={{
          position: 'relative',
          flex: 'none',
          display: 'flex',
          alignItems: 'center',
          minHeight: 52,
          pt: 0.5,
          pl: 'max(16px, env(safe-area-inset-left, 0px))',
          pr: 'max(4px, env(safe-area-inset-right, 0px))',
          borderBottom: (t) => `1px solid ${t.palette.hlg.border}`,
        }}
      >
        <Box
          component="button"
          type="button"
          aria-label="Full height"
          aria-pressed={full}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onClick={() => {
            if (!wasDrag.current) setFull(!full);
            wasDrag.current = false;
          }}
          sx={{
            // the whole header takes the drag; the title lies under it, Done over it
            position: 'absolute',
            inset: 0,
            border: 0,
            p: 0,
            bgcolor: 'transparent',
            cursor: 'grab',
            touchAction: 'none',
            '&::before': { content: '""', position: 'absolute', top: 6, left: 'calc(50% - 18px)', width: 36, height: 4, borderRadius: 2, bgcolor: 'text.disabled' },
            '&:focus-visible': { outline: (t) => `2px solid ${t.palette.primary.main}`, outlineOffset: -2 },
          }}
        />
        <Box sx={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', pointerEvents: 'none' }}>{title}</Box>
        <Button onClick={onClose} sx={{ position: 'relative', minWidth: 64, minHeight: 44, fontSize: 15 }}>
          Done
        </Button>
      </Box>
      <Box
        onFocus={onFocus}
        sx={[
          { flex: 1, minHeight: 0, overflow: 'hidden', pb: keyboard ? 0 : 'env(safe-area-inset-bottom, 0px)', pl: 'env(safe-area-inset-left, 0px)', pr: 'env(safe-area-inset-right, 0px)' },
          TOUCH_SIZES as object,
        ]}
      >
        {children}
      </Box>
    </Drawer>
  );
}
