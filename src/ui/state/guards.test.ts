import { makeAll, makeGraph, makeNodeType } from '../test/fixtures';
import { isAllResponse } from './guards';

describe('isAllResponse', () => {
  it('accepts a well-formed response (also empty projects)', () => {
    expect(isAllResponse(makeAll())).toBe(true);
    expect(isAllResponse(makeAll({}, {}))).toBe(true);
    expect(isAllResponse(makeAll({ 'synth/voice ✨': makeGraph() }, { 'ui/button': makeNodeType() }))).toBe(true);
  });

  it.each([
    ['null', null],
    ['a string', 'oops'],
    ['an array', []],
    ['an empty object', {}],
    ['hlg missing', { graphs: {}, nodes: {} }],
    ['hlg not an object', { hlg: 'x', graphs: {}, nodes: {} }],
    ['graphs an array', { hlg: {}, graphs: [], nodes: {} }],
    ['nodes missing', { hlg: {}, graphs: {} }],
    ['graph entry without graph', { hlg: {}, graphs: { main: { file: 'graphs/main.yml' } }, nodes: {} }],
    ['graph without a nodes array', { hlg: {}, graphs: { main: { graph: { description: '' } } }, nodes: {} }],
    ['node entry without nodeType', { hlg: {}, graphs: {}, nodes: { x: { file: 'nodes/x.yaml' } } }],
    ['node entry null', { hlg: {}, graphs: {}, nodes: { x: null } }],
  ])('rejects %s', (_label, value) => {
    expect(isAllResponse(value)).toBe(false);
  });
});
