import { makeGraph, makeNode, makeNodeType } from '../../test/fixtures';
import type { DependencyReport, DependencyRow } from '../../../shared/api';
import { DESKTOP_TEXT, dependencyRow } from '../../../shared/desktop';
import type { InstallInfo } from '../../../shared/types';
import { humanizeName, installFooter, listExamples, missingDetail, missingLinks, missingRows, nodeCount, thumbnail, updateReadyText } from './model';

describe('humanizeName', () => {
  it.each([
    ['examples/hello-button', 'Hello button'],
    ['examples/poly-synth', 'Poly synth'],
    ['examples/lib/voice', 'Voice'],
    ['main', 'Main'],
    ['a_b__c', 'A b c'],
    ['x', 'X'],
    ['', ''],
  ])('%s → %s', (name, title) => {
    expect(humanizeName(name)).toBe(title);
  });
});

describe('nodeCount', () => {
  it('counts nodes except comments', () => {
    expect(nodeCount(makeGraph([makeNode('a'), makeNode('c', 'comment'), makeNode('b', 'output')]))).toBe(2);
    expect(nodeCount(makeGraph([]))).toBe(0);
  });
});

describe('listExamples', () => {
  const graphs = {
    main: makeGraph([makeNode('app', 'output')]),
    'examples/synth': makeGraph([makeNode('app', 'output'), makeNode('osc')], 'A synth'),
    'examples/hello-button': makeGraph([makeNode('app', 'output'), makeNode('b'), makeNode('n', 'comment')], 'Click me'),
    'examples/lib/voice': makeGraph([makeNode('in', 'graph-input')], 'One voice'),
    'examplesque/x': makeGraph([]),
  };

  it('lists graphs under examples/, apps first, then by name', () => {
    const list = listExamples(graphs);
    expect(list.map((e) => e.name)).toEqual(['examples/hello-button', 'examples/synth', 'examples/lib/voice']);
    expect(list[0]).toEqual({ name: 'examples/hello-button', title: 'Hello button', description: 'Click me', nodeCount: 2, isApp: true });
    expect(list[2]).toMatchObject({ isApp: false, title: 'Voice' });
  });

  it('empty when there are no examples', () => {
    expect(listExamples({ main: makeGraph([]) })).toEqual([]);
  });
});

describe('thumbnail', () => {
  const graph = makeGraph([
    makeNode('a', 'ui/button', { position: { x: 0, y: 0 }, outputs: [{ name: 'clicked', connection: ['b.in'] }] }),
    makeNode('b', 'output', { position: { x: 400, y: 200 }, inputs: [{ name: 'in', connection: ['a.clicked'] }] }),
    makeNode('note', 'comment', { position: { x: 0, y: 400 } }),
  ]);
  const types = { 'ui/button': makeNodeType({ color: '#ff0000' }) };

  it('fits nodes into the box and keeps relative positions', () => {
    const t = thumbnail(graph, types, { width: 200, height: 100 });
    expect(t.nodes).toHaveLength(2); // comments are left out
    const [a, b] = t.nodes;
    expect(a.x).toBeLessThan(b.x);
    expect(a.y).toBeLessThan(b.y);
    for (const n of t.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.y).toBeGreaterThanOrEqual(0);
      expect(n.x + n.w).toBeLessThanOrEqual(200 + 1e-6);
      expect(n.y + n.h).toBeLessThanOrEqual(100 + 1e-6);
    }
    expect(a.color).toBe('#ff0000');
    expect(b.kind).toBe('output');
  });

  it('draws one wire per edge, from the source right side to the target left side', () => {
    const t = thumbnail(graph, types, { width: 200, height: 100 });
    expect(t.wires).toHaveLength(1);
    const [w] = t.wires;
    const [a, b] = t.nodes;
    expect(w.x1).toBeCloseTo(a.x + a.w);
    expect(w.x2).toBeCloseTo(b.x);
  });

  it('lays out nodes without positions on a grid', () => {
    const g = makeGraph([makeNode('a', 'x', { position: undefined }), makeNode('b', 'x', { position: undefined })]);
    const t = thumbnail(g, {}, { width: 200, height: 100 });
    expect(t.nodes).toHaveLength(2);
    expect(t.nodes[0].x).not.toBe(t.nodes[1].x);
  });

  it('empty graph → nothing to draw', () => {
    expect(thumbnail(makeGraph([]), {}, { width: 200, height: 100 })).toEqual({ nodes: [], wires: [] });
  });

  it('ignores broken links', () => {
    const g = makeGraph([makeNode('a', 'x', { outputs: [{ name: 'o', connection: ['ghost.in', 'garbage'] }] })]);
    expect(thumbnail(g, {}, { width: 200, height: 100 }).wires).toEqual([]);
  });
});

// *(installers)* the Missing on this computer card (spec §7.5, §14.2), the footer and the update toast (§14.7)

describe('missingRows / missingDetail / missingLinks (the Welcome card)', () => {
  const report = (rows: DependencyRow[]): DependencyReport => ({ rows, ok: rows.every((r) => !r.required || r.status === 'ok'), os: 'linux', checkedAt: '2026-10-03T12:00:00.000Z' });
  const allOk = [
    dependencyRow('node', 'linux', { status: 'ok', found: '22.20.0' }),
    dependencyRow('git', 'linux', { status: 'ok', found: '2.44.0' }),
    dependencyRow('python', 'linux', { status: 'ok', found: '3.12.4' }),
    dependencyRow('agent', 'linux', { status: 'ok', found: 'Claude Code 2.1.76' }),
  ];

  it('nothing missing (or no report) → no rows (no card)', () => {
    expect(missingRows(report(allOk))).toEqual([]);
    expect(missingRows(null)).toEqual([]);
    expect(missingRows(undefined)).toEqual([]);
  });

  it('a missing or old required row, and a missing agent row, in the report order', () => {
    const rows = [
      dependencyRow('node', 'linux', { status: 'ok', found: '22.20.0' }),
      dependencyRow('git', 'linux', { status: 'missing' }),
      dependencyRow('python', 'linux', { status: 'old', found: '3.7.9' }),
      dependencyRow('agent', 'linux', { status: 'missing' }),
    ];
    expect(missingRows(report(rows)).map((r) => r.id)).toEqual(['git', 'python', 'agent']);
    expect(missingRows(report([...allOk.slice(0, 3), dependencyRow('agent', 'linux', { status: 'missing' })])).map((r) => r.id)).toEqual(['agent']);
  });

  it('a malformed answer (an older server, junk) → no rows, never a throw', () => {
    for (const junk of [{}, { rows: 'x' }, { rows: [null, 1, { id: 'git' }] }, 'nope', 42]) expect(missingRows(junk as unknown as DependencyReport)).toEqual([]);
  });

  it('the detail: why it is needed; an old one says what was found; a problem (Git Bash) says so', () => {
    expect(missingDetail(dependencyRow('git', 'linux', { status: 'missing' }))).toBe('every save is a git commit');
    expect(missingDetail(dependencyRow('python', 'linux', { status: 'old', found: '3.7.9' }))).toBe('3.7.9 is too old');
    expect(missingDetail(dependencyRow('git', 'windows', { status: 'missing', found: '2.51.0', problem: DESKTOP_TEXT.gitBashMissing }))).toBe(DESKTOP_TEXT.gitBashMissing);
    expect(missingDetail(dependencyRow('agent', 'linux', { status: 'missing' }))).toBe('an AI agent that compiles your graphs');
  });

  it('the links: "Get <name>" to the official page of this OS; the agent row one per agent; https only', () => {
    expect(missingLinks(dependencyRow('git', 'windows', { status: 'missing' }))).toEqual([{ label: 'Get Git', href: 'https://git-scm.com/downloads/win' }]);
    expect(missingLinks(dependencyRow('python', 'macos', { status: 'missing' }))).toEqual([{ label: 'Get Python', href: 'https://www.python.org/downloads/' }]);
    expect(missingLinks(dependencyRow('agent', 'linux', { status: 'missing' }))).toEqual([
      { label: 'Get Claude Code', href: 'https://code.claude.com/docs/en/setup' },
      { label: 'Get Codex', href: 'https://developers.openai.com/codex/cli' },
      { label: 'Get OpenCode', href: 'https://opencode.ai/docs/' },
    ]);
    const hostile = { ...dependencyRow('git', 'linux', { status: 'missing' }), links: [{ label: 'Get Git', url: 'javascript:alert(1)' }, { label: 'Get Git', url: 'http://evil.example/' }, { label: 'Get Git', url: '/relative' }] };
    expect(missingLinks(hostile)).toEqual([]);
  });
});

describe('installFooter / updateReadyText (spec §14.7)', () => {
  const install = (patch: Partial<InstallInfo> = {}): InstallInfo => ({ release: '0.1.0-1a4dd61', current: '0.1.0-1a4dd61', autoUpdate: true, ...patch });

  it('not installed → nothing', () => {
    expect(installFooter(undefined)).toBeNull();
    expect(updateReadyText(undefined)).toBeNull();
  });

  it('updates automatic / off, with the release this server runs', () => {
    expect(installFooter(install())).toBe('halugraph 0.1.0-1a4dd61 · updates automatic');
    expect(installFooter(install({ autoUpdate: false }))).toBe('halugraph 0.1.0-1a4dd61 · updates off — halugraph update --on');
  });

  it('after 3 failed checks in a row the footer adds the error; fewer, or a later success, add nothing', () => {
    expect(installFooter(install({ lastResult: 'failed', failures: 3, lastError: 'the download is damaged' }))).toBe(
      'halugraph 0.1.0-1a4dd61 · updates automatic · the last update check failed (the download is damaged)',
    );
    expect(installFooter(install({ lastResult: 'failed', failures: 7, lastError: 'x', autoUpdate: false }))).toBe('halugraph 0.1.0-1a4dd61 · updates off — halugraph update --on · the last update check failed (x)');
    expect(installFooter(install({ lastResult: 'failed', failures: 2, lastError: 'x' }))).toBe('halugraph 0.1.0-1a4dd61 · updates automatic');
    expect(installFooter(install({ lastResult: 'current', failures: 3, lastError: 'x' }))).toBe('halugraph 0.1.0-1a4dd61 · updates automatic');
    expect(installFooter(install({ lastResult: 'failed', failures: 3 }))).toBe('halugraph 0.1.0-1a4dd61 · updates automatic · the last update check failed');
  });

  it('the toast text only when current ≠ release, naming current', () => {
    expect(updateReadyText(install())).toBeNull();
    expect(updateReadyText(install({ current: '0.2.0-bbbbbbb' }))).toBe('halugraph 0.2.0-bbbbbbb is ready. It starts when this project starts again (File → Stop halugraph, then open it again).');
  });
});
