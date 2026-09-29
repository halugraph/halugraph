import type { KeyEventLike } from '../../commands/registry';
import { CANVAS_BINDINGS, NUDGE, NUDGE_BIG, canvasActionForEvent, keepsBrowserDefault } from './keymap';

function ev(key: string, mods: Partial<KeyEventLike> = {}, code = ''): KeyEventLike {
  return { key, code, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods };
}

const linux = (e: KeyEventLike) => canvasActionForEvent(e, false);
const mac = (e: KeyEventLike) => canvasActionForEvent(e, true);

describe('canvasActionForEvent', () => {
  it.each([
    [ev('Delete'), 'delete'],
    [ev('Backspace'), 'delete'],
    [ev('z', { ctrlKey: true }), 'undo'],
    [ev('Z', { ctrlKey: true, shiftKey: true }), 'redo'],
    [ev('y', { ctrlKey: true }), 'redo'],
    [ev('c', { ctrlKey: true }), 'copy'],
    [ev('x', { ctrlKey: true }), 'cut'],
    [ev('v', { ctrlKey: true }), 'paste'],
    [ev('d', { ctrlKey: true }), 'duplicate'],
    [ev('a', { ctrlKey: true }), 'selectAll'],
    [ev(' '), 'quickAdd'],
    [ev('Tab'), 'quickAdd'],
    [ev('F2'), 'rename'],
    [ev('Enter'), 'editAction'],
    [ev('g', { ctrlKey: true }), 'extract'],
    [ev('f'), 'fitView'],
    [ev('F'), 'fitView'],
    [ev('0', { ctrlKey: true }), 'fitView'],
    [ev('Escape'), 'escape'],
  ])('%j → %s (Linux/Windows)', (e, kind) => {
    expect(linux(e)?.kind).toBe(kind);
  });

  it('uses Cmd on macOS', () => {
    expect(mac(ev('z', { metaKey: true }))?.kind).toBe('undo');
    expect(mac(ev('z', { metaKey: true, shiftKey: true }))?.kind).toBe('redo');
    expect(mac(ev('c', { metaKey: true }))?.kind).toBe('copy');
    expect(linux(ev('z', { metaKey: true }))).toBeNull();
  });

  it('nudges with arrows (Shift = big steps)', () => {
    expect(linux(ev('ArrowLeft'))).toEqual({ kind: 'nudge', dx: -NUDGE, dy: 0 });
    expect(linux(ev('ArrowRight'))).toEqual({ kind: 'nudge', dx: NUDGE, dy: 0 });
    expect(linux(ev('ArrowUp'))).toEqual({ kind: 'nudge', dx: 0, dy: -NUDGE });
    expect(linux(ev('ArrowDown'))).toEqual({ kind: 'nudge', dx: 0, dy: NUDGE });
    expect(linux(ev('ArrowLeft', { shiftKey: true }))).toEqual({ kind: 'nudge', dx: -NUDGE_BIG, dy: 0 });
    expect(linux(ev('ArrowDown', { shiftKey: true }))).toEqual({ kind: 'nudge', dx: 0, dy: NUDGE_BIG });
  });

  it('Alt+arrows select the neighbor in that direction', () => {
    expect(linux(ev('ArrowLeft', { altKey: true }))).toEqual({ kind: 'neighbor', dx: -1, dy: 0 });
    expect(linux(ev('ArrowDown', { altKey: true }))).toEqual({ kind: 'neighbor', dx: 0, dy: 1 });
    expect(mac(ev('ArrowUp', { altKey: true }))).toEqual({ kind: 'neighbor', dx: 0, dy: -1 });
  });

  it('requires exact modifiers', () => {
    expect(linux(ev('Delete', { ctrlKey: true }))).toBeNull();
    expect(linux(ev('f', { shiftKey: true }))).toBeNull();
    expect(linux(ev('c'))).toBeNull();
    expect(linux(ev('a', { ctrlKey: true, altKey: true }))).toBeNull();
    expect(linux(ev('Tab', { shiftKey: true }))).toBeNull(); // Shift+Tab keeps moving focus out
    expect(linux(ev('ArrowLeft', { ctrlKey: true }))).toBeNull();
  });

  it('keeps Ctrl+Z as undo on a German keyboard (label wins over physical key)', () => {
    expect(linux(ev('z', { ctrlKey: true }, 'KeyY'))?.kind).toBe('undo');
    expect(linux(ev('y', { ctrlKey: true }, 'KeyZ'))?.kind).toBe('redo');
  });

  it('falls back to the physical key on non-Latin layouts', () => {
    expect(linux(ev('я', { ctrlKey: true }, 'KeyZ'))?.kind).toBe('undo');
    expect(linux(ev('с', { ctrlKey: true }, 'KeyC'))?.kind).toBe('copy');
    expect(linux(ev('а', {}, 'KeyF'))?.kind).toBe('fitView');
    expect(linux(ev('à', { ctrlKey: true }, 'Digit0'))?.kind).toBe('fitView'); // AZERTY
  });

  it('ignores unrelated keys', () => {
    for (const e of [ev('q'), ev('Shift'), ev('Control', { ctrlKey: true }), ev('F5'), ev('s', { ctrlKey: true }), ev('p', { ctrlKey: true, shiftKey: true })]) {
      expect(linux(e)).toBeNull();
    }
  });
});

describe('bindings table', () => {
  it('has no binding that two actions share', () => {
    const seen = new Map<string, string>();
    for (const b of CANVAS_BINDINGS) {
      for (const k of b.keys) {
        expect(seen.has(k.toLowerCase()), k).toBe(false);
        seen.set(k.toLowerCase(), b.action.kind);
      }
    }
  });

  it('keeps the browser default only for clipboard keys', () => {
    expect(keepsBrowserDefault({ kind: 'copy' })).toBe(true);
    expect(keepsBrowserDefault({ kind: 'cut' })).toBe(true);
    expect(keepsBrowserDefault({ kind: 'paste' })).toBe(true);
    expect(keepsBrowserDefault({ kind: 'delete' })).toBe(false);
    expect(keepsBrowserDefault({ kind: 'nudge', dx: 1, dy: 0 })).toBe(false);
  });
});
