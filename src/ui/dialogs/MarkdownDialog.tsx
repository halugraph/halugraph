/**
 * The one dialog look for agent questions and local prompts: title, markdown body, optional text
 * input, action buttons (last = primary). Server dialogs get a "Later" button that postpones them.
 * *(Agent says, spec §7.6)* An agent dialog's chip follows its kind: "Agent asks" (a question) or "Agent says"
 * (a message to read). *(Tracked prompts)* An answer with a text can be left out of the stored conversation (`leaveOut`).
 */
import { useId, useState, type KeyboardEvent } from 'react';
import { Alert, Box, Button, Checkbox, Chip, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, FormHelperText, IconButton, TextField, Tooltip } from '@mui/material';
import ChatOutlined from '@mui/icons-material/ChatOutlined';
import ScheduleIcon from '@mui/icons-material/Schedule';
import SmartToyOutlined from '@mui/icons-material/SmartToyOutlined';
import type { DialogInputSpec, DialogKind } from '../../shared/types';
import { Markdown } from '../components/Markdown';

export interface MarkdownDialogProps {
  title: string;
  markdown: string;
  actions: string[];
  input: DialogInputSpec | null;
  /** Who asks: agent/server dialogs show a chip. */
  source?: 'agent' | 'server' | 'local';
  /** *(Agent says)* A question ("Agent asks", default) or a message to read ("Agent says"). */
  kind?: DialogKind;
  /** e.g. "1 of 3" when more dialogs are waiting. */
  position?: string;
  /** Disable the buttons while an answer is being sent. */
  busy?: boolean;
  error?: string | null;
  /**
   * *(tracked prompts, spec §7.6)* Show **Don't store my answer**; ticked, the answer comes with `keep: false`.
   * `answer-only`: the question was asked before storing was turned on, its answer would still be stored.
   */
  leaveOut?: 'question-stored' | 'answer-only';
  onAnswer(action: string, text?: string, keep?: false): void;
  /** Postpone (server dialogs). Also used for Escape when present. */
  onLater?(): void;
  /** Close without answering (local dialogs). */
  onDismiss?(): void;
}

export function MarkdownDialog(props: MarkdownDialogProps) {
  const { title, markdown, actions, input, source = 'local', kind = 'ask', position, busy = false, error, leaveOut, onAnswer, onLater, onDismiss } = props;
  const says = source === 'agent' && kind === 'say';
  const [text, setText] = useState(input?.default ?? '');
  const primary = actions[actions.length - 1] ?? 'OK';
  const [leftOut, setLeftOut] = useState(false);
  const answer = (action: string) => {
    // also when storing stopped meanwhile: the tick is a promise
    if (leftOut) onAnswer(action, input ? text : undefined, false);
    else onAnswer(action, input ? text : undefined);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Enter' || busy) return;
    if (!input?.multiline || e.ctrlKey || e.metaKey) {
      e.preventDefault();
      answer(primary);
    }
  };

  const close = () => (onLater ?? onDismiss)?.();
  // Unique per dialog: a local prompt and an agent question can be open at the same time.
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const bodyId = `${baseId}-body`;
  const leaveOutId = `${baseId}-leave-out`;
  const hasBody = markdown.trim() !== '';

  return (
    <Dialog
      open
      onClose={close}
      maxWidth="sm"
      fullWidth
      aria-labelledby={titleId}
      {...(hasBody ? { 'aria-describedby': bodyId } : {})}
      slotProps={{ transition: { timeout: { enter: 120, exit: 80 } } }}
    >
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, pr: 1 }}>
        {source !== 'local' && (
          <Chip
            data-testid="dialog-chip"
            data-kind={says ? 'say' : 'ask'}
            icon={says ? <ChatOutlined /> : <SmartToyOutlined />}
            label={source === 'agent' ? (says ? 'Agent says' : 'Agent asks') : 'halugraph'}
            color="primary"
            variant="outlined"
          />
        )}
        <Box component="span" id={titleId} sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {title}
        </Box>
        {position && (
          <Box component="span" sx={{ fontSize: 12, fontWeight: 400, color: 'text.secondary', whiteSpace: 'nowrap' }}>
            {position}
          </Box>
        )}
        {onLater && (
          <Tooltip title={says ? 'Read later (keeps it in the status bar)' : 'Answer later (keeps it in the status bar)'}>
            <IconButton aria-label="Later" onClick={onLater}>
              <ScheduleIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        )}
      </DialogTitle>
      <DialogContent>
        {hasBody && (
          <Box id={bodyId}>
            <Markdown>{markdown}</Markdown>
          </Box>
        )}
        {input && (
          <TextField
            autoFocus
            fullWidth
            multiline={!!input.multiline}
            minRows={input.multiline ? 3 : undefined}
            maxRows={input.multiline ? 12 : undefined}
            placeholder={input.placeholder || 'Type your answer…'}
            slotProps={{ htmlInput: { 'aria-label': 'Your answer' } }}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            sx={{ mt: markdown.trim() ? 1.5 : 0.5 }}
            helperText={input.multiline ? 'Ctrl+Enter to submit' : undefined}
          />
        )}
        {leaveOut && (
          <Box sx={{ mt: 1 }}>
            <FormControlLabel
              control={
                <Checkbox size="small" checked={leftOut} disabled={busy} onChange={(e) => setLeftOut(e.target.checked)} slotProps={{ input: { 'aria-describedby': leaveOutId } }} />
              }
              label="Don't store my answer"
              slotProps={{ typography: { sx: { fontSize: 13 } } }}
            />
            <FormHelperText id={leaveOutId} sx={{ mt: 0, ml: 3.5 }}>
              The agent still reads it.{leaveOut === 'question-stored' && ' Its question stays stored.'}
            </FormHelperText>
          </Box>
        )}
        {error && (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        {actions.map((a, i) => {
          const isPrimary = i === actions.length - 1;
          return (
            <Button
              key={`${i}-${a}`}
              variant={isPrimary ? 'contained' : 'text'}
              color={isPrimary ? 'primary' : 'inherit'}
              disabled={busy}
              autoFocus={isPrimary && !input}
              onClick={() => answer(a)}
            >
              {a}
            </Button>
          );
        })}
      </DialogActions>
    </Dialog>
  );
}
