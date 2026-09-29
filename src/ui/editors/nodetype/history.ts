/**
 * Undo / redo for node type edits made in the node type editor. The store keeps undo history for
 * graphs only, so the editor keeps its own stacks here (per type name, surviving tab switches),
 * using the same pure helpers and coalescing rules as graphs (state/history.ts): typing in one field
 * within 500 ms is one step.
 *
 * All edits of the editor go through `editNodeType` → `store.updateNodeType`.
 */
import { create } from 'zustand';
import type { NodeTypeDef } from '../../../shared/types';
import { deepEqual } from '../../state/equal';
import { onUiEvent } from '../../state/events';
import { recordEdit, redoStep, undoStep, type EditOptions, type UndoState } from '../../state/history';
import { useStore } from '../../state/store';

interface Stack extends UndoState<NodeTypeDef> {
  /** The doc this module produced last; a different current doc means an external change. */
  current: NodeTypeDef;
}

interface HistoryState {
  stacks: Record<string, Stack>;
}

/** Reactive undo stacks (for enabling Undo / Redo buttons). */
export const useNodeTypeHistory = create<HistoryState>()(() => ({ stacks: {} }));

function getStack(name: string): Stack | undefined {
  const s = useNodeTypeHistory.getState().stacks;
  return Object.prototype.hasOwnProperty.call(s, name) ? s[name] : undefined;
}

function setStack(name: string, stack: Stack | null) {
  useNodeTypeHistory.setState((st) => {
    const { [name]: _old, ...rest } = st.stacks;
    return { stacks: stack ? { ...rest, [name]: stack } : rest };
  });
}

/** The stack with an external change (e.g. reload from disk) recorded as its own undo step. */
function reconciled(stack: Stack, doc: NodeTypeDef): Stack {
  if (stack.current === doc || deepEqual(stack.current, doc)) return stack;
  return { ...stack, past: [...stack.past, stack.current], future: [], lastEdit: null, current: doc };
}

/**
 * Apply `fn` to the node type `name` through the store and record an undo step (edits sharing
 * `opts.coalesce` within the coalescing window merge). Returns false when the type does not exist
 * or nothing changed.
 */
export function editNodeType(name: string, fn: (d: NodeTypeDef) => NodeTypeDef, opts: EditOptions = {}, now: number = Date.now()): boolean {
  const entry = useStore.getState().nodeTypes[name];
  if (!entry) return false;
  const prev = entry.doc;
  const next = fn(prev);
  if (next === prev || deepEqual(next, prev)) return false;
  const base: Stack = getStack(name) ? reconciled(getStack(name)!, prev) : { past: [], future: [], lastEdit: null, current: prev };
  const undo = recordEdit(base, prev, opts, now);
  useStore.getState().updateNodeType(name, () => next);
  setStack(name, { ...undo, current: next });
  return true;
}

/** Undo the last edit of `name`. Returns false when there is nothing to undo. */
export function undoNodeType(name: string): boolean {
  const entry = useStore.getState().nodeTypes[name];
  const stack = getStack(name);
  if (!entry || !stack) return false;
  const cur = reconciled(stack, entry.doc);
  const step = undoStep(cur, entry.doc);
  if (!step) return false;
  useStore.getState().updateNodeType(name, () => step.doc);
  setStack(name, { ...step.state, current: step.doc });
  return true;
}

/** Redo the last undone edit of `name`. Returns false when there is nothing to redo. */
export function redoNodeType(name: string): boolean {
  const entry = useStore.getState().nodeTypes[name];
  const stack = getStack(name);
  if (!entry || !stack) return false;
  if (!(stack.current === entry.doc || deepEqual(stack.current, entry.doc))) return false; // changed elsewhere: redo is stale
  const step = redoStep(stack, entry.doc);
  if (!step) return false;
  useStore.getState().updateNodeType(name, () => step.doc);
  setStack(name, { ...step.state, current: step.doc });
  return true;
}

/** True when `name` has something to undo (including an external change after an edit). */
export function canUndoNodeType(name: string): boolean {
  const stack = getStack(name);
  const entry = useStore.getState().nodeTypes[name];
  if (!stack || !entry) return false;
  return stack.past.length > 0 || !deepEqual(stack.current, entry.doc);
}

/** True when `name` has something to redo. */
export function canRedoNodeType(name: string): boolean {
  const stack = getStack(name);
  return !!stack && stack.future.length > 0;
}

let syncRefs = 0;
let syncOff: (() => void) | null = null;

/**
 * Keep stacks in sync with renames (moved) and removals (dropped). Reference-counted: safe to call
 * from every mounted editor. Returns an uninstall function.
 */
export function installNodeTypeHistorySync(): () => void {
  syncRefs++;
  if (!syncOff) {
    const offRename = onUiEvent('docRenamed', ({ kind, from, to }) => {
      if (kind !== 'node') return;
      const stack = getStack(from);
      setStack(from, null);
      if (stack) setStack(to, stack);
    });
    const offRemove = onUiEvent('docRemoved', ({ kind, name }) => {
      if (kind === 'node') setStack(name, null);
    });
    syncOff = () => {
      offRename();
      offRemove();
    };
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    syncRefs--;
    if (syncRefs === 0 && syncOff) {
      syncOff();
      syncOff = null;
    }
  };
}

/** Test helper: forget every stack. */
export function __resetNodeTypeHistoryForTests(): void {
  useNodeTypeHistory.setState({ stacks: {} }, true);
}
