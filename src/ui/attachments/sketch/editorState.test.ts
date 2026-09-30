import { CHALK, INK, PALETTE, WIDTHS, emptySketch, type Sketch, type Stroke, type TextStroke } from './model';
import { canRedoEditor, canUndoEditor, currentSketch, currentWidth, editorReducer, initialEditorState, isDirty, type EditorAction, type EditorState } from './editorState';

const line = (id: string, color = INK): Stroke => ({ id, kind: 'line', color, width: 4, from: [0, 0], to: [10, 10] });
const withStrokes = (...strokes: Stroke[]): Sketch => ({ ...emptySketch(), strokes });
const run = (state: EditorState, ...actions: EditorAction[]) => actions.reduce(editorReducer, state);
const texts = (s: EditorState) => currentSketch(s).strokes.filter((x): x is TextStroke => x.kind === 'text');

describe('editorReducer', () => {
  it('starts clean with the pen and the paper colour', () => {
    const s = initialEditorState(emptySketch({ paper: 'dark' }));
    expect(s.tool).toBe('pen');
    expect(s.color).toBe(CHALK);
    expect(isDirty(s)).toBe(false);
    expect(canUndoEditor(s)).toBe(false);
    expect(currentWidth(s)).toBe(WIDTHS[1].value);
  });

  it('commit / undo / redo track dirtiness against the saved sketch', () => {
    const s0 = initialEditorState(emptySketch());
    const s1 = run(s0, { type: 'commit', sketch: withStrokes(line('a')) });
    expect(isDirty(s1)).toBe(true);
    const s2 = run(s1, { type: 'undo' });
    expect(isDirty(s2)).toBe(false);
    expect(canRedoEditor(s2)).toBe(true);
    const s3 = run(s2, { type: 'redo' }, { type: 'saved' });
    expect(isDirty(s3)).toBe(false);
    expect(currentSketch(s3).strokes).toHaveLength(1);
    expect(run(s3, { type: 'undo' }, { type: 'redo' }).history.present).toBe(s3.history.present);
    expect(run(s0, { type: 'undo' })).toBe(s0);
    expect(run(s0, { type: 'redo' })).toBe(s0);
  });

  it('committing the same sketch is a no-op; amend replaces the last step', () => {
    const s0 = initialEditorState(emptySketch());
    expect(run(s0, { type: 'commit', sketch: s0.history.present })).toBe(s0);
    const s1 = run(s0, { type: 'commit', sketch: withStrokes(line('a')) }, { type: 'commit', sketch: withStrokes(line('b')), amend: true });
    expect(s1.history.past).toHaveLength(1);
  });

  it('tools: switching drops the selection except for select; commits typed text', () => {
    let s = run(initialEditorState(withStrokes(line('a'))), { type: 'select', ids: ['a'] }, { type: 'tool', tool: 'select' });
    expect(s.selection).toEqual(['a']);
    s = run(s, { type: 'tool', tool: 'pen' });
    expect(s.selection).toEqual([]);
    s = run(s, { type: 'textStart', draft: { id: null, at: [1, 2], text: 'Hi', color: INK, size: 20 } }, { type: 'tool', tool: 'rect' });
    expect(s.text).toBeNull();
    expect(texts(s)[0]).toMatchObject({ text: 'Hi', at: [1, 2] });
    expect(run(s, { type: 'tool', tool: 'rect' })).toBe(s);
  });

  it('colour: rejects invalid, remembers custom, recolours the selection in one step', () => {
    const s0 = initialEditorState(withStrokes(line('a'), line('b')));
    expect(run(s0, { type: 'color', color: 'red' })).toBe(s0);
    const s1 = run(s0, { type: 'color', color: '#123456', custom: true });
    expect(s1.customColor).toBe('#123456');
    expect(isDirty(s1)).toBe(false);
    const s2 = run(s0, { type: 'select', ids: ['b'] }, { type: 'color', color: PALETTE[1].value });
    expect(currentSketch(s2).strokes.map((x) => x.color)).toEqual([INK, PALETTE[1].value]);
    expect(s2.history.past).toHaveLength(1);
  });

  it('widths clamp', () => {
    const s = initialEditorState(emptySketch());
    expect(run(s, { type: 'width', index: 99 }).widthIndex).toBe(WIDTHS.length - 1);
    expect(run(s, { type: 'widthStep', delta: -1 }, { type: 'widthStep', delta: -1 }).widthIndex).toBe(0);
    expect(run(s, { type: 'widthStep', delta: 1 }).widthIndex).toBe(2);
  });

  it('selection: select all switches to select; delete removes in one step; undo prunes vanished ids', () => {
    let s = run(initialEditorState(withStrokes(line('a'), line('b'))), { type: 'selectAll' });
    expect(s.tool).toBe('select');
    expect(s.selection).toEqual(['a', 'b']);
    s = run(s, { type: 'deleteSelection' });
    expect(currentSketch(s).strokes).toEqual([]);
    expect(s.selection).toEqual([]);
    expect(run(s, { type: 'deleteSelection' })).toBe(s);
    const added = run(initialEditorState(emptySketch()), { type: 'commit', sketch: withStrokes(line('n')), select: ['n'] });
    expect(added.selection).toEqual(['n']);
    expect(run(added, { type: 'undo' }).selection).toEqual([]);
  });

  it('clear removes every stroke (undoable), keeps the background; nothing to clear → no-op', () => {
    const bg = { src: 'data:image/png;base64,', x: 0, y: 0, width: 10, height: 10, opacity: 0.5 };
    const s0 = initialEditorState({ ...withStrokes(line('a')), background: bg });
    const s1 = run(s0, { type: 'clear' });
    expect(currentSketch(s1).strokes).toEqual([]);
    expect(currentSketch(s1).background).toBe(bg);
    expect(run(s1, { type: 'clear' })).toBe(s1);
    expect(currentSketch(run(s1, { type: 'undo' })).strokes).toHaveLength(1);
  });

  it('paper: dark swaps ink to chalk and back; custom colours stay', () => {
    let s = run(initialEditorState(emptySketch()), { type: 'paper', paper: 'dark' });
    expect(currentSketch(s).paper).toBe('dark');
    expect(s.color).toBe(CHALK);
    s = run(s, { type: 'paper', paper: 'white' });
    expect(s.color).toBe(INK);
    s = run(s, { type: 'color', color: '#ff00ff' }, { type: 'paper', paper: 'dark' });
    expect(s.color).toBe('#ff00ff');
    expect(run(s, { type: 'paper', paper: 'dark' })).toBe(s);
  });

  it('paper: ink and chalk strokes follow the paper in one undo step; other colours stay', () => {
    const red = { ...line('r'), color: PALETTE[1].value };
    let s = initialEditorState(withStrokes(line('a'), red, { ...line('c'), color: CHALK }));
    s = run(s, { type: 'paper', paper: 'dark' });
    expect(currentSketch(s).strokes.map((x) => x.color)).toEqual([CHALK, PALETTE[1].value, CHALK]);
    expect(currentSketch(s).strokes[1]).toBe(red);
    expect(s.history.past).toHaveLength(1);
    s = run(s, { type: 'paper', paper: 'transparent' });
    expect(currentSketch(s).strokes.map((x) => x.color)).toEqual([INK, PALETTE[1].value, INK]);
    const t = run(s, { type: 'paper', paper: 'white' });
    expect(currentSketch(t).strokes).toBe(currentSketch(s).strokes);
    expect(currentSketch(run(t, { type: 'undo' }, { type: 'undo' })).strokes.map((x) => x.color)).toEqual([CHALK, PALETTE[1].value, CHALK]);
  });

  it('size resizes (one step)', () => {
    const s = run(initialEditorState(emptySketch()), { type: 'size', width: 800, height: 1280 });
    expect(currentSketch(s)).toMatchObject({ width: 800, height: 1280 });
    expect(s.history.past).toHaveLength(1);
  });

  it('background: fits into the paper, or resizes the paper to the picture; remove; opacity drag = one step', () => {
    const src = { src: 'data:image/jpeg;base64,AA', x: 0, y: 0, width: 1600, height: 900, opacity: 0.5 };
    const fitted = run(initialEditorState(emptySketch()), { type: 'background', background: src });
    expect(currentSketch(fitted).background).toMatchObject({ x: 0, width: 1280, height: 720, y: 40 });
    const matched = run(initialEditorState(emptySketch()), { type: 'background', background: src, fitPaper: true });
    expect(currentSketch(matched)).toMatchObject({ width: 1600, height: 900, background: { x: 0, y: 0, width: 1600, height: 900 } });
    let s = run(fitted, { type: 'backgroundOpacity', opacity: 0.3 }, { type: 'backgroundOpacity', opacity: 0.2, amend: true }, { type: 'backgroundOpacity', opacity: 0.1, amend: true });
    expect(s.history.past).toHaveLength(2);
    expect(currentSketch(s).background!.opacity).toBe(0.1);
    expect(run(s, { type: 'backgroundOpacity', opacity: -5 }).history.present.background!.opacity).toBe(0.05);
    s = run(s, { type: 'background', background: null });
    expect(currentSketch(s).background).toBeUndefined();
    expect(run(s, { type: 'background', background: null })).toBe(s);
    expect(run(initialEditorState(emptySketch()), { type: 'backgroundOpacity', opacity: 0.3 }).history.past).toHaveLength(0);
  });

  describe('text', () => {
    const start = (s: EditorState, id: string | null = null, text = '') => run(s, { type: 'textStart', draft: { id, at: [5, 5], text, color: INK, size: 28 } });

    it('adds a text stroke on commit, trimming trailing whitespace; blank adds nothing', () => {
      let s = start(initialEditorState(emptySketch()));
      s = run(s, { type: 'textChange', text: 'Big play button ▶\nhere  \n' }, { type: 'textCommit' });
      expect(texts(s)).toEqual([{ id: 's1', kind: 'text', color: INK, size: 28, at: [5, 5], text: 'Big play button ▶\nhere' }]);
      const blank = run(start(initialEditorState(emptySketch())), { type: 'textChange', text: '   ' }, { type: 'textCommit' });
      expect(blank.history.past).toHaveLength(0);
      expect(blank.text).toBeNull();
    });

    it('edits an existing text; emptying it deletes it; unchanged = no step', () => {
      const base = initialEditorState(withStrokes({ id: 't1', kind: 'text', color: INK, size: 20, at: [0, 0], text: 'old' }));
      const edited = run(start(base, 't1', 'old'), { type: 'textChange', text: 'new' }, { type: 'textCommit' });
      expect(texts(edited)[0]).toMatchObject({ id: 't1', text: 'new', size: 20, at: [0, 0] });
      const emptied = run(start(base, 't1', 'old'), { type: 'textChange', text: '' }, { type: 'textCommit' });
      expect(currentSketch(emptied).strokes).toEqual([]);
      const same = run(start(base, 't1', 'old'), { type: 'textCommit' });
      expect(same.history.past).toHaveLength(0);
    });

    it('cancel and undo drop the draft; colour changes apply to it', () => {
      const s = start(initialEditorState(emptySketch()));
      expect(run(s, { type: 'textCancel' }).text).toBeNull();
      expect(run(s, { type: 'undo' }).text).toBeNull();
      expect(run(s, { type: 'color', color: '#e5484d' }).text?.color).toBe('#e5484d');
      expect(run(initialEditorState(emptySketch()), { type: 'textChange', text: 'x' }).text).toBeNull();
    });

    it('starting a second text commits the first', () => {
      let s = run(start(initialEditorState(emptySketch())), { type: 'textChange', text: 'one' });
      s = start(s);
      expect(texts(s).map((t) => t.text)).toEqual(['one']);
      expect(s.text?.text).toBe('');
    });
  });

  it('other toggles', () => {
    const s = initialEditorState(emptySketch());
    expect(run(s, { type: 'eraserMode', mode: 'partial' }).eraserMode).toBe('partial');
    expect(run(s, { type: 'eraserMode', mode: 'stroke' })).toBe(s);
    expect(run(s, { type: 'fill', fill: true }).fill).toBe(true);
    expect(run(s, { type: 'fill', fill: false })).toBe(s);
  });
});
