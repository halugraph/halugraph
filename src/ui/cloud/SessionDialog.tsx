/**
 * *(M7, spec §13.6 item 3)* The dialog shown when the cloud session ended: signed out (a 401, close 4401 — confirmed
 * by the gateway's `GET /_/api/me`, `cloud/session.ts`) → **Sign in again** (`signInHref()`: built from the page, never
 * `hosted.signInUrl`); access removed (4403); workspace stopped (4503) → **Reload**. Every loop
 * that talks to the workspace has stopped by then (`cloud/session.ts`). **Close** hides it; the status bar item
 * shows it again. Never shown in local mode (the session never ends there).
 */
import { Button, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle } from '@mui/material';
import { useId } from 'react';
import { signInHref } from './hosted';
import { SESSION_END_TEXT, setSessionDialogHidden, useCloudSession } from './session';

export interface SessionDialogProps {
  /** Reload the page (tests inject it). */
  reload?: () => void;
}

export function SessionDialog({ reload = () => window.location.reload() }: SessionDialogProps) {
  const ended = useCloudSession((s) => s.ended);
  const hidden = useCloudSession((s) => s.dialogHidden);
  const titleId = useId();
  const bodyId = useId();
  if (!ended) return null;
  const text = SESSION_END_TEXT[ended];
  return (
    <Dialog
      open={!hidden}
      onClose={() => setSessionDialogHidden(true)}
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      data-testid="session-dialog"
      data-ended={ended}
      slotProps={{ paper: { sx: { maxWidth: 440 } } }}
    >
      <DialogTitle id={titleId} sx={{ fontSize: 16 }}>
        {text.title}
      </DialogTitle>
      <DialogContent>
        <DialogContentText id={bodyId} sx={{ fontSize: 13.5 }}>
          {text.body}
        </DialogContentText>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => setSessionDialogHidden(true)} sx={{ color: 'text.secondary' }}>
          Close
        </Button>
        {ended === 'signed-out' && (
          <Button variant="contained" href={signInHref()}>
            Sign in again
          </Button>
        )}
        {ended === 'workspace-stopped' && (
          <Button variant="contained" onClick={reload}>
            Reload
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}
