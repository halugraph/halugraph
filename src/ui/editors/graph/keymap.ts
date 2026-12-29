/**
 * Canvas keyboard map (spec §7.3, canvas focused). Matching goes through the command registry's
 * `parseKeybinding` + `matchKeybinding`, so Cmd on macOS and non-Latin / QWERTZ layouts behave like
 * the global shortcuts.
 */
import { matchKeybinding, parseKeybinding, type KeyEventLike, type Keybinding } from '../../commands/registry';

export type CanvasAction =
  | { kind: 'delete' }
  | { kind: 'undo' }
  | { kind: 'redo' }
  | { kind: 'copy' }
  | { kind: 'cut' }
  | { kind: 'paste' }
  | { kind: 'duplicate' }
  | { kind: 'selectAll' }
  | { kind: 'quickAdd' }
  | { kind: 'rename' }
  | { kind: 'editAction' }
  | { kind: 'extract' }
  /** *(graphs by default)* Open the graph the selected subgraph node calls; go to the graph that calls this one. */
  | { kind: 'openSubgraph' }
  | { kind: 'up' }
  | { kind: 'fitView' }
  | { kind: 'escape' }
  | { kind: 'nudge'; dx: number; dy: number }
  /** Select the nearest node in a direction (keyboard navigation). */
  | { kind: 'neighbor'; dx: number; dy: number };

export type CanvasActionKind = CanvasAction['kind'];

/** Nudge distances (px). */
export const NUDGE = 10;
export const NUDGE_BIG = 50;

/** The canvas bindings, in match order (displayed in the shortcuts overlay and the palette). */
export const CANVAS_BINDINGS: ReadonlyArray<{ keys: string[]; action: CanvasAction }> = [
  { keys: ['Delete', 'Backspace'], action: { kind: 'delete' } },
  { keys: ['Ctrl+Z'], action: { kind: 'undo' } },
  { keys: ['Ctrl+Shift+Z', 'Ctrl+Y'], action: { kind: 'redo' } },
  { keys: ['Ctrl+C'], action: { kind: 'copy' } },
  { keys: ['Ctrl+X'], action: { kind: 'cut' } },
  { keys: ['Ctrl+V'], action: { kind: 'paste' } },
  { keys: ['Ctrl+D'], action: { kind: 'duplicate' } },
  { keys: ['Ctrl+A'], action: { kind: 'selectAll' } },
  { keys: ['Space', 'Tab'], action: { kind: 'quickAdd' } },
  { keys: ['F2'], action: { kind: 'rename' } },
  { keys: ['Enter'], action: { kind: 'editAction' } },
  { keys: ['Ctrl+G'], action: { kind: 'extract' } },
  { keys: ['Ctrl+Down'], action: { kind: 'openSubgraph' } },
  { keys: ['Ctrl+Up'], action: { kind: 'up' } },
  { keys: ['F', 'Ctrl+0'], action: { kind: 'fitView' } },
  { keys: ['Escape'], action: { kind: 'escape' } },
  { keys: ['Left'], action: { kind: 'nudge', dx: -NUDGE, dy: 0 } },
  { keys: ['Right'], action: { kind: 'nudge', dx: NUDGE, dy: 0 } },
  { keys: ['Up'], action: { kind: 'nudge', dx: 0, dy: -NUDGE } },
  { keys: ['Down'], action: { kind: 'nudge', dx: 0, dy: NUDGE } },
  { keys: ['Shift+Left'], action: { kind: 'nudge', dx: -NUDGE_BIG, dy: 0 } },
  { keys: ['Shift+Right'], action: { kind: 'nudge', dx: NUDGE_BIG, dy: 0 } },
  { keys: ['Shift+Up'], action: { kind: 'nudge', dx: 0, dy: -NUDGE_BIG } },
  { keys: ['Shift+Down'], action: { kind: 'nudge', dx: 0, dy: NUDGE_BIG } },
  { keys: ['Alt+Left'], action: { kind: 'neighbor', dx: -1, dy: 0 } },
  { keys: ['Alt+Right'], action: { kind: 'neighbor', dx: 1, dy: 0 } },
  { keys: ['Alt+Up'], action: { kind: 'neighbor', dx: 0, dy: -1 } },
  { keys: ['Alt+Down'], action: { kind: 'neighbor', dx: 0, dy: 1 } },
];

const PARSED: ReadonlyArray<{ bindings: Keybinding[]; action: CanvasAction }> = CANVAS_BINDINGS.map((b) => ({
  bindings: b.keys.map((k) => {
    const parsed = parseKeybinding(k);
    if (!parsed) throw new Error(`invalid canvas keybinding ${k}`);
    return parsed;
  }),
  action: b.action,
}));

/** The canvas action for a keydown, or null when the key is not a canvas key. */
export function canvasActionForEvent(e: KeyEventLike, isMac: boolean): CanvasAction | null {
  for (const { bindings, action } of PARSED) {
    if (bindings.some((b) => matchKeybinding(b, e, isMac))) return action;
  }
  return null;
}

/**
 * Keys whose browser default must survive: copy / cut / paste fire the ClipboardEvents we use to
 * talk to the system clipboard without a permission prompt.
 */
export function keepsBrowserDefault(action: CanvasAction): boolean {
  return action.kind === 'copy' || action.kind === 'cut' || action.kind === 'paste';
}
