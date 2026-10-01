import type { Diagnostic } from '../../../shared/types';
import { makeGraph, makeNode } from '../../test/fixtures';
import {
  problemAttachment,
  DEFAULT_FILTERS,
  FILTERS_STORAGE_KEY,
  entityFromFile,
  filterProblems,
  fixRequestContext,
  fixRequestMessage,
  groupProblems,
  isDismissible,
  isFiltered,
  loadFilters,
  portLabel,
  problemLocation,
  problemTarget,
  saveFilters,
  type ProblemFilters,
} from './model';

const d = (id: string, patch: Partial<Diagnostic> = {}): Diagnostic => ({
  id,
  severity: 'error',
  code: 'some-code',
  message: `message ${id}`,
  source: 'validator',
  ...patch,
});

const graph = makeGraph([
  makeNode('osc1', 'audio/oscillator', {
    inputs: [
      { name: 'frequency', connection: [] },
      { name: '', connection: [] },
    ],
    outputs: [{ name: 'signal', connection: [] }],
  }),
]);

describe('portLabel', () => {
  it('uses the diagnostic port name', () => {
    expect(portLabel(d('a', { node: 'osc1', port: { side: 'input', index: 0, name: 'frequency' } }))).toBe('in frequency');
    expect(portLabel(d('a', { node: 'osc1', port: { side: 'output', index: 0, name: 'signal' } }))).toBe('out signal');
  });

  it('looks the name up in the graph when the diagnostic has only an index', () => {
    expect(portLabel(d('a', { node: 'osc1', port: { side: 'input', index: 0 } }), graph)).toBe('in frequency');
    expect(portLabel(d('a', { node: 'osc1', port: { side: 'output', index: 0 } }), graph)).toBe('out signal');
  });

  it('falls back to #index for unnamed / unknown ports', () => {
    expect(portLabel(d('a', { node: 'osc1', port: { side: 'input', index: 1 } }), graph)).toBe('in #1');
    expect(portLabel(d('a', { node: 'osc1', port: { side: 'input', index: 7 } }), graph)).toBe('in #7');
    expect(portLabel(d('a', { node: 'nope', port: { side: 'input', index: 0 } }), graph)).toBe('in #0');
  });

  it('index -1 (agent named a port the server could not find) shows the name', () => {
    expect(portLabel(d('a', { node: 'osc1', port: { side: 'input', index: -1, name: 'cutoff' } }), graph)).toBe('in cutoff');
    expect(portLabel(d('a', { node: 'osc1', port: { side: 'output', index: -1 } }), graph)).toBe('out ?');
  });

  it('null without a port', () => {
    expect(portLabel(d('a'))).toBeNull();
  });
});

describe('problemLocation', () => {
  it('inside a graph group: node › port · line', () => {
    expect(problemLocation(d('a', { graph: 'main', node: 'osc1', port: { side: 'input', index: 0, name: 'frequency' } }), { inGroup: true })).toBe(
      'osc1 › in frequency',
    );
    expect(problemLocation(d('a', { graph: 'main', node: 'osc1' }), { inGroup: true })).toBe('osc1');
    expect(problemLocation(d('a', { graph: 'main', line: 3, column: 7 }), { inGroup: true })).toBe('Ln 3, Col 7');
    expect(problemLocation(d('a', { graph: 'main' }), { inGroup: true })).toBe('');
  });

  it('standalone: graph › node › port, node type, file:line', () => {
    expect(problemLocation(d('a', { graph: 'main', node: 'osc1', port: { side: 'input', index: 0, name: 'frequency' } }), { inGroup: false })).toBe(
      'main › osc1 › in frequency',
    );
    expect(problemLocation(d('a', { nodeType: 'ui/slider', line: 2 }), { inGroup: false })).toBe('ui/slider · Ln 2');
    expect(problemLocation(d('a', { file: 'agents/compiles/x/app/src/main.ts', line: 12, column: 3 }), { inGroup: false })).toBe(
      'agents/compiles/x/app/src/main.ts:12:3',
    );
    expect(problemLocation(d('a', { file: 'README.md' }), { inGroup: false })).toBe('README.md');
    expect(problemLocation(d('a'), { inGroup: false })).toBe('');
  });

  it('file groups show only the line', () => {
    expect(problemLocation(d('a', { file: 'x.ts', line: 4 }), { inGroup: true })).toBe('Ln 4');
  });
});

describe('entityFromFile', () => {
  it.each([
    ['graphs/main.yml', { kind: 'graph', name: 'main' }],
    ['graphs/synth/voice.yaml', { kind: 'graph', name: 'synth/voice' }],
    ['graphs\\synth\\voice.yml', { kind: 'graph', name: 'synth/voice' }],
    ['./graphs/main.yml', { kind: 'graph', name: 'main' }],
    ['nodes/ui/slider.yaml', { kind: 'nodeType', name: 'ui/slider' }],
    ['.hlg', { kind: 'project' }],
    ['graphs/readme.md', null],
    ['agents/compiles/x/app/src/main.ts', null],
    ['', null],
  ])('%s', (file, expected) => {
    expect(entityFromFile(file)).toEqual(expected);
  });
});

describe('problemTarget', () => {
  const known = { graphs: new Set(['main', 'synth/voice']), nodeTypes: new Set(['ui/slider']) };

  it('node in a known graph → reveal', () => {
    expect(problemTarget(d('a', { graph: 'main', node: 'osc1' }), known)).toEqual({ kind: 'node', graph: 'main', node: 'osc1' });
  });

  it('graph without node → open the graph', () => {
    expect(problemTarget(d('a', { graph: 'synth/voice' }), known)).toEqual({ kind: 'graph', graph: 'synth/voice' });
  });

  it('node type → open the definition', () => {
    expect(problemTarget(d('a', { nodeType: 'ui/slider' }), known)).toEqual({ kind: 'nodeType', name: 'ui/slider' });
  });

  it('file of a graph / node type / .hlg', () => {
    expect(problemTarget(d('a', { file: 'graphs/main.yml' }), known)).toEqual({ kind: 'graph', graph: 'main' });
    expect(problemTarget(d('a', { file: 'nodes/ui/slider.yaml' }), known)).toEqual({ kind: 'nodeType', name: 'ui/slider' });
    expect(problemTarget(d('a', { file: '.hlg' }), known)).toEqual({ kind: 'project' });
  });

  it('unknown graphs / node types / other files → nowhere to go', () => {
    expect(problemTarget(d('a', { graph: 'gone', node: 'x' }), known)).toBeNull();
    expect(problemTarget(d('a', { nodeType: 'gone' }), known)).toBeNull();
    expect(problemTarget(d('a', { file: 'agents/x.ts' }), known)).toBeNull();
    expect(problemTarget(d('a'), known)).toBeNull();
  });

  it('missing-main points at the project', () => {
    expect(problemTarget(d('a', { code: 'missing-main' }), known)).toEqual({ kind: 'project' });
  });
});

describe('filterProblems', () => {
  const list = [
    d('e1', { severity: 'error', graph: 'main', node: 'osc1', message: 'Unknown node type "audio/osc"' }),
    d('w1', { severity: 'warning', source: 'agent', compileId: '20260928-120000', message: 'Frequency looks too high' }),
    d('i1', { severity: 'info', nodeType: 'ui/slider', code: 'empty-action', message: 'Node has no action' }),
    d('y1', { severity: 'error', source: 'yaml', file: 'graphs/synth.yml', message: 'bad indentation' }),
    d('s1', { severity: 'warning', source: 'server', port: { side: 'input', index: -1, name: 'cutoff' }, message: 'x' }),
  ];
  const f = (patch: Partial<ProblemFilters> = {}): ProblemFilters => ({ ...DEFAULT_FILTERS, ...patch });

  it('keeps everything by default', () => {
    expect(filterProblems(list, f())).toHaveLength(5);
    expect(isFiltered(f())).toBe(false);
  });

  it('filters by severity', () => {
    expect(filterProblems(list, f({ severities: { error: true, warning: false, info: false } })).map((p) => p.id)).toEqual(['e1', 'y1']);
    expect(isFiltered(f({ severities: { error: true, warning: false, info: true } }))).toBe(true);
  });

  it('filters by source', () => {
    expect(
      filterProblems(list, f({ sources: { validator: false, yaml: false, agent: true, server: true } })).map((p) => p.id),
    ).toEqual(['w1', 's1']);
  });

  it('searches message, code, locations and compile id; all terms must match; case-insensitive', () => {
    expect(filterProblems(list, f({ query: 'OSC' })).map((p) => p.id)).toEqual(['e1']);
    expect(filterProblems(list, f({ query: 'empty-action' })).map((p) => p.id)).toEqual(['i1']);
    expect(filterProblems(list, f({ query: 'slider' })).map((p) => p.id)).toEqual(['i1']);
    expect(filterProblems(list, f({ query: 'synth.yml' })).map((p) => p.id)).toEqual(['y1']);
    expect(filterProblems(list, f({ query: '20260928' })).map((p) => p.id)).toEqual(['w1']);
    expect(filterProblems(list, f({ query: 'cutoff' })).map((p) => p.id)).toEqual(['s1']);
    expect(filterProblems(list, f({ query: 'main unknown' })).map((p) => p.id)).toEqual(['e1']);
    expect(filterProblems(list, f({ query: 'main high' }))).toEqual([]);
    expect(filterProblems(list, f({ query: '   ' }))).toHaveLength(5);
    expect(isFiltered(f({ query: 'x' }))).toBe(true);
  });
});

describe('groupProblems', () => {
  it('groups by graph / node type / file / project with counts; main graph first', () => {
    const groups = groupProblems(
      [
        d('p', { code: 'missing-main', severity: 'error' }),
        d('b1', { graph: 'b', severity: 'warning' }),
        d('m1', { graph: 'main', severity: 'info' }),
        d('b2', { graph: 'b', severity: 'error' }),
        d('n1', { nodeType: 'ui/slider' }),
        d('f1', { file: 'agents/x.ts', source: 'agent' }),
        d('f2', { file: 'graphs/a.yml', source: 'yaml' }),
        d('a1', { graph: 'a' }),
      ],
      { main: 'main', files: { graphs: { b: 'graphs/b.yaml' }, nodeTypes: {} } },
    );
    expect(groups.map((g) => g.key)).toEqual(['project', 'graph:main', 'graph:a', 'graph:b', 'nodeType:ui/slider', 'file:agents/x.ts']);
    const b = groups.find((g) => g.key === 'graph:b')!;
    expect(b.problems.map((p) => p.id)).toEqual(['b2', 'b1']); // errors first, stable otherwise
    expect(b.counts).toEqual({ errors: 1, warnings: 1, infos: 0 });
    expect(b.file).toBe('graphs/b.yaml');
    expect(groups.find((g) => g.key === 'graph:a')!.problems.map((p) => p.id)).toEqual(['f2', 'a1']); // yaml file of graph a joins its group
    expect(groups.find((g) => g.key === 'graph:a')!.file).toBe('graphs/a.yml');
    expect(groups.find((g) => g.key === 'graph:main')!.file).toBe('graphs/main.yml');
    expect(groups.find((g) => g.key === 'nodeType:ui/slider')!.file).toBe('nodes/ui/slider.yaml');
    expect(groups[0]).toMatchObject({ kind: 'project', name: 'Project' });
  });

  it('empty in → empty out', () => {
    expect(groupProblems([], {})).toEqual([]);
  });

  it('keeps stable order within a severity', () => {
    const groups = groupProblems([d('3', { graph: 'g' }), d('1', { graph: 'g' }), d('2', { graph: 'g' })], {});
    expect(groups[0].problems.map((p) => p.id)).toEqual(['3', '1', '2']);
  });
});

describe('isDismissible', () => {
  it('only agent / server entries', () => {
    expect(isDismissible(d('a', { source: 'agent' }))).toBe(true);
    expect(isDismissible(d('a', { source: 'server' }))).toBe(true);
    expect(isDismissible(d('a', { source: 'validator' }))).toBe(false);
    expect(isDismissible(d('a', { source: 'yaml' }))).toBe(false);
  });
});

describe('fix request', () => {
  const list = [
    d('e1', { graph: 'main', node: 'osc1', port: { side: 'input', index: 0, name: 'frequency' }, message: 'dangling link "x.y"', code: 'dangling-link' }),
    d('w1', { severity: 'warning', nodeType: 'ui/slider', message: 'no function', code: 'node-type-no-function' }),
    d('a1', { source: 'agent', file: 'agents/compiles/c1/app/src/main.ts', line: 12, message: 'TS2322', code: 'tsc', compileId: 'c1' }),
  ];

  it('lists every problem with severity, location, code and source', () => {
    const text = fixRequestMessage(list);
    expect(text).toMatch(/^Please fix these 3 problems from the halugraph Problems panel \(2 errors, 1 warning\):/);
    expect(text).toContain('1. [error] graph `main` › node `osc1` › input `frequency`: dangling link "x.y" (dangling-link, validator)');
    expect(text).toContain('2. [warning] node type `ui/slider`: no function (node-type-no-function, validator)');
    expect(text).toContain('3. [error] `agents/compiles/c1/app/src/main.ts:12`: TS2322 (tsc, agent, compile c1)');
    expect(text).toMatch(/Tell me what you changed/);
  });

  it('one problem reads naturally', () => {
    expect(fixRequestMessage([list[1]])).toMatch(/^Please fix this problem from the halugraph Problems panel \(1 warning\):/);
  });

  it('caps long lists', () => {
    const many = Array.from({ length: 60 }, (_, i) => d(`x${i}`, { graph: 'main', message: `m${i}` }));
    const text = fixRequestMessage(many, 40);
    expect(text).toContain('40. [error]');
    expect(text).not.toContain('41. [error]');
    expect(text).toContain('…and 20 more');
  });

  it('single-line messages (multi-line agent text is flattened)', () => {
    const text = fixRequestMessage([d('m', { message: 'line one\nline two' })]);
    expect(text).toContain('line one line two');
  });

  it('context: one graph → graph + nodes; mixed → none', () => {
    expect(fixRequestContext([d('a', { graph: 'main', node: 'b' }), d('c', { graph: 'main', node: 'a' }), d('d', { graph: 'main', node: 'b' })])).toEqual({
      graph: 'main',
      nodes: ['b', 'a'],
    });
    expect(fixRequestContext([d('a', { graph: 'main' })])).toEqual({ graph: 'main' });
    expect(fixRequestContext([d('a', { nodeType: 'ui/x' }), d('b', { nodeType: 'ui/x' })])).toEqual({ nodeType: 'ui/x' });
    expect(fixRequestContext(list)).toBeUndefined();
    expect(fixRequestContext([])).toBeUndefined();
  });
});

describe('filter persistence', () => {
  afterEach(() => vi.restoreAllMocks());

  it('round-trips severities and sources (not the search text)', () => {
    const filters: ProblemFilters = {
      severities: { error: true, warning: false, info: true },
      sources: { validator: true, yaml: false, agent: true, server: true },
      query: 'osc',
    };
    saveFilters(filters);
    expect(JSON.parse(localStorage.getItem(FILTERS_STORAGE_KEY)!)).not.toHaveProperty('query');
    expect(loadFilters()).toEqual({ ...filters, query: '' });
  });

  it('defaults on missing / malformed storage', () => {
    expect(loadFilters()).toEqual(DEFAULT_FILTERS);
    localStorage.setItem(FILTERS_STORAGE_KEY, '{nope');
    expect(loadFilters()).toEqual(DEFAULT_FILTERS);
    localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify({ severities: { error: 'yes' }, sources: null }));
    expect(loadFilters()).toEqual(DEFAULT_FILTERS);
    localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify({ severities: { warning: false } }));
    expect(loadFilters().severities).toEqual({ error: true, warning: false, info: true });
  });

  it('survives unavailable storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(loadFilters()).toEqual(DEFAULT_FILTERS);
    expect(() => saveFilters(DEFAULT_FILTERS)).not.toThrow();
  });
});

describe('problemAttachment (review M3)', () => {
  const FILE = 'assets/0123456789abcdef-a.png';
  const docs = {
    main: {
      description: '',
      nodes: [
        {
          id: 'n',
          type: 'ui/button',
          action: '',
          inputs: [],
          outputs: [],
          position: { x: 0, y: 0 },
          attachments: [
            { file: FILE, name: 'A', role: 'reference' as const },
            { file: 'assets/0123456789abcdef-b.png', name: 'B', role: 'embed' as const },
          ],
        },
      ],
    },
  };
  const diag = (patch: Partial<Diagnostic>): Diagnostic => ({ id: 'validator:missing-attachment:main:n:attachment1', severity: 'error', code: 'missing-attachment', message: 'm', source: 'validator', graph: 'main', node: 'n', ...patch });

  it('by Diagnostic.attachment (any case), else by file, else by the id suffix attachment<i>', () => {
    expect(problemAttachment(diag({ attachment: 'a' }), docs)).toEqual({ graph: 'main', nodeId: 'n', name: 'A' });
    expect(problemAttachment(diag({ file: FILE }), docs)).toEqual({ graph: 'main', nodeId: 'n', name: 'A' });
    expect(problemAttachment(diag({}), docs)).toEqual({ graph: 'main', nodeId: 'n', name: 'B' });
    expect(problemAttachment(diag({ code: 'attachment-role-mismatch', id: 'validator:attachment-role-mismatch:main:n:attachment0:2' }), docs)).toEqual({ graph: 'main', nodeId: 'n', name: 'A' });
  });

  it('null for other codes, unknown graphs / nodes / attachments, and inherited keys', () => {
    expect(problemAttachment(diag({ code: 'dangling-link', attachment: 'A' }), docs)).toBeNull();
    expect(problemAttachment(diag({ graph: 'nope', attachment: 'A' }), docs)).toBeNull();
    expect(problemAttachment(diag({ graph: 'toString', attachment: 'A' }), docs)).toBeNull();
    expect(problemAttachment(diag({ node: 'x', attachment: 'A' }), docs)).toBeNull();
    expect(problemAttachment(diag({ attachment: 'C', file: 'assets/0123456789abcdef-c.png', id: 'validator:missing-attachment:main:n:attachment7' }), docs)).toBeNull();
  });
});
