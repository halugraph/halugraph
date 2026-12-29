/**
 * *(assistants, spec §13.19 The page)* The consent page at `/_/connect?request=<id>`: who asks, for which account, where the browser goes
 * afterwards, what the assistant can and cannot do. `GET /_/oauth/authorize` sends the browser here, through the sign-in when needed.
 *
 * **Connect** posts JSON and then replaces this page with the address of the answer: a form that leaves the site would be stopped by the
 * page's `form-action 'self'`. The address carries a code that works once and ends the connection when it comes twice, so it is
 * opened once and never offered as a link. A refusal's address has no code.
 *
 * **Connect waits half a second** after the button appears (not the page: the request may take longer to load) or its window comes to the
 * front, so a click meant for something else that was just there agrees to nothing. It is `aria-disabled` meanwhile, never `disabled`, which would
 * drop the focus. The page's headers keep it out of every frame.
 *
 * A 401 goes to the sign-in and comes back here (`env.tsx`); a request that is over says so.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Alert, Box, Button, Checkbox, CircularProgress, Link, Paper, Stack, TextField, Typography } from '@mui/material';
import Check from '@mui/icons-material/Check';
import type { AssistantScope, CloudAssistantRequest } from '../shared/cloudApi';
import { CloudApiError } from './api';
import { CONNECT_TEXT as T, PRIVACY_TEXT } from './assistantsText';
import { DialogError, Header, Logo, Page, thumbLink } from './components';
import { useDashEnv } from './env';
import { DASH_LABELS } from './labels';
import { assistantRedirect, CONNECT_PATH, requestFromSearch, SIGN_IN_PATH, signInUrl } from './route';
import { siteName } from './siteName';
import { errorText } from './toast';

export const GUARD_MS = 500;

type Shown = { message: string; hint?: string };
type State =
  | { kind: 'loading' }
  | { kind: 'failed'; error: Shown }
  | { kind: 'ask'; request: CloudAssistantRequest }
  | { kind: 'ended' }
  | { kind: 'done'; title: string; text: string; back?: { host: string; url: string } };

/** false for `GUARD_MS` after `shown` (what the button agrees to; null: no button) changes and each time the window gets the focus back. */
function useSettled(shown: object | null): boolean {
  const [settled, setSettled] = useState<object | null>(null);
  useEffect(() => {
    if (shown === null) return;
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => {
      clearTimeout(timer);
      setSettled(null);
      timer = setTimeout(() => setSettled(shown), GUARD_MS);
    };
    wait();
    window.addEventListener('focus', wait);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', wait);
    };
  }, [shown]);
  return shown !== null && settled === shown;
}

/** Looks like a disabled button, keeps the focus. */
const WAITING_SX = { '&, &:hover': { bgcolor: 'action.disabledBackground', color: 'action.disabled', boxShadow: 'none', cursor: 'default' } } as const;

const small = { fontSize: 13 } as const;

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Paper variant="outlined" sx={{ bgcolor: 'hlg.sidebar', borderColor: 'divider', px: { xs: 2.5, sm: 3.5 }, py: 3 }}>
      <Stack spacing={1} sx={{ alignItems: 'center', textAlign: 'center', mb: 2 }}>
        <Logo size={34} />
        <Typography component="h1" sx={{ fontSize: 20, fontWeight: 600, overflowWrap: 'anywhere' }}>
          {title}
        </Typography>
      </Stack>
      {children}
    </Paper>
  );
}

export function ConnectPage() {
  const env = useDashEnv();
  const { api } = env;
  const id = useMemo(() => requestFromSearch(env.location.search), [env.location.search]);
  const [state, setState] = useState<State>(id === null ? { kind: 'ended' } : { kind: 'loading' });
  const [work, setWork] = useState(true);
  const [password, setPassword] = useState('');
  const [wrong, setWrong] = useState<string | null>(null);
  const [error, setError] = useState<Shown | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const passwordRef = useRef<HTMLInputElement>(null);
  const form = useId();
  const request = state.kind === 'ask' ? state.request : null;
  const needsPassword = request !== null && !request.fresh && request.freshBy === 'password';
  const needsGithub = request !== null && !request.fresh && request.freshBy === 'github';
  const settled = useSettled(request !== null && !request.full && !needsGithub ? request : null);

  const load = useCallback(async () => {
    if (id === null) return;
    setState({ kind: 'loading' });
    setError(null);
    try {
      setState({ kind: 'ask', request: await api.assistantRequest(id) });
    } catch (e) {
      if (e instanceof CloudApiError && e.signedOut) return; // on its way to the sign-in
      if (e instanceof CloudApiError && e.status === 404) return setState({ kind: 'ended' });
      setState({ kind: 'failed', error: errorText(e) ?? { message: '' } });
    }
  }, [api, id]);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    document.title = `Connect an assistant — ${siteName()}`;
  }, []);
  useEffect(() => {
    if (wrong !== null) passwordRef.current?.focus();
  }, [wrong]);

  /** One action at a time; what a refusal means for the page. */
  const act = async (what: (r: CloudAssistantRequest) => Promise<void>) => {
    if (!request || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setWrong(null);
    try {
      await what(request);
    } catch (e) {
      const code = e instanceof CloudApiError ? e.code : undefined;
      if (code === 'assistant-request-gone') setState({ kind: 'ended' });
      else if (code === 'assistant-limit') setState({ kind: 'ask', request: { ...request, full: true } });
      else if (code === 'assistant-sign-in-again') setState({ kind: 'ask', request: { ...request, fresh: false } });
      else if (code === 'cloud-password-wrong') {
        setPassword('');
        setWrong(errorText(e)!.message);
      } else setError(errorText(e));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  /** Leave for the assistant's own address, and nowhere else. `again`: the address has no code, so a button may open it once more. */
  const leave = (r: CloudAssistantRequest, redirect: string, title: string, text: string, again = false) => {
    const url = assistantRedirect(redirect, r);
    if (url === null) return setState({ kind: 'done', title: T.ended, text: T.badRedirect });
    setState({ kind: 'done', title, text, ...(again ? { back: { host: r.returnHost, url } } : {}) });
    env.replace(url);
  };

  const connect = (e: FormEvent) => {
    e.preventDefault();
    if (!settled || needsGithub || (needsPassword && password === '')) return;
    void act(async (r) => {
      const scopes = r.scopes.filter((s: AssistantScope) => s !== 'projects:work' || work);
      const { redirect } = await api.approveAssistant(r.id, { scopes, ...(needsPassword ? { current: password } : {}) });
      leave(r, redirect, T.agreed(r.returnHost), T.agreedText(r.name));
    });
  };
  const cancel = () =>
    void act(async (r) => {
      const { redirect } = await api.refuseAssistant(r.id);
      leave(r, redirect, T.refused, T.refusedText(r.returnHost), true);
    });
  /** The request belongs to the account that looked at it first, so it ends with the sign-out. */
  const notMe = () =>
    void act(async (r) => {
      // gone: perhaps somebody agreed to it already, so nothing may be claimed about it
      const refusal = await api.refuseAssistant(r.id).then(
        (a) => ({ url: assistantRedirect(a.redirect, r) }),
        (e: unknown) => {
          if (e instanceof CloudApiError && e.code === 'assistant-request-gone') return null;
          throw e;
        },
      );
      try {
        await api.logout();
      } catch (e) {
        setState({ kind: 'done', title: refusal ? T.refused : T.ended, text: errorText(e, 'Could not sign out')?.message ?? T.signedOut });
        return;
      }
      setState({ kind: 'done', title: T.signedOut, text: refusal ? T.signedOutText(r.name) : T.signedOutGoneText, ...(refusal?.url ? { back: { host: r.returnHost, url: refusal.url } } : {}) });
    });

  const body = () => {
    switch (state.kind) {
      case 'loading':
        return (
          <Stack direction="row" spacing={1.5} role="status" sx={{ alignItems: 'center', justifyContent: 'center', py: 6 }}>
            <CircularProgress size={18} />
            <Typography color="text.secondary">{T.loading}</Typography>
          </Stack>
        );
      case 'failed':
        return (
          <Alert
            severity="error"
            action={
              <Button color="inherit" size="small" onClick={() => void load()}>
                {T.again}
              </Button>
            }
          >
            {state.error.message}
            {state.error.hint ? <Box sx={{ mt: 0.5 }}>{state.error.hint}</Box> : null}
          </Alert>
        );
      case 'ended':
        return (
          <Card title={T.ended}>
            <Typography sx={{ ...small, textAlign: 'center' }}>{T.endedText}</Typography>
            <Button variant="outlined" fullWidth href={SIGN_IN_PATH} sx={{ mt: 2.5 }}>
              {T.account}
            </Button>
          </Card>
        );
      case 'done':
        return (
          <Card title={state.title}>
            <Typography role="status" sx={{ ...small, textAlign: 'center' }}>
              {state.text}
            </Typography>
            {state.back ? (
              <Button variant="outlined" fullWidth sx={{ mt: 2.5 }} onClick={() => state.back && env.replace(state.back.url)}>
                {T.backTo(state.back.host)}
              </Button>
            ) : null}
          </Card>
        );
      case 'ask':
        return ask(state.request);
    }
  };

  const ask = (r: CloudAssistantRequest) => (
    <Card title={T.title(r.name, r.local)}>
      <Box component="form" noValidate onSubmit={connect} aria-label={T.title(r.name, r.local)}>
        <Box component="dl" sx={{ m: 0, display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', columnGap: 1.5, rowGap: 0.5, alignItems: 'baseline', '& dt': { color: 'text.secondary', fontSize: 13 }, '& dd': { m: 0, fontSize: 14, overflowWrap: 'anywhere' } }}>
          <dt>{T.actsAs}</dt>
          <dd>
            <strong data-testid="connect-login">{r.login}</strong>{' '}
            <Link component="button" type="button" onClick={notMe} sx={{ ...thumbLink, fontSize: 13, verticalAlign: 'baseline' }}>
              {DASH_LABELS.notYou}
            </Link>
          </dd>
          <dt>{T.returnsTo}</dt>
          <dd>
            <strong data-testid="connect-host">{r.returnHost}</strong>
          </dd>
        </Box>
        {r.local ? (
          <Alert severity="warning" sx={{ mt: 1.5 }}>
            {T.local}
          </Alert>
        ) : null}

        <Typography component="h2" sx={{ fontSize: 14, fontWeight: 600, mt: 2, mb: 0.5 }}>
          {T.can}
        </Typography>
        <Box sx={{ display: 'grid', gridTemplateColumns: '42px minmax(0, 1fr)', rowGap: 1, alignItems: 'start' }}>
          <Check fontSize="small" color="primary" aria-hidden="true" sx={{ justifySelf: 'center', mt: '1px' }} />
          <Box>
            <Typography sx={{ fontSize: 14 }}>{T.read}</Typography>
            <Typography color="text.secondary" sx={{ fontSize: 12 }}>
              {T.always}
            </Typography>
          </Box>
          {r.scopes.includes('projects:work') ? (
            <>
              <Checkbox id={`${form}-work`} checked={work} onChange={(e) => setWork(e.target.checked)} sx={{ justifySelf: 'center', mt: '-9px' }} slotProps={{ input: { 'aria-describedby': `${form}-hint` } }} />
              <Box component="label" htmlFor={`${form}-work`} sx={{ cursor: 'pointer', display: 'block', minHeight: 44 }}>
                <Typography sx={{ fontSize: 14 }}>{T.work}</Typography>
                <Typography id={`${form}-hint`} color="text.secondary" sx={{ fontSize: 12 }}>
                  {T.workHint}
                </Typography>
              </Box>
            </>
          ) : null}
        </Box>
        <Typography sx={{ ...small, mt: 1.5 }}>
          {T.cannot} {r.scopes.includes('projects:work') && work ? T.agentsCan(r.name, r.local) : null}
        </Typography>

        <Typography component="h2" sx={{ fontSize: 14, fontWeight: 600, mt: 2, mb: 0.5 }}>
          {T.privacy}
        </Typography>
        <Stack spacing={0.75}>
          <Typography sx={small}>{PRIVACY_TEXT.passed}</Typography>
          <Typography sx={small}>{PRIVACY_TEXT.notes()}</Typography>
          <Typography sx={small}>{PRIVACY_TEXT.secrets}</Typography>
        </Stack>

        <Alert severity="warning" icon={false} sx={{ mt: 2 }}>
          <strong>{T.justAsked(r.name, r.local)}</strong> {T.anyTime}
        </Alert>

        {r.full ? (
          <Alert severity="info" sx={{ mt: 2 }}>
            {T.full}{' '}
            <Link href={SIGN_IN_PATH} target="_blank" rel="noopener" data-thumb="">
              {T.account}
            </Link>
          </Alert>
        ) : needsPassword ? (
          <Box sx={{ mt: 2 }}>
            <Typography sx={{ ...small, mb: 1.5 }}>{T.passwordNeeded}</Typography>
            {/* for password managers: whose password this is */}
            <input type="text" name="username" autoComplete="username" value={r.login} readOnly hidden />
            <TextField
              id={`${form}-password`}
              label={DASH_LABELS.currentPassword}
              type="password"
              size="small"
              fullWidth
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setWrong(null);
              }}
              inputRef={passwordRef}
              error={wrong !== null}
              helperText={wrong}
              slotProps={{ inputLabel: { shrink: true }, htmlInput: { autoComplete: 'current-password', maxLength: 1024, readOnly: busy } }}
            />
          </Box>
        ) : needsGithub ? (
          <Typography sx={{ ...small, mt: 2 }}>{T.githubNeeded}</Typography>
        ) : null}
        <DialogError error={error} />

        <Stack direction="row" spacing={1.5} sx={{ mt: 2, '& > *': { flex: '1 1 0' } }}>
          <Button variant="outlined" color="inherit" disabled={busy} onClick={cancel} sx={{ borderColor: 'divider' }}>
            {T.cancel}
          </Button>
          {r.full ? (
            <Button variant="contained" onClick={() => void load()}>
              {T.again}
            </Button>
          ) : needsGithub ? (
            <Button variant="contained" onClick={() => env.navigate(signInUrl(`${CONNECT_PATH}?request=${r.id}`))}>
              {T.github}
            </Button>
          ) : (
            <Button type="submit" variant="contained" disabled={needsPassword && password === ''} aria-disabled={busy || !settled || undefined} disableRipple={busy || !settled} sx={busy || !settled ? WAITING_SX : undefined} startIcon={busy ? <CircularProgress size={14} color="inherit" aria-hidden="true" /> : null}>
              {DASH_LABELS.connect}
            </Button>
          )}
        </Stack>
      </Box>
    </Card>
  );

  return (
    <Page>
      <Header />
      <Box component="main" sx={{ maxWidth: 480, mx: 'auto', px: { xs: 1.5, sm: 2 }, pt: { xs: 2, sm: 5 }, pb: 'max(32px, env(safe-area-inset-bottom, 0px))' }}>
        {body()}
      </Box>
    </Page>
  );
}
