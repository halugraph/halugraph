/**
 * Dark / light for the dashboard, with the project UI's theme (src/ui/theme.ts). The choice is stored under the
 * same key as the project UI's (`halugraph.theme`, one browser origin), so both look the same. Without a stored
 * choice the browser's preference decides. *(mobile first)* In the phone form (`phone/`) the same colours get the phone's sizes.
 */
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { CssBaseline, GlobalStyles } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../ui/theme';
import { PhoneProvider, usePhone } from './phone/context';
import { HEADER_HEIGHT, NAV_HEIGHT, PHONE_PAGE, phoneTheme } from './phone/theme';

export type ThemeMode = 'dark' | 'light';
export const THEME_STORAGE_KEY = 'halugraph.theme';

export function readThemeMode(): ThemeMode {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    if (v === 'light' || v === 'dark') return v;
  } catch {
    // storage unavailable
  }
  try {
    if (window.matchMedia?.('(prefers-color-scheme: light)').matches) return 'light';
  } catch {
    // no matchMedia
  }
  return 'dark';
}

function storeThemeMode(mode: ThemeMode): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // not remembered
  }
}

const ModeContext = createContext<{ mode: ThemeMode; toggle(): void }>({ mode: 'dark', toggle: () => {} });

export function useThemeMode() {
  return useContext(ModeContext);
}

export function ThemeModeProvider({ children, initial }: { children: ReactNode; initial?: ThemeMode }) {
  return (
    <PhoneProvider>
      <ThemedPage initial={initial}>{children}</ThemedPage>
    </PhoneProvider>
  );
}

function ThemedPage({ children, initial }: { children: ReactNode; initial?: ThemeMode }) {
  const { phone } = usePhone();
  const [mode, setMode] = useState<ThemeMode>(() => initial ?? readThemeMode());
  const theme = useMemo(() => (phone ? phoneTheme(createAppTheme(mode)) : createAppTheme(mode)), [mode, phone]);
  const value = useMemo(
    () => ({
      mode,
      toggle: () =>
        setMode((m) => {
          const next = m === 'dark' ? 'light' : 'dark';
          storeThemeMode(next);
          return next;
        }),
    }),
    [mode],
  );
  return (
    <ModeContext.Provider value={value}>
      <ThemeProvider theme={theme}>
        <CssBaseline />
        {/* the project UI's theme pins the body (a workbench); the dashboard is a page that scrolls */}
        <GlobalStyles styles={{ 'html, body, #root': { height: 'auto', minHeight: '100%' }, body: { overflow: 'auto' } }} />
        {/* what gets the focus never hides under the phone form's bars */}
        {phone ? <GlobalStyles styles={{ html: { ...PHONE_PAGE, scrollPaddingTop: HEADER_HEIGHT + 8, scrollPaddingBottom: NAV_HEIGHT + 24 } }} /> : null}
        {children}
      </ThemeProvider>
    </ModeContext.Provider>
  );
}
