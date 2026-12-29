/**
 * The tool-argument check (spec §6.5 "Bad arguments → -32602"): the JSON-Schema subset the halugraph tools
 * use, with messages an agent can act on.
 */
import { checkArguments, type ObjectSchema } from './schema';

const schema: ObjectSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
    count: { type: 'integer', minimum: 0, maximum: 10 },
    ratio: { type: 'number', minimum: 0, maximum: 1 },
    flag: { type: 'boolean' },
    level: { type: 'string', enum: ['info', 'error'] },
    labels: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
  },
  required: ['name'],
  additionalProperties: false,
};

describe('checkArguments', () => {
  it('accepts valid arguments (optional ones omitted)', () => {
    expect(checkArguments(schema, { name: 'x' })).toBeNull();
    expect(checkArguments(schema, { name: 'x', count: 3, ratio: 0.5, flag: true, level: 'info', labels: ['a', 'b'] })).toBeNull();
  });

  it('a missing "arguments" counts as {} (and then the required key is missing)', () => {
    expect(checkArguments(schema, undefined)).toBe('missing required argument "name"');
    expect(checkArguments({ type: 'object', properties: {} }, undefined)).toBeNull();
  });

  it.each([
    [null, 'arguments must be an object'],
    [[], 'arguments must be an object'],
    ['x', 'arguments must be an object'],
    [{}, 'missing required argument "name"'],
    [{ name: 3 }, '"name" must be a string (got a number)'],
    [{ name: '' }, '"name" must not be empty'],
    [{ name: 'x', count: 1.5 }, '"count" must be a whole number (got 1.5)'],
    [{ name: 'x', count: -1 }, '"count" must be at least 0 (got -1)'],
    [{ name: 'x', count: 11 }, '"count" must be at most 10 (got 11)'],
    [{ name: 'x', ratio: '0.5' }, '"ratio" must be a number (got a string)'],
    [{ name: 'x', ratio: Number.NaN }, '"ratio" must be a number (got NaN)'],
    [{ name: 'x', flag: 'true' }, '"flag" must be true or false (got a string)'],
    [{ name: 'x', level: 'warn' }, '"level" must be one of: info, error (got "warn")'],
    [{ name: 'x', labels: 'a' }, '"labels" must be a list (got a string)'],
    [{ name: 'x', labels: [] }, '"labels" must have at least 1 item'],
    [{ name: 'x', labels: ['a', 2] }, '"labels[1]" must be a string (got a number)'],
    [{ name: 'x', labels: ['a', ''] }, '"labels[1]" must not be empty'],
    [{ name: 'x', extra: 1 }, 'unknown argument "extra" (allowed: name, count, ratio, flag, level, labels)'],
    [{ name: 'x', name2: null }, 'unknown argument "name2" (allowed: name, count, ratio, flag, level, labels)'],
  ])('%j → %s', (args, message) => {
    expect(checkArguments(schema, args)).toBe(message);
  });

  it('null for an optional argument means "not given"', () => {
    expect(checkArguments(schema, { name: 'x', count: null, level: null })).toBeNull();
  });

  it('a blank-only string counts as empty where minLength is set', () => {
    expect(checkArguments(schema, { name: '   ' })).toBe('"name" must not be empty');
  });

  it('own properties only: __proto__ / constructor keys are unknown arguments, never schema lookups', () => {
    const args = JSON.parse('{"name":"x","__proto__":{"a":1}}');
    expect(checkArguments(schema, args)).toBe('unknown argument "__proto__" (allowed: name, count, ratio, flag, level, labels)');
    expect(checkArguments(schema, { name: 'x', constructor: 1 })).toMatch(/^unknown argument "constructor"/);
  });

  it('a list of objects: each item is an object, whatever is in it', () => {
    const ops: ObjectSchema = { type: 'object', properties: { ops: { type: 'array', items: { type: 'object' } } }, required: ['ops'] };
    expect(checkArguments(ops, { ops: [] })).toBeNull();
    expect(checkArguments(ops, { ops: [{}, { op: 'connect', deep: [1] }] })).toBeNull();
    expect(checkArguments(ops, { ops: [{}, 'x'] })).toBe('"ops[1]" must be an object (got a string)');
    expect(checkArguments(ops, { ops: [[]] })).toBe('"ops[0]" must be an object (got a list)');
    expect(checkArguments(ops, { ops: [null] })).toBe('"ops[0]" must be an object (got null)');
    expect(checkArguments(ops, { ops: {} })).toBe('"ops" must be a list (got an object)');
  });

  it('without additionalProperties:false extra keys pass', () => {
    expect(checkArguments({ type: 'object', properties: {} }, { anything: 1 })).toBeNull();
  });
});
