/**
 * *(mobile first)* The phone form's bottom bar: a page's screens, one button each, within a thumb's reach. It goes while the
 * on-screen keyboard is open. A page's cards are one list in both forms ({@link Slot}), so nothing typed is lost between screens or
 * when a resized window changes the form.
 */
import type { ReactNode } from 'react';
import { Box, ButtonBase } from '@mui/material';
import { useKeyboardOpen } from './keyboard';
import { useBackCloses } from './back';
import { COLUMN, LOW, NAV_HEIGHT, SAFE_BOTTOM } from './theme';

export interface NavScreen<K extends string> {
  key: K;
  label: string;
  icon: ReactNode;
  /** A dot on the icon, and what it means. */
  note?: string;
}

/** The bottom bar; `action`: the page's main action, above it at the right. */
export function PhoneNav<K extends string>({ screens, current, onChange, action }: { screens: NavScreen<K>[]; current: K; onChange: (key: K) => void; action?: ReactNode }) {
  const typing = useKeyboardOpen(true);
  // Back from another screen shows the first one
  useBackCloses(current !== screens[0].key, () => onChange(screens[0].key));
  return (
    <Box
      component="nav"
      aria-label="Screens"
      hidden={typing}
      sx={{ display: typing ? 'none' : 'block', position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 'appBar', bgcolor: 'hlg.sidebar', borderTop: 1, borderColor: 'divider', pb: SAFE_BOTTOM, pl: 'env(safe-area-inset-left, 0px)', pr: 'env(safe-area-inset-right, 0px)' }}
    >
      <Box sx={{ position: 'relative', display: 'flex', maxWidth: COLUMN, mx: 'auto' }}>
        {action ? <Box sx={{ position: 'absolute', right: 16, bottom: 'calc(100% + 16px)', [LOW]: { bottom: 'calc(100% + 8px)' } }}>{action}</Box> : null}
        {screens.map((s) => {
          const on = s.key === current;
          return (
            <ButtonBase
              key={s.key}
              aria-label={s.note ? `${s.label}, ${s.note}` : undefined}
              aria-current={on ? 'page' : undefined}
              onClick={() => {
                onChange(s.key);
                window.scrollTo?.(0, 0);
              }}
              sx={{ flex: 1, minWidth: 0, minHeight: NAV_HEIGHT, display: 'flex', flexDirection: 'column', gap: 0.25, fontFamily: (t) => t.typography.fontFamily, fontSize: 12, fontWeight: on ? 600 : 400, color: on ? 'primary.main' : 'text.secondary', '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: -2 }, [LOW]: { minHeight: 44, flexDirection: 'row', gap: 0.75, fontSize: 13 } }}
            >
              <Box sx={{ position: 'relative', display: 'flex' }}>
                {s.icon}
                {s.note ? <Box aria-hidden="true" sx={{ position: 'absolute', top: -1, right: -4, width: 9, height: 9, borderRadius: '50%', bgcolor: 'warning.main', border: 1, borderColor: 'hlg.sidebar' }} /> : null}
              </Box>
              {s.label}
            </ButtonBase>
          );
        })}
      </Box>
    </Box>
  );
}

/** The space the bottom bar (and the action above it) takes at the end of a page. */
export const navSpace = (action: boolean) => `calc(${NAV_HEIGHT + (action ? 84 : 20)}px + ${SAFE_BOTTOM})`;

/** What holds a page's cards in the phone form. */
export const phoneCards = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 1.5 } as const;

/** One card's place, in both forms: hidden, not gone, while another screen is open. `wide`: the whole row of a grid. */
export function Slot({ on, wide = false, children }: { on: boolean; wide?: boolean; children: ReactNode }) {
  return (
    <Box hidden={!on} sx={{ display: on ? 'grid' : 'none', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0, ...(wide ? { gridColumn: '1 / -1' } : {}) }}>
      {children}
    </Box>
  );
}
