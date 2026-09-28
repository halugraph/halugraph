/**
 * Toast stack (bottom-right, above the status bar). Non-error toasts auto-hide after 6 s (paused
 * while hovered); errors stay until dismissed. At most MAX_VISIBLE_TOASTS are shown.
 */
import { useEffect, useRef, useState } from 'react';
import { Box, Button, IconButton, Typography } from '@mui/material';
import { alpha, keyframes } from '@mui/material/styles';
import CloseIcon from '@mui/icons-material/Close';
import { useUi, type ToastEntry } from '../state/ui';
import { LevelIcon } from './LevelIcon';

export const TOAST_AUTO_HIDE_MS = 6000;

const slideIn = keyframes`
  from { opacity: 0; transform: translateY(8px) scale(0.98); }
  to { opacity: 1; transform: none; }
`;

function Toast({ toast }: { toast: ToastEntry }) {
  const dismiss = useUi((s) => s.dismissToast);
  const [hovered, setHovered] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (toast.level === 'error' || hovered) return;
    timer.current = setTimeout(() => dismiss(toast.id), TOAST_AUTO_HIDE_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [toast.id, toast.level, hovered, dismiss]);

  return (
    <Box
      // errors interrupt the screen reader; everything else is announced politely
      role={toast.level === 'error' ? 'alert' : 'status'}
      aria-live={toast.level === 'error' ? 'assertive' : 'polite'}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      sx={(theme) => ({
        pointerEvents: 'auto',
        width: 380,
        maxWidth: 'calc(100vw - 32px)',
        display: 'flex',
        gap: 1,
        alignItems: 'flex-start',
        p: 1.25,
        pl: 1.5,
        borderRadius: 1,
        bgcolor: theme.palette.vg.widget,
        border: `1px solid ${theme.palette.vg.widgetBorder}`,
        borderLeft: `3px solid ${theme.palette[toast.level].main}`,
        boxShadow: theme.palette.mode === 'dark' ? '0 8px 24px rgba(0,0,0,0.5)' : '0 8px 24px rgba(0,0,0,0.15)',
        animation: `${slideIn} 160ms ease-out`,
        '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
      })}
    >
      <LevelIcon level={toast.level} sx={{ mt: '1px', fontSize: 18 }} />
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
            {toast.actions.map((a) => (
              <Button
                key={a.label}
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

export function Toasts() {
  const toasts = useUi((s) => s.toasts);
  if (toasts.length === 0) return null;
  return (
    <Box
      aria-label="Notifications"
      sx={{
        position: 'fixed',
        right: 16,
        bottom: 34,
        zIndex: (t) => t.zIndex.snackbar,
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        alignItems: 'flex-end',
        pointerEvents: 'none',
      }}
    >
      {toasts.map((t) => (
        <Toast key={t.id} toast={t} />
      ))}
    </Box>
  );
}
