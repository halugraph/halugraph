/**
 * *(M7, auth: password, spec §13.3 Password sign-in)* The sign-in page at `/_/signin?return=<path>` — where
 * `GET /_/auth/login` sends the browser when the deployment signs in with passwords (meant for demos). The gateway
 * serves the dashboard build here under its CSP (no inline script); the page posts JSON `{login, password, return?}`
 * to `POST /_/auth/password` (`api.passwordSignIn`) and then goes to the answer's `redirect` — a same-site path only
 * (`safeRedirect`), else `/`.
 *
 * Errors come from the API client in words a person can act on: 401 "Wrong login or password" (the login stays, the
 * password is cleared and focused), 429 / 503 with when to try again, 503 `cloud-acl-invalid` with the gateway's hint,
 * no connection. One attempt at a time. The password is never stored or logged. The page names its own host as the only
 * one that asks for the password (spec §13.13: published sites, on another domain, can look like anything).
 *
 * *(installers, spec §13.14 The sign-in page)* With the gateway's data block `#hlg-downloads` on the page (the release's
 * desktop packages are installed), it renders, in this order and in its first render: the downloads card
 * (`Downloads.tsx`), a divider with "or", then the sign-in card as before — the Login field then is not focused at the
 * start, which would scroll the downloads out of view. Without the block the page is unchanged.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Alert, Box, Button, CircularProgress, Divider, Paper, Stack, TextField, Typography } from '@mui/material';
import { DOWNLOADS_TEXT } from '../shared/desktop';
import { CloudApiError } from './api';
import { Header, Logo } from './components';
import { DownloadsCard, readDownloadsBlock } from './Downloads';
import { useDashEnv } from './env';
import { DASH_LABELS } from './labels';
import { returnFromSearch, safeRedirect } from './route';
import { errorText } from './toast';

/** The page's words (`docs/user/cloud.md` quotes the title and the 401). */
export const SIGN_IN_TEXT = {
  title: 'Sign in to halugraph',
  intro: 'Use the login and password you were given.',
  busy: 'Signing in…',
  footer: 'No account? Ask the person who runs this site.',
  /**
   * *(spec §13.13 Logins, phishing)* Published sites live on another domain; this names the only host that asks for the
   * password — the page's own (lower case, as the address bar shows it).
   */
  onlyHere: (host: string) => `halugraph asks for your password only on ${host}.`,
} as const;

export function SignInPage() {
  const env = useDashEnv();
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const ret = useMemo(() => returnFromSearch(env.location.search), [env.location.search]);
  const ready = login.trim() !== '' && password !== '';
  // (installers) read once, in the first render: nothing appears afterwards
  const [downloads] = useState(() => readDownloadsBlock());

  useEffect(() => {
    document.title = 'Sign in — halugraph';
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const name = login.trim();
    if (inFlight.current || name === '' || password === '') return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const answer = await env.api.passwordSignIn({ login: name, password, ...(ret !== null ? { return: ret } : {}) });
      env.navigate(safeRedirect(answer.redirect)); // stays busy: the page is leaving
    } catch (err) {
      inFlight.current = false;
      setBusy(false);
      setError(errorText(err) ?? { message: 'Could not sign in.' });
      if (err instanceof CloudApiError && err.status === 401) {
        setPassword('');
        passwordRef.current?.focus();
      }
    }
  };

  return (
    <Box sx={{ minHeight: '100vh', bgcolor: (t) => t.palette.hlg.editor }}>
      <Header />
      <Box component="main" sx={{ maxWidth: 400, mx: 'auto', px: 2, pt: downloads ? { xs: 3, sm: 6 } : { xs: 5, sm: 10 }, pb: 6 }}>
        {downloads ? (
          <>
            <DownloadsCard block={downloads} />
            <Divider sx={{ my: 2.5, color: 'text.secondary', fontSize: 13 }}>{DOWNLOADS_TEXT.or}</Divider>
          </>
        ) : null}
        <Paper variant="outlined" sx={{ bgcolor: (t) => t.palette.hlg.sidebar, borderColor: 'divider', px: { xs: 2.5, sm: 3.5 }, py: { xs: 3, sm: 3.5 } }}>
          <Stack spacing={0.75} sx={{ alignItems: 'center', textAlign: 'center', mb: 2.5 }}>
            <Logo size={34} />
            <Typography component="h1" sx={{ fontSize: 20, fontWeight: 600, pt: 0.5 }}>
              {SIGN_IN_TEXT.title}
            </Typography>
            <Typography color="text.secondary" sx={{ fontSize: 13 }}>
              {SIGN_IN_TEXT.intro}
            </Typography>
          </Stack>
          <Box component="form" noValidate onSubmit={(e) => void submit(e)} aria-label={SIGN_IN_TEXT.title}>
            <Stack spacing={2}>
              {error ? (
                <Alert severity="error" role="alert">
                  {error.message}
                  {error.hint ? <Box sx={{ mt: 0.5 }}>{error.hint}</Box> : null}
                </Alert>
              ) : null}
              <TextField
                label={DASH_LABELS.login}
                name="username"
                value={login}
                onChange={(e) => setLogin(e.target.value)}
                autoComplete="username"
                // (installers) with the downloads above, focusing the form would scroll them out of view at the start
                autoFocus={downloads === null}
                fullWidth
                size="small"
                slotProps={{ htmlInput: { autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false, maxLength: 200 } }}
              />
              <TextField
                label={DASH_LABELS.password}
                name="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                fullWidth
                size="small"
                inputRef={passwordRef}
                slotProps={{ htmlInput: { maxLength: 1024 } }}
              />
              <Button
                type="submit"
                variant="contained"
                fullWidth
                disabled={!ready || busy}
                startIcon={busy ? <CircularProgress size={14} color="inherit" aria-hidden="true" /> : null}
              >
                {busy ? SIGN_IN_TEXT.busy : DASH_LABELS.signIn}
              </Button>
            </Stack>
          </Box>
          <Typography color="text.secondary" sx={{ fontSize: 12, mt: 2.5, textAlign: 'center' }}>
            {SIGN_IN_TEXT.footer}
          </Typography>
          <Typography color="text.secondary" sx={{ fontSize: 12, mt: 1, textAlign: 'center' }}>
            {SIGN_IN_TEXT.onlyHere(env.location.host.toLowerCase())}
          </Typography>
        </Paper>
      </Box>
    </Box>
  );
}
