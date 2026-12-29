/**
 * *(chat first, spec §7.6)* An open dialog of the agent as an item of the plain chat: *Agent asks* or *Agent says*, the
 * title, the text, the field and the buttons, the last one primary. It takes the keyboard from nobody and there is no
 * *Later*: nothing is blocked. An error stays in the card and keeps the typed text.
 */
import { useId, useRef, useState } from 'react';
import { Alert, Box, Button, TextField } from '@mui/material';
import { alpha } from '@mui/material/styles';
import ChatOutlined from '@mui/icons-material/ChatOutlined';
import HelpOutlined from '@mui/icons-material/HelpOutlined';
import type { DialogEntry } from '../../../shared/types';
import { Markdown } from '../../components/Markdown';
import { LeaveOutBox, submitsAnswer } from '../../dialogs/MarkdownDialog';
import { useServerDialog } from '../../dialogs/serverDialog';
import { dialogKind } from '../../state/selectors';

/** The titles the client and the MCP tools give a dialog without one: beside *Agent asks* they say nothing. */
const DEFAULT_TITLES: ReadonlySet<string> = new Set(['Question from the agent', 'Message from the agent']);

/** Whether the dialog's title says something that its text does not. */
export const hasOwnTitle = (d: Pick<DialogEntry, 'title' | 'markdown'>): boolean => !DEFAULT_TITLES.has(d.title.trim()) || d.markdown.trim() === '';

export function DialogCard({ dialog, onAnswered }: { dialog: DialogEntry; /** The keyboard was in the card, which is gone now. */ onAnswered?(): void }) {
  const d = useServerDialog(dialog);
  const [leftOut, setLeftOut] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const titled = hasOwnTitle(dialog);
  const says = dialogKind(dialog) === 'say';
  const { input } = dialog;
  const Icon = says ? ChatOutlined : HelpOutlined;

  const answer = async (action: string) => {
    const hadFocus = root.current?.contains(document.activeElement) ?? false;
    const text = input ? d.text : undefined;
    // also when storing stopped meanwhile: the tick is a promise
    const sent = leftOut ? await d.answer(action, text, false) : await d.answer(action, text);
    if (sent && hadFocus) onAnswered?.();
  };

  return (
    <Box
      ref={root}
      role="group"
      aria-labelledby={titleId}
      data-testid="dialog-card"
      data-dialog-id={dialog.id}
      data-kind={says ? 'say' : 'ask'}
      sx={(t) => ({
        flexShrink: 0,
        borderRadius: 1.5,
        border: `1px solid ${alpha(t.palette.primary.main, 0.55)}`,
        bgcolor: alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.1 : 0.05),
        px: 1.75,
        py: 1.25,
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        minWidth: 0,
      })}
    >
      <Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, fontSize: 12, fontWeight: 600, color: 'text.secondary' }}>
          <Icon sx={{ fontSize: 14, color: 'primary.main' }} />
          {says ? 'Agent says' : 'Agent asks'}
        </Box>
        {titled && (
          <Box id={titleId} sx={{ mt: 0.25, fontSize: 15, fontWeight: 600, lineHeight: 1.4, overflowWrap: 'anywhere' }}>
            {dialog.title}
          </Box>
        )}
      </Box>
      {dialog.markdown.trim() !== '' && (
        <Box id={titled ? undefined : titleId} sx={{ overflowX: 'auto' }}>
          <Markdown sx={{ fontSize: titled ? 14 : 15 }}>{dialog.markdown}</Markdown>
        </Box>
      )}
      {input && (
        <TextField
          fullWidth
          size="small"
          multiline={!!input.multiline}
          minRows={input.multiline ? 2 : undefined}
          maxRows={input.multiline ? 10 : undefined}
          placeholder={input.placeholder || 'Type your answer…'}
          slotProps={{ htmlInput: { 'aria-label': 'Your answer', 'aria-describedby': titleId } }}
          value={d.text}
          disabled={d.busy}
          onChange={(e) => d.setText(e.target.value)}
          onKeyDown={(e) => {
            if (d.busy || !submitsAnswer(e, input.multiline)) return;
            e.preventDefault();
            void answer(d.actions[d.actions.length - 1]);
          }}
          helperText={input.multiline ? 'Ctrl+Enter to send' : undefined}
        />
      )}
      {d.leaveOut && <LeaveOutBox kind={d.leaveOut} checked={leftOut} disabled={d.busy} onChange={setLeftOut} />}
      {d.error && <Alert severity="error">{d.error}</Alert>}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
        {d.actions.map((a, i) => {
          const primary = i === d.actions.length - 1;
          return (
            <Button key={`${i}-${a}`} variant={primary ? 'contained' : 'outlined'} color={primary ? 'primary' : 'inherit'} disabled={d.busy} onClick={() => void answer(a)} sx={{ minHeight: 32, ...(primary ? {} : { borderColor: 'divider' }) }}>
              {a}
            </Button>
          );
        })}
      </Box>
    </Box>
  );
}
