/**
 * *(chat first, spec §7.8)* The card of the guide in the chat (`tutorial/chatSteps.ts`): the last item of the conversation
 * while the guide runs. It says on every card that its words are fixed text and not the AI's, and looks like neither: no
 * avatar, no bubble. It is no message: nothing of it reaches the server, the stored conversation or the agent. Its
 * suggestions fill the message box; the user sends them. *(mobile first)* In the phone form the card of a step about the graph, the
 * Preview or More stands on that screen ({@link PhoneGuide}), and in the conversation while another one is shown.
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { Box, Button, Chip, Link, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { BRAND } from '../../brand';
import { Logo } from '../../components/Logo';
import { Markdown } from '../../components/Markdown';
import { AgentLauncher } from '../../launcher/AgentLauncher';
import { useAutoStart } from '../../launcher/autoStartState';
import { showConnect } from '../../launcher/connect';
import { useLauncher } from '../../launcher/state';
import { liveActiveGraph } from '../../state/selectors';
import { useStore } from '../../state/store';
import { chatOnly, graphInView, hasRealNode, useView } from '../../state/view';
import { CHAT_STEPS, guideCard, stepNumber, type ChatStep, type GuideCardView } from '../../tutorial/chatSteps';
import { screenOf } from '../../layout/phone/model';
import { ScreenFoot } from '../../layout/phone/PhoneNav';
import { usePhoneShell } from '../../layout/phone/shell';
import { nextStep, previousStep, runStepAction, stopTutorial, useTutorial } from '../../tutorial/controller';
import { holdFocus } from '../../tutorial/holdFocus';
import type { ComposerHandle } from './Composer';
import { useLostMessage } from './lostMessage';
import { remoteMessageBox } from './messageBox';

export interface Guide {
  step: ChatStep;
  card: GuideCardView;
}

/** The guide's current card, null while it does not run. */
export function useGuide(): Guide | null {
  const index = useTutorial((s) => (s.status === 'running' && s.chapter === 'chat' ? s.index : -1));
  const graph = useTutorial((s) => s.graph);
  const server = useStore((s) => s.server);
  const hasNodes = useStore((s) => Object.hasOwn(s.graphs, graph) && hasRealNode(s.graphs[graph].doc));
  const selectedNodes = useStore((s) => (s.selection.graph !== null && s.selection.graph === liveActiveGraph(s) ? s.selection.nodes.length : 0));
  const launching = useLauncher((s) => s.pending !== null);
  const auto = useAutoStart((s) => (s.phase === 'asking' || s.coming !== null ? 'yes' : s.phase === 'waiting' ? 'maybe' : undefined));
  const chat = useView(chatOnly);
  const inView = useView(graphInView);
  const phone = useView((s) => s.form === 'phone');
  const lost = useLostMessage() !== null;
  const step = CHAT_STEPS[index];
  if (!step) return null;
  const card = guideCard(step, { server, launching, auto, chat, graphInView: inView, selectedNodes, hasNodes, lost, phone });
  // the full editor's panel has the launcher beside the conversation
  return { step, card: chat ? card : { ...card, launcher: false } };
}

/** The last start of the guide that has moved the keyboard: a new view mounts the card again, and must not. */
let focusTaken = 0;
/** The card that is about to go has the keyboard; the one on the next screen takes it. */
let handingOver = false;

/** Whether the conversation has the card now: in the phone form not while it stands on the screen it speaks of. */
export function useGuideInChat(guide: Guide | null): boolean {
  const phone = useView((s) => s.form === 'phone');
  const here = usePhoneShell((s) => screenOf(s.panel));
  return guide !== null && (!phone || here === 'chat');
}

/** *(mobile first)* The card on the screen its step speaks of, above the bottom bar. */
export function PhoneGuide() {
  const guide = useGuide();
  const here = usePhoneShell((s) => screenOf(s.panel));
  if (!guide || guide.step.screen !== here) return null;
  return (
    <ScreenFoot>
      <GuideCard guide={guide} composer={REMOTE_BOX} onResend={null} />
    </ScreenFoot>
  );
}

const REMOTE_BOX = { current: remoteMessageBox };

const VISUALLY_HIDDEN = { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' } as const;

export function GuideCard({ guide: { step, card }, composer, onResend }: { guide: Guide; composer: RefObject<ComposerHandle | null>; onResend: (() => void) | null }) {
  const root = useRef<HTMLDivElement | null>(null);
  const next = useRef<HTMLButtonElement | null>(null);
  const focusRequest = useTutorial((s) => s.focusRequest);
  const number = stepNumber(step);
  const view = useStore.getState();
  const actions = (step.actions ?? []).filter((a) => a.visible?.(view, { graph: useTutorial.getState().graph }) ?? true);
  const canGoOn = !step.skipIfMet && !actions.some((a) => a.primary);

  useEffect(() => {
    if (focusRequest === focusTaken) return;
    focusTaken = focusRequest;
    if (focusRequest === 0) return;
    root.current?.focus(); // asked for: also from the control a change of view gave the keyboard to
    holdFocus(
      () => root.current,
      () => root.current,
    );
  }, [focusRequest]);

  useEffect(() => {
    if (!handingOver) return;
    handingOver = false;
    holdFocus(
      () => root.current,
      () => root.current,
    );
  }, []);

  /** Entering a step may open an editor that takes the keyboard: it stays with the card. */
  const go = (fn: () => void) => {
    const screen = usePhoneShell.getState().panel;
    fn();
    handingOver = usePhoneShell.getState().panel !== screen;
    holdFocus(
      () => root.current,
      () => next.current ?? root.current,
    );
  };
  const leave = useCallback(
    (fn: () => void) => {
      fn();
      composer.current?.focus();
    },
    [composer],
  );

  return (
    <Box
      ref={root}
      role="region"
      aria-label="Guide"
      data-testid="guide-card"
      data-tutorial-card=""
      data-step={step.id}
      tabIndex={-1}
      sx={(t) => ({
        position: 'relative',
        width: '100%',
        maxWidth: 620,
        mx: 'auto',
        px: 1.75,
        py: 1.25,
        borderRadius: 1.5,
        border: `1px solid ${alpha(t.palette.primary.main, 0.45)}`,
        bgcolor: alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.06 : 0.03),
        outline: 'none',
        '&:focus-visible': { boxShadow: `0 0 0 1px ${t.palette.primary.main}` },
      })}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 0.75, fontSize: 11.5, lineHeight: 1.5, color: 'text.secondary' }}>
        <Logo size={14} />
        <Box component="span" sx={{ fontWeight: 700, letterSpacing: '0.06em' }}>
          GUIDE
        </Box>
        <span>{BRAND.guide.note}</span>
        {number && (
          <Box component="span" sx={{ ml: 'auto', fontVariantNumeric: 'tabular-nums' }}>
            {number}
          </Box>
        )}
      </Box>
      <Typography component="h2" sx={{ mt: 0.75, fontSize: 16, fontWeight: 650, lineHeight: 1.35 }}>
        {card.title}
      </Typography>
      <Markdown sx={{ mt: 0.25, fontSize: 'var(--hlg-chat-text, 12.5px)', lineHeight: 1.5, '& p': { my: 0 } }}>{card.body}</Markdown>
      {card.ideas.length > 0 && (
        <Box role="group" aria-label="Suggestions for the message box" sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, mt: 1 }}>
          {card.ideas.map((text) => (
            <Chip key={text} label={text} size="small" variant="outlined" onClick={() => composer.current?.suggest(text)} sx={{ height: 26, maxWidth: '100%', fontSize: 12.5 }} />
          ))}
        </Box>
      )}
      {card.launcher && (
        <Box sx={{ mt: 1 }}>
          <AgentLauncher dense />
        </Box>
      )}
      <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, mt: 1 }}>
        {card.resend && onResend && (
          <Button variant="contained" onClick={() => leave(onResend)}>
            Send again
          </Button>
        )}
        {card.connect && (
          <Button variant="outlined" color="inherit" onClick={showConnect}>
            {card.connect}
          </Button>
        )}
        {canGoOn && (
          <Button ref={next} variant="contained" onClick={() => go(nextStep)}>
            {step.nextLabel ?? 'Next'}
          </Button>
        )}
        {[...actions].sort((a, b) => Number(b.primary ?? false) - Number(a.primary ?? false)).map((a) => (
          <Button key={a.id} variant={a.primary ? 'contained' : 'outlined'} color={a.primary ? 'primary' : 'inherit'} onClick={() => leave(() => void runStepAction(a))}>
            {a.label}
          </Button>
        ))}
        {number && (
          <Button color="inherit" onClick={() => go(previousStep)} sx={{ color: 'text.secondary' }}>
            Back
          </Button>
        )}
        <Link component="button" type="button" onClick={() => leave(() => stopTutorial('dismissed'))} sx={{ ml: 'auto', py: 0.5, fontSize: 12.5, color: 'text.secondary', textDecoration: 'none', '&:hover': { textDecoration: 'underline' } }}>
          Skip the guide
        </Link>
      </Box>
      {/* the step is said when it changes; the card itself is not read out again */}
      <Box role="status" sx={VISUALLY_HIDDEN}>
        {`Guide: ${card.title}`}
      </Box>
    </Box>
  );
}
