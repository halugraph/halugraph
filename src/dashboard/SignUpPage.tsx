/**
 * *(spec §13.3 Sign-up with a CD-Key)* The sign-up page at `/_/signup?return=<path>`, only on a site with `signup:` in cloud.yaml: a
 * CD-Key, a login name and a password → `POST /_/auth/signup` (`api.signUp`), then the answer's `redirect` (a same-site path
 * only). The gateway serves the dashboard build here as it does `/_/signin`, and says whether the sign-up is open and how much storage
 * an account gets (`signupMeta.ts`); a signed-in browser never sees it.
 *
 * The page checks the key (its check character too), the login's form and the password itself, so a typing mistake costs
 * no request. An error about one field stands under that field, which gets the focus; the others stand above the form. The
 * fields stay as they are, the password too, except after an error this page does not know. One attempt at a time. The
 * key and the password are never stored or logged.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Alert, Box, Button, CircularProgress, InputAdornment, Link, Paper, Stack, TextField, Typography } from '@mui/material';
import { CD_KEY_INPUT_MAX, cdKeyProblem } from '../shared/cdKey';
import { SIGNUP_ERROR_CODES, SIGNUP_PASSWORD_MIN, type SignUpField } from '../shared/cloudApi';
import { signupLoginProblem } from '../shared/signupLogin';
import { signupPasswordProblem } from '../shared/signupPassword';
import { BRAND } from '../ui/brand';
import { CloudApiError } from './api';
import { formatKeyInput } from './cdKeyInput';
import { Header, Logo, Page, thumbLink } from './components';
import { useDashEnv } from './env';
import { DASH_LABELS } from './labels';
import { returnFromSearch, safeRedirect, SIGN_IN_PAGE_PATH, withReturn } from './route';
import { readSignupInfo } from './signupMeta';
import { errorText } from './toast';

/** The page's words (`docs/user/cloud.md` quotes them). `host` is the page's own, as the address bar shows it; on a site with a
 * brand the two sentences about who runs it have the brand's name for the site. */
export const SIGN_UP_TEXT = {
  title: BRAND.text('signUp.h1'),
  key: 'CD-Key',
  keyHelp: '25 characters, like BCDFG-HJKMN-…',
  login: 'Login name',
  loginHelp: (host: string) => `3 to 30 lower-case letters, digits and hyphens. It is part of your web address: ${host}/`,
  loginExample: 'bob',
  password: 'Password',
  passwordHelp: `At least ${SIGNUP_PASSWORD_MIN} characters.`,
  show: 'Show',
  hide: 'Hide',
  noEmail: (host: string) => `We don't ask for an e-mail address. If you lose your password, only the person who runs ${host} can reset it.`,
  notice: (host: string) => `The person who runs ${host} can read what is in your workspace. ${host} keeps no backups: Push or Download .zip is your backup.`,
  storage: (gb: number) => `You get ${gb} GB of space.`,
  submit: 'Create account',
  busy: 'Creating your account…',
  haveAccount: 'Already have an account?',
  closed: 'Sign-up is closed right now.',
} as const;

const KNOWN_CODES: ReadonlySet<string> = new Set([...SIGNUP_ERROR_CODES, 'busy']);
/** After these the account exists, so the error links the sign-in. */
const SIGN_IN_CODES: ReadonlySet<string> = new Set(['cloud-cdkey-used', 'cloud-signup-signin']);
const FIELDS: readonly SignUpField[] = ['key', 'login', 'password'];

interface Problem {
  text: string;
  hint?: string;
  signIn?: boolean;
}

/** 16 px text (a phone zooms into smaller inputs) and a box of at least 44 px. */
const inputSx = { '& .MuiInputBase-input': { fontSize: 16 }, '& .MuiInputBase-root': { minHeight: 48 }, '& .MuiInputLabel-root:not(.MuiInputLabel-shrink)': { transform: 'translate(14px, 14px) scale(1)' }, '& .MuiFormHelperText-root': { fontSize: 12.5, mx: 0.25 } } as const;

export function SignUpPage() {
  const env = useDashEnv();
  const info = useMemo(() => readSignupInfo(), []);
  const ret = useMemo(() => returnFromSearch(env.location.search), [env.location.search]);
  const host = env.location.host.toLowerCase();
  /** In a sentence; the web address below the login is the page's own. */
  const site = BRAND.site ?? host;
  const signInHref = withReturn(SIGN_IN_PAGE_PATH, ret);

  const [key, setKey] = useState('');
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Partial<Record<SignUpField, Problem>>>({});
  const [general, setGeneral] = useState<Problem | null>(null);
  const inFlight = useRef(false);
  const inputs = { key: useRef<HTMLInputElement>(null), login: useRef<HTMLInputElement>(null), password: useRef<HTMLInputElement>(null) };
  /** Where the caret of the key goes once the dashes are in place. */
  const caret = useRef<number | null>(null);

  useEffect(() => {
    document.title = BRAND.text('signUp.title');
  }, []);
  useLayoutEffect(() => {
    if (caret.current === null) return;
    inputs.key.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  /** Always renders (a new object), so the caret is put back also when Backspace over a dash changed no key character. */
  const clear = (field: SignUpField) => setProblems(({ [field]: _gone, ...rest }) => rest);
  const typeKey = (el: HTMLInputElement | HTMLTextAreaElement) => {
    const next = formatKeyInput(el.value, el.selectionStart ?? el.value.length);
    caret.current = next.caret;
    setKey(next.value);
    clear('key');
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (inFlight.current) return;
    const name = login.trim();
    const text = { key: cdKeyProblem(key), login: signupLoginProblem(name)?.text ?? null, password: signupPasswordProblem(password, name) };
    const found = FIELDS.filter((f) => text[f] !== null);
    setGeneral(null);
    setProblems(Object.fromEntries(found.map((f) => [f, { text: text[f]! }])));
    if (found.length > 0) return inputs[found[0]].current?.focus();
    inFlight.current = true;
    setBusy(true);
    try {
      const answer = await env.api.signUp({ key, login: name, password, ...(ret !== null ? { return: ret } : {}) });
      env.navigate(safeRedirect(answer.redirect)); // stays busy: the page is leaving
    } catch (err) {
      inFlight.current = false;
      setBusy(false);
      const said = errorText(err) ?? { message: 'Could not create the account.' };
      const code = err instanceof CloudApiError ? err.code : undefined;
      const problem: Problem = { text: said.message, hint: said.hint, signIn: code !== undefined && SIGN_IN_CODES.has(code) };
      const field = err instanceof CloudApiError ? FIELDS.find((f) => f === err.field) : undefined;
      if (code === undefined || !KNOWN_CODES.has(code)) setPassword('');
      if (field) {
        setProblems({ [field]: problem });
        inputs[field].current?.focus();
      } else setGeneral(problem);
    }
  };

  const problemText = (p: Problem): ReactNode => (
    <>
      {p.text}
      {p.signIn ? (
        <>
          {' '}
          <Link href={signInHref} sx={thumbLink}>
            {DASH_LABELS.signIn}
          </Link>
        </>
      ) : null}
    </>
  );
  /** The problem of a field, else its help. */
  const help = (field: SignUpField, text: ReactNode): ReactNode => (problems[field] ? problemText(problems[field]) : text);

  const card = (children: ReactNode) => (
    <Page>
      <Header />
      <Box component="main" sx={{ maxWidth: 460, mx: 'auto', px: { xs: 1.5, sm: 2 }, pt: { xs: 2, sm: 5 }, pb: 6 }}>
        <Paper variant="outlined" sx={{ bgcolor: (t) => t.palette.hlg.sidebar, borderColor: 'divider', px: { xs: 2.25, sm: 3.5 }, py: { xs: 2.5, sm: 3 }, overflowWrap: 'anywhere' }}>
          <Stack spacing={0.75} sx={{ alignItems: 'center', textAlign: 'center', mb: 2.5 }}>
            <Logo size={34} />
            <Typography component="h1" sx={{ fontSize: 20, fontWeight: 600, pt: 0.5 }}>
              {SIGN_UP_TEXT.title}
            </Typography>
          </Stack>
          {children}
          <Typography color="text.secondary" sx={{ fontSize: 13, mt: 2.5, textAlign: 'center' }}>
            {SIGN_UP_TEXT.haveAccount}{' '}
            <Link href={signInHref} sx={thumbLink}>
              {DASH_LABELS.signIn}
            </Link>
          </Typography>
        </Paper>
      </Box>
    </Page>
  );

  if (info && !info.open) return card(<Alert severity="info">{SIGN_UP_TEXT.closed}</Alert>);

  return card(
    <Box component="form" noValidate onSubmit={(e) => void submit(e)} aria-label={SIGN_UP_TEXT.title}>
      <Stack spacing={2}>
        {general ? (
          <Alert severity="error" role="alert">
            {problemText(general)}
            {general.hint ? <Box sx={{ mt: 0.5 }}>{general.hint}</Box> : null}
          </Alert>
        ) : null}
        <TextField
          label={SIGN_UP_TEXT.key}
          name="cd-key"
          value={key}
          onChange={(e) => typeKey(e.target)}
          error={problems.key !== undefined}
          helperText={help('key', SIGN_UP_TEXT.keyHelp)}
          autoComplete="off"
          autoFocus
          fullWidth
          inputRef={inputs.key}
          sx={{ ...inputSx, '& .MuiInputBase-input': { fontSize: 16, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', px: 1.5, letterSpacing: '-0.01em' } }}
          slotProps={{ htmlInput: { autoCapitalize: 'characters', autoCorrect: 'off', spellCheck: false, maxLength: CD_KEY_INPUT_MAX } }}
        />
        <TextField
          label={SIGN_UP_TEXT.login}
          name="username"
          value={login}
          onChange={(e) => {
            setLogin(e.target.value.toLowerCase());
            clear('login');
          }}
          error={problems.login !== undefined}
          helperText={help(
            'login',
            <>
              {SIGN_UP_TEXT.loginHelp(host)}
              <b>{/^[a-z0-9-]{1,30}$/.test(login.trim()) ? login.trim() : SIGN_UP_TEXT.loginExample}</b>/
            </>,
          )}
          autoComplete="username"
          fullWidth
          inputRef={inputs.login}
          sx={inputSx}
          slotProps={{ htmlInput: { autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false, maxLength: 100 } }}
        />
        <TextField
          label={SIGN_UP_TEXT.password}
          name="password"
          type={shown ? 'text' : 'password'}
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            clear('password');
          }}
          error={problems.password !== undefined}
          helperText={help('password', SIGN_UP_TEXT.passwordHelp)}
          autoComplete="new-password"
          fullWidth
          inputRef={inputs.password}
          sx={inputSx}
          slotProps={{
            htmlInput: { autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false, maxLength: 1024 },
            input: {
              endAdornment: (
                <InputAdornment position="end">
                  <Button onClick={() => setShown((s) => !s)} aria-label={`${shown ? SIGN_UP_TEXT.hide : SIGN_UP_TEXT.show} password`} sx={{ minHeight: 44, minWidth: 56, mr: -1 }}>
                    {shown ? SIGN_UP_TEXT.hide : SIGN_UP_TEXT.show}
                  </Button>
                </InputAdornment>
              ),
            },
          }}
        />
        <Stack spacing={1} sx={{ color: 'text.secondary', fontSize: 13, lineHeight: 1.5 }}>
          {info?.storageGb ? <Box>{SIGN_UP_TEXT.storage(info.storageGb)}</Box> : null}
          <Box>{SIGN_UP_TEXT.noEmail(site)}</Box>
          <Box>{SIGN_UP_TEXT.notice(site)}</Box>
        </Stack>
        <Button
          type="submit"
          variant="contained"
          fullWidth
          disabled={busy}
          startIcon={busy ? <CircularProgress size={14} color="inherit" aria-hidden="true" /> : null}
          sx={{ minHeight: 44, fontSize: 15 }}
        >
          {busy ? SIGN_UP_TEXT.busy : SIGN_UP_TEXT.submit}
        </Button>
      </Stack>
    </Box>,
  );
}
