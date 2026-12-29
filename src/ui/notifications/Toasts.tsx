/**
 * Toast stack (bottom-right, above the status bar). Non-error toasts auto-hide after 6 s (paused
 * while hovered or while the keyboard focus is inside the toast, so its actions stay reachable — also when the
 * focused action is removed, which fires no blur; an action relabelled in place keeps the focus: the buttons are
 * keyed by position); errors stay until dismissed. At most MAX_VISIBLE_TOASTS are
 * shown — one more above that many lasting warnings (`trimToasts`, state/ui.ts). *(M7)* A progress toast (`notify(…, { progress: true })`) shows a spinner and
 * stays until `updateToast` turns it into its result. *(agent compiles)* A `persist` toast
 * (`notify(…, { persist: true })`) never auto-hides, like an error, and newer toasts push out the others first.
 *
 * Stacking: below dialogs / menus (modal z-index) and below the tutorial card, above the tutorial's
 * dimming. While the tutorial's card or spotlight sits in the bottom-right corner (`useUi.toastAvoid`)
 * the stack moves to the first free corner (toastPlacement.ts). It also keeps clear of controls marked
 * with `data-toast-avoid` (toastAvoidDom.ts — the Compiles row actions), re-measured while toasts are up
 * (every TOAST_REMEASURE_MS and on scroll / resize: panels switch and lists scroll under the stack).
 *
 * *(mobile first)* The phone form has no free corner: there the newest toast is a line of its own below the top bar, and the
 * screen below it makes room ({@link PhoneToasts}). It covers nothing.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Box, Button, CircularProgress, IconButton, Typography } from '@mui/material';
import { alpha, keyframes } from '@mui/material/styles';
import CloseIcon from '@mui/icons-material/Close';
import { useUi, type ToastEntry } from '../state/ui';
import { useView } from '../state/view';
import { LevelIcon } from './LevelIcon';
import type { Rect } from '../tutorial/geometry';
import { collectToastAvoidRects } from './toastAvoidDom';
import { TOAST_MARGIN, toastCorner } from './toastPlacement';

export const TOAST_AUTO_HIDE_MS = 6000;
/** While toasts are shown, marked controls are re-measured this often (ms). */
export const TOAST_REMEASURE_MS = 400;

const NO_RECTS: Rect[] = [];
const sameRects = (a: readonly Rect[], b: readonly Rect[]) =>
  a.length === b.length && a.every((r, i) => r.x === b[i].x && r.y === b[i].y && r.width === b[i].width && r.height === b[i].height);

const slideIn = keyframes`
  from { opacity: 0; transform: translateY(8px) scale(0.98); }
  to { opacity: 1; transform: none; }
`;

function Toast({ toast, phone = false }: { toast: ToastEntry; phone?: boolean }) {
  const dismiss = useUi((s) => s.dismissToast);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const box = useRef<HTMLDivElement>(null);

  // A focused element that disappears (updateToast removed the action) takes the focus with it, and no blur comes
  // (Chromium, jsdom): check after every change whether the focus is still inside, or the toast would never hide.
  useEffect(() => {
    if (focused && !box.current?.contains(document.activeElement)) setFocused(false);
  }, [toast, focused]);

  useEffect(() => {
    if (toast.level === 'error' || toast.progress || toast.persist || hovered || focused) return;
    timer.current = setTimeout(() => dismiss(toast.id), TOAST_AUTO_HIDE_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [toast.id, toast.level, toast.progress, toast.persist, hovered, focused, dismiss]);

  return (
    <Box
      ref={box}
      // errors interrupt the screen reader; everything else is announced politely
      role={toast.level === 'error' ? 'alert' : 'status'}
      aria-live={toast.level === 'error' ? 'assertive' : 'polite'}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        // focus moving between the toast's own buttons keeps it paused
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
      sx={(theme) => ({
        pointerEvents: 'auto',
        width: 380,
        maxWidth: 'calc(100vw - 32px)',
        ...(phone
          ? {
              width: '100%',
              maxWidth: 'none',
              maxHeight: 'calc(var(--hlg-vh, 100dvh) * 0.4)',
              overflowY: 'auto',
              '&& .MuiButton-root': { minHeight: 44, minWidth: 64, fontSize: 14 },
              '&& .MuiIconButton-root': { width: 44, height: 44, mt: '-10px', mr: '-8px', mb: '-10px' },
              '&& .MuiTypography-root': { fontSize: 14 },
            }
          : {}),
        display: 'flex',
        gap: 1,
        alignItems: 'flex-start',
        p: 1.25,
        pl: 1.5,
        borderRadius: 1,
        bgcolor: theme.palette.hlg.widget,
        border: `1px solid ${theme.palette.hlg.widgetBorder}`,
        borderLeft: `3px solid ${theme.palette[toast.level].main}`,
        boxShadow: theme.palette.mode === 'dark' ? '0 8px 24px rgba(0,0,0,0.5)' : '0 8px 24px rgba(0,0,0,0.15)',
        animation: `${slideIn} 160ms ease-out`,
        '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
      })}
    >
      {toast.progress ? (
        <CircularProgress size={16} thickness={5} aria-label="In progress" sx={{ mt: '2px', flexShrink: 0, color: 'info.main' }} />
      ) : (
        <LevelIcon level={toast.level} sx={{ mt: '1px', fontSize: 18 }} />
      )}
      <Box sx={{ flex: 1, minWidth: 0 }}>
        {toast.title && (
          <Typography variant="subtitle2" sx={{ fontSize: 13, lineHeight: 1.4 }}>
            {toast.title}
          </Typography>
        )}
        <Typography variant="body2" sx={{ fontSize: 13, lineHeight: 1.45, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {toast.message}
        </Typography>
        {toast.actions && (
          <Box sx={{ display: 'flex', gap: 0.5, mt: 0.75, flexWrap: 'wrap' }}>
            {toast.actions.map((a, i) => (
              <Button
                // keyed by position, not label: an action updateToast relabels in place (Save and compile again →
                // Save and compile) stays the same button, so the keyboard focus stays on it
                key={i}
                size="small"
                variant="outlined"
                sx={(theme) => ({ minHeight: 22, py: 0, borderColor: alpha(theme.palette.text.primary, 0.25), color: 'text.primary' })}
                onClick={() => {
                  dismiss(toast.id);
                  a.run();
                }}
              >
                {a.label}
              </Button>
            ))}
          </Box>
        )}
      </Box>
      <IconButton aria-label="Dismiss notification" onClick={() => dismiss(toast.id)} sx={{ mt: '-2px', mr: '-4px' }}>
        <CloseIcon sx={{ fontSize: 16 }} />
      </IconButton>
    </Box>
  );
}

/** Width of one toast (px), also the stack size estimate before it is measured. */
const TOAST_WIDTH = 380;
const TOAST_HEIGHT_ESTIMATE = 72;

/** `value`, but the old one while a finger is down: what comes and goes above the screen must not move it under a press. */
function useHeld<T>(value: T): T {
  const [held, setHeld] = useState(value);
  const latest = useRef(value);
  latest.current = value;
  const down = useRef(false);
  useEffect(() => {
    if (!down.current) setHeld(value);
  }, [value]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const press = () => {
      clearTimeout(timer);
      down.current = true;
    };
    const release = () => {
      clearTimeout(timer);
      // the click of this press comes after it
      timer = setTimeout(() => {
        down.current = false;
        setHeld(latest.current);
      }, 50);
    };
    window.addEventListener('pointerdown', press, true);
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', press, true);
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
    };
  }, []);
  return held;
}

/** The newest toast; the older ones wait behind it, their time running, and are in More's notifications. */
function PhoneToasts() {
  const toasts = useHeld(useUi((s) => s.toasts));
  if (toasts.length === 0) return null;
  return (
    <Box aria-label="Notifications" data-corner="phone" sx={{ flexShrink: 0, p: 1, bgcolor: 'hlg.sidebar', borderBottom: 1, borderColor: 'hlg.border' }}>
      {toasts.map((t, i) => (
        <Box key={t.id} sx={{ display: i === toasts.length - 1 ? 'block' : 'none' }}>
          <Toast toast={t} phone />
        </Box>
      ))}
    </Box>
  );
}

export function Toasts() {
  const phone = useView((s) => s.form === 'phone');
  return phone ? <PhoneToasts /> : <CornerToasts />;
}

function CornerToasts() {
  const toasts = useUi((s) => s.toasts);
  const avoid = useUi((s) => s.toastAvoid);
  const ref = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState<{ width: number; height: number } | null>(null);
  const [soft, setSoft] = useState<Rect[]>(NO_RECTS);
  const measureSoft = useCallback(() => {
    const next = collectToastAvoidRects();
    setSoft((cur) => (sameRects(cur, next) ? cur : next.length ? next : NO_RECTS));
  }, []);
  const shown = toasts.length > 0;
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    const next = r && r.width > 0 && r.height > 0 ? { width: Math.round(r.width), height: Math.round(r.height) } : null;
    setMeasured((m) => (m?.width === next?.width && m?.height === next?.height ? m : next));
    if (shown) measureSoft();
  }, [toasts, shown, measureSoft]);
  useEffect(() => {
    if (!shown) return;
    const timer = setInterval(measureSoft, TOAST_REMEASURE_MS);
    window.addEventListener('scroll', measureSoft, true);
    window.addEventListener('resize', measureSoft);
    return () => {
      clearInterval(timer);
      window.removeEventListener('scroll', measureSoft, true);
      window.removeEventListener('resize', measureSoft);
    };
  }, [shown, measureSoft]);
  if (!shown) return null;
  const size = measured ?? { width: Math.min(TOAST_WIDTH, window.innerWidth - 2 * TOAST_MARGIN.side), height: toasts.length * TOAST_HEIGHT_ESTIMATE };
  const corner = avoid.length || soft.length ? toastCorner(size, { width: window.innerWidth, height: window.innerHeight }, avoid, soft) : 'bottom-right';
  const right = corner.endsWith('right');
  const bottom = corner.startsWith('bottom');
  return (
    <Box
      ref={ref}
      aria-label="Notifications"
      data-corner={corner}
      style={{
        ...(right ? { right: TOAST_MARGIN.side } : { left: TOAST_MARGIN.side }),
        ...(bottom ? { bottom: TOAST_MARGIN.bottom } : { top: TOAST_MARGIN.top }),
      }}
      sx={{
        position: 'fixed',
        // below dialogs / menus (modal) and the tutorial card (modal - 40), above its dimming (modal - 50)
        zIndex: (t) => t.zIndex.modal - 45,
        display: 'flex',
        gap: 1,
        alignItems: right ? 'flex-end' : 'flex-start',
        flexDirection: bottom ? 'column' : 'column-reverse',
        pointerEvents: 'none',
      }}
    >
      {toasts.map((t) => (
        <Toast key={t.id} toast={t} />
      ))}
    </Box>
  );
}
