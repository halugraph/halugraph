import { columnMapper, findProjectLinks, type ProjectLinkContext } from './links';

const ctx: ProjectLinkContext = {
  graphs: new Set(['main', 'synth/voice', 'grüße', 'a.b']),
  nodeTypes: new Set(['ui/button', 'custom/node', 'media/audio']),
  root: '/home/me/My Project',
};

const names = (line: string, c: ProjectLinkContext = ctx) => findProjectLinks(line, c).map((l) => `${l.kind}:${l.name}`);

describe('findProjectLinks', () => {
  it('finds graph and node type files relative to the project root', () => {
    expect(names('edited graphs/main.yml and nodes/ui/button.yaml')).toEqual(['graph:main', 'node:ui/button']);
    expect(names('graphs/synth/voice.yaml')).toEqual(['graph:synth/voice']);
    expect(names('./graphs/main.yml')).toEqual(['graph:main']);
    expect(names('nodes/custom/node.yml')).toEqual(['node:custom/node']);
  });

  it('reports exact offsets (the text to underline)', () => {
    const line = 'M  graphs/main.yml';
    const [l] = findProjectLinks(line, ctx);
    expect(line.slice(l.start, l.end)).toBe('graphs/main.yml');
    expect(l.text).toBe('graphs/main.yml');
  });

  it('accepts a :line:col suffix and sentence punctuation after the path (not part of the link)', () => {
    for (const line of ['graphs/main.yml:12:3: error', 'see graphs/main.yml.', 'graphs/main.yml:7', 'wrote graphs/main.yml!']) {
      const [l] = findProjectLinks(line, ctx);
      expect(l?.text, line).toBe('graphs/main.yml');
    }
  });

  it('inside quotes, brackets and parentheses', () => {
    expect(names(`"graphs/main.yml" 'nodes/ui/button.yaml' (graphs/a.b.yml) [nodes/media/audio.yaml]`)).toEqual([
      'graph:main',
      'node:ui/button',
      'graph:a.b',
      'node:media/audio',
    ]);
  });

  it('Windows separators and absolute Windows roots (case-insensitive drive / folders)', () => {
    const win: ProjectLinkContext = { ...ctx, root: 'C:\\Users\\Me\\proj' };
    expect(names('graphs\\synth\\voice.yml', win)).toEqual(['graph:synth/voice']);
    expect(names('C:\\Users\\Me\\proj\\graphs\\main.yml', win)).toEqual(['graph:main']);
    expect(names('c:\\users\\me\\PROJ\\nodes\\ui\\button.yaml', win)).toEqual(['node:ui/button']);
    expect(names('D:\\other\\graphs\\main.yml', win)).toEqual([]);
  });

  it('absolute POSIX paths only under the project root (case-sensitive); roots with spaces cannot be one token', () => {
    const posix: ProjectLinkContext = { ...ctx, root: '/srv/proj/' };
    expect(names('/srv/proj/graphs/main.yml', posix)).toEqual(['graph:main']);
    expect(names('/srv/Proj/graphs/main.yml', posix)).toEqual([]);
    expect(names('/srv/proj2/graphs/main.yml', posix)).toEqual([]);
    expect(names('/home/me/My Project/graphs/main.yml')).toEqual([]); // the space splits the token
  });

  it('never links paths into other folders (a compile snapshot), unknown names, other extensions', () => {
    expect(names('agents/compiles/20260930-1/input/graphs/main.yml')).toEqual([]);
    expect(names('graphs/nope.yml nodes/ui/nope.yaml')).toEqual([]);
    expect(names('graphs/main.json graphs/main.ymlx graphs/main nodes/ui/button')).toEqual([]);
    expect(names('xgraphs/main.yml')).toEqual([]);
    expect(names('/graphs/main.yml', { ...ctx, root: null })).toEqual([]);
    expect(names('~/graphs/main.yml')).toEqual([]);
  });

  it('unicode names', () => {
    expect(names('graphs/grüße.yml')).toEqual(['graph:grüße']);
  });

  it('empty and huge lines', () => {
    expect(names('')).toEqual([]);
    const huge = 'x '.repeat(5000) + 'graphs/main.yml';
    expect(names(huge)).toEqual(['graph:main']);
  });

  it('several links on one line keep their order', () => {
    const line = 'graphs/main.yml nodes/ui/button.yaml graphs/main.yml';
    expect(findProjectLinks(line, ctx).map((l) => l.start)).toEqual([0, 16, 37]);
  });
});

describe('columnMapper', () => {
  const cells = (s: Array<[string, number]>) => s.map(([chars, width]) => ({ chars, width }));

  it('is the identity + 1 for narrow text', () => {
    const col = columnMapper(cells([['a', 1], ['b', 1], ['c', 1]]));
    expect([0, 1, 2].map(col)).toEqual([1, 2, 3]);
  });

  it('skips the continuation cell of wide characters', () => {
    // "世x": 世 takes cells 1-2, x is cell 3
    const col = columnMapper(cells([['世', 2], ['', 0], ['x', 1]]));
    expect(col(0)).toBe(1);
    expect(col(1)).toBe(3);
  });

  it('surrogate pairs (emoji) are two string units in one wide cell', () => {
    const col = columnMapper(cells([['😀', 2], ['', 0], ['g', 1]]));
    expect(col(0)).toBe(1);
    expect(col(1)).toBe(1);
    expect(col(2)).toBe(3);
  });

  it('offsets past the end continue one column per unit', () => {
    const col = columnMapper(cells([['a', 1]]));
    expect(col(1)).toBe(2);
    expect(col(3)).toBe(4);
    expect(columnMapper([])(0)).toBe(1);
  });

  it('empty cells count as a space', () => {
    const col = columnMapper(cells([['', 1], ['a', 1]]));
    expect(col(1)).toBe(2);
  });
});
