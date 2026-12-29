/**
 * *(M7, zip; spec §13.15 Download .zip)* The Download .zip dialog (`zip-download-dialog`), shared by the hosted project
 * page (`ZipDownloadHost`, title "Download project as .zip") and the dashboard (⋮ → Download .zip…, "Download <slug> as
 * .zip"). Presentational: MUI and props only — the check, the mint and the close are callbacks, so it imports nothing
 * from `src/ui/state/` or an API client (`src/dashboard/dashboardImports.test.ts`).
 *
 * States (`data-state`): `checking` (an indeterminate bar, "Counting files…" or the dashboard's "Starting your
 * workspace…"), `failed` (the check's refusal with **Try again**), `ready` (what the `.zip` holds, the history choice,
 * **Download**), `minting` (Download pressed). A refusal of the mint stays in the dialog with the choice kept.
 *
 * **Download** asks for the single-use link (`mint`) and follows it as a browser download: a detached `<a download>`,
 * taken only when it is `/_/api/downloads/<base64url token>` on the page's own origin (`downloadHref`) — never `fetch`
 * + Blob, so the page holds nothing.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Alert, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, FormHelperText, LinearProgress, Typography } from '@mui/material';
import type { CloudZipCheckResponse } from '../../../shared/cloudApi';
import { DOWNLOAD_URL_PREFIX } from '../../../shared/cloudApi';
import {
  andMore,
  shownPaths,
  ZIP_HISTORY_PROBLEM_TEXT,
  ZIP_SKIP_TEXT,
  ZIP_TEXT,
  zipAgentFilesParts,
  zipCheckOf,
  zipFailure,
  zipFits,
  zipSizeText,
  zipSkippedHead,
  zipTooLargeText,
  zipWindowsNamesText,
  type ZipFailure,
} from './text';

const MONO = "'JetBrains Mono', 'Cascadia Code', Menlo, Consolas, monospace";
/** A download token: 32 random bytes in base64url (43 characters); anything else is not a link the gateway made. */
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
/** Skipped paths the dialog lists (the check sends at most 20). */
const SKIPPED_SHOWN = 20;

/** The link to follow: `url` only when it is `/_/api/downloads/<token>`, resolved on `origin`; else null. */
export function downloadHref(url: unknown, origin: string): string | null {
  if (typeof url !== 'string' || !url.startsWith(DOWNLOAD_URL_PREFIX)) return null;
  if (!TOKEN_RE.test(url.slice(DOWNLOAD_URL_PREFIX.length))) return null;
  try {
    const u = new URL(url, `${origin}/`);
    return u.origin === origin && u.pathname === url ? u.href : null;
  } catch {
    return null;
  }
}

/** A browser download: click a detached `<a download href>` (the gateway's `Content-Disposition` names the file). */
export function clickDownloadLink(href: string, doc: Document = document): void {
  const a = doc.createElement('a');
  a.setAttribute('href', href);
  a.setAttribute('download', '');
  a.rel = 'noopener';
  a.click();
}

export interface ZipDownloadDialogProps {
  open: boolean;
  /** "Download project as .zip" (project page) or "Download <slug> as .zip" (dashboard). */
  title: string;
  /** What the bar says while the check runs (default "Counting files…"). */
  checkingText?: string;
  /** `POST …/download/check` (the answer is shape-checked here again). */
  check(): Promise<unknown>;
  /** `POST …/download {history}` → `{url, file}`. */
  mint(history: boolean): Promise<{ url: string; file: string }>;
  onClose(): void;
  /** The browser download started (the caller closes the dialog and says so). */
  onStarted(file: string): void;
  /** The page's origin (default `window.location.origin`). */
  origin?: string;
  /** Follows the link (default {@link clickDownloadLink}). */
  follow?(href: string): void;
}

type Phase = 'checking' | 'failed' | 'ready' | 'minting';

/** A path from the workspace: escaped already, one code span. */
function Code({ children }: { children: string }) {
  return (
    <Box component="code" sx={{ fontFamily: MONO, fontSize: '0.92em', px: 0.5, py: '1px', borderRadius: 0.5, bgcolor: 'action.hover', overflowWrap: 'anywhere' }}>
      {children}
    </Box>
  );
}

/** A sentence with `code` spans (halugraph's own texts only). */
function CodeText({ text }: { text: string }) {
  const parts = text.split('`');
  return (
    <>
      {parts.map((p, i) => (i % 2 === 1 ? <Code key={i}>{p}</Code> : <span key={i}>{p}</span>))}
    </>
  );
}

export function ZipDownloadDialog(props: ZipDownloadDialogProps) {
  const { open, title, checkingText, check, mint, onClose, onStarted } = props;
  const titleId = useId();
  const helpId = useId();
  const [phase, setPhase] = useState<Phase>('checking');
  const [info, setInfo] = useState<CloudZipCheckResponse | null>(null);
  const [history, setHistory] = useState(true);
  const [error, setError] = useState<ZipFailure | null>(null);
  const run = useRef(0);
  const downloadRef = useRef<HTMLButtonElement>(null);
  const historyRef = useRef<HTMLInputElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);

  const startCheck = useCallback(() => {
    const mine = ++run.current;
    setPhase('checking');
    setError(null);
    setInfo(null);
    void (async () => {
      try {
        const answer = zipCheckOf(await check());
        if (run.current !== mine) return;
        if (!answer) {
          setError({ message: ZIP_TEXT.badCheck });
          setPhase('failed');
          return;
        }
        setInfo(answer);
        setHistory(answer.history !== null && answer.historyProblem === undefined);
        setPhase('ready');
      } catch (e) {
        if (run.current !== mine) return;
        setError(zipFailure(e));
        setPhase('failed');
      }
    })();
  }, [check]);

  useEffect(() => {
    if (!open) {
      run.current++;
      return;
    }
    startCheck();
    // a new check each time the dialog opens (the caller keys it per project)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const canHistory = info !== null && info.history !== null && info.historyProblem === undefined;
  const withHistory = canHistory && history;
  const fits = info !== null && zipFits(info, withHistory);
  const canDownload = phase === 'ready' && fits;

  // the keyboard follows the state: Download when it can act (else the history choice, else Cancel); Try again after a
  // failed check; the error stays in view
  // (on the next tick: the dialog's focus trap takes the focus to the paper when it opens)
  useEffect(() => {
    if (phase !== 'ready' && phase !== 'failed') return;
    const t = setTimeout(() => {
      const target = phase === 'failed' ? retryRef.current : canDownload ? downloadRef.current : canHistory ? historyRef.current : cancelRef.current;
      target?.focus({ preventScroll: true });
    }, 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- on a state change only, not on every toggle
  }, [phase]);
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);

  const download = async () => {
    if (!canDownload || !info) return;
    const mine = run.current;
    setPhase('minting');
    setError(null);
    try {
      const answer = await mint(withHistory);
      if (run.current !== mine) return;
      const href = downloadHref(answer?.url, props.origin ?? window.location.origin);
      if (!href) {
        setError({ message: ZIP_TEXT.badLink });
        setPhase('ready');
        return;
      }
      (props.follow ?? clickDownloadLink)(href);
      onStarted(typeof answer.file === 'string' ? answer.file : info.file);
    } catch (e) {
      if (run.current !== mine) return;
      setError(zipFailure(e));
      setPhase('ready');
    }
  };

  const skipped = info?.skipped ?? [];
  const skippedCount = Math.max(info?.skippedCount ?? 0, skipped.length);
  const shownSkipped = shownPaths(
    skipped.map((s) => s.path),
    skippedCount,
    SKIPPED_SHOWN,
  );
  const agent = info?.agentFiles && info.agentFiles.count > 0 ? zipAgentFilesParts(info.agentFiles) : null;
  const fitsWithout = info !== null && withHistory && !fits && zipFits(info, false);

  return (
    <Dialog open={open} onClose={onClose} aria-labelledby={titleId} maxWidth="sm" fullWidth data-testid="zip-download-dialog" data-state={phase}>
      <DialogTitle id={titleId} sx={{ overflowWrap: 'anywhere' }}>
        {title}
      </DialogTitle>
      <DialogContent>
        {phase === 'checking' ? (
          <Box role="status" sx={{ py: 1 }}>
            <Typography sx={{ fontSize: 13, mb: 1 }}>{checkingText ?? ZIP_TEXT.counting}</Typography>
            <LinearProgress aria-label={checkingText ?? ZIP_TEXT.counting} />
          </Box>
        ) : null}
        {info ? (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, fontSize: 13 }}>
            <Typography sx={{ fontSize: 13 }}>
              {ZIP_TEXT.intro} {ZIP_TEXT.conversation}
            </Typography>
            <Box>
              <FormControlLabel
                control={
                  <Checkbox
                    size="small"
                    checked={withHistory}
                    disabled={!canHistory || phase === 'minting'}
                    onChange={(e) => setHistory(e.target.checked)}
                    slotProps={{ input: { ref: historyRef, 'aria-describedby': helpId, 'data-testid': 'zip-history' } as Record<string, unknown> }}
                  />
                }
                label={ZIP_TEXT.history}
                sx={{ mr: 0, '& .MuiFormControlLabel-label': { fontSize: 13, fontWeight: 600 } }}
              />
              <FormHelperText id={helpId} sx={{ mx: 0, mt: 0, fontSize: 12, lineHeight: 1.45 }}>
                {canHistory ? ZIP_TEXT.historyHelp : ZIP_HISTORY_PROBLEM_TEXT[info.historyProblem ?? 'no-git']}
              </FormHelperText>
            </Box>
            <Typography data-testid="zip-size" sx={{ fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>
              {zipSizeText(info, withHistory)}
            </Typography>
            {withHistory && info.reflogsOmitted ? (
              <Typography color="text.secondary" sx={{ fontSize: 12.5 }}>
                {ZIP_TEXT.reflogsOmitted}
              </Typography>
            ) : null}
            {!fits ? (
              <Alert severity="error" data-testid="zip-too-large" sx={{ py: 0.25 }}>
                {zipTooLargeText(info.limits)}
                {fitsWithout ? ` ${ZIP_TEXT.withoutHistoryFits}` : ''}
              </Alert>
            ) : null}
            {agent ? (
              <Alert severity="warning" data-testid="zip-agent-files" sx={{ py: 0.25, '& .MuiAlert-message': { overflowWrap: 'anywhere' } }}>
                {agent.lead}
                {agent.paths.map((p, i) => (
                  <span key={i}>
                    {i > 0 ? ', ' : ''}
                    <Code>{p}</Code>
                  </span>
                ))}
                {andMore(agent.more)}
                {agent.tail}
              </Alert>
            ) : null}
            {skippedCount > 0 ? (
              <Box data-testid="zip-skipped">
                <Typography sx={{ fontSize: 13, fontWeight: 600 }}>{zipSkippedHead(skippedCount)}</Typography>
                <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2.5, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
                  {shownSkipped.paths.map((p, i) => (
                    <Typography component="li" key={i} sx={{ fontSize: 12.5 }}>
                      <Code>{p}</Code> — {ZIP_SKIP_TEXT[skipped[i].why]}
                    </Typography>
                  ))}
                  {shownSkipped.more > 0 ? (
                    <Typography component="li" sx={{ fontSize: 12.5, listStyle: 'none', ml: -2.5 }} color="text.secondary">
                      {andMore(shownSkipped.more).replace(/^, /, '')}
                    </Typography>
                  ) : null}
                </Box>
              </Box>
            ) : null}
            {info.windowsNames && info.windowsNames > 0 ? (
              <Typography data-testid="zip-windows-names" sx={{ fontSize: 12.5 }}>
                <CodeText text={zipWindowsNamesText(info.windowsNames)} />
              </Typography>
            ) : null}
            <Typography color="text.secondary" sx={{ fontSize: 12.5 }}>
              {ZIP_TEXT.windowsUnpack}
            </Typography>
          </Box>
        ) : null}
        <Box ref={errorRef}>
          {error ? (
            <Alert severity="error" data-testid="zip-error" sx={{ mt: 1.5 }}>
              {error.message}
              {error.hint ? <Box sx={{ mt: 0.5, opacity: 0.9 }}>{error.hint}</Box> : null}
            </Alert>
          ) : null}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button ref={cancelRef} onClick={onClose}>
          {ZIP_TEXT.cancel}
        </Button>
        {phase === 'failed' ? (
          <Button ref={retryRef} variant="contained" onClick={startCheck}>
            {ZIP_TEXT.tryAgain}
          </Button>
        ) : phase === 'ready' || phase === 'minting' ? (
          <Button
            ref={downloadRef}
            variant="contained"
            data-testid="zip-download-button"
            disabled={!canDownload}
            onClick={() => void download()}
            startIcon={phase === 'minting' ? <CircularProgress size={14} thickness={5} color="inherit" /> : undefined}
          >
            {ZIP_TEXT.download}
          </Button>
        ) : null}
      </DialogActions>
    </Dialog>
  );
}
