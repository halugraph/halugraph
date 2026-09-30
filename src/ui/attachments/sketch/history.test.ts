import { MAX_UNDO, canRedo, canUndo, createHistory, pushHistory, redoHistory, replacePresent, undoHistory } from './history';

describe('sketch history', () => {
  it('push / undo / redo', () => {
    let h = createHistory('a');
    expect(canUndo(h)).toBe(false);
    h = pushHistory(h, 'b');
    h = pushHistory(h, 'c');
    expect(h.present).toBe('c');
    h = undoHistory(h);
    expect(h.present).toBe('b');
    expect(canRedo(h)).toBe(true);
    h = redoHistory(h);
    expect(h.present).toBe('c');
    h = undoHistory(undoHistory(h));
    expect(h.present).toBe('a');
    expect(undoHistory(h)).toBe(h);
    h = redoHistory(h);
    h = pushHistory(h, 'x');
    expect(canRedo(h)).toBe(false);
    expect(redoHistory(h)).toBe(h);
    expect(h.past).toEqual(['a', 'b']);
  });

  it('pushing the present is a no-op; replacePresent keeps the step count', () => {
    const h = pushHistory(createHistory('a'), 'b');
    expect(pushHistory(h, 'b')).toBe(h);
    const r = replacePresent(h, 'B');
    expect(r.past).toBe(h.past);
    expect(r.present).toBe('B');
    expect(replacePresent(r, 'B')).toBe(r);
  });

  it('drops the oldest steps beyond the limit', () => {
    let h = createHistory(0);
    for (let i = 1; i <= MAX_UNDO + 20; i++) h = pushHistory(h, i);
    expect(h.past).toHaveLength(MAX_UNDO);
    expect(h.past[0]).toBe(20);
    expect(pushHistory(pushHistory(createHistory(0), 1, 1), 2, 1).past).toEqual([1]);
  });
});
