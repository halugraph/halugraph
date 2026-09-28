import { isMap } from 'yaml';
import { YamlReader, defineKey, isEmptyScalar, isNullScalar } from './yamlRead';

describe('YamlReader', () => {
  it('collects syntax errors with 1-based line/column and never throws', () => {
    const r = new YamlReader('a: "x\n', { file: 'f.yml' });
    expect(r.diagnostics[0]).toMatchObject({ code: 'yaml-syntax', severity: 'error', source: 'yaml', file: 'f.yml' });
    expect(r.diagnostics[0].line).toBeGreaterThanOrEqual(1);
  });

  it('rootMap reports non-mappings once and returns null', () => {
    const r = new YamlReader('- a\n', {});
    expect(r.rootMap()).toBeNull();
    expect(r.rootMap()).toBeNull();
    expect(r.diagnostics.map((d) => d.code)).toEqual(['yaml-not-a-mapping']);
    expect(new YamlReader('', {}).rootMap()).toBeNull();
    expect(new YamlReader('', {}).diagnostics).toEqual([]);
  });

  it('fields: exact lower-case key wins, other spellings are shadowed', () => {
    const r = new YamlReader('Name: A\nname: b\nother: 1\n', { graph: 'g' });
    const f = r.fields(r.rootMap()!, ['name']);
    expect(r.text(f.get('name'), 'name')).toBe('b');
    expect(f.rest.map((e) => e.key)).toEqual(['Name', 'other']);
    expect(f.shadowed.map((s) => s.entry.key)).toEqual(['Name']);
    r.reportShadowed(f, 'n1');
    expect(r.diagnostics[0]).toMatchObject({ code: 'yaml-duplicate-key', node: 'n1', graph: 'g', line: 1, column: 1 });
  });

  it('text: scalars by source text; collections reported', () => {
    const r = new YamlReader('a: 0x10\nb: ~\nc: [1]\nd: "q"\n', {});
    const f = r.fields(r.rootMap()!, ['a', 'b', 'c', 'd']);
    expect(r.text(f.get('a'), 'a')).toBe('0x10');
    expect(r.text(f.get('b'), 'b')).toBeUndefined();
    expect(r.text(f.get('c'), 'c')).toBeUndefined();
    expect(r.text(f.get('d'), 'd')).toBe('q');
    expect(r.diagnostics.map((d) => d.code)).toEqual(['yaml-invalid-field']);
  });

  it('number: numbers and numeric strings only', () => {
    const r = new YamlReader('a: 1.5\nb: "2"\nc: x\nd: ""\ne: .inf\n', {});
    const f = r.fields(r.rootMap()!, ['a', 'b', 'c', 'd', 'e']);
    expect([r.number(f.get('a')), r.number(f.get('b')), r.number(f.get('c')), r.number(f.get('d')), r.number(f.get('e'))]).toEqual([
      1.5,
      2,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('plain: converts collections, resolves aliases, cuts cycles', () => {
    const r = new YamlReader('a: &x {k: [1, "two", null]}\nb: *x\nc: &c [1, *c]\n', {});
    const f = r.fields(r.rootMap()!, []);
    const [a, b, c] = f.rest.map((e) => r.plain(e.value));
    expect(a).toEqual({ k: [1, 'two', null] });
    expect(b).toEqual(a);
    expect(c).toEqual([1, null]);
    expect(r.diagnostics.map((d) => d.code)).toEqual(['yaml-cyclic-alias']);
  });

  it('deref reports unknown aliases', () => {
    const r = new YamlReader('a: *nope\n', {});
    const root = r.rootMap()!;
    expect(isMap(root)).toBe(true);
    const f = r.fields(root, ['a']);
    expect(f.get('a')).toBeNull();
    expect(r.diagnostics.map((d) => d.code)).toContain('yaml-unresolved-alias');
  });

  it('ids are unique per reader', () => {
    const r = new YamlReader('x: 1\n', { graph: 'g' });
    r.report('c', 'error', 'm');
    r.report('c', 'error', 'm');
    expect(r.diagnostics.map((d) => d.id)).toEqual(['yaml:c:g::', 'yaml:c:g:::2']);
  });
});

describe('helpers', () => {
  it('defineKey stores "__proto__" as data', () => {
    const o: Record<string, unknown> = {};
    defineKey(o, '__proto__', 1);
    expect(Object.keys(o)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(o)).toBe(Object.prototype);
  });

  it('isNullScalar / isEmptyScalar', () => {
    const r = new YamlReader('a: ~\nb: ""\nc: x\n', {});
    const f = r.fields(r.rootMap()!, ['a', 'b', 'c']);
    const node = (k: string) => r.rootMap()!.items.find((p) => (p.key as { value: string }).value === k)!.value as never;
    expect(isNullScalar(node('a'))).toBe(true);
    expect(isEmptyScalar(node('b'))).toBe(true);
    expect(isEmptyScalar(node('c'))).toBe(false);
    expect(f.get('c')).not.toBeNull();
  });
});
