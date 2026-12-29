/**
 * *(assistants, spec §13.19 In the account)* The user's own assistants on the dashboard, only while the gateway sends `me.assistants`:
 * the **Connected assistants** card (the address to copy, the steps for each assistant this site lets in, the list with
 * **Disconnect**) and the notice of a new connection.
 *
 * The notice stands for 7 days or until it is closed. What was closed is kept in this browser only, and a sign-out clears it: a
 * notice too many is better than a connection nobody saw. Several new connections share one notice, which leads to the card.
 *
 * A 404 of Disconnect is a success only when the list, read again **for the same account**, no longer has the connection: the gateway
 * answers it as well when another account has signed in in this browser meanwhile.
 *
 * `assistant-file-left`: the connection has ended, but the disk still has it and a restart would bring it back. That message stays in the
 * card, for a toast would be gone before it is read.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Accordion, AccordionDetails, AccordionSummary, Alert, Box, Button, Link, Stack, Typography } from '@mui/material';
import ExpandMore from '@mui/icons-material/ExpandMore';
import type { CloudAssistant, CloudAssistantsResponse } from '../shared/cloudApi';
import { browserName } from './AccountCards';
import { CloudApiError } from './api';
import { ADD_STEPS, ASSISTANTS_TEXT as T, CONNECTION_DAYS, namesOf, PRIVACY_TEXT } from './assistantsText';
import { ConfirmDialog, DialogError, Section } from './components';
import { useDashEnv } from './env';
import { formatDateTime, formatRelative } from './format';
import { DASH_LABELS } from './labels';
import { errorText, useToast } from './toast';

export const NOTICE_MS = 7 * 24 * 3_600_000;
export const NOTICE_STORAGE_KEY = 'halugraph.assistants.closed.v1';
const MAX_CLOSED = 50;

function readClosed(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(NOTICE_STORAGE_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(-MAX_CLOSED) : [];
  } catch {
    return [];
  }
}

export interface Assistants {
  /** null: not loaded yet. */
  info: CloudAssistantsResponse | null;
  /** The list could not be loaded, and there is none from before. */
  failed: boolean;
  /** What stays on the card after a Disconnect that was not saved. */
  problem: { message: string; hint?: string } | null;
  load(): Promise<void>;
  disconnect(a: CloudAssistant): Promise<void>;
}

/** The list of `login` while `on`; `onSignedOut` hears of a session that ended. */
export function useAssistants(on: boolean, login: string, onSignedOut: () => void): Assistants {
  const { api } = useDashEnv();
  const { toast, toastError } = useToast();
  const [info, setInfo] = useState<CloudAssistantsResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [problem, setProblem] = useState<Assistants['problem']>(null);
  const alive = useRef(true);
  /** An older answer never replaces a newer one: a list asked for before a Disconnect may come after it. */
  const turn = useRef(0);
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);

  const load = useCallback(async () => {
    if (!on) return;
    const mine = ++turn.current;
    try {
      const next = await api.assistants();
      if (!alive.current || mine !== turn.current) return;
      setInfo(next);
      setFailed(false);
    } catch (e) {
      if (!alive.current || mine !== turn.current) return;
      if (e instanceof CloudApiError && e.signedOut) signedOut.current();
      else setFailed(true);
    }
  }, [api, on]);

  /** After a 404: what is true now. */
  const lookAgain = useCallback(
    async (a: CloudAssistant) => {
      const mine = ++turn.current;
      const next = await api.assistants();
      // asked after the list, so the list is this account's
      if ((await api.me()).user.login !== login) return toast(T.otherAccount, 'error');
      if (alive.current && mine === turn.current) setInfo(next);
      if (next.assistants.some((x) => x.id === a.id)) toast(`Could not disconnect ${a.name}`, 'error');
      else toast(T.disconnected(a.name), 'success');
    },
    [api, login, toast],
  );

  const disconnect = useCallback(
    async (a: CloudAssistant) => {
      setProblem(null);
      try {
        const next = await api.disconnectAssistant(a.id);
        turn.current++;
        if (alive.current) setInfo(next);
        toast(T.disconnected(a.name), 'success');
      } catch (e) {
        if (e instanceof CloudApiError && e.signedOut) return signedOut.current();
        if (e instanceof CloudApiError && e.status === 404) {
          try {
            return await lookAgain(a);
          } catch (e2) {
            if (e2 instanceof CloudApiError && e2.signedOut) return signedOut.current();
            return toastError(e2, `Could not disconnect ${a.name}`);
          }
        }
        if (e instanceof CloudApiError && e.code === 'assistant-file-left') setProblem(errorText(e));
        else toastError(e, `Could not disconnect ${a.name}`);
        await load();
      }
    },
    [api, load, lookAgain, toast, toastError],
  );
  return { info: on ? info : null, failed: failed && info === null, problem, load, disconnect };
}

/** **Disconnect** with its question. */
function DisconnectButton({ a, onDisconnect, inherit = false }: { a: CloudAssistant; onDisconnect: (a: CloudAssistant) => Promise<void>; inherit?: boolean }) {
  const [asked, setAsked] = useState(false);
  return (
    <>
      <Button size="small" color={inherit ? 'inherit' : 'error'} aria-label={`${DASH_LABELS.disconnect} ${a.name}`} onClick={() => setAsked(true)}>
        {DASH_LABELS.disconnect}
      </Button>
      <ConfirmDialog open={asked} title={T.disconnectTitle(a.name)} confirmLabel={DASH_LABELS.disconnect} danger onClose={() => setAsked(false)} onConfirm={() => onDisconnect(a)}>
        <Typography sx={{ fontSize: 13 }}>{T.disconnectText(a.name)}</Typography>
      </ConfirmDialog>
    </>
  );
}

/** Bring the card into view, with the focus on it: the button that asked may be on another screen of the phone. */
function goToCard() {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="assistants"]');
    if (!el) return;
    el.tabIndex = -1;
    el.style.outline = 'none';
    el.focus({ preventScroll: true });
    el.style.scrollMarginTop = '64px'; // the header stays on top
    el.scrollIntoView?.({ block: 'start' });
  });
}

/** "Claude was connected to your account on …", for the connections of the last 7 days that were not closed here; `onShow` chooses the card's screen. */
export function AssistantNotices({ assistants, now, canChangePassword, onShow }: { assistants: Assistants; now: number; canChangePassword: boolean; onShow: () => void }) {
  const [closed, setClosed] = useState(readClosed);
  const close = (ids: readonly string[]) => {
    const next = [...readClosed().filter((x) => !ids.includes(x)), ...ids].slice(-MAX_CLOSED);
    setClosed(next);
    try {
      localStorage.setItem(NOTICE_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // no storage: closed until the page is loaded again
    }
  };
  const fresh = (assistants.info?.assistants ?? []).filter((a) => now - Date.parse(a.connectedAt) < NOTICE_MS && !closed.includes(a.id));
  if (fresh.length === 0) return null;
  if (fresh.length > 1) {
    const newest = fresh.reduce((x, y) => (Date.parse(y.connectedAt) > Date.parse(x.connectedAt) ? y : x));
    return (
      <Alert
        severity="info"
        data-testid="assistant-notice"
        sx={{ mb: 2 }}
        action={
          <>
            <Button
              color="inherit"
              size="small"
              sx={{ whiteSpace: 'nowrap' }}
              onClick={() => {
                onShow();
                goToCard();
              }}
            >
              {T.show}
            </Button>
            <Button color="inherit" size="small" aria-label="Close the notice about new assistants" onClick={() => close(fresh.map((a) => a.id))}>
              OK
            </Button>
          </>
        }
      >
        {T.notices(fresh.length, namesOf(fresh), formatDateTime(newest.connectedAt), newest.browser ? browserName(newest.browser) : null)} {canChangePassword ? T.noticesHint : T.noticesHintGithub}
      </Alert>
    );
  }
  return (
    <Stack spacing={1} sx={{ mb: 2 }}>
      {fresh.map((a) => (
        <Alert
          key={a.id}
          severity="info"
          data-testid="assistant-notice"
          action={
            <>
              <DisconnectButton a={a} onDisconnect={assistants.disconnect} inherit />
              <Button color="inherit" size="small" aria-label={`Close the notice about ${a.name}`} onClick={() => close([a.id])}>
                OK
              </Button>
            </>
          }
        >
          {T.notice(a.name, formatDateTime(a.connectedAt), a.browser ? browserName(a.browser) : null)} {canChangePassword ? T.noticeHint : T.noticeHintGithub}
        </Alert>
      ))}
    </Stack>
  );
}

/** The 90 days are the nearer end, so using it moves nothing any more. */
const endsForGood = (a: CloudAssistant): boolean => Date.parse(a.expiresAt) >= Date.parse(a.connectedAt) + CONNECTION_DAYS.most * 24 * 3_600_000;

const MONO = "'JetBrains Mono', 'Cascadia Code', Menlo, Consolas, monospace";

export function AssistantsCard({ assistants, now }: { assistants: Assistants; now: number }) {
  const env = useDashEnv();
  const { info, failed, problem } = assistants;
  // said here and not in a toast, which on a phone would lie over the question of the next button
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), 6000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    if (!info) return;
    setCopied((await env.copy(info.address)) ? T.copied : T.copyFailed);
  };
  const guides = (info?.clients ?? []).flatMap((id) => (Object.hasOwn(ADD_STEPS, id) ? [{ id, ...ADD_STEPS[id] }] : []));
  return (
    <Section title={DASH_LABELS.assistants} testId="assistants">
      <Typography sx={{ fontSize: 13 }}>{T.intro()}</Typography>
      <DialogError error={problem} />
      {!info ? (
        failed ? (
          <Alert
            severity="error"
            sx={{ mt: 1.5 }}
            action={
              <Button color="inherit" size="small" onClick={() => void assistants.load()}>
                Try again
              </Button>
            }
          >
            {T.loadFailed}
          </Alert>
        ) : (
          <Typography color="text.secondary" sx={{ fontSize: 13, mt: 1.5 }}>
            Loading…
          </Typography>
        )
      ) : (
        <>
          <Stack spacing={1.25} sx={{ mt: 1.5 }}>
            {info.assistants.length === 0 ? (
              <Typography color="text.secondary" sx={{ fontSize: 13 }}>
                {T.none}
              </Typography>
            ) : null}
            {info.assistants.map((a) => (
              <Stack key={a.id} direction="row" spacing={1} data-testid="assistant-row" sx={{ alignItems: 'center' }}>
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Typography sx={{ fontSize: 13, fontWeight: 600, overflowWrap: 'anywhere' }}>{a.name}</Typography>
                  <Typography sx={{ fontSize: 12.5 }}>{a.scopes.includes('projects:work') ? T.work : T.look}</Typography>
                  <Typography color="text.secondary" sx={{ fontSize: 12 }}>
                    {T.connected(formatRelative(a.connectedAt, now))}
                    {a.browser ? ` from ${browserName(a.browser)}` : ''} · {a.lastUsedAt === null ? T.unused : T.used(formatRelative(a.lastUsedAt, now))}
                  </Typography>
                  <Typography color="text.secondary" sx={{ fontSize: 12 }}>
                    {(endsForGood(a) ? T.endsAtLatest : T.ends)(formatDateTime(a.expiresAt))}
                  </Typography>
                </Box>
                <DisconnectButton a={a} onDisconnect={assistants.disconnect} />
              </Stack>
            ))}
          </Stack>
          <Typography component="h3" sx={{ fontSize: 13, fontWeight: 600, mt: 2 }}>
            {T.address}
          </Typography>
          <Box component="code" data-testid="assistant-address" style={{ fontFamily: MONO }} sx={{ display: 'block', mt: 0.5, fontSize: 12.5, px: 1, py: 0.75, borderRadius: 1, bgcolor: 'hlg.input', overflowWrap: 'anywhere', userSelect: 'all' }}>
            {info.address}
          </Box>
          <Stack direction="row" spacing={1.5} sx={{ mt: 1, alignItems: 'center' }}>
            <Button variant="outlined" size="small" onClick={() => void copy()} sx={{ flexShrink: 0 }}>
              {DASH_LABELS.copyAddress}
            </Button>
            <Typography role="status" sx={{ fontSize: 12.5 }}>
              {copied}
            </Typography>
          </Stack>
          <Box sx={{ mt: 1.5 }}>
            {guides.map((g) => (
              <Accordion key={g.id} disableGutters elevation={0} square sx={{ bgcolor: 'transparent', '&::before': { display: 'none' }, borderTop: 1, borderColor: 'divider' }}>
                <AccordionSummary expandIcon={<ExpandMore fontSize="small" />} sx={{ px: 0, minHeight: 44, '& .MuiAccordionSummary-content': { my: 0.5 } }}>
                  <Typography sx={{ fontSize: 13, fontWeight: 600 }}>{T.add(g.name)}</Typography>
                </AccordionSummary>
                <AccordionDetails sx={{ px: 0, pt: 0 }}>
                  <Box component="ol" sx={{ m: 0, pl: 2.5, fontSize: 13, '& li': { mb: 0.75 } }}>
                    {g.steps.map((s, i) => (
                      <li key={s}>
                        {s}
                        {i === 0 ? (
                          <>
                            {' '}
                            <Link href={g.href} target="_blank" rel="noopener noreferrer" data-thumb="" sx={{ overflowWrap: 'anywhere' }}>
                              {g.link}
                            </Link>
                            <Box sx={{ color: 'text.secondary', fontSize: 12 }}>{T.phone(g.name, g.link)}</Box>
                          </>
                        ) : null}
                      </li>
                    ))}
                  </Box>
                  <Typography color="text.secondary" sx={{ fontSize: 12 }}>
                    {g.note}
                  </Typography>
                </AccordionDetails>
              </Accordion>
            ))}
          </Box>
          <Typography color="text.secondary" sx={{ fontSize: 12, mt: 1.5 }}>
            {PRIVACY_TEXT.passed} {PRIVACY_TEXT.notes()} {PRIVACY_TEXT.secrets}
          </Typography>
        </>
      )}
    </Section>
  );
}
