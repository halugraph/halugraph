import type { GraphDoc } from '../../../shared';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { callersOf, goUp, pathTo } from './graphPath';
import { gnode, seedStore } from './test-utils';

const calling = (...targets: string[]): GraphDoc => ({ description: '', nodes: targets.map((graph, i) => gnode(`c${i}`, 'subgraph', { graph })) });
const graphs = (docs: Record<string, GraphDoc>) => Object.fromEntries(Object.entries(docs).map(([name, doc]) => [name, { doc }]));
const names = (path: { graph: string }[]) => path.map((c) => c.graph);

describe('pathTo', () => {
  const nested = graphs({ main: calling('echo', 'mix'), echo: calling('mix'), mix: calling('filter'), filter: calling(), alone: calling('filter') });

  it('the shortest way from the main graph, with the calling nodes', () => {
    expect(pathTo(nested, 'main', 'filter', {})).toEqual([{ graph: 'main', node: 'c1' }, { graph: 'mix', node: 'c0' }]);
    expect(pathTo(nested, 'main', 'main', {})).toEqual([]);
    expect(pathTo(nested, 'main', 'alone', {})).toEqual([]);
    expect(pathTo(nested, undefined, 'filter', {})).toEqual([]);
  });

  it('two callers: the way the user came in, completed from the main graph', () => {
    expect(names(pathTo(nested, 'main', 'filter', { filter: { graph: 'mix', node: 'c0' }, mix: { graph: 'echo', node: 'c0' } }))).toEqual(['main', 'echo', 'mix']);
    expect(names(pathTo(nested, 'main', 'filter', { filter: { graph: 'alone', node: 'c0' } }))).toEqual(['alone']);
  });

  it('a way in whose graph or calling node is gone does not count', () => {
    for (const by of [{ graph: 'deleted', node: 'c0' }, { graph: 'alone', node: 'gone' }, { graph: 'main', node: 'c0' }]) {
      expect(names(pathTo(nested, 'main', 'filter', { filter: by }))).toEqual(['main', 'mix']);
    }
  });

  it('graphs that call themselves or each other are in it once', () => {
    const loop = graphs({ main: calling('a', 'main'), a: calling('b', 'a'), b: calling('a', 'main') });
    expect(names(pathTo(loop, 'main', 'b', { b: { graph: 'a', node: 'c0' }, a: { graph: 'b', node: 'c0' } }))).toEqual(['main', 'a']);
    expect(pathTo(loop, 'main', 'main', { main: { graph: 'main', node: 'c1' } })).toEqual([]);
    expect(callersOf(loop, 'a')).toEqual([{ graph: 'main', node: 'c0' }, { graph: 'b', node: 'c0' }]);
  });

  it('a map starts at maps/main', () => {
    const maps = graphs({ main: calling('maps/ideas'), 'maps/main': { ...calling('maps/ideas'), kind: 'map' }, 'maps/ideas': { ...calling(), kind: 'map' } });
    expect(names(pathTo(maps, 'main', 'maps/ideas', {}))).toEqual(['maps/main']);
  });
});

describe('goUp', () => {
  it('reveals the calling node, also of a graph the main graph does not lead to', () => {
    seedStore({ main: calling('a'), a: calling(), other: calling('b'), b: calling() });
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    for (const graph of ['a', 'b', 'main']) goUp(graph);
    expect(reveal.mock.calls).toEqual([['main', 'c0'], ['other', 'c0']]);
    reveal.mockRestore();
    expect(useStore.getState().graphs.a).toBeDefined();
  });
});
