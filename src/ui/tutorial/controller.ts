/**
 * Tutorial controller: runs the pure engine (engine.ts) against the real app — the UI store, UI
 * events (`saved`, `compileRequested`), the workbench and localStorage — and exposes the state to the
 * overlay through the `useTutorial` zustand store.
 *
 * `startTutorial()` works whether or not the overlay is mounted and waits for the project to load.
 * `bootTutorial()` (called once by the overlay) resumes a tutorial in progress after a reload, shows
 * the first-visit invitation and registers the Esc command.
 */
import { create } from 'zustand';
import { isTextInputTarget } from '../commands/keybindings';
import { registerCommand } from '../commands/registry';
import { onUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { notify } from '../state/ui';
import { workbench } from '../state/workbench';
import { TUTORIAL_GRAPH, scratchGraphName } from './checks';
import {
  IDLE_ENGINE,
  readProgress,
  resumeIndex,
  transition,
  writeProgress,
  PROGRESS_DISMISSED,
  type EngineAction,
  type EngineState,
  type Effect,
  type FinishReason,
  type StepAction,
  type StepEnv,
  type TutorialStep,
} from './engine';
import { discardUntouchedTutorialGraph, ensureTutorialGraph } from './scratch';
import { TUTORIAL_STEPS } from './steps';

/** Pause between meeting a step's requirement and moving on (the card shows "✓ Nice!" meanwhile). */
export const ADVANCE_DELAY_MS = 900;
export const STOP_COMMAND_ID = 'help.stopTutorial';

export interface TutorialState extends EngineState {
  /** Name of the scratch graph (follows renames). */
  graph: string;
  /** Show the first-visit invitation card. */
  invite: boolean;
  /** Increments when the user starts the tutorial: the overlay moves keyboard focus into the card. */
  focusRequest: number;
}

const initialTutorialState = (): TutorialState => ({ ...IDLE_ENGINE, graph: TUTORIAL_GRAPH, invite: false, focusRequest: 0 });

/** Tutorial state for the overlay. */
export const useTutorial = create<TutorialState>()(() => initialTutorialState());

let steps: readonly TutorialStep[] = TUTORIAL_STEPS;
let watchers: Array<() => void> = [];
let advanceTimer: ReturnType<typeof setTimeout> | null = null;
/** Unsubscribe of a start waiting for the project to load. */
let waitingForReady: (() => void) | null = null;
/** The resume / invitation check ran for this page. */
let bootChecked = false;

/** The step list in use. */
export function tutorialSteps(): readonly TutorialStep[] {
  return steps;
}

/** The current step (null while idle). */
export function currentStep(): TutorialStep | null {
  const s = useTutorial.getState();
  return s.status === 'running' ? (steps[s.index] ?? null) : null;
}

/** Handles for step side effects. */
export function stepEnv(): StepEnv {
  return { graph: useTutorial.getState().graph, store: useStore, workbench };
}

function engineOf(s: TutorialState): EngineState {
  return {
    status: s.status,
    index: s.index,
    satisfied: s.satisfied,
    pendingAdvance: s.pendingAdvance,
    completed: s.completed,
    events: s.events,
    entry: s.entry,
  };
}

function clearAdvanceTimer() {
  if (advanceTimer) clearTimeout(advanceTimer);
  advanceTimer = null;
}

/**
 * Run the auto-advance after ADVANCE_DELAY_MS — later while the step holds it for typing (the user is
 * still writing in a text field; checked again every ADVANCE_DELAY_MS until they leave it).
 */
function scheduleAdvance() {
  clearAdvanceTimer();
  advanceTimer = setTimeout(() => {
    advanceTimer = null;
    if (currentStep()?.holdWhileTyping && isTextInputTarget(document.activeElement)) {
      scheduleAdvance();
      return;
    }
    dispatch({ type: 'advanceTimer' });
  }, ADVANCE_DELAY_MS);
}

function uninstallWatchers() {
  for (const off of watchers) off();
  watchers = [];
}

function installWatchers() {
  if (watchers.length > 0) return;
  watchers = [
    useStore.subscribe(() => dispatch({ type: 'check' })),
    onUiEvent('saved', () => dispatch({ type: 'event', name: 'saved' })),
    onUiEvent('compileRequested', () => dispatch({ type: 'event', name: 'compileRequested' })),
    onUiEvent('docRenamed', ({ kind, from, to }) => {
      if (kind === 'graph' && from === useTutorial.getState().graph) useTutorial.setState({ graph: to });
    }),
  ];
}

/** Recreate the scratch graph when it was deleted meanwhile (and give it back its App node). */
function restoreScratchGraph() {
  ensureTutorialGraph(useStore, useTutorial.getState().graph);
}

function runEffect(effect: Effect) {
  switch (effect.type) {
    case 'enter': {
      const step = steps[effect.index];
      if (effect.index > 0) restoreScratchGraph();
      try {
        step?.onEnter?.(stepEnv());
      } catch (e) {
        console.error(`halugraph: tutorial step "${step?.id}" failed to enter`, e);
      }
      break;
    }
    case 'persist':
      writeProgress(effect.progress);
      break;
    case 'scheduleAdvance':
      scheduleAdvance();
      break;
    case 'cancelAdvance':
      clearAdvanceTimer();
      break;
    case 'finished':
      uninstallWatchers();
      if (effect.reason === 'dismissed') discardUntouchedTutorialGraph(useStore, useTutorial.getState().graph);
      break;
  }
}

/** Feed an action to the engine and run its effects. */
export function dispatch(action: EngineAction): void {
  const cur = useTutorial.getState();
  const engine = engineOf(cur);
  const { state, effects } = transition(engine, action, steps, { view: useStore.getState(), ctx: { graph: cur.graph } });
  if (state !== engine) useTutorial.setState(state);
  for (const e of effects) runEffect(e);
}

/** Run `fn` once the project is loaded (now, or when `ready` flips). A newer call replaces a waiting one. */
function whenReady(fn: () => void) {
  waitingForReady?.();
  waitingForReady = null;
  if (useStore.getState().ready) {
    fn();
    return;
  }
  const off = useStore.subscribe((s) => {
    if (!s.ready) return;
    off();
    waitingForReady = null;
    fn();
  });
  waitingForReady = off;
}

function begin(index: number, focus: boolean) {
  const graph = scratchGraphName(useStore.getState().graphs);
  useTutorial.setState((s) => ({ graph, invite: false, focusRequest: focus ? s.focusRequest + 1 : s.focusRequest }));
  if (!ensureTutorialGraph(useStore, graph)) notify(`Could not create the "${graph}" graph for the tutorial.`, 'warning');
  installWatchers();
  dispatch({ type: 'start', index });
}

/**
 * Start (or restart) the tutorial from the first step: creates the scratch graph `tutorial` (with an
 * App node) when missing and opens it. Waits for the project to load when called earlier.
 */
export function startTutorial(index = 0): void {
  useTutorial.setState({ invite: false });
  whenReady(() => begin(index, true));
}

/** Stop the tutorial (no-op when not running). Default reason: dismissed (Esc / ✕). */
export function stopTutorial(reason: FinishReason = 'dismissed'): void {
  waitingForReady?.();
  waitingForReady = null;
  useTutorial.setState({ invite: false });
  if (useTutorial.getState().status === 'running') dispatch({ type: 'stop', reason });
}

/** Next (ignored while the current step's requirement is unmet). */
export function nextStep(): void {
  dispatch({ type: 'next' });
}

/** Back to the previous step. */
export function previousStep(): void {
  dispatch({ type: 'back' });
}

/** "Skip this step". */
export function skipStep(): void {
  dispatch({ type: 'skip' });
}

/** Run the current step's onEnter again ("Show me" when its target is not visible). */
export function showStepTarget(): void {
  const step = currentStep();
  if (!step?.onEnter) return;
  if (useTutorial.getState().index > 0) restoreScratchGraph();
  try {
    step.onEnter(stepEnv());
  } catch (e) {
    console.error('halugraph: tutorial "show me" failed', e);
  }
}

/** "Do it for me": perform the current step's requirement. */
export function doStepForMe(): void {
  const step = currentStep();
  if (!step?.doIt) return;
  restoreScratchGraph();
  try {
    step.doIt(stepEnv());
  } catch (e) {
    notify(`That did not work: ${e instanceof Error ? e.message : String(e)}`, 'error', { title: 'Tutorial' });
  }
}

/** Run a step action (card button / link). Finishing actions close the card first. */
export async function runStepAction(action: StepAction): Promise<void> {
  const env = stepEnv();
  if (action.finish) stopTutorial('done');
  try {
    await action.run(env);
  } catch (e) {
    notify(`${action.label} failed: ${e instanceof Error ? e.message : String(e)}`, 'error', { title: 'Tutorial' });
  }
}

/** "Not now" on the invitation. */
export function dismissInvitation(): void {
  writeProgress(PROGRESS_DISMISSED);
  useTutorial.setState({ invite: false });
}

/** After the project loaded: resume a tutorial in progress, or invite first-time visitors. */
function checkProgressOnLoad() {
  if (bootChecked) return;
  bootChecked = true;
  const s = useTutorial.getState();
  if (s.status === 'running' || waitingForReady) return;
  const progress = readProgress();
  if (progress.kind === 'none') {
    useTutorial.setState({ invite: true });
    return;
  }
  if (progress.kind !== 'step') return;
  const index = resumeIndex(steps, progress.id, useStore.getState(), { graph: scratchGraphName(useStore.getState().graphs) });
  if (index === null) {
    useTutorial.setState({ invite: true });
    return;
  }
  begin(index, false);
}

/**
 * Where Esc may dismiss the tutorial: in the card, on the page body or a panel — not while typing,
 * in a dialog / menu / popup list, or in an editor (the canvas uses Esc to clear its selection).
 */
export function escapeDismisses(active: Element | null): boolean {
  if (!active || active === document.body || active === document.documentElement) return true;
  if (active.closest('[data-tutorial-card]')) return true;
  if (active.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="menubar"], [role="listbox"], [role="tooltip"]')) return false;
  if (isTextInputTarget(active)) return false;
  return !active.closest('[data-tour^="graph:"], [data-tour^="node:"]');
}

/**
 * Install the tutorial's app hooks: the Esc command and the resume / invitation check once the
 * project is loaded. Idempotent per page; returns an uninstall function (the overlay calls it on unmount).
 */
export function bootTutorial(): () => void {
  const offCommand = registerCommand({
    id: STOP_COMMAND_ID,
    title: 'Stop tutorial',
    category: 'Help',
    keys: 'Escape',
    hidden: true,
    when: () => useTutorial.getState().status === 'running' && escapeDismisses(document.activeElement),
    run: () => stopTutorial('dismissed'),
  });
  let offReady: (() => void) | null = null;
  if (useStore.getState().ready) checkProgressOnLoad();
  else {
    offReady = useStore.subscribe((s) => {
      if (!s.ready) return;
      offReady?.();
      offReady = null;
      checkProgressOnLoad();
    });
  }
  return () => {
    offCommand();
    offReady?.();
  };
}

/** Test helper: stop everything and forget all state (steps can be replaced for engine-level tests). */
export function __resetTutorialForTests(customSteps: readonly TutorialStep[] = TUTORIAL_STEPS): void {
  uninstallWatchers();
  clearAdvanceTimer();
  waitingForReady?.();
  waitingForReady = null;
  bootChecked = false;
  steps = customSteps;
  useTutorial.setState(initialTutorialState(), true);
}
