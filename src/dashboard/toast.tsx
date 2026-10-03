/** One-line notifications of the dashboard (a Snackbar at the bottom; the newest replaces the previous one). */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { Alert, Button, Snackbar } from '@mui/material';
import { CloudApiError } from './api';
import { SpanText } from './components';

export type ToastSeverity = 'success' | 'info' | 'warning' | 'error';

export interface Toast {
  key: number;
  message: string;
  severity: ToastSeverity;
  hint?: string;
  action?: { label: string; href: string };
}

type ToastFn = (message: string, severity?: ToastSeverity, extra?: { hint?: string; action?: Toast['action'] }) => void;

const ToastContext = createContext<{ toast: ToastFn; toastError: (e: unknown, what?: string) => void } | null>(null);

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast outside ToastProvider');
  return ctx;
}

/** The message of an error for the user, or null when nothing should be shown (signed out: the page is leaving). */
export function errorText(e: unknown, what?: string): { message: string; hint?: string } | null {
  if (e instanceof CloudApiError) {
    if (e.signedOut) return null;
    return { message: what ? `${what}: ${e.message}` : e.message, hint: e.hint };
  }
  if (e instanceof Error && e.name === 'AbortError') return null;
  const message = e instanceof Error ? e.message : String(e);
  return { message: what ? `${what}: ${message}` : message };
}

let counter = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<Toast | null>(null);
  const toast = useCallback<ToastFn>((message, severity = 'info', extra = {}) => {
    setCurrent({ key: ++counter, message, severity, ...extra });
  }, []);
  const toastError = useCallback(
    (e: unknown, what?: string) => {
      const t = errorText(e, what);
      if (t) toast(t.message, 'error', { hint: t.hint });
    },
    [toast],
  );
  const value = useMemo(() => ({ toast, toastError }), [toast, toastError]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <Snackbar
        key={current?.key}
        open={current !== null}
        autoHideDuration={current?.severity === 'error' ? 12_000 : 6_000}
        onClose={(_e, reason) => {
          if (reason !== 'clickaway') setCurrent(null);
        }}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        {current ? (
          <Alert
            severity={current.severity}
            variant="filled"
            onClose={() => setCurrent(null)}
            data-testid="toast"
            action={
              current.action ? (
                <Button color="inherit" size="small" href={current.action.href}>
                  {current.action.label}
                </Button>
              ) : undefined
            }
          >
            <SpanText text={current.message} />
            {current.hint ? (
              <div style={{ opacity: 0.85, marginTop: 2 }}>
                <SpanText text={current.hint} />
              </div>
            ) : null}
          </Alert>
        ) : undefined}
      </Snackbar>
    </ToastContext.Provider>
  );
}
