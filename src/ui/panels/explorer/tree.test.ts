import {
  ancestorsOf,
  buildTree,
  checkName,
  compareNames,
  flattenTree,
  joinPath,
  normalizeNameInput,
  parentPath,
  planFolderRename,
  planMove,
  rowId,
  suggestValidName,
  treeNav,
  typeAhead,
  uniqueChildName,
  type Row,
} from './tree';

const names = ['main', 'examples/synth', 'examples/lib/voice', 'examples/hello-button', 'Zeta', 'alpha', 'examples/Audio'];

describe('paths', () => {
  it.each([
    ['a/b/c', 'a/b'],
    ['a', ''],
    ['', ''],
  ])('parentPath(%j) = %j', (p, out) => expect(parentPath(p)).toBe(out));

  it('joinPath skips an empty folder', () => {
    expect(joinPath('', 'x')).toBe('x');
    expect(joinPath('a/b', 'x')).toBe('a/b/x');
  });

  it('ancestorsOf lists folder paths outermost first', () => {
    expect(ancestorsOf('a/b/c')).toEqual(['a', 'a/b']);
    expect(ancestorsOf('a')).toEqual([]);
  });

  it('rowId distinguishes a folder and a leaf with the same path', () => {
    expect(rowId('folder', 'synth')).not.toBe(rowId('leaf', 'synth'));
  });
});

describe('compareNames', () => {
  it('is case-insensitive and natural', () => {
    const sorted = ['b10', 'B2', 'a', 'b1', 'A'].sort(compareNames);
    expect(sorted.map((s) => s.toLowerCase())).toEqual(['a', 'a', 'b1', 'b2', 'b10']);
  });

  it('is deterministic for names that differ only in case', () => {
    expect(compareNames('A', 'a')).not.toBe(0);
    expect(Math.sign(compareNames('A', 'a'))).toBe(-Math.sign(compareNames('a', 'A')));
  });
});

describe('buildTree', () => {
  it('nests folders from slash names, folders first, sorted case-insensitively', () => {
    const tree = buildTree(names);
    expect(tree.map((n) => `${n.kind}:${n.name}`)).toEqual(['folder:examples', 'leaf:alpha', 'leaf:main', 'leaf:Zeta']);
    const examples = tree[0];
    if (examples.kind !== 'folder') throw new Error('expected a folder');
    expect(examples.children.map((n) => `${n.kind}:${n.path}`)).toEqual([
      'folder:examples/lib',
      'leaf:examples/Audio',
      'leaf:examples/hello-button',
      'leaf:examples/synth',
    ]);
    expect(examples.leafCount).toBe(4);
  });

  it('keeps a leaf and a folder with the same path', () => {
    const tree = buildTree(['synth', 'synth/voice']);
    expect(tree.map((n) => `${n.kind}:${n.path}`)).toEqual(['folder:synth', 'leaf:synth']);
  });

  it('handles an empty list, unicode and odd names', () => {
    expect(buildTree([])).toEqual([]);
    const tree = buildTree(['ünï/cödé', '__proto__x', 'constructor/a']);
    expect(tree.map((n) => n.path)).toEqual(['constructor', 'ünï', '__proto__x']);
  });

  it('ignores duplicate names', () => {
    expect(buildTree(['a', 'a', 'f/b', 'f/b'])).toHaveLength(2);
  });
});

describe('flattenTree', () => {
  const tree = buildTree(names);

  it('shows only root rows when nothing is expanded', () => {
    const rows = flattenTree(tree, new Set());
    expect(rows.map((r) => r.path)).toEqual(['examples', 'alpha', 'main', 'Zeta']);
    expect(rows[0]).toMatchObject({ kind: 'folder', depth: 0, expanded: false, leafCount: 4, parentPath: '' });
  });

  it('shows children of expanded folders with depth and parent', () => {
    const rows = flattenTree(tree, new Set(['examples', 'examples/lib']));
    expect(rows.map((r) => `${r.depth}:${r.path}`)).toEqual([
      '0:examples',
      '1:examples/lib',
      '2:examples/lib/voice',
      '1:examples/Audio',
      '1:examples/hello-button',
      '1:examples/synth',
      '0:alpha',
      '0:main',
      '0:Zeta',
    ]);
    expect(rows[2].parentPath).toBe('examples/lib');
  });

  it('hides children of a collapsed parent even when a nested folder is expanded', () => {
    const rows = flattenTree(tree, new Set(['examples/lib']));
    expect(rows.some((r) => r.path === 'examples/lib/voice')).toBe(false);
  });
});

describe('normalizeNameInput', () => {
  it.each([
    ['  synth/voice  ', 'synth/voice'],
    ['synth\\voice', 'synth/voice'],
    ['/synth/voice/', 'synth/voice'],
    ['synth//voice', 'synth/voice'],
    ['voice.yml', 'voice'],
    ['voice.YAML', 'voice'],
    ['a / b', 'a/b'],
    ['', ''],
  ])('%j → %j', (input, out) => expect(normalizeNameInput(input)).toBe(out));
});

describe('checkName', () => {
  const taken = ['main', 'examples/synth', 'Drums'];

  it('accepts a fresh valid name', () => {
    expect(checkName('new-graph', taken, 'graph')).toBeNull();
    expect(checkName('synth/voice_2.v1', taken, 'graph')).toBeNull();
  });

  it('asks for a name when empty', () => {
    expect(checkName('', taken, 'graph')).toMatch(/enter a name/i);
  });

  it('rejects existing names case-insensitively', () => {
    expect(checkName('main', taken, 'graph')).toMatch(/graph named “main” already exists/i);
    expect(checkName('MAIN', taken, 'graph')).toMatch(/already exists/i);
    expect(checkName('drums', taken, 'node type')).toMatch(/node type named “Drums” already exists/i);
  });

  it('rejects folders that differ only in letter case (one folder on macOS / Windows)', () => {
    expect(checkName('Examples/pad', taken, 'graph')).toBe('The folder “Examples” differs only in letter case from “examples” — use “examples/pad” or another name.');
    expect(checkName('examples/pad', taken, 'graph')).toBeNull();
    expect(checkName('drums/kick', taken, 'graph')).toBeNull(); // a leaf “Drums” is not a folder
  });

  it('pending deletes: the exact name may come back, a case variant may not', () => {
    expect(checkName('old', taken, 'graph', { pending: ['old'] })).toBeNull();
    expect(checkName('OLD', taken, 'graph', { pending: ['old'] })).toMatch(/“old” already exists \(names are not case-sensitive\)/);
  });

  it('ignores the names given in `ignore`, but not their case variants', () => {
    expect(checkName('main', taken, 'graph', { ignore: ['main'] })).toBeNull();
    expect(checkName('Main', taken, 'graph', { ignore: ['main'] })).toMatch(/letter case/i);
  });

  it('explains spaces and suggests a fix', () => {
    const err = checkName('my synth', taken, 'graph');
    expect(err).toMatch(/spaces/i);
    expect(err).toContain('my-synth');
  });

  it.each([
    ['a..b', /“\.\.”/],
    ['a/../b', /“\.\.”/],
    ['-x', /start with/i],
    ['.hidden', /start with/i],
    ['a/.x', /start with/i],
    ['name.', /end with/i],
    ['what?', /“\?”/],
    ['emoji✨', /“✨”/],
    ['__proto__', /reserved/i],
    ['con', /reserved.*windows/i],
    ['folder/NUL.txt', /reserved.*windows/i],
    ['lpt1', /reserved.*windows/i],
    ['com0', /reserved.*windows/i], // the shared list (names.ts WINDOWS_RESERVED_NAMES), not a private copy
    ['lpt0/x', /reserved.*windows/i],
    ['Aux.v2', /“Aux\.v2” is a reserved device name on Windows — pick another name/],
    ['x'.repeat(101), /too long/i],
  ])('rejects %j', (name, re) => expect(checkName(name, taken, 'graph')).toMatch(re));

  it('accepts names that merely contain reserved words', () => {
    expect(checkName('console', taken, 'graph')).toBeNull();
    expect(checkName('com10', taken, 'graph')).toBeNull();
  });
});

describe('suggestValidName', () => {
  it.each([
    ['my synth', 'my-synth'],
    ['  my   synth  ', 'my-synth'],
    ['what?!', 'what'],
    ['-lead', 'lead'],
    ['a/b c', 'a/b-c'],
    ['✨', ''],
  ])('%j → %j', (input, out) => expect(suggestValidName(input)).toBe(out));
});

describe('uniqueChildName', () => {
  it('returns folder/base when free, else numbers it (case-insensitively)', () => {
    expect(uniqueChildName('', 'untitled', [])).toBe('untitled');
    expect(uniqueChildName('synth', 'untitled', ['synth/untitled', 'synth/Untitled2'])).toBe('synth/untitled3');
  });
});

describe('planMove', () => {
  const all = ['main', 'a/x', 'a/y', 'a/sub/z', 'b/x', 'c'];

  it('moves a leaf into a folder', () => {
    expect(planMove(all, { kind: 'leaf', path: 'c' }, 'a', 'graph')).toEqual({ pairs: [['c', 'a/c']] });
  });

  it('moves a leaf to the root', () => {
    expect(planMove(all, { kind: 'leaf', path: 'a/y' }, '', 'graph')).toEqual({ pairs: [['a/y', 'y']] });
  });

  it('is a no-op (no pairs) when dropped into its own folder', () => {
    expect(planMove(all, { kind: 'leaf', path: 'a/y' }, 'a', 'graph')).toEqual({ pairs: [] });
  });

  it('refuses collisions (case-insensitive)', () => {
    expect(planMove(all, { kind: 'leaf', path: 'a/x' }, 'b', 'graph')).toEqual({ error: expect.stringMatching(/already exists/) });
    expect(planMove([...all, 'B/Y'], { kind: 'leaf', path: 'a/y' }, 'B', 'graph')).toEqual({ error: expect.stringMatching(/already exists/) });
  });

  it('moves a whole folder', () => {
    expect(planMove(all, { kind: 'folder', path: 'a' }, 'b', 'graph')).toEqual({
      pairs: [
        ['a/x', 'b/a/x'],
        ['a/y', 'b/a/y'],
        ['a/sub/z', 'b/a/sub/z'],
      ],
    });
  });

  it('refuses to move a folder into itself or its descendants', () => {
    expect(planMove(all, { kind: 'folder', path: 'a' }, 'a', 'graph')).toEqual({ pairs: [] });
    expect(planMove(all, { kind: 'folder', path: 'a' }, 'a/sub', 'graph')).toEqual({ error: expect.stringMatching(/into itself/) });
  });
});

describe('planFolderRename', () => {
  const all = ['a/x', 'a/sub/z', 'ab/q', 'b/x'];

  it('renames every name under the folder (not siblings sharing a prefix)', () => {
    expect(planFolderRename(all, 'a', 'c', 'graph')).toEqual({
      pairs: [
        ['a/x', 'c/x'],
        ['a/sub/z', 'c/sub/z'],
      ],
    });
  });

  it('validates the new folder name', () => {
    expect(planFolderRename(all, 'a', 'bad name', 'graph')).toEqual({ error: expect.stringMatching(/spaces/) });
    expect(planFolderRename(all, 'a', '', 'graph')).toEqual({ error: expect.stringMatching(/enter a name/i) });
  });

  it('refuses a rename that collides with existing names', () => {
    expect(planFolderRename(all, 'a', 'b', 'graph')).toEqual({ error: expect.stringMatching(/“b\/x” already exists/) });
  });

  it('refuses a case-only folder rename (the files would be written, then deleted by the same save)', () => {
    expect(planFolderRename(all, 'a', 'A', 'graph')).toEqual({ error: expect.stringMatching(/Only the letter case differs from “a”/) });
  });

  it('refuses a rename into a folder that differs only in letter case from an existing one', () => {
    expect(planFolderRename(all, 'a/sub', 'B', 'graph')).toEqual({ error: expect.stringMatching(/folder “B” differs only in letter case from “b”/) });
    expect(planFolderRename(all, 'a/sub', 'b', 'graph')).toEqual({ pairs: [['a/sub/z', 'b/z']] });
  });

  it('refuses to nest a folder inside itself', () => {
    expect(planFolderRename(all, 'a', 'a/inner', 'graph')).toEqual({ error: expect.stringMatching(/into itself/) });
  });

  it('no pairs for an unchanged name', () => {
    expect(planFolderRename(all, 'a', 'a', 'graph')).toEqual({ pairs: [] });
  });
});

describe('treeNav', () => {
  const rows: Row[] = flattenTree(buildTree(names), new Set(['examples']));
  // 0 examples(folder, expanded) 1 examples/lib(folder) 2 Audio 3 hello-button 4 synth 5 alpha 6 main 7 Zeta
  const at = (p: string) => rows.findIndex((r) => r.path === p && (p !== 'examples' || r.kind === 'folder'));

  it('moves with the arrows, Home and End (clamped)', () => {
    expect(treeNav(rows, 0, 'ArrowDown')).toEqual({ active: 1 });
    expect(treeNav(rows, rows.length - 1, 'ArrowDown')).toEqual({ active: rows.length - 1 });
    expect(treeNav(rows, 3, 'ArrowUp')).toEqual({ active: 2 });
    expect(treeNav(rows, 0, 'ArrowUp')).toEqual({ active: 0 });
    expect(treeNav(rows, 4, 'Home')).toEqual({ active: 0 });
    expect(treeNav(rows, 0, 'End')).toEqual({ active: rows.length - 1 });
  });

  it('starts at the first row when nothing is active', () => {
    expect(treeNav(rows, -1, 'ArrowDown')).toEqual({ active: 0 });
    expect(treeNav(rows, -1, 'ArrowUp')).toEqual({ active: 0 });
  });

  it('Right expands a collapsed folder, then moves to its first child', () => {
    expect(treeNav(rows, at('examples/lib'), 'ArrowRight')).toEqual({ expand: 'examples/lib' });
    expect(treeNav(rows, at('examples'), 'ArrowRight')).toEqual({ active: at('examples') + 1 });
    expect(treeNav(rows, at('main'), 'ArrowRight')).toEqual({});
  });

  it('Left collapses an expanded folder, else moves to the parent', () => {
    expect(treeNav(rows, at('examples'), 'ArrowLeft')).toEqual({ collapse: 'examples' });
    expect(treeNav(rows, at('examples/synth'), 'ArrowLeft')).toEqual({ active: at('examples') });
    expect(treeNav(rows, at('examples/lib'), 'ArrowLeft')).toEqual({ active: at('examples') });
    expect(treeNav(rows, at('main'), 'ArrowLeft')).toEqual({});
  });

  it('PageUp / PageDown jump by 10', () => {
    const many = flattenTree(buildTree(Array.from({ length: 30 }, (_, i) => `n${i}`)), new Set());
    expect(treeNav(many, 0, 'PageDown')).toEqual({ active: 10 });
    expect(treeNav(many, 25, 'PageDown')).toEqual({ active: 29 });
    expect(treeNav(many, 5, 'PageUp')).toEqual({ active: 0 });
  });

  it('ignores other keys and empty trees', () => {
    expect(treeNav(rows, 0, 'x')).toBeNull();
    expect(treeNav([], -1, 'ArrowDown')).toEqual({});
  });
});

describe('typeAhead', () => {
  const rows = flattenTree(buildTree(['alpha', 'beta', 'bravo', 'charlie', 'Bob']), new Set());
  // sorted: alpha, beta, Bob, bravo, charlie

  it('finds the next row starting with the typed prefix, wrapping around', () => {
    expect(rows[typeAhead(rows, 0, 'b')].name).toBe('beta');
    expect(rows[typeAhead(rows, 1, 'b')].name).toBe('Bob');
    expect(rows[typeAhead(rows, 3, 'b')].name).toBe('beta');
  });

  it('keeps the current row while the longer prefix still matches it', () => {
    expect(rows[typeAhead(rows, 1, 'be')].name).toBe('beta');
    expect(rows[typeAhead(rows, 1, 'br')].name).toBe('bravo');
  });

  it('returns -1 when nothing matches', () => {
    expect(typeAhead(rows, 0, 'z')).toBe(-1);
  });
});
