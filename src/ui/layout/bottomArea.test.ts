import { bottomPanelKind, findBottomArea, pinGroupOf, withAreaHeight, type GridNode, type SerializedGrid } from './bottomArea';

const leaf = (id: string, views: string[], size: number, extra: Partial<GridNode> = {}): GridNode => ({ type: 'leaf', data: { views, activeView: views[0], id }, size, ...extra });
const branch = (size: number, ...data: GridNode[]): GridNode => ({ type: 'branch', data, size });
const grid = (orientation: 'HORIZONTAL' | 'VERTICAL', root: GridNode): SerializedGrid => ({ root, orientation, width: 1280, height: 740 });

/** The default layout before the conversation got its own column, still saved in browsers: explorer | (editors over bottom) | (inspector over preview). */
const defaultGrid = (bottom = 220) =>
  grid(
    'HORIZONTAL',
    branch(
      740,
      leaf('7', ['explorer', 'library'], 260),
      branch(690, leaf('6', ['welcome'], 740 - bottom), leaf('10', ['problems', 'agent', 'compiles', 'history', 'terminal:t1'], bottom)),
      branch(330, leaf('8', ['inspector'], 370), leaf('9', ['preview'], 370)),
    ),
  );

describe('bottomPanelKind', () => {
  it('editors and the welcome page are the editor area; bottom-zone panels and terminals are bottom panels', () => {
    for (const id of ['welcome', 'graph:main', 'node:synth/voice', 'docs:index']) expect(bottomPanelKind(id)).toBe('editor');
    for (const id of ['problems', 'compiles', 'history', 'terminal', 'terminal:t1-ab']) expect(bottomPanelKind(id)).toBe('bottom');
    for (const id of ['agent', 'explorer', 'library', 'inspector', 'preview', 'mystery', '']) expect(bottomPanelKind(id)).toBe('other');
  });
});

describe('findBottomArea', () => {
  it('finds the bottom group of the default layout (under the editors, between the side columns)', () => {
    expect(findBottomArea(defaultGrid())).toEqual({ path: [1, 1], groupIds: ['10'], height: 220 });
  });

  it('finds it in the discussion-first layout: the conversation column is not part of it', () => {
    const g = grid(
      'HORIZONTAL',
      branch(740, leaf('a', ['agent'], 358), branch(592, leaf('e', ['welcome'], 420), leaf('b', ['problems', 'compiles', 'history'], 320)), branch(330, leaf('i', ['inspector'], 370), leaf('p', ['preview', 'explorer', 'library'], 370))),
    );
    expect(findBottomArea(g)).toEqual({ path: [1, 1], groupIds: ['b'], height: 320 });
  });

  it('an Agent panel alone below the editors (an older layout) is the bottom area', () => {
    const g = grid('VERTICAL', branch(1000, leaf('e', ['welcome'], 500), leaf('a', ['agent'], 240)));
    expect(findBottomArea(g)?.groupIds).toEqual(['a']);
  });

  it('finds a bottom row that spans the whole width', () => {
    const g = grid('VERTICAL', branch(1280, branch(500, leaf('a', ['explorer'], 260), leaf('b', ['graph:main'], 690), leaf('c', ['inspector'], 330)), leaf('d', ['terminal:t1'], 240)));
    expect(findBottomArea(g)).toEqual({ path: [1], groupIds: ['d'], height: 240 });
  });

  it('a bottom split into groups side by side is one area (its height is the row)', () => {
    const g = grid('HORIZONTAL', branch(740, leaf('l', ['explorer'], 260), branch(690, leaf('e', ['welcome'], 440), branch(300, leaf('p', ['problems'], 345), leaf('t', ['terminal:t1'], 345)))));
    expect(findBottomArea(g)).toEqual({ path: [1, 1], groupIds: ['p', 't'], height: 300 });
  });

  it('stacked or split editors above still count', () => {
    const stacked = grid('VERTICAL', branch(1000, leaf('e1', ['graph:a'], 300), leaf('e2', ['graph:b'], 200), leaf('b', ['history'], 240)));
    expect(findBottomArea(stacked)?.path).toEqual([2]);
    const split = grid('VERTICAL', branch(1000, branch(500, leaf('e1', ['graph:a'], 500), leaf('e2', ['docs:index'], 500)), leaf('b', ['compiles'], 240)));
    expect(findBottomArea(split)?.groupIds).toEqual(['b']);
  });

  it('a bottom group with other panels in it (the Inspector dragged in) is still the area', () => {
    const g = grid('VERTICAL', branch(1000, leaf('e', ['welcome'], 500), leaf('b', ['inspector', 'problems'], 240)));
    expect(findBottomArea(g)?.groupIds).toEqual(['b']);
  });

  it('none when no editor area is above (the Inspector is), or the group holds an editor', () => {
    const noEditor = grid('HORIZONTAL', branch(740, leaf('l', ['explorer'], 260), branch(690, leaf('i', ['inspector'], 400), leaf('b', ['problems'], 340))));
    expect(findBottomArea(noEditor)).toBeNull();
    const withEditor = grid('VERTICAL', branch(1000, leaf('e', ['welcome'], 500), leaf('b', ['problems', 'graph:main'], 240)));
    expect(findBottomArea(withEditor)).toBeNull();
    const aboveEditors = grid('VERTICAL', branch(1000, leaf('b', ['problems'], 240), leaf('e', ['welcome'], 500)));
    expect(findBottomArea(aboveEditors)).toBeNull();
  });

  it('an empty main area (its placeholder, every tab closed) counts as the editor area above; an empty group is never part of the bottom row', () => {
    const empty = grid('HORIZONTAL', branch(740, leaf('l', ['explorer'], 260), branch(690, leaf('e', [], 420), leaf('b', ['problems', 'terminal:t1'], 320))));
    expect(findBottomArea(empty)).toEqual({ path: [1, 1], groupIds: ['b'], height: 320 });
    const rowWithEmpty = grid('VERTICAL', branch(1000, leaf('e', ['welcome'], 500), branch(300, leaf('p', ['problems'], 345), leaf('x', [], 345))));
    expect(findBottomArea(rowWithEmpty)).toBeNull();
  });

  it('none for a group under the editors without a bottom panel (the Inspector moved there)', () => {
    const g = grid('VERTICAL', branch(1000, leaf('e', ['welcome'], 500), leaf('i', ['inspector', 'preview'], 240)));
    expect(findBottomArea(g)).toBeNull();
  });

  it('prefers the group under the editors to a terminal moved under the Preview', () => {
    const g = grid(
      'HORIZONTAL',
      branch(740, branch(690, leaf('e', ['welcome'], 500), leaf('b', ['problems'], 240)), branch(330, leaf('i', ['inspector'], 300), leaf('p', ['preview'], 200), leaf('t', ['terminal:t1'], 240))),
    );
    expect(findBottomArea(g)?.groupIds).toEqual(['b']);
  });

  it('skips hidden groups and shapes it cannot collapse to one strip (stacked groups inside the row)', () => {
    const hidden = grid('VERTICAL', branch(1000, leaf('e', ['welcome'], 500), leaf('b', ['problems'], 240, { visible: false })));
    expect(findBottomArea(hidden)).toBeNull();
    const stackedInRow = grid('VERTICAL', branch(1000, leaf('e', ['welcome'], 500), branch(300, leaf('p', ['problems'], 600), branch(600, leaf('t1', ['terminal:a'], 150), leaf('t2', ['terminal:b'], 150)))));
    expect(findBottomArea(stackedInRow)).toBeNull();
  });

  it('a single leaf as the root, malformed data and unknown shapes give none (never throws)', () => {
    expect(findBottomArea(grid('HORIZONTAL', leaf('x', ['problems'], 100)))).toBeNull();
    const bad: unknown[] = [
      null,
      {},
      { root: null, orientation: 'VERTICAL' },
      { root: { type: 'branch', data: 'nope' }, orientation: 'VERTICAL' },
      { root: { type: 'branch', data: [null, { type: 'leaf', data: null }] }, orientation: 'VERTICAL' },
      { root: { type: 'branch', data: [{ type: 'leaf', data: { views: 'welcome', id: 1 } }, { type: 'leaf', data: { views: ['problems'], id: 'b' } }] }, orientation: 'VERTICAL' },
      { root: { type: 'branch', data: [{ type: 'leaf', data: { views: ['welcome'], id: 'e' } }, { type: 'leaf', data: { views: ['problems'] } }] }, orientation: 'VERTICAL' },
      { root: { type: 'branch', data: [{ type: 'leaf', data: { views: ['welcome'], id: 'e' } }, { type: 'leaf', data: { views: ['problems'], id: 'b' } }] }, orientation: 'DIAGONAL' },
    ];
    for (const b of bad) expect(findBottomArea(b)).toBeNull();
  });

  it('without a size the area height is 0 (the caller then uses its default)', () => {
    const g = grid('VERTICAL', branch(1000, leaf('e', ['welcome'], 500), { type: 'leaf', data: { views: ['problems'], id: 'b' } }));
    expect(findBottomArea(g)).toEqual({ path: [1], groupIds: ['b'], height: 0 });
  });
});

describe('withAreaHeight (a collapsed bottom group is saved at its expanded height)', () => {
  const layout = (bottom: number) => ({ grid: defaultGrid(bottom), panels: { problems: { id: 'problems' } } });

  it('gives the area its height back and takes the difference from the group above (same total)', () => {
    const out = withAreaHeight(layout(31), [1, 1], 300);
    const middle = (out.grid.root.data as GridNode[])[1].data as GridNode[];
    expect(middle.map((n) => n.size)).toEqual([440, 300]);
    expect(out.panels).toEqual({ problems: { id: 'problems' } });
  });

  it('never squeezes the group above under its minimum', () => {
    const out = withAreaHeight(layout(31), [1, 1], 700, 100);
    const middle = (out.grid.root.data as GridNode[])[1].data as GridNode[];
    expect(middle.map((n) => n.size)).toEqual([100, 640]);
  });

  it('leaves the input alone and ignores a path that does not lead to a sized node below another', () => {
    const before = layout(31);
    const copy = JSON.parse(JSON.stringify(before)) as unknown;
    withAreaHeight(before, [1, 1], 300);
    expect(before).toEqual(copy);
    expect(withAreaHeight(before, [9, 9], 300)).toBe(before);
    expect(withAreaHeight(before, [], 300)).toBe(before);
    expect(withAreaHeight(before, [1, 0], 300)).toBe(before);
    expect(withAreaHeight(before, [1, 1], Number.NaN)).toBe(before);
  });
});

describe('pinGroupOf (the group whose tab strip shows the pin: the far right of the bottom area)', () => {
  it('is the only group of a single-group area', () => {
    expect(pinGroupOf(findBottomArea(defaultGrid()))).toBe('10');
  });

  it('is the rightmost group of a row of groups side by side', () => {
    const g = grid('HORIZONTAL', branch(740, leaf('l', ['explorer'], 260), branch(690, leaf('e', ['welcome'], 440), branch(300, leaf('p', ['problems'], 345), leaf('t', ['terminal:t1'], 345)))));
    expect(pinGroupOf(findBottomArea(g))).toBe('t');
  });

  it('is null without a bottom area (or an area without groups)', () => {
    expect(pinGroupOf(null)).toBeNull();
    expect(pinGroupOf({ path: [1], groupIds: [], height: 0 })).toBeNull();
  });
});
