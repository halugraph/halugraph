/** Keys of the drawing (docs/spec.md §15.7), matched like the canvas keys of a graph. */
import { IS_MAC, matchKeybinding, parseKeybinding, type KeyEventLike } from '../../../commands/registry';

export type AttoAction =
  | { kind: 'move'; by: 1 | -1 }
  | { kind: 'in' | 'out' | 'first' | 'last' | 'open' | 'tab' | 'up' | 'tree' | 'need' | 'use' | 'text' | 'fit' | 'clear' | 'readOnly' }
  | { kind: 'error' | 'change'; by: 1 | -1 }
  | { kind: 'pan'; dx: number; dy: number };

const PAN = 80;
/** In match order; the shortcuts dialog and the guide list the same keys. */
export const ATTO_BINDINGS: readonly { keys: string[]; action: AttoAction }[] = [
  { keys: ['Alt+Left'], action: { kind: 'pan', dx: PAN, dy: 0 } },
  { keys: ['Alt+Right'], action: { kind: 'pan', dx: -PAN, dy: 0 } },
  { keys: ['Alt+Up'], action: { kind: 'pan', dx: 0, dy: PAN } },
  { keys: ['Alt+Down'], action: { kind: 'pan', dx: 0, dy: -PAN } },
  { keys: ['Ctrl+Down'], action: { kind: 'tab' } },
  { keys: ['Ctrl+Up'], action: { kind: 'up' } },
  { keys: ['Down'], action: { kind: 'move', by: 1 } },
  { keys: ['Up'], action: { kind: 'move', by: -1 } },
  { keys: ['Right'], action: { kind: 'in' } },
  { keys: ['Left'], action: { kind: 'out' } },
  { keys: ['Home'], action: { kind: 'first' } },
  { keys: ['End'], action: { kind: 'last' } },
  { keys: ['Enter'], action: { kind: 'open' } },
  { keys: ['Space'], action: { kind: 'tree' } },
  { keys: ['Shift+E'], action: { kind: 'error', by: -1 } },
  { keys: ['E'], action: { kind: 'error', by: 1 } },
  { keys: ['Shift+C'], action: { kind: 'change', by: -1 } },
  { keys: ['C'], action: { kind: 'change', by: 1 } },
  { keys: ['N'], action: { kind: 'need' } },
  { keys: ['U'], action: { kind: 'use' } },
  { keys: ['T'], action: { kind: 'text' } },
  { keys: ['F', 'Ctrl+0'], action: { kind: 'fit' } },
  { keys: ['Escape'], action: { kind: 'clear' } },
  { keys: ['Delete', 'Backspace', 'F2'], action: { kind: 'readOnly' } },
];
const parsed = ATTO_BINDINGS.flatMap((b) => b.keys.flatMap((k) => parseKeybinding(k) ?? []).map((binding) => ({ binding, action: b.action })));

export function attoActionFor(e: KeyEventLike): AttoAction | null {
  const hit = parsed.find((p) => matchKeybinding(p.binding, e, IS_MAC));
  if (hit) return hit.action;
  // any other letter is typing, which a graph would take for an edit
  return e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey ? { kind: 'readOnly' } : null;
}
