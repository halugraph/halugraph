/**
 * The tutorial overlay (spec §7.8): a NON-blocking spotlight — a dimming SVG mask with rounded
 * cutouts around the step's targets that never intercepts the pointer — plus a popover card next to
 * the target (title, markdown body, "3 / 13", progress dots, Back / Next, "Do it to continue" +
 * "Skip this step", ✕), and the first-visit invitation card (bottom centre).
 *
 * Mounted once by App. All state lives in controller.ts (`useTutorial`); this file only renders it.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Box, Button, IconButton, Link, Paper, Portal, Tooltip, Typography, useMediaQuery } from '@mui/material';
import { alpha, keyframes, useTheme, type Theme } from '@mui/material/styles';
import CheckCircleRounded from '@mui/icons-material/CheckCircleRounded';
import Close from '@mui/icons-material/Close';
import RadioButtonUnchecked from '@mui/icons-material/RadioButtonUnchecked';
import UnfoldLess from '@mui/icons-material/UnfoldLess';
import UnfoldMore from '@mui/icons-material/UnfoldMore';
import { Logo } from '../components/Logo';
import { Markdown } from '../components/Markdown';
import { useUi } from '../state/ui';
import { useStore } from '../state/store';
import { useTerminalShellPref } from '../state/terminalShell';
import { useLauncher } from '../launcher/state';
import { useCloudMe } from '../cloud/usage';
import {
  bootTutorial,
  dismissInvitation,
  doStepForMe,
  nextStep,
  previousStep,
  runStepAction,
  showStepTarget,
  skipStep,
  startTutorial,
  stopTutorial,
  tutorialSteps,
  useTutorial,
} from './controller';
import { canGoNext, requiresAction, type StepAction, type StoreView, type TutorialStep } from './engine';
import { padRect, placeCard, unionRect, type CardPlacement, type Rect, type Size } from './geometry';
import { useTargetRects } from './useTargetRects';

/** Card width (px); centered cards (welcome / done) are a bit wider. */
export const CARD_WIDTH = 340;
export const CENTER_CARD_WIDTH = 440;
/** Default extra space around a spotlight cutout (px). */
export const DEFAULT_SPOTLIGHT_PADDING = 6;
/** Space the card keeps from the nodes it must not cover (px). */
const KEEP_CLEAR_PADDING = 10;
const CUTOUT_RADIUS = 8;

const visuallyHidden = {
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
  border: 0,
  m: -1,
  p: 0,
} as const;

const pulse = keyframes`
  0%, 100% { stroke-opacity: 0.95; stroke-width: 2px; }
  50% { stroke-opacity: 0.45; stroke-width: 4px; }
`;
const pop = keyframes`
  from { opacity: 0; transform: translateY(6px) scale(0.98); }
  to { opacity: 1; transform: none; }
`;
const breathe = keyframes`
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
`;

/** Dim color over the UI around the spotlight. */
export function dimColor(theme: Theme): string {
  return theme.palette.mode === 'dark' ? 'rgba(0, 0, 0, 0.52)' : 'rgba(15, 23, 42, 0.30)';
}

/** The brand gradient bar on top of the tutorial cards. */
const brandBar = 'linear-gradient(90deg, #3794ff, #8a7cf0 55%, #c586c0)';

const dimZ = (t: Theme) => t.zIndex.modal - 50;
const cardZ = (t: Theme) => t.zIndex.modal - 40;

/**
 * Remember an element's size (ResizeObserver; jsdom reports 0 → fallbacks apply). Takes the element
 * itself (from a callback ref): the card mounts a render late, inside a Portal.
 */
function useElementSize(el: HTMLElement | null, deps: unknown[]): Size | null {
  const [size, setSize] = useState<Size | null>(null);
  useLayoutEffect(() => {
    if (!el) return;
    const read = () => {
      const r = el.getBoundingClientRect();
      setSize((prev) =>
        prev && Math.abs(prev.width - r.width) < 0.5 && Math.abs(prev.height - r.height) < 0.5 ? prev : { width: r.width, height: r.height },
      );
    };
    read();
    if (typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
    // `deps`: re-measure when the content changes (the ResizeObserver covers the rest)
  }, [el, ...deps]);
  return size;
}

// ---------------------------------------------------------------------------
// Spotlight
// ---------------------------------------------------------------------------

function Spotlight({ holes, dim, motion }: { holes: Rect[]; dim: boolean; motion: boolean }) {
  const theme = useTheme();
  const maskId = `hlg-tour-mask-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  const transition = motion ? 'x 260ms ease, y 260ms ease, width 260ms ease, height 260ms ease' : 'none';
  const geometry = (h: Rect) => ({ x: h.x, y: h.y, width: h.width, height: h.height });
  return (
    <Box
      component="svg"
      data-testid="tutorial-spotlight"
      aria-hidden="true"
      sx={{ position: 'fixed', inset: 0, width: '100vw', height: '100vh', pointerEvents: 'none', zIndex: dimZ, overflow: 'visible' }}
    >
      <defs>
        <mask id={maskId}>
          <rect x="0" y="0" width="100%" height="100%" fill="white" />
          {holes.map((h, i) => (
            <rect
              key={i}
              data-testid="tutorial-cutout"
              {...geometry(h)}
              rx={CUTOUT_RADIUS}
              ry={CUTOUT_RADIUS}
              fill="black"
              style={{ ...geometry(h), transition }}
            />
          ))}
        </mask>
      </defs>
      {dim && <rect data-testid="tutorial-dim" x="0" y="0" width="100%" height="100%" fill={dimColor(theme)} mask={`url(#${maskId})`} />}
      {holes.map((h, i) => (
        <Box
          component="rect"
          key={i}
          data-testid="tutorial-ring"
          {...geometry(h)}
          rx={CUTOUT_RADIUS}
          ry={CUTOUT_RADIUS}
          fill="none"
          stroke={theme.palette.primary.main}
          strokeWidth={2}
          style={{ ...geometry(h), transition }}
          sx={{ animation: motion ? `${pulse} 1.8s ease-in-out infinite` : 'none' }}
        />
      ))}
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Card
// ---------------------------------------------------------------------------

function ProgressDots({ total, index, completed }: { total: number; index: number; completed: (i: number) => boolean }) {
  return (
    <Box aria-hidden="true" sx={{ display: 'flex', alignItems: 'center', gap: '3px', flexWrap: 'nowrap', minWidth: 0, overflow: 'hidden' }}>
      {Array.from({ length: total }, (_, i) => (
        <Box
          key={i}
          data-testid="tutorial-dot"
          data-state={i === index ? 'current' : completed(i) ? 'done' : 'todo'}
          sx={(t) => ({
            flexShrink: 0, // never squashed into slivers by the buttons next to them
            width: i === index ? 14 : 6,
            height: 6,
            borderRadius: 3,
            bgcolor: i === index ? 'primary.main' : completed(i) ? alpha(t.palette.primary.main, 0.55) : alpha(t.palette.text.primary, 0.18),
            transition: 'width 200ms ease, background-color 200ms ease',
          })}
        />
      ))}
    </Box>
  );
}

function StatusRow({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap', fontSize: 12.5, mt: 1.25 }}>
      {icon}
      {children}
    </Box>
  );
}

/** When to check that keyboard focus is still in the card after navigating (an opening editor may grab it). */
const REFOCUS_DELAYS_MS = [0, 150, 400];

/**
 * Keep keyboard focus in the card for a moment: entering a step may open an editor that focuses its
 * canvas. Focus is only taken back from nowhere (body) or an editor — never from something else the
 * user clicked meanwhile.
 */
function holdFocus(getCard: () => HTMLElement | null, getPreferred: () => HTMLElement | null): void {
  const refocus = () => {
    const card = getCard();
    if (!card) return;
    const a = document.activeElement;
    // focus sitting on a button that just got disabled (Next on a step that needs an action) is lost
    const stuck = a instanceof HTMLButtonElement && a.disabled;
    if (!stuck) {
      if (card.contains(a)) return;
      if (a && a !== document.body && !a.closest('[data-tour^="graph:"], [data-tour^="node:"]')) return;
    }
    (getPreferred() ?? card).focus();
  };
  for (const ms of REFOCUS_DELAYS_MS) window.setTimeout(refocus, ms);
}

const linkSx = {
  fontSize: 12.5,
  cursor: 'pointer',
  verticalAlign: 'baseline',
  textDecoration: 'none',
  '&:hover': { textDecoration: 'underline' },
} as const;

interface CardProps {
  step: TutorialStep;
  index: number;
  total: number;
  view: StoreView;
  graph: string;
  satisfied: boolean;
  completedIds: readonly string[];
  targetMissing: boolean;
  placement: CardPlacement;
  motion: boolean;
  cardRef: RefObject<HTMLDivElement | null>;
  /** Callback ref of the card's root (also fills `cardRef`). */
  setCardEl(el: HTMLDivElement | null): void;
  focusRequest: number;
  collapsed: boolean;
  onToggleCollapsed(): void;
}

function TutorialCard(props: CardProps) {
  const {
    step,
    index,
    total,
    view,
    graph,
    satisfied,
    completedIds,
    targetMissing,
    placement,
    motion,
    cardRef,
    setCardEl,
    focusRequest,
    collapsed,
    onToggleCollapsed,
  } = props;
  const titleId = useId();
  const bodyId = useId();
  const nextRef = useRef<HTMLButtonElement>(null);
  const ctx = { graph };
  const body = typeof step.body === 'function' ? step.body(view, ctx) : step.body;
  const blocked = requiresAction(step) && !satisfied;
  const nextEnabled = canGoNext(step, satisfied);
  const isFirst = index === 0;
  const isLast = index === total - 1;
  const actions = (step.actions ?? []).filter((a) => {
    try {
      return a.visible ? a.visible(view, ctx) : true;
    } catch {
      return false;
    }
  });
  const links = actions.filter((a) => a.variant === 'link');
  const buttons = actions.filter((a) => a.variant !== 'link' && !a.finish);
  const finishers = actions.filter((a) => a.variant !== 'link' && a.finish);
  const steps = tutorialSteps();
  const completed = (i: number) => i < index || completedIds.includes(steps[i]?.id ?? '');

  // Move focus into the card when the user started the tutorial (not on a silent resume).
  useEffect(() => {
    if (focusRequest === 0) return;
    holdFocus(
      () => cardRef.current,
      () => cardRef.current,
    );
  }, [focusRequest, cardRef]);

  /**
   * Navigate from a card button, keeping keyboard focus in the card (entering a step may focus an
   * editor): on Next when it is enabled, else on the card itself (a disabled button cannot hold focus).
   */
  const navigate = (fn: () => void) => {
    const card = cardRef.current;
    const hadFocus = !!card && card.contains(document.activeElement);
    fn();
    if (hadFocus)
      holdFocus(
        () => cardRef.current,
        () => (nextRef.current && !nextRef.current.disabled ? nextRef.current : null),
      );
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      stopTutorial('dismissed');
    }
  };

  const nextLabel = isFirst ? "Let's go" : isLast ? 'Finish' : 'Next';
  const centered = placement.side === 'center';

  return (
    <Paper
      ref={setCardEl}
      role="dialog"
      aria-modal="false"
      {...(collapsed ? { 'aria-label': `Tutorial: ${step.title}` } : { 'aria-labelledby': titleId, 'aria-describedby': bodyId })}
      tabIndex={-1}
      data-tutorial-card=""
      data-testid="tutorial-card"
      data-step={step.id}
      data-side={placement.side}
      onKeyDown={onKeyDown}
      style={{ left: placement.left, top: placement.top }}
      sx={(t) => ({
        position: 'fixed',
        zIndex: cardZ(t),
        width: centered ? CENTER_CARD_WIDTH : CARD_WIDTH,
        maxWidth: 'calc(100vw - 24px)',
        maxHeight: 'calc(100vh - 24px)',
        overflowY: 'auto',
        pointerEvents: 'auto',
        bgcolor: 'hlg.widget',
        border: `1px solid ${t.palette.hlg.widgetBorder}`,
        borderRadius: 2,
        boxShadow:
          t.palette.mode === 'dark'
            ? '0 18px 50px rgba(0,0,0,0.6), 0 2px 8px rgba(0,0,0,0.4)'
            : '0 18px 50px rgba(15,23,42,0.22), 0 2px 8px rgba(15,23,42,0.12)',
        outline: 'none',
        transition: motion ? 'left 260ms cubic-bezier(.2,.8,.2,1), top 260ms cubic-bezier(.2,.8,.2,1)' : 'none',
        '&:focus-visible': { boxShadow: `0 0 0 2px ${t.palette.primary.main}` },
        '&::before': { content: '""', display: 'block', height: 3, background: brandBar },
      })}
    >
      <Box key={step.id} sx={{ px: 2, pt: 1.5, pb: 1.5, animation: motion ? `${pop} 220ms ease-out` : 'none' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: collapsed ? 0 : 0.5 }}>
          <Logo size={16} />
          <Typography
            variant="overline"
            sx={{ color: 'text.secondary', lineHeight: 1.4, flexShrink: 0 }}
            aria-label={`Step ${index + 1} of ${total}`}
          >
            {`${index + 1} / ${total}`}
          </Typography>
          <Box sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 0.75 }}>
            {collapsed && (
              <Typography
                component="span"
                sx={{ fontSize: 13, fontWeight: 600, color: 'text.primary', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                {step.title}
              </Typography>
            )}
            {collapsed && blocked && (
              <Box
                aria-hidden="true"
                sx={{
                  width: 7,
                  height: 7,
                  flexShrink: 0,
                  borderRadius: '50%',
                  bgcolor: 'primary.main',
                  animation: motion ? `${breathe} 1.6s ease-in-out infinite` : 'none',
                }}
              />
            )}
            {collapsed && satisfied && requiresAction(step) && <CheckCircleRounded aria-hidden="true" sx={{ fontSize: 15, color: 'success.main' }} />}
          </Box>
          <Tooltip title={collapsed ? 'Expand' : 'Collapse'}>
            <IconButton
              aria-label={collapsed ? 'Expand the tutorial card' : 'Collapse the tutorial card'}
              aria-expanded={!collapsed}
              onClick={onToggleCollapsed}
            >
              {collapsed ? <UnfoldMore sx={{ fontSize: 16 }} /> : <UnfoldLess sx={{ fontSize: 16 }} />}
            </IconButton>
          </Tooltip>
          <Tooltip title="Skip tutorial (Esc)">
            <IconButton aria-label="Skip tutorial" onClick={() => stopTutorial('dismissed')} sx={{ mr: -0.75 }}>
              <Close sx={{ fontSize: 16 }} />
            </IconButton>
          </Tooltip>
        </Box>
        {!collapsed && (
          <>
            <Typography
              id={titleId}
              component="h2"
              sx={{ fontSize: centered ? 18 : 15, fontWeight: 650, lineHeight: 1.3, mb: 0.75, color: 'text.primary' }}
            >
              {step.title}
            </Typography>
            <Box id={bodyId}>
              <Markdown
                sx={{
                  fontSize: 13,
                  '& blockquote': { color: 'text.primary', fontStyle: 'italic' },
                  '& pre': { my: 1, py: 0.75, px: 1 },
                  '& pre code': { whiteSpace: 'pre-wrap', wordBreak: 'break-all' },
                }}
              >
                {body}
              </Markdown>
            </Box>

            {step.checklist && step.checklist.length > 0 && (
              <Box component="ul" aria-label="To do" sx={{ listStyle: 'none', p: 0, m: 0, mt: 1, display: 'grid', gap: 0.5 }}>
                {step.checklist.map((item) => {
                  let done = false;
                  try {
                    done = item.done(view, ctx);
                  } catch {
                    done = false;
                  }
                  return (
                    <Box
                      component="li"
                      key={item.label}
                      data-done={done ? 'true' : 'false'}
                      sx={{ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 12.5 }}
                    >
                      {done ? (
                        <CheckCircleRounded sx={{ fontSize: 16, color: 'success.main' }} />
                      ) : (
                        <RadioButtonUnchecked sx={{ fontSize: 16, color: 'text.disabled' }} />
                      )}
                      <Box component="span" sx={{ color: done ? 'text.secondary' : 'text.primary', textDecoration: done ? 'line-through' : 'none' }}>
                        {item.label}
                        <Box component="span" sx={visuallyHidden}>
                          {done ? ' (done)' : ' (to do)'}
                        </Box>
                      </Box>
                    </Box>
                  );
                })}
              </Box>
            )}

            {targetMissing && step.onEnter && (
              <StatusRow icon={null}>
                <Box component="span" sx={{ color: 'text.secondary' }}>
                  Can’t see it?
                </Box>
                <Link component="button" type="button" onClick={showStepTarget} sx={linkSx}>
                  Show me
                </Link>
              </StatusRow>
            )}

            {blocked && (
              <StatusRow
                icon={
                  <Box
                    aria-hidden="true"
                    sx={{
                      width: 8,
                      height: 8,
                      borderRadius: '50%',
                      bgcolor: 'primary.main',
                      animation: motion ? `${breathe} 1.6s ease-in-out infinite` : 'none',
                    }}
                  />
                }
              >
                <Box component="span" sx={{ color: 'text.primary', fontWeight: 500 }} data-testid="tutorial-hint">
                  {step.hint ?? 'Do it to continue'}
                </Box>
                <Box component="span" sx={{ flex: 1 }} />
                {step.doIt && (
                  <>
                    <Link component="button" type="button" onClick={() => navigate(doStepForMe)} sx={linkSx}>
                      Do it for me
                    </Link>
                    <Box component="span" aria-hidden="true" sx={{ color: 'text.disabled' }}>
                      ·
                    </Box>
                  </>
                )}
                <Link component="button" type="button" onClick={() => navigate(skipStep)} sx={{ ...linkSx, color: 'text.secondary' }}>
                  Skip this step
                </Link>
              </StatusRow>
            )}

            {satisfied && (requiresAction(step) || step.advanceWhen) && (
              <StatusRow icon={<CheckCircleRounded sx={{ fontSize: 16, color: 'success.main' }} />}>
                <Box
                  component="span"
                  data-testid="tutorial-done"
                  // flex: a long text wraps next to the icon instead of pushing it onto its own line
                  sx={{ flex: '1 1 0', minWidth: 0, color: 'success.main', fontWeight: 600, animation: motion ? `${pop} 200ms ease-out` : 'none' }}
                >
                  {step.doneText ?? 'Done!'}
                </Box>
              </StatusRow>
            )}

            {buttons.length > 0 && (
              <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mt: 1.25 }}>
                {buttons.map((a) => (
                  <Button key={a.id} variant={a.primary ? 'contained' : 'outlined'} color="primary" onClick={() => void runStepAction(a)}>
                    {a.label}
                  </Button>
                ))}
              </Box>
            )}

            {links.length > 0 && (
              <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap', mt: 1 }}>
                {links.map((a: StepAction) => (
                  <Link key={a.id} component="button" type="button" onClick={() => void runStepAction(a)} sx={linkSx}>
                    {a.label}
                  </Link>
                ))}
              </Box>
            )}
          </>
        )}
      </Box>

      <Box
        hidden={collapsed}
        sx={(t) => ({
          display: collapsed ? 'none' : 'flex',
          alignItems: 'center',
          gap: 1,
          px: 2,
          py: 1,
          borderTop: `1px solid ${t.palette.hlg.border}`,
          bgcolor: alpha(t.palette.text.primary, t.palette.mode === 'dark' ? 0.02 : 0.015),
        })}
      >
        <Box sx={{ flex: 1, minWidth: 0 }}>
          {/* Keep / Delete need the room on the last step (and its counter says 13 / 13 anyway) */}
          {finishers.length === 0 && <ProgressDots total={total} index={index} completed={completed} />}
        </Box>
        {isFirst ? (
          <Button color="inherit" onClick={() => stopTutorial('dismissed')} sx={{ color: 'text.secondary' }}>
            No thanks
          </Button>
        ) : (
          <Button color="inherit" onClick={() => navigate(previousStep)} sx={{ color: 'text.secondary' }}>
            Back
          </Button>
        )}
        {finishers.length > 0 ? (
          finishers.map((a) => (
            <Button
              key={a.id}
              variant={a.primary ? 'contained' : 'text'}
              color={a.primary ? 'primary' : 'inherit'}
              onClick={() => void runStepAction(a)}
            >
              {a.label}
            </Button>
          ))
        ) : (
          <Tooltip title={nextEnabled ? '' : 'Do it to continue — or skip this step'}>
            <span>
              <Button ref={nextRef} variant="contained" disabled={!nextEnabled} onClick={() => navigate(nextStep)}>
                {nextLabel}
              </Button>
            </span>
          </Tooltip>
        )}
      </Box>
    </Paper>
  );
}

// ---------------------------------------------------------------------------
// Running tutorial = spotlight + card
// ---------------------------------------------------------------------------

function RunningTutorial() {
  const index = useTutorial((s) => s.index);
  const satisfied = useTutorial((s) => s.satisfied);
  const completedIds = useTutorial((s) => s.completed);
  const graph = useTutorial((s) => s.graph);
  const focusRequest = useTutorial((s) => s.focusRequest);
  const graphs = useStore((s) => s.graphs);
  const selection = useStore((s) => s.selection);
  const server = useStore((s) => s.server);
  // the connect step's commands follow the remembered Windows shell (state/terminalShell.ts): a new view
  // re-renders the card when the user switches it
  const windowsShell = useTerminalShellPref((s) => s.windows);
  // *(M7, zip; spec §11.6)* the connect step's trust sentence follows the launcher's imported agent files (hosted)
  const agentFiles = useLauncher((s) => s.agentFiles);
  // *(halugraph AI, spec §13.17)* the connect step's OpenCode sentence follows /me's `ai` (hosted)
  const meAi = useCloudMe((s) => s.me?.ai);
  const view = useMemo<StoreView>(() => ({ graphs, selection, server }), [graphs, selection, server, windowsShell, agentFiles, meAi]);
  const steps = tutorialSteps();
  const step = steps[index] ?? null;
  const motion = !useMediaQuery('(prefers-reduced-motion: reduce)', { noSsr: true });
  const { rects, keepClear, viewport } = useTargetRects(step, graph);
  const cardRef = useRef<HTMLDivElement>(null);
  const [cardEl, setCardElState] = useState<HTMLDivElement | null>(null);
  const setCardEl = useCallback((el: HTMLDivElement | null) => {
    cardRef.current = el;
    setCardElState(el);
  }, []);
  // collapsed per step: a new step always shows its instructions
  const [collapsedStep, setCollapsedStep] = useState<string | null>(null);
  const collapsed = !!step && collapsedStep === step.id;
  const cardSize = useElementSize(cardEl, [step?.id, satisfied, collapsed]);
  /** Where the card was last placed on this step: it stays there while that spot is still good. */
  const lastPlacement = useRef<{ step: string; placement: CardPlacement; measured: boolean } | null>(null);
  const toastAvoidRef = useRef<Rect[]>([]);
  toastAvoidRef.current = []; // (filled in below when a card is shown)
  useEffect(() => {
    useUi.getState().setToastAvoid(toastAvoidRef.current);
  });
  useEffect(() => () => useUi.getState().setToastAvoid([]), []);
  if (!step) return null;

  const wantsTarget = !!step.target && step.placement !== 'center';
  const targetMissing = !!step.target && rects.length === 0;
  const pad = step.spotlightPadding ?? DEFAULT_SPOTLIGHT_PADDING;
  const holes = rects.map((r) => padRect(r, pad, viewport));
  const anchor = wantsTarget && holes.length > 0 ? holes[0] : null;
  const width = step.placement === 'center' || !anchor ? CENTER_CARD_WIDTH : CARD_WIDTH;
  const size = { width: cardSize?.width || width, height: cardSize?.height || 260 };
  // a little air around the nodes too: their ports stick out of the node box
  const clear = keepClear.map((r) => padRect(r, KEEP_CLEAR_PADDING, viewport));
  // (only a spot chosen for the card's real size: the first one uses a guessed height)
  const last = lastPlacement.current;
  const keep = last && last.step === step.id && last.measured ? last.placement : null;
  const placement = placeCard(anchor, size, viewport, anchor ? (step.placement ?? 'auto') : 'center', { avoid: holes.slice(1), keepClear: clear, keep });
  // a pure function of the inputs above, so writing it during render is safe (a repeated render agrees)
  lastPlacement.current = { step: step.id, placement, measured: !!cardSize?.height };
  // the toast stack keeps clear of the card and the spotlight (setToastAvoid ignores equal lists)
  toastAvoidRef.current = [{ x: placement.left, y: placement.top, width: size.width, height: size.height }, ...holes];
  const dim = step.dim !== false;

  return (
    <Portal>
      <Spotlight holes={holes} dim={dim} motion={motion} />
      <TutorialCard
        step={step}
        index={index}
        total={steps.length}
        view={view}
        graph={graph}
        satisfied={satisfied}
        completedIds={completedIds}
        targetMissing={targetMissing}
        placement={placement}
        motion={motion}
        cardRef={cardRef}
        setCardEl={setCardEl}
        focusRequest={focusRequest}
        collapsed={collapsed}
        onToggleCollapsed={() => setCollapsedStep(collapsed ? null : step.id)}
      />
      <Box role="status" aria-live="polite" sx={visuallyHidden}>
        {`Tutorial step ${index + 1} of ${steps.length}: ${step.title}.${satisfied && requiresAction(step) ? ` ${step.doneText ?? 'Done!'}` : ''}`}
      </Box>
      {/* the union of all targets, for tests and debugging */}
      <Box data-testid="tutorial-anchor" data-rect={JSON.stringify(unionRect(holes))} sx={{ display: 'none' }} />
    </Portal>
  );
}

// ---------------------------------------------------------------------------
// First-visit invitation
// ---------------------------------------------------------------------------

function Invitation() {
  const motion = !useMediaQuery('(prefers-reduced-motion: reduce)', { noSsr: true });
  const titleId = useId();
  return (
    <Portal>
      <Paper
        role="region"
        aria-labelledby={titleId}
        data-testid="tutorial-invitation"
        sx={(t) => ({
          position: 'fixed',
          // centred: the conversation's message box is at the bottom left
          left: 0,
          right: 0,
          mx: 'auto',
          bottom: 36,
          zIndex: cardZ(t),
          width: 330,
          maxWidth: 'calc(100vw - 32px)',
          overflow: 'hidden',
          bgcolor: 'hlg.widget',
          border: `1px solid ${t.palette.hlg.widgetBorder}`,
          borderRadius: 2,
          boxShadow: t.palette.mode === 'dark' ? '0 12px 36px rgba(0,0,0,0.55)' : '0 12px 36px rgba(15,23,42,0.18)',
          animation: motion ? `${pop} 320ms cubic-bezier(.2,.8,.2,1)` : 'none',
          '&::before': { content: '""', display: 'block', height: 3, background: brandBar },
        })}
      >
        <Box sx={{ display: 'flex', gap: 1.5, px: 2, pt: 1.5 }}>
          <Box sx={{ pt: 0.25 }}>
            <Logo size={30} />
          </Box>
          <Box sx={{ minWidth: 0 }}>
            <Typography id={titleId} component="h2" sx={{ fontSize: 14, fontWeight: 650, color: 'text.primary' }}>
              New to halugraph?
            </Typography>
            <Typography variant="body2" sx={{ color: 'text.secondary', mt: 0.25, lineHeight: 1.5 }}>
              Take the 3-minute tour: patch a tiny click counter and let the AI compile it.
            </Typography>
          </Box>
        </Box>
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, px: 2, py: 1.25 }}>
          <Button color="inherit" onClick={dismissInvitation} sx={{ color: 'text.secondary' }}>
            Not now
          </Button>
          <Button variant="contained" onClick={() => startTutorial()}>
            Start the tour
          </Button>
        </Box>
      </Paper>
    </Portal>
  );
}

/** Spotlight + popover overlay and first-visit invitation; renders nothing while idle. */
export function TutorialOverlay() {
  const running = useTutorial((s) => s.status === 'running');
  const invite = useTutorial((s) => s.invite);
  useEffect(() => bootTutorial(), []);
  if (running) return <RunningTutorial />;
  return invite ? <Invitation /> : null;
}
