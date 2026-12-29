import type { GraphEditChange } from '../shared/types';
import { graphEditLogText } from './graphEditLog';

const change = (graph: string, patch: Partial<GraphEditChange> = {}): GraphEditChange => ({ graph, event: 'change', added: [], changed: [], removed: [], ...patch });

describe('graphEditLogText', () => {
  it.each<[string | undefined, GraphEditChange[], string]>([
    ['Added an echo after the filter', [change('main', { added: ['echo'], changed: ['filter', 'vca'] }), change('echo', { event: 'add', added: ['a', 'b'] })], 'Added an echo after the filter: main (+echo), echo (new)'],
    [undefined, [change('main', { removed: ['a', 'b'] })], 'Graphs changed: main (-a, -b)'],
    ['', [change('main', { changed: ['osc'] })], 'Graphs changed: main (osc changed)'],
    ['Louder.', [change('main', { changed: ['a', 'b', 'c', 'd'] })], 'Louder: main (4 nodes changed)'],
    ['x', [change('main', { added: ['a', 'b', 'c', 'd'], removed: ['e'] })], 'x: main (+4 nodes, -e)'],
    ['x', [change('main'), change('old', { event: 'unlink', removed: ['a'] })], 'x: main (description), old (deleted)'],
    ['x', Array.from({ length: 8 }, (_, i) => change(`g${i}`, { event: 'add' })), 'x: g0 (new), g1 (new), g2 (new), g3 (new), g4 (new), g5 (new), 2 more'],
  ])('%j', (summary, changes, text) => {
    expect(graphEditLogText(summary, changes)).toBe(text);
  });
});
