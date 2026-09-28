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
    ['vg missing', { graphs: {}, nodes: {} }],
    ['vg not an object', { vg: 'x', graphs: {}, nodes: {} }],
    ['graphs an array', { vg: {}, graphs: [], nodes: {} }],
    ['nodes missing', { vg: {}, graphs: {} }],
    ['graph entry without graph', { vg: {}, graphs: { main: { file: 'graphs/main.yml' } }, nodes: {} }],
    ['graph without a nodes array', { vg: {}, graphs: { main: { graph: { description: '' } } }, nodes: {} }],
    ['node entry without nodeType', { vg: {}, graphs: {}, nodes: { x: { file: 'nodes/x.yaml' } } }],
    ['node entry null', { vg: {}, graphs: {}, nodes: { x: null } }],
  ])('rejects %s', (_label, value) => {
    expect(isAllResponse(value)).toBe(false);
  });
});
