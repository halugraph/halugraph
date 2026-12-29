/**
 * Agent panel message composer: multiline box (Enter sends, Shift+Enter new line), optional graph /
 * selection context, quick prompt chips that fill the box, and a draft kept in localStorage (*(M7)* per
 * project in the cloud: `scopedKey`, spec §13.6). *(Tracked prompts)* `ConversationStorage` stands above the box; the choice
 * to leave out the next message is kept with the draft, so a closed panel or a reload never stores what was left out.
 *
 * *(chat first, spec §7.5)* The quick prompts and the graph context are there only while the user sees a graph
 * (`graphInView`); without one nothing refers to a graph. `chat`: the plain chat's box. *(mobile first)* On a touch screen in
 * the phone form Enter starts a new line, as every phone keyboard promises; the button sends.
 */
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { Box, Chip, CircularProgress, IconButton, InputBase, Tooltip, useMediaQuery } from '@mui/material';
import { alpha } from '@mui/material/styles';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import ArrowUpward from '@mui/icons-material/ArrowUpward';
import type { AgentMessageRequest } from '../../../shared/api';
import { liveActiveGraph } from '../../state/selectors';
import { useStore } from '../../state/store';
import { scopedKey } from '../../state/storageScope';
import { graphInView, useView } from '../../state/view';
import { LOW } from '../../layout/phone/look';
import { toastAvoidProps } from '../../notifications/toastAvoidDom';
import { ConversationStorage } from './ConversationStorage';
import { setMessageBox } from './messageBox';
import { quickPrompts } from './timeline';

export const DRAFT_STORAGE_KEY = 'halugraph.agent.draft';
/** '0': the next message is left out of the stored conversation. */
export const KEEP_STORAGE_KEY = 'halugraph.agent.draft.keep';

function loadDraft(): string {
  try {
    return localStorage.getItem(scopedKey(DRAFT_STORAGE_KEY)) ?? '';
  } catch {
    return '';
  }
}

function saveDraft(text: string) {
  try {
    if (text) localStorage.setItem(scopedKey(DRAFT_STORAGE_KEY), text);
    else localStorage.removeItem(scopedKey(DRAFT_STORAGE_KEY));
  } catch {
    // storage unavailable: the draft just isn't kept
  }
}

function loadLeaveOut(): boolean {
  try {
    return localStorage.getItem(scopedKey(KEEP_STORAGE_KEY)) === '0';
  } catch {
    return false;
  }
}

function saveLeaveOut(leaveOut: boolean) {
  try {
    if (leaveOut) localStorage.setItem(scopedKey(KEEP_STORAGE_KEY), '0');
    else localStorage.removeItem(scopedKey(KEEP_STORAGE_KEY));
  } catch {
    // storage unavailable: as for the draft
  }
}

export interface ComposerProps {
  /** Sends the message; resolves when the server accepted it (rejects on failure). */
  onSend(text: string, context: AgentMessageRequest['context'], keep?: false): Promise<void>;
  agentConnected: boolean;
  /** *(chat first)* The plain chat; `first`: nothing was asked for yet. */
  chat?: { first: boolean };
  ref?: Ref<ComposerHandle>;
}

export interface ComposerHandle {
  focus(): void;
  /** Take a text that has lost its own field; false when something is typed here already. */
  offer(text: string): boolean;
  /** Put a suggested text into the box and the cursor behind it. It replaces the last suggestion, never what was typed. */
  suggest(text: string): void;
}

export function Composer({ onSend, agentConnected, chat, ref }: ComposerProps) {
  const [text, setText] = useState(loadDraft);
  const [sending, setSending] = useState(false);
  const [includeContext, setIncludeContext] = useState(true);
  const [leaveOut, setLeaveOut] = useState(loadLeaveOut);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  // a graph deleted / renamed outside halugraph keeps its (focused) tab, but is no context: liveActiveGraph
  const activeGraph = useStore(liveActiveGraph);
  const selGraph = useStore((s) => s.selection.graph);
  const selNodes = useStore((s) => s.selection.nodes);
  const main = useStore((s) => s.hlg?.main);
  const nodes = activeGraph && selGraph === activeGraph ? selNodes : [];
  const prompts = quickPrompts({ activeGraph, main });
  const graphShown = useView(graphInView);
  const typed = useRef(text);
  typed.current = text;
  const suggested = useRef('');
  const phone = useView((s) => s.form === 'phone');
  const fingers = useMediaQuery('(pointer: coarse)', { noSsr: true });
  const enterSends = !(phone && fingers);
  const typesWithKeys = useRef(enterSends);
  typesWithKeys.current = enterSends;
  const handle = useMemo<ComposerHandle>(
    () => ({
      // by touch the keyboard would come up over what the user reads: only a tap in the box, or a suggestion, brings it
      focus: () => typesWithKeys.current && inputRef.current?.focus(),
      offer(value) {
        if (typed.current.trim() !== '') return false;
        typed.current = value;
        setText(value);
        return true;
      },
      suggest(value) {
        const kept = typed.current.trim() === suggested.current ? '' : typed.current.trim();
        suggested.current = value;
        fill(kept ? `${kept}\n${value}` : value);
      },
    }),
    [],
  );
  useImperativeHandle(ref, () => handle, [handle]);
  useEffect(() => setMessageBox(handle), [handle]);

  useEffect(() => saveDraft(text), [text]);
  useEffect(() => saveLeaveOut(leaveOut), [leaveOut]);

  // the keyboard or a turn makes a long message's box lower: who writes at its end keeps seeing that
  useEffect(() => {
    const area = phone ? window.visualViewport : null;
    if (!area) return;
    const follow = () =>
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (el && document.activeElement === el && el.selectionEnd === el.value.length) el.scrollTop = el.scrollHeight;
      });
    area.addEventListener('resize', follow);
    return () => area.removeEventListener('resize', follow);
  }, [phone]);

  const changeLeaveOut = (next: boolean) => {
    setLeaveOut(next);
    setTimeout(() => inputRef.current?.focus(), 0); // the button that was used is gone
  };

  const contextLabel = `Context: ${activeGraph}${nodes.length ? ` · ${nodes.length} node${nodes.length === 1 ? '' : 's'}` : ''}`;
  const context: AgentMessageRequest['context'] =
    includeContext && graphShown && activeGraph ? { graph: activeGraph, ...(nodes.length ? { nodes: [...nodes] } : {}) } : undefined;

  const send = async () => {
    const msg = text.trim();
    if (!msg || sending) return;
    setSending(true);
    try {
      if (leaveOut) await onSend(msg, context, false);
      else await onSend(msg, context);
      setText('');
      setLeaveOut(false);
    } catch {
      // the panel reported the error; keep the text so nothing is lost
    } finally {
      setSending(false);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    if (!enterSends || e.key !== 'Enter' || e.shiftKey || e.altKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void send();
  };

  const fill = (value: string) => {
    setText(value);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(value.length, value.length);
    });
    // jsdom / tests: focus synchronously as well
    inputRef.current?.focus();
  };

  // one row that scrolls sideways when narrow (wrapping would eat the conversation's height)
  const promptChips = (
    <Box
      sx={{
        display: 'flex',
        gap: 0.5,
        flexWrap: 'nowrap',
        minWidth: 0,
        flex: '1 1 auto',
        overflowX: 'auto',
        scrollbarWidth: 'none',
        '&::-webkit-scrollbar': { display: 'none' },
        '& > *': { flexShrink: 0 },
        // a chip cut by the edge fades out instead of ending in a hard line (the row scrolls sideways)
        maskImage: 'linear-gradient(to right, #000 calc(100% - 20px), transparent)',
        // in its own column there is height for all of them (a mouse cannot scroll the row)
        '@container (min-height: 480px)': { flexWrap: 'wrap', overflowX: 'visible', maskImage: 'none' },
      }}
      role="group"
      aria-label="Quick prompts"
    >
      {prompts.map((p) => (
        <Chip
          key={p.label}
          label={p.label}
          size="small"
          variant="outlined"
          onClick={() => fill(p.text)}
          disabled={sending}
          sx={(t) => ({ height: 20, fontSize: 11.5, borderColor: t.palette.hlg.border, color: 'text.secondary', '&:hover': { color: 'text.primary' } })}
        />
      ))}
    </Box>
  );

  return (
    <Box {...(chat ? toastAvoidProps : {})} sx={(t) => ({ flexShrink: 0, ...(chat ? {} : { borderTop: `1px solid ${t.palette.hlg.border}` }), px: 1, pt: 0.75, pb: 0.75, display: 'flex', flexDirection: 'column', gap: 0.625 })}>
      {/* on a phone held sideways the keyboard leaves room for the message only */}
      <Box sx={{ display: 'contents', [LOW]: { 'html[data-keyboard] &': { display: 'none' } } }}>
        <ConversationStorage leaveOut={leaveOut} onLeaveOut={changeLeaveOut} disabled={sending} />
      </Box>
      <Box
        sx={(t) => ({
          display: 'flex',
          alignItems: 'flex-end',
          gap: 0.5,
          p: 0.375,
          pl: 1,
          // in its own column the conversation has the height for a roomier box (the panel is the size container)
          '@container (min-height: 480px)': { minHeight: 60 },
          borderRadius: 1.5,
          bgcolor: t.palette.hlg.input,
          border: `1px solid ${t.palette.hlg.inputBorder}`,
          transition: 'border-color 120ms',
          '&:focus-within': { borderColor: t.palette.primary.main, boxShadow: `0 0 0 2px ${alpha(t.palette.primary.main, 0.15)}` },
        })}
      >
        <InputBase
          inputRef={inputRef}
          multiline
          minRows={1}
          maxRows={6}
          value={text}
          disabled={sending}
          // short, so the box stays one line in a narrow dock (Shift+Enter is in the Send tooltip)
          placeholder={chat ? (chat.first ? 'What do you want to make?' : 'Write a message') : agentConnected ? 'What do you want to make? — Enter to send' : 'Message — sent once an agent connects'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          inputProps={{ 'aria-label': 'Message to the agent', spellCheck: true }}
          sx={{ flex: 1, alignSelf: 'stretch', alignItems: 'flex-start', fontSize: chat ? 14 : 13, lineHeight: 1.45, py: phone ? 1.25 : 0.25, ...(phone ? { '& textarea:not([aria-hidden])': { maxHeight: 'calc(var(--hlg-vh, 100dvh) - 72px)', overflowY: 'auto !important' } } : {}) }}
        />
        <Tooltip title={enterSends ? 'Send (Enter) · new line: Shift+Enter' : 'Send'}>
          <span>
            <IconButton
              aria-label="Send"
              disabled={sending || text.trim() === ''}
              onClick={() => void send()}
              sx={(t) => ({
                width: 26,
                height: 26,
                bgcolor: text.trim() && !sending ? t.palette.primary.main : 'transparent',
                color: text.trim() && !sending ? 'primary.contrastText' : 'text.disabled',
                '&:hover': { bgcolor: t.palette.primary.dark },
                '&.Mui-disabled': { color: 'text.disabled' },
                ...(phone ? { width: 44, height: 44 } : {}),
              })}
            >
              {sending ? <CircularProgress size={13} color="inherit" /> : <ArrowUpward sx={{ fontSize: phone ? 22 : 16 }} />}
            </IconButton>
          </span>
        </Tooltip>
      </Box>
      {graphShown && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, '@container (min-height: 480px)': { flexWrap: 'wrap', rowGap: 0.5 } }}>
          {promptChips}
          {activeGraph && (
            <Tooltip describeChild title={includeContext ? 'The agent is told which graph (and selected nodes) you mean — click to leave it out' : 'Click to tell the agent which graph you mean'}>
              <Chip
                icon={<AccountTreeOutlined />}
                size="small"
                label={contextLabel}
                aria-label={contextLabel}
                aria-pressed={includeContext}
                onClick={() => setIncludeContext((v) => !v)}
                variant={includeContext ? 'filled' : 'outlined'}
                sx={{
                  height: 20,
                  fontSize: 11,
                  flexShrink: 0,
                  ml: 'auto',
                  maxWidth: 'min(260px, 45%)',
                  '@container (min-height: 480px)': { maxWidth: '100%' },
                  textDecoration: includeContext ? 'none' : 'line-through',
                  opacity: includeContext ? 1 : 0.7,
                  '& .MuiChip-icon': { fontSize: 12 },
                }}
              />
            </Tooltip>
          )}
        </Box>
      )}
    </Box>
  );
}
