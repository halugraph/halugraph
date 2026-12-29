/**
 * Tutorial engine (spec §7.8) — pure: step model, progress persistence and a reducer.
 *
 * `transition(state, action, steps, env)` returns the next state plus a list of effects (enter a
 * step, persist progress, schedule / cancel the auto-advance, finished). The controller
 * (controller.ts) executes the effects against the real store / workbench / localStorage; tests drive
 * the reducer directly.
 *
 * Progress is persisted in localStorage `halugraph.tutorial.v1` as `done`, `dismissed` or the id of
 * the current step, so a reload resumes where the user was. *(M7)* Per user in the cloud (`scopedKey`,
 * spec §13.6).
 */
import type { AppStore, Store } from '../state/store';
import { scopedKey } from '../state/storageScope';
import type { Workbench } from '../state/workbench';

export const PROGRESS_KEY = 'halugraph.tutorial.v1';
export const PROGRESS_DONE = 'done';
export const PROGRESS_DISMISSED = 'dismissed';

export type Progress = { kind: 'none' } | { kind: 'done' } | { kind: 'dismissed' } | { kind: 'step'; id: string };
export type FinishReason = 'done' | 'dismissed';

/** The part of the UI store the predicates look at. */
export type StoreView = Pick<Store, 'graphs' | 'selection' | 'server'>;

/** What predicates and targets know besides the store: the scratch graph's name. */
export interface StepContext {
  graph: string;
}

/** Counts of UI events since the current step was entered. */
export interface StepEvents {
  saved: number;
  compileRequested: number;
}
export type TutorialEventName = keyof StepEvents;
export const NO_EVENTS: StepEvents = Object.freeze({ saved: 0, compileRequested: 0 });

/** Handles for step side effects (onEnter, actions, "Do it for me"). */
export interface StepEnv extends StepContext {
  store: Pick<AppStore, 'getState'>;
  workbench: Workbench;
}

/** Where a target lookup happens. */
export interface TargetContext extends StepContext {
  state: StoreView;
  doc: Document;
}

/**
 * A spotlight target: a `data-tour` id (`"library"`), several of them, or a function returning
 * elements. The first target anchors the popover card; every target gets a cutout.
 */
export type TargetSpec = string | readonly string[] | ((ctx: TargetContext) => Element | readonly Element[] | null);

export type Placement = 'auto' | 'right' | 'left' | 'top' | 'bottom' | 'center';

export interface ChecklistItem {
  label: string;
  done(state: StoreView, ctx: StepContext): boolean;
}

export interface StepAction {
  id: string;
  label: string;
  run(env: StepEnv): void | Promise<void>;
  /** 'button' (default) or a quiet text link. */
  variant?: 'button' | 'link';
  /** The main call to action (contained button). */
  primary?: boolean;
  /** Finish the tutorial (as done) after running; the card then has no Next/Finish button of its own. */
  finish?: boolean;
  /** *(chat first)* With `finish`: the user stays in the view the guide showed. */
  keepView?: true;
  /** Show the action only when this holds (default: always). */
  visible?(state: StoreView, ctx: StepContext): boolean;
}

export interface TutorialStep {
  id: string;
  title: string;
  /** Markdown; a function for text that depends on the project (e.g. its folder). */
  body: string | ((state: StoreView, ctx: StepContext) => string);
  target?: TargetSpec;
  /**
   * What the card must not cover although it is not spotlighted — e.g. the canvas nodes the user is
   * wiring (the card otherwise sits in a corner of the canvas).
   */
  keepClear?: TargetSpec;
  /** Scroll the first target into view inside its scroll container (e.g. the Inspector's action field). */
  revealTarget?: boolean;
  /**
   * Scroll this element into view inside its scroll container once (e.g. the Library row of the type
   * to add); used when the first target is not the one to reveal. Never the canvas.
   */
  reveal?: TargetSpec;
  /** Preferred side of the card relative to the target (default 'auto'); 'center' = no anchor. */
  placement?: Placement;
  /** Extra px around the target's cutout (default 6). */
  spotlightPadding?: number;
  /** Dim the rest of the UI (default true). */
  dim?: boolean;
  /** Runs when the step is entered (open a graph, show a panel …). Also "Show me" in the card. */
  onEnter?(env: StepEnv): void;
  /** The step's requirement; re-evaluated on every store change and UI event. */
  advanceWhen?(state: StoreView, events: StepEvents, ctx: StepContext): boolean;
  /** Several requirements shown as a checklist (all must be met). */
  checklist?: ChecklistItem[];
  /** Next is enabled before the requirement is met (default false for steps with a requirement). */
  allowNext?: boolean;
  /** Go on by itself when the requirement becomes met (default true). */
  autoAdvance?: boolean;
  /**
   * Hold the auto-advance while keyboard focus is in a text field (the user is still writing); it
   * happens once they leave the field, or with Next.
   */
  holdWhileTyping?: boolean;
  /**
   * *(chat first)* The step only waits for its requirement: met, it goes on at once, and a step whose requirement is
   * already met is never entered.
   */
  skipIfMet?: boolean;
  /** On resume after a reload, come back to this step when its requirement is no longer met. */
  rewindOnResume?: boolean;
  /** Shown while the requirement is unmet (default "Do it to continue"). */
  hint?: string;
  /** Shown once the requirement is met. */
  doneText?: string;
  /** Extra buttons / links in the card. */
  actions?: StepAction[];
  /** "Do it for me": performs the step's requirement. */
  doIt?(env: StepEnv): void;
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // access itself can throw (blocked cookies / sandboxed frames)
  }
}

/** Parse a stored progress value. */
export function parseProgress(raw: string | null): Progress {
  const v = (raw ?? '').trim();
  if (v === '') return { kind: 'none' };
  if (v === PROGRESS_DONE) return { kind: 'done' };
  if (v === PROGRESS_DISMISSED) return { kind: 'dismissed' };
  return { kind: 'step', id: v };
}

/** Read the persisted progress (none when unset or storage is unavailable). */
export function readProgress(storage: StorageLike | null = defaultStorage()): Progress {
  if (!storage) return { kind: 'none' };
  try {
    return parseProgress(storage.getItem(scopedKey(PROGRESS_KEY)));
  } catch {
    return { kind: 'none' };
  }
}

/** Persist `done`, `dismissed` or a step id. False when storage is unavailable. */
export function writeProgress(value: string, storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(scopedKey(PROGRESS_KEY), value);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Predicates
// ---------------------------------------------------------------------------

/** The step has a requirement that blocks Next until it is met (or skipped). */
export function requiresAction(step: TutorialStep): boolean {
  return (!!step.advanceWhen || (step.checklist?.length ?? 0) > 0) && !step.allowNext;
}

/** Whether Next is enabled. */
export function canGoNext(step: TutorialStep, satisfied: boolean): boolean {
  return !requiresAction(step) || satisfied;
}

/** Evaluate a step's requirement (checklist: every item). Steps without one are never "satisfied"; a throwing predicate counts as unmet. */
export function isSatisfied(step: TutorialStep, view: StoreView, events: StepEvents, ctx: StepContext): boolean {
  try {
    if (step.checklist && step.checklist.length > 0) return step.checklist.every((item) => item.done(view, ctx));
    return step.advanceWhen ? step.advanceWhen(view, events, ctx) : false;
  } catch {
    return false;
  }
}

/**
 * Where to resume after a reload: the stored step, or an earlier `rewindOnResume` step whose result
 * is gone (e.g. the unsaved scratch graph was lost with the page). Null for unknown ids.
 */
export function resumeIndex(steps: readonly TutorialStep[], id: string, view: StoreView, ctx: StepContext): number | null {
  const idx = steps.findIndex((s) => s.id === id);
  if (idx < 0) return null;
  for (let i = 0; i < idx; i++) {
    if (steps[i].rewindOnResume && !isSatisfied(steps[i], view, NO_EVENTS, ctx)) return i;
  }
  return idx;
}

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

export interface EngineState {
  status: 'idle' | 'running';
  index: number;
  /** The current step's requirement is met (or was met earlier in this session). */
  satisfied: boolean;
  /** The requirement was just met; the auto-advance timer is running. */
  pendingAdvance: boolean;
  /** Ids of steps completed in this session (Back/Next keep them completed). */
  completed: readonly string[];
  events: StepEvents;
  /** Increments on every step entry. */
  entry: number;
}

export const IDLE_ENGINE: EngineState = Object.freeze({
  status: 'idle',
  index: 0,
  satisfied: false,
  pendingAdvance: false,
  completed: Object.freeze([]) as readonly string[],
  events: NO_EVENTS,
  entry: 0,
});

export type EngineAction =
  | { type: 'start'; index?: number }
  | { type: 'goto'; index: number }
  | { type: 'next' }
  | { type: 'back' }
  | { type: 'skip' }
  | { type: 'stop'; reason: FinishReason }
  | { type: 'event'; name: TutorialEventName }
  /** The store changed: re-evaluate the current requirement. */
  | { type: 'check' }
  /** The auto-advance pause is over. */
  | { type: 'advanceTimer' };

export type Effect =
  | { type: 'enter'; index: number }
  | { type: 'persist'; progress: string }
  | { type: 'scheduleAdvance' }
  | { type: 'cancelAdvance' }
  | { type: 'finished'; reason: FinishReason };

export interface TransitionEnv {
  view: StoreView;
  ctx: StepContext;
}

export interface TransitionResult {
  state: EngineState;
  effects: Effect[];
}

const same = (state: EngineState): TransitionResult => ({ state, effects: [] });

function clampIndex(index: number, steps: readonly TutorialStep[]): number {
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(steps.length - 1, Math.trunc(index)));
}

function enter(state: EngineState, target: number, steps: readonly TutorialStep[], env: TransitionEnv): TransitionResult {
  let index = target;
  while (index < steps.length - 1 && steps[index].skipIfMet && isSatisfied(steps[index], env.view, NO_EVENTS, env.ctx)) index += 1;
  const step = steps[index];
  const already = state.completed.includes(step.id);
  const satisfied = already || isSatisfied(step, env.view, NO_EVENTS, env.ctx);
  return {
    state: {
      status: 'running',
      index,
      satisfied,
      pendingAdvance: false,
      completed: satisfied && !already ? [...state.completed, step.id] : state.completed,
      events: NO_EVENTS,
      entry: state.entry + 1,
    },
    effects: [{ type: 'cancelAdvance' }, { type: 'enter', index }, { type: 'persist', progress: step.id }],
  };
}

function finish(state: EngineState, reason: FinishReason): TransitionResult {
  return {
    state: { ...IDLE_ENGINE, entry: state.entry },
    effects: [{ type: 'cancelAdvance' }, { type: 'persist', progress: reason }, { type: 'finished', reason }],
  };
}

function forward(state: EngineState, steps: readonly TutorialStep[], env: TransitionEnv): TransitionResult {
  return state.index >= steps.length - 1 ? finish(state, 'done') : enter(state, state.index + 1, steps, env);
}

/** Re-evaluate the current step with `events`. */
function recheck(state: EngineState, events: StepEvents, steps: readonly TutorialStep[], env: TransitionEnv): TransitionResult {
  const step = steps[state.index];
  const base = events === state.events ? state : { ...state, events };
  if (!step || (state.satisfied && !state.pendingAdvance)) return { state: base, effects: [] };
  const sat = isSatisfied(step, env.view, events, env.ctx);
  if (sat && !state.satisfied) {
    if (step.skipIfMet) return forward({ ...base, completed: [...state.completed, step.id] }, steps, env);
    const auto = step.autoAdvance !== false;
    return {
      state: { ...base, satisfied: true, pendingAdvance: auto, completed: [...state.completed, step.id] },
      effects: auto ? [{ type: 'scheduleAdvance' }] : [],
    };
  }
  if (!sat && state.pendingAdvance) {
    return {
      state: { ...base, satisfied: false, pendingAdvance: false, completed: state.completed.filter((id) => id !== step.id) },
      effects: [{ type: 'cancelAdvance' }],
    };
  }
  return { state: base, effects: [] };
}

/** The tutorial reducer: next state + effects for the controller. Unchanged state keeps its identity. */
export function transition(state: EngineState, action: EngineAction, steps: readonly TutorialStep[], env: TransitionEnv): TransitionResult {
  if (steps.length === 0) return same(state);
  if (action.type === 'start') {
    const fresh: EngineState = { ...IDLE_ENGINE, entry: state.entry };
    return enter(fresh, clampIndex(action.index ?? 0, steps), steps, env);
  }
  if (state.status !== 'running') return same(state);
  const step = steps[state.index];
  switch (action.type) {
    case 'goto':
      return enter(state, clampIndex(action.index, steps), steps, env);
    case 'next':
      return canGoNext(step, state.satisfied) ? forward(state, steps, env) : same(state);
    case 'skip':
      return forward(state, steps, env);
    case 'back': {
      const index = steps.slice(0, state.index).findLastIndex((s) => !s.skipIfMet);
      return index < 0 ? same(state) : enter(state, index, steps, env);
    }
    case 'stop':
      return finish(state, action.reason);
    case 'advanceTimer':
      return state.pendingAdvance ? forward({ ...state, pendingAdvance: false }, steps, env) : same(state);
    case 'event':
      return recheck(state, { ...state.events, [action.name]: state.events[action.name] + 1 }, steps, env);
    case 'check':
      return recheck(state, state.events, steps, env);
  }
}
