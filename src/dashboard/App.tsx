/**
 * The dashboard app: picks the page from the location (spec §13.2) inside the theme, environment and toasts — the
 * dashboard, the admin page, *(auth: password)* the sign-in page `/_/signin` and the sign-up page
 * `/_/signup`, or "not found".
 */
import { Box, Link, Typography } from '@mui/material';
import { AdminPage } from './AdminPage';
import { Header } from './components';
import { DashboardPage } from './DashboardPage';
import { DashEnvProvider, type DashEnv } from './env';
import { routeOf } from './route';
import { SignInPage } from './SignInPage';
import { SignUpPage } from './SignUpPage';
import { ThemeModeProvider, type ThemeMode } from './themeMode';
import { ToastProvider } from './toast';

function NotFound() {
  return (
    <Box sx={{ minHeight: '100vh', '@supports (height: 100dvh)': { minHeight: '100dvh' }, bgcolor: (t) => t.palette.hlg.editor }}>
      <Header />
      <Box component="main" sx={{ maxWidth: 640, mx: 'auto', px: 2, py: 8, textAlign: 'center' }}>
        <Typography component="h1" sx={{ fontSize: 20, fontWeight: 600 }}>
          This page does not exist.
        </Typography>
        <Typography color="text.secondary" sx={{ mt: 1, fontSize: 13 }}>
          <Link href="/">Go to the start page</Link>
        </Typography>
      </Box>
    </Box>
  );
}

export function DashboardApp({ env, theme }: { env: DashEnv; theme?: ThemeMode }) {
  const route = routeOf(env.location.pathname);
  return (
    <ThemeModeProvider initial={theme}>
      <DashEnvProvider env={env}>
        <ToastProvider>
          {route.kind === 'dashboard' ? <DashboardPage login={route.login} /> : route.kind === 'admin' ? <AdminPage /> : route.kind === 'signin' ? <SignInPage /> : route.kind === 'signup' ? <SignUpPage /> : <NotFound />}
        </ToastProvider>
      </DashEnvProvider>
    </ThemeModeProvider>
  );
}
