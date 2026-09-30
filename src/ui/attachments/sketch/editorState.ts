/**
 * The sketch pad's editor state as a pure reducer: the document with its undo history, the current
 * tool and brush, the selection and the text being typed. Pointer gestures are NOT in here (they run
 * at pointer rate in refs); a finished gesture dispatches one `commit` = one undo step.
 */
import { canRedo, canUndo, createHistory, pushHistory, redoHistory, replacePresent, undoHistory, type History } from './history';
import {
  CHALK,
  INK,
  WIDTHS,
  addStroke,
  createIdSource,
  defaultColorFor,
  fitRect,
  isSketchColor,
  removeStrokes,
  replaceStroke,
  resizeSketch,
  type Paper,
  type Sketch,
  type SketchBackground,
  type TextStroke,
  type Tool,
  type Vec,
} from './model';

export type EraserMode = 'stroke' | 'partial';

/** The text box being typed (a new text, or `id` of the text stroke being edited). */
export interface TextDraft {
  id: string | null;
  at: Vec;
  text: string;
  color: string;
  size: number;
}

export interface EditorState {
  history: History<Sketch>;
  /** The document as last saved / loaded — `present !== saved` means unsaved changes. */
  saved: Sketch;
  tool: Tool;
  color: string;
  /** Index into WIDTHS. */
  widthIndex: number;
  eraserMode: EraserMode;
  /** Rect / ellipse get a soft fill. */
  fill: boolean;
  selection: readonly string[];
  text: TextDraft | null;
  /** The last custom colour picked (shown as an extra swatch). */
  customColor: string | null;
}

export type EditorAction =
  | { type: 'tool'; tool: Tool }
  | { type: 'color'; color: string; custom?: boolean }
  | { type: 'width'; index: number }
  | { type: 'widthStep'; delta: 1 | -1 }
  | { type: 'eraserMode'; mode: EraserMode }
  | { type: 'fill'; fill: boolean }
  /** A finished gesture / edit: one undo step (`amend`: replace the last step instead, e.g. a slider drag). */
  | { type: 'commit'; sketch: Sketch; amend?: boolean; select?: readonly string[] }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'select'; ids: readonly string[] }
  | { type: 'selectAll' }
  | { type: 'deleteSelection' }
  | { type: 'clear' }
  | { type: 'paper'; paper: Paper }
  | { type: 'size'; width: number; height: number }
  | { type: 'background'; background: SketchBackground | null; natural?: { width: number; height: number }; fitPaper?: boolean }
  | { type: 'backgroundOpacity'; opacity: number; amend?: boolean }
  | { type: 'textStart'; draft: TextDraft }
  | { type: 'textChange'; text: string }
  | { type: 'textCommit' }
  | { type: 'textCancel' }
  | { type: 'saved'; sketch?: Sketch };

export function initialEditorState(sketch: Sketch): EditorState {
  return {
    history: createHistory(sketch),
    saved: sketch,
    tool: 'pen',
    color: defaultColorFor(sketch.paper),
    widthIndex: 1,
    eraserMode: 'stroke',
    fill: false,
    selection: [],
    text: null,
    customColor: null,
  };
}

export const currentSketch = (s: EditorState): Sketch => s.history.present;
export const isDirty = (s: EditorState): boolean => s.history.present !== s.saved;
export const canUndoEditor = (s: EditorState): boolean => canUndo(s.history);
export const canRedoEditor = (s: EditorState): boolean => canRedo(s.history);
export const currentWidth = (s: EditorState): number => WIDTHS[s.widthIndex]?.value ?? WIDTHS[1].value;

function commit(state: EditorState, sketch: Sketch, amend = false): EditorState {
  const history = amend ? replacePresent(state.history, sketch) : pushHistory(state.history, sketch);
  if (history === state.history) return state;
  const ids = new Set(sketch.strokes.map((s) => s.id));
  const selection = state.selection.filter((id) => ids.has(id));
  return { ...state, history, selection: selection.length === state.selection.length ? state.selection : selection };
}

/** Keep only selected ids that still exist (after undo / redo). */
function pruneSelection(state: EditorState): EditorState {
  if (state.selection.length === 0) return state;
  const ids = new Set(state.history.present.strokes.map((s) => s.id));
  const selection = state.selection.filter((id) => ids.has(id));
  return selection.length === state.selection.length ? state : { ...state, selection };
}

function clampIndex(i: number): number {
  return Math.max(0, Math.min(WIDTHS.length - 1, Math.round(i)));
}

/** Apply the text draft to the document (empty text removes an edited stroke / adds nothing). */
function commitText(state: EditorState): EditorState {
  const d = state.text;
  if (!d) return state;
  const cleared = { ...state, text: null };
  const sketch = state.history.present;
  const text = d.text.replace(/\s+$/u, '');
  if (d.id) {
    if (text.trim() === '') return commit(cleared, removeStrokes(sketch, [d.id]));
    const old = sketch.strokes.find((s) => s.id === d.id);
    if (!old || old.kind !== 'text') return cleared;
    const next: TextStroke = { ...old, text };
    return old.text === text ? cleared : commit(cleared, replaceStroke(sketch, next));
  }
  if (text.trim() === '') return cleared;
  const id = createIdSource(sketch.strokes)();
  return commit(cleared, addStroke(sketch, { id, kind: 'text', color: d.color, size: d.size, at: d.at, text }));
}

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'tool': {
      if (state.tool === action.tool) return state;
      const base = commitText(state);
      return { ...base, tool: action.tool, selection: action.tool === 'select' ? base.selection : [] };
    }
    case 'color': {
      if (!isSketchColor(action.color)) return state;
      const next = { ...state, color: action.color, ...(action.custom ? { customColor: action.color } : {}) };
      // Recolour the selection (one undo step), like a real drawing app.
      if (state.selection.length > 0) {
        const sel = new Set(state.selection);
        const sketch = state.history.present;
        const strokes = sketch.strokes.map((s) => (sel.has(s.id) && s.color !== action.color ? { ...s, color: action.color } : s));
        if (strokes.some((s, i) => s !== sketch.strokes[i])) return commit(next, { ...sketch, strokes });
      }
      return next.text ? { ...next, text: { ...next.text, color: action.color } } : next;
    }
    case 'width':
      return { ...state, widthIndex: clampIndex(action.index) };
    case 'widthStep':
      return { ...state, widthIndex: clampIndex(state.widthIndex + action.delta) };
    case 'eraserMode':
      return state.eraserMode === action.mode ? state : { ...state, eraserMode: action.mode };
    case 'fill':
      return state.fill === action.fill ? state : { ...state, fill: action.fill };
    case 'commit': {
      const next = commit(state, action.sketch, action.amend);
      return action.select ? { ...next, selection: action.select } : next;
    }
    case 'undo': {
      if (state.text) return { ...state, text: null };
      const history = undoHistory(state.history);
      return history === state.history ? state : pruneSelection({ ...state, history });
    }
    case 'redo': {
      const history = redoHistory(state.history);
      return history === state.history ? state : pruneSelection({ ...state, history });
    }
    case 'select':
      return { ...state, selection: action.ids };
    case 'selectAll':
      return { ...state, tool: 'select', selection: state.history.present.strokes.map((s) => s.id) };
    case 'deleteSelection': {
      if (state.selection.length === 0) return state;
      return { ...commit(state, removeStrokes(state.history.present, state.selection)), selection: [] };
    }
    case 'clear': {
      const sketch = state.history.present;
      if (sketch.strokes.length === 0) return state;
      return { ...commit({ ...state, text: null }, { ...sketch, strokes: [] }), selection: [] };
    }
    case 'paper': {
      const sketch = state.history.present;
      if (sketch.paper === action.paper) return state;
      // Ink and chalk follow the paper (black on white ↔ white on dark), so the drawing stays visible.
      const toDark = action.paper === 'dark';
      const fromDark = sketch.paper === 'dark';
      const swap = toDark ? [INK, CHALK] : fromDark ? [CHALK, INK] : null;
      const strokes = swap ? sketch.strokes.map((s) => (s.color.toLowerCase() === swap[0] ? { ...s, color: swap[1] } : s)) : sketch.strokes;
      const next = commit(state, { ...sketch, paper: action.paper, strokes });
      // Ink on dark paper (or chalk on light paper) would vanish — switch to the paper's default.
      const vanishes = (action.paper === 'dark' && state.color === INK) || (action.paper !== 'dark' && state.color === CHALK);
      return vanishes ? { ...next, color: defaultColorFor(action.paper) } : next;
    }
    case 'size':
      return commit(state, resizeSketch(state.history.present, action.width, action.height));
    case 'background': {
      let sketch = state.history.present;
      if (!action.background) {
        if (!sketch.background) return state;
        const { background: _gone, ...rest } = sketch;
        return commit(state, rest);
      }
      const natural = action.natural ?? { width: action.background.width, height: action.background.height };
      if (action.fitPaper) sketch = resizeSketch(sketch, natural.width, natural.height);
      const rect = fitRect(natural.width, natural.height, sketch.width, sketch.height);
      return commit(state, { ...sketch, background: { ...action.background, ...rect } });
    }
    case 'backgroundOpacity': {
      const sketch = state.history.present;
      if (!sketch.background) return state;
      const opacity = Math.min(1, Math.max(0.05, action.opacity));
      if (opacity === sketch.background.opacity) return state;
      return commit(state, { ...sketch, background: { ...sketch.background, opacity } }, action.amend);
    }
    case 'textStart': {
      const base = commitText(state);
      return { ...base, text: action.draft, selection: [] };
    }
    case 'textChange':
      return state.text ? { ...state, text: { ...state.text, text: action.text } } : state;
    case 'textCommit':
      return commitText(state);
    case 'textCancel':
      return state.text ? { ...state, text: null } : state;
    case 'saved':
      return { ...state, saved: action.sketch ?? state.history.present };
  }
}
