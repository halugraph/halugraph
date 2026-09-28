import { COALESCE_WINDOW_MS, MAX_UNDO, recordEdit, redoStep, undoStep, type UndoState } from './history';

const empty = <T>(): UndoState<T> => ({ past: [], future: [], lastEdit: null });

describe('recordEdit', () => {
  it('pushes the previous doc and clears the redo stack', () => {
    const s = recordEdit({ past: ['a'], future: ['z'], lastEdit: null }, 'b', {}, 1000);
    expect(s).toEqual({ past: ['a', 'b'], future: [], lastEdit: null });
  });

  it('coalesces edits with the same key inside the window (sliding)', () => {
    let s = recordEdit(empty<string>(), 'v0', { coalesce: 'type' }, 1000);
    s = recordEdit(s, 'v1', { coalesce: 'type' }, 1000 + COALESCE_WINDOW_MS - 1);
    s = recordEdit(s, 'v2', { coalesce: 'type' }, 1000 + 2 * COALESCE_WINDOW_MS - 2); // window slides
    expect(s.past).toEqual(['v0']);
    expect(s.lastEdit).toEqual({ key: 'type', at: 1000 + 2 * COALESCE_WINDOW_MS - 2 });
  });

  it('does not coalesce after the window elapsed', () => {
    let s = recordEdit(empty<string>(), 'v0', { coalesce: 'k' }, 0);
    s = recordEdit(s, 'v1', { coalesce: 'k' }, COALESCE_WINDOW_MS + 1);
    expect(s.past).toEqual(['v0', 'v1']);
  });

  it('coalesces exactly at the window boundary', () => {
    let s = recordEdit(empty<string>(), 'v0', { coalesce: 'k' }, 0);
    s = recordEdit(s, 'v1', { coalesce: 'k' }, COALESCE_WINDOW_MS);
    expect(s.past).toEqual(['v0']);
  });

  it('does not coalesce different keys or unkeyed edits', () => {
    let s = recordEdit(empty<string>(), 'v0', { coalesce: 'a' }, 0);
    s = recordEdit(s, 'v1', { coalesce: 'b' }, 10);
    s = recordEdit(s, 'v2', {}, 20);
    s = recordEdit(s, 'v3', { coalesce: 'b' }, 30);
    expect(s.past).toEqual(['v0', 'v1', 'v2', 'v3']);
  });

  it('history:false leaves the undo stack but drops redo', () => {
    const s = recordEdit({ past: ['a'], future: ['z'], lastEdit: { key: 'k', at: 0 } }, 'b', { history: false }, 10);
    expect(s.past).toEqual(['a']);
    expect(s.future).toEqual([]);
    expect(s.lastEdit).toEqual({ key: 'k', at: 0 });
  });

  it(`caps the undo stack at ${MAX_UNDO}`, () => {
    let s = empty<number>();
    for (let i = 0; i < MAX_UNDO + 20; i++) s = recordEdit(s, i, {}, i);
    expect(s.past).toHaveLength(MAX_UNDO);
    expect(s.past[0]).toBe(20);
  });
});

describe('undoStep / redoStep', () => {
  it('moves docs between stacks', () => {
    const u = undoStep({ past: ['a', 'b'], future: [], lastEdit: { key: 'k', at: 1 } }, 'c')!;
    expect(u).toEqual({ doc: 'b', state: { past: ['a'], future: ['c'], lastEdit: null } });
    const r = redoStep(u.state, u.doc)!;
    expect(r).toEqual({ doc: 'c', state: { past: ['a', 'b'], future: [], lastEdit: null } });
  });

  it('returns null when there is nothing to undo / redo', () => {
    expect(undoStep(empty<string>(), 'x')).toBeNull();
    expect(redoStep(empty<string>(), 'x')).toBeNull();
  });
});
