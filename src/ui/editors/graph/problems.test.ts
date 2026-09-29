import type { Diagnostic } from '../../../shared';
import { makeServerState } from '../../test/fixtures';
import { buildProblemIndex, graphProblems, nodeProblems, problemIndexFor, sortProblems } from './problems';

function diag(id: string, patch: Partial<Diagnostic> = {}): Diagnostic {
  return { id, severity: 'error', code: 'x', message: `m-${id}`, source: 'validator', graph: 'main', node: 'a', ...patch };
}

describe('buildProblemIndex', () => {
  it('groups by graph + node and by graph', () => {
    const idx = buildProblemIndex([diag('1'), diag('2', { node: 'b' }), diag('3', { graph: 'other' }), diag('4', { node: undefined }), diag('5', { graph: undefined })]);
    expect(idx.byNode.get('main\u0000a')!.map((d) => d.id)).toEqual(['1']);
    expect(idx.byNode.get('main\u0000b')!.map((d) => d.id)).toEqual(['2']);
    expect(idx.byNode.get('other\u0000a')!.map((d) => d.id)).toEqual(['3']);
    expect(idx.byGraph.get('main')!.map((d) => d.id)).toEqual(['1', '2', '4']);
    expect([...idx.byNode.keys()]).not.toContain('undefined\u0000a');
  });

  it('reuses arrays that did not change', () => {
    const a = buildProblemIndex([diag('1'), diag('2', { node: 'b' })]);
    const b = buildProblemIndex([diag('1'), diag('2', { node: 'b', message: 'changed' })], a);
    expect(b.byNode.get('main\u0000a')).toBe(a.byNode.get('main\u0000a'));
    expect(b.byNode.get('main\u0000b')).not.toBe(a.byNode.get('main\u0000b'));
    const c = buildProblemIndex([diag('1', { severity: 'warning' })], b);
    expect(c.byNode.get('main\u0000a')).not.toBe(b.byNode.get('main\u0000a'));
  });

  it('keeps node ids with odd characters apart', () => {
    const idx = buildProblemIndex([diag('1', { graph: 'a', node: 'b\u0000c' }), diag('2', { graph: 'a\u0000b', node: 'c' })]);
    expect(idx.byGraph.get('a')!.length).toBe(1);
  });
});

describe('problemIndexFor / nodeProblems', () => {
  it('memoizes on the input arrays and merges server diagnostics', () => {
    const validation = [diag('1')];
    const server = makeServerState({ diagnostics: [diag('agent-1', { source: 'agent', severity: 'warning' })] });
    const i1 = problemIndexFor(validation, server);
    expect(problemIndexFor(validation, server)).toBe(i1);
    expect(nodeProblems(validation, server, 'main', 'a').map((d) => d.id)).toEqual(['1', 'agent-1']);
    expect(nodeProblems(validation, server, 'main', 'zzz')).toBe(nodeProblems(validation, server, 'main', 'yyy'));
    expect(nodeProblems(validation, server, 'main', 'zzz')).toEqual([]);
    // a new but equal validation array keeps the per-node array
    const again = nodeProblems([diag('1')], server, 'main', 'a');
    expect(again).toBe(nodeProblems(validation, server, 'main', 'a'));
  });

  it('works without server state', () => {
    expect(nodeProblems([diag('1')], null, 'main', 'a').map((d) => d.id)).toEqual(['1']);
    expect(graphProblems([diag('1')], null, 'main').length).toBe(1);
    expect(graphProblems([diag('1')], null, 'nope')).toEqual([]);
  });
});

describe('sortProblems', () => {
  it('orders errors, warnings, infos, then message', () => {
    const out = sortProblems([diag('a', { severity: 'info', message: 'z' }), diag('b', { severity: 'warning', message: 'b' }), diag('c', { message: 'y' }), diag('d', { message: 'a' })]);
    expect(out.map((d) => d.id)).toEqual(['d', 'c', 'b', 'a']);
  });
});
