/**
 * "Ask the agent about this node": a small inline prompt sent as an agent message with the node as
 * context. Empty prompt → a review request, *(agent compiles)* sent with `origin: 'review'` (halugraph wrote it,
 * so the agent never requests a compile for it — spec §5.6, §7.2); a typed question has no origin. Enter sends,
 * Shift+Enter adds a line. What is typed is kept per node until it is sent or the page goes: the Inspector is built again when
 * a resized window changes the form.
 */
import { useState, type KeyboardEvent } from 'react';
import { Box, Button, CircularProgress, Link, TextField, Typography } from '@mui/material';
import SmartToyOutlined from '@mui/icons-material/SmartToyOutlined';
import { sendToAgent } from '../../commands/builtin';
import { useStore } from '../../state/store';
import { notify } from '../../state/ui';
import { showConnect } from '../../launcher/connect';
import { Section } from './Section';

/** The prompt sent when the box is empty. */
export function defaultAgentPrompt(nodeId: string): string {
  return `Please review node "${nodeId}": is its action clear, complete and consistent with its type and wiring? Suggest improvements.`;
}

function errorText(e: unknown): string {
  const hint: unknown = e && typeof e === 'object' ? (e as { hint?: unknown }).hint : undefined;
  const msg = e instanceof Error ? e.message : String(e);
  return typeof hint === 'string' && hint ? `${msg}\n${hint}` : msg;
}

const drafts = new Map<string, string>();

/** Test helper. */
export function resetAskDraftsForTests(): void {
  drafts.clear();
}

/** Inline agent prompt for one node. */
export function AskAgent({ graph, nodeId }: { graph: string; nodeId: string }) {
  const key = JSON.stringify([graph, nodeId]);
  const [text, setShown] = useState(() => drafts.get(key) ?? '');
  const setText = (next: string) => {
    if (next) drafts.set(key, next);
    else drafts.delete(key);
    setShown(next);
  };
  const [sending, setSending] = useState(false);
  const connected = useStore((s) => s.server?.agent.connected ?? false);

  const send = async () => {
    if (sending) return;
    const typed = text.trim();
    const context = { graph, nodes: [nodeId] };
    setSending(true);
    try {
      // saves unsaved edits first (the agent reads the files); false = the user cancelled: keep the text
      const sent = typed ? await sendToAgent(typed, context) : await sendToAgent(defaultAgentPrompt(nodeId), context, 'review');
      if (!sent) return;
      setText('');
      notify(connected ? `Asked the agent about ${nodeId}` : `Message about ${nodeId} queued — it is delivered when an agent connects`, 'info');
    } catch (e) {
      notify(errorText(e), 'error', { title: 'Could not send the message' });
    } finally {
      setSending(false);
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <Section id="ask-agent" title="Ask the agent">
      <TextField
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        multiline
        minRows={2}
        maxRows={8}
        fullWidth
        placeholder="e.g. Why is this silent? — or leave empty for a review"
        slotProps={{ htmlInput: { 'aria-label': 'Question for the agent', 'data-native-undo': 'true' } }}
        sx={{ '& .MuiInputBase-root': { py: 0.75, px: 1 }, '& .MuiInputBase-input': { fontSize: 12.5, lineHeight: 1.5 } }}
      />
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 0.75 }}>
        <Button
          variant="outlined"
          size="small"
          startIcon={sending ? <CircularProgress size={14} color="inherit" /> : <SmartToyOutlined />}
          onClick={() => void send()}
          disabled={sending}
        >
          Ask the agent about this node
        </Button>
      </Box>
      {!connected && (
        <Typography variant="caption" component="div" sx={{ color: 'text.secondary', mt: 0.75, lineHeight: 1.4 }}>
          No agent is connected — it gets the message when it connects.{' '}
          <Link component="button" type="button" underline="hover" onClick={showConnect} sx={{ fontSize: 'inherit', verticalAlign: 'baseline' }}>
            How to connect
          </Link>
        </Typography>
      )}
    </Section>
  );
}
