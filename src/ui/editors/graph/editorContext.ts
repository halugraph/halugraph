/**
 * Per-editor context: the graph name, a small per-editor store for transient UI state that node
 * components subscribe to selectively (inline editing, reveal pulse, bulk-rewire pickup), and a few
 * callbacks the canvas provides to its nodes.
 */
import { createContext, useContext } from 'react';
import { useStore as useZustand } from 'zustand';
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { GraphDoc, PortRef } from '../../../shared';

/** The inline name + description editor of one port (spec §7.3 custom ports). */
export interface PortEditorRequest extends PortRef {
  /** The port was just added by a click on `+`: Esc removes it, confirming amends the add (one undo step). */
  fresh: boolean;
  /** The graph doc right after the port was added (fresh only): Esc undoes the add while it is still current. */
  addedDoc?: GraphDoc;
}

export interface EditorUiState {
  /** Node whose action (comment: text) is being edited inline. */
  editing: string | null;
  /** graph-input / graph-output node whose port name is being edited inline. */
  editingPort: string | null;
  /** Node showing the reveal highlight pulse. */
  pulse: string | null;
  /** *(graphs by default)* Nodes that just changed on disk: they glow for a moment. */
  glow: ReadonlySet<string>;
  /** Port whose wires a bulk rewire is carrying. */
  pickedUp: PortRef | null;
  /** Port whose name + description are being edited inline. */
  portEditor: PortEditorRequest | null;
  /** Port just created by `+` (it pulses; F2 edits it while its node stays selected). */
  freshPort: PortRef | null;
  /** *(M3)* Node under a drag of OS files (dropping attaches them to it; spec §12 Canvas). */
  fileDrop: string | null;
  /** *(by touch)* The last press on this canvas was a finger's (touch.ts `isTouch` adds the phone form). */
  touch: boolean;
  /** *(by touch)* What the Connect sheet starts from; `port` null: the node's first output. */
  connect: { node: string; port: PortRef | null } | null;
}

export const NO_NODES: ReadonlySet<string> = new Set();

/** Whether the device's main pointer is a finger. */
export const coarsePointer = (): boolean => typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

/** A fresh per-editor UI store. */
export function createEditorUiStore(): StoreApi<EditorUiState> {
  return createStore<EditorUiState>()(() => ({ editing: null, editingPort: null, pulse: null, glow: NO_NODES, pickedUp: null, portEditor: null, freshPort: null, fileDrop: null, touch: coarsePointer(), connect: null }));
}

export interface GraphEditorContextValue {
  graph: string;
  ui: StoreApi<EditorUiState>;
  /** Give keyboard focus back to the canvas (after inline editing). */
  focusCanvas(): void;
}

export const GraphEditorContext = createContext<GraphEditorContextValue | null>(null);

const fallbackUi = createEditorUiStore();
const FALLBACK: GraphEditorContextValue = { graph: '', ui: fallbackUi, focusCanvas: () => {} };

/** The editor context (a harmless fallback outside an editor, e.g. in isolated tests). */
export function useGraphEditor(): GraphEditorContextValue {
  return useContext(GraphEditorContext) ?? FALLBACK;
}

/** Select from the per-editor UI store (return primitives or stable values). */
export function useEditorUi<T>(selector: (s: EditorUiState) => T): T {
  const { ui } = useGraphEditor();
  return useZustand(ui, selector);
}

/** The class of a node that is marked for a moment: revealed, or just changed on disk. Empty for any other. */
export function useNodeMark(id: string): '' | 'hlg-pulse' | 'hlg-glow' {
  return useEditorUi((s) => (s.pulse === id ? 'hlg-pulse' : s.glow.has(id) ? 'hlg-glow' : ''));
}
