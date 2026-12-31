import { makeRng } from '../testHelpers';
import { findTypes, readShape } from './analyse';
import { carrySeen, typeChanges, type Typed } from './changes';
import type { AttoTypeChange } from './contract';
import { cutReport } from './cut';
import { check } from './core/check';
import { report } from './core/report';
import { parse } from './core/syntax';
import { damage, randomProgram } from './testPrograms';

const program = (body: string) => `atto core 1\nunit t/x\n\n${body}`;
let run = 0;
function version(text: string, last: Typed | null = null): Typed & { changes: AttoTypeChange[] } {
  const v = last && { version: '', ...last };
  const req = { run: ++run, version: `v${run}`, text, last: v, seen: v };
  const shape = readShape(req);
  const { report: found, changes } = findTypes(req, shape);
  return { shape, report: found, changes };
}
const told = (before: string, after: string) => version(program(after), version(program(before))).changes.map((c) => [c.what, c.label, c.before, c.after, c.edited]);

describe('typeChanges (spec §15.3 Changed types)', () => {
  it('tells a type that a later line decides, on the line that nobody edited', () => {
    expect(told('fn main()\n  var sum = 0\n  do print(sum)\n', 'fn main()\n  var sum = 0\n  sum += 0.5\n  do print(sum)\n')).toEqual([['name', 'sum', 'int', 'float', false]]);
  });

  it('tells parameters and results, with whether the header was edited', () => {
    expect(told('fn f(int n)\n  return n\n', 'fn f(float n)\n  return n\n')).toEqual([['parameter', 'n', 'int', 'float', true], ['result', 'f', 'int', 'float', true]]);
    expect(told('fn f(x)\n  return x\n', 'fn f(x)\n  let int y = x\n  return x\n')).toEqual([['parameter', 'x', 'T1', 'int', false], ['result', 'f', 'T1', 'int', false]]);
  });

  it('tells a value in a line that declares nothing, once, with its part', () => {
    const a = version(program('fn main()\n  let int n = 3\n  do print(2 * (n + 1))\n  let bool b = true\n'));
    const b = version(program('fn main()\n  let u8 n = 3\n  do print(2 * (n + 1))\n  let bool b = true\n'), a);
    // The product changed just as n did: it is told at n.
    expect(b.changes.map((c) => c.label)).toEqual(['n']);
    const before = 'fn f(x)\n  return x\n\nfn main()\n  let y = f(1)\n  do print(f(2))\n';
    expect(told(before, before.replace('return x', 'return to<u8>(x)'))).toEqual([
      ['result', 'f', 'T1', 'u8', false],
      ['name', 'y', 'int', 'u8', false],
      ['value', 'do print(f(2))', 'int', 'u8', false],
    ]);
  });

  it('is silent about new and removed things, other numbers of open types, and an edited line that declares nothing', () => {
    expect(told('fn f(x, y)\n  return y\n', 'fn f(x, y)\n  let a = x\n  let b = y\n  return y\n')).toEqual([]);
    expect(told('fn f(b)\n  return b\n', 'fn f(a, b)\n  let c = a + 1\n  return b\n')).toEqual([]);
    expect(told('fn main()\n  do print(1)\n', 'fn main()\n  do print(1.5)\n  let z = 3\n')).toEqual([]);
    expect(told('fn main()\n  let g = ${ $0 }\n  do print(g(1))\n', 'fn main()\n  note x\n  let g = ${ $0 }\n  do print(g(1))\n')).toEqual([]);
  });

  it('leaves a function out while it cannot be read, and tells what changed when it can be read again', () => {
    const a = version(program('fn main()\n  var sum = 0\n  do print(sum)\n'));
    const b = version(program('fn main()\n  var sum = 0\n  sum +=\n  do print(sum)\n'), a);
    expect(b.changes).toEqual([]);
    const shape = readShape({ run: ++run, text: program('fn main()\n  var sum = 0\n  sum += 0.5\n  do print(sum)\n'), last: { version: '', ...b }, seen: { version: '', ...a } });
    const found = findTypes({ run, version: '', text: program('fn main()\n  var sum = 0\n  sum += 0.5\n  do print(sum)\n'), seen: { version: '', ...a } }, shape);
    expect(found.changes.map((c) => c.label)).toEqual(['sum']);
  });

  it('compares with the first version that could be read, if the seen one could not', () => {
    const bad = version(program('fn f(n)\n  return n +\n\nfn main()\n  var sum = 0 +\n  do print(sum)\n'));
    const good = version(program('fn f(n)\n  return n +\n\nfn main()\n  var sum = 0\n  do print(sum)\n'), bad);
    const seen = carrySeen(bad, good);
    expect(seen.shape.functions.map((f) => f.broken)).toEqual([true, undefined]);
    expect(carrySeen(seen, good)).toBe(seen);
    const later = version(program('fn f(n)\n  return n +\n\nfn main()\n  var sum = 0\n  sum += 0.5\n  do print(sum)\n'), good);
    expect(typeChanges(seen, later).changes.map((c) => c.label)).toEqual(['sum']);
    expect(typeChanges(bad, later).changes).toEqual([]);
  });

  /** What the page does: each version is compared with the seen one, which takes in what is new. */
  const row = (...bodies: string[]) => {
    let last: Typed | null = null;
    let seen: (Typed & { version: string }) | null = null;
    let changes: AttoTypeChange[] = [];
    for (const body of bodies) {
      const req = { run: ++run, version: `v${run}`, text: program(body), last: last && { version: '', ...last }, seen };
      const shape = readShape(req);
      const { report: found, changes: now, later } = findTypes(req, shape);
      last = { shape, report: found };
      seen = seen ? { ...carrySeen(seen, last), later } : { version: '', ...last };
      changes = now;
    }
    return changes.map((c) => [c.what, c.label, c.before, c.after, c.edited]);
  };

  it('tells the change of a line that is newer than the seen version', () => {
    const main = (more: string) => `fn main()\n  let float gain = 0.5\n${more}`;
    expect(row(main(''), main('  var sum = 1\n'), main('  var sum = 1\n  sum = sum * gain\n'))).toEqual([['name', 'sum', 'int', 'float', false]]);
    // a person who edits the new line itself knows
    expect(row(main(''), main('  var sum = 1\n'), main('  var sum = 1.5\n'))).toEqual([]);
    // the same in a line that was edited and in a new function
    const print = (type: string, n: number) => `fn f(x)\n  return x\n\nfn main()\n  let ${type} k = 1\n  do print(f(k) + ${n})\n`;
    expect(row(print('int', 1), print('int', 2), print('u8', 2)).map((c) => c[1])).toEqual(['k']);
    expect(row('fn main()\n  do print(1)\n', 'fn main()\n  do print(1)\n\nfn g()\n  var a = 1\n  return a\n', 'fn main()\n  do print(1)\n\nfn g()\n  var a = 1\n  a += 0.5\n  return a\n')).toEqual([['result', 'g', 'int', 'float', false], ['name', 'a', 'int', 'float', false]]);
  });

  it('tells the change of a type that was not known in the seen version', () => {
    const main = (type: string, more = '') => `fn main()\n  var a = ${type}\n  let b = a\n${more}`;
    expect(row(main('nope'), main('1'), main('1', '  let u8 c = b\n')).filter((c) => c[1] === 'b')).toEqual([['name', 'b', 'int', 'u8', false]]);
  });

  it('tells a number that each use decides now, with the types of the uses', () => {
    const half = (more: string, arg: string) => `fn half(x)\n  var t = 200\n  do print(t + t)\n${more}  return x\n\nfn main()\n  do half(${arg})\n`;
    const by = '  do print(t == x)\n';
    expect(told(half('', 'to<u8>(1)'), half(by, 'to<u8>(1)'))).toEqual([['name', 't', 'int', 'u8', false]]);
    expect(told(half(by, 'to<u8>(1)'), half('', 'to<u8>(1)'))).toEqual([['name', 't', 'u8', 'int', false]]);
    expect(told(half('', '1'), half(by, '1'))).toEqual([]);
  });

  it('says what fitted an open type, because its name means something else now', () => {
    const [c] = version(program('fn f(x)\n  let int y = x\n  return y\n'), version(program('fn f(x)\n  let y = x * 2\n  return y\n'))).changes;
    expect(c).toMatchObject({ label: 'x', before: 'T1', beforeOpen: { T1: 'number' }, after: 'int' });
  });

  it('cuts the list and counts the rest', () => {
    const names = Array.from({ length: 9 }, (_, i) => `  let v${i} = n\n`).join('');
    const a = version(program(`fn f(int n)\n${names}`));
    const b = version(program(`fn f(u8 n)\n${names}`), a);
    expect(typeChanges(a, b, 4)).toMatchObject({ changes: { length: 4 }, moreChanges: 6 });
  });

  it('500 random programs: no change without an edit, and every change is a key of the new shape with two types', () => {
    for (let seed = 1; seed <= 500; seed++) {
      const r = makeRng(seed);
      const text = randomProgram(r, 3, 4);
      const a = version(text);
      expect(version(text, a).changes, `seed ${seed}\n${text}`).toEqual([]);
      const b = version(damage(r, text), a);
      const keys = JSON.stringify(b.shape);
      for (const c of b.changes) {
        expect(c.before, `seed ${seed}`).not.toBe('?');
        expect(keys).toContain(`"key":"${c.key}"`);
      }
    }
  }, 120_000);
});

describe('cutReport', () => {
  const made = (text: string, limits = {}) => {
    const shape = readShape({ run: 1, text, last: null, seen: null });
    return cutReport(report(check(parse(text))), shape, { usePlaces: 60_000, needs: 100, steps: 60_000, errors: 500, letters: 1000, ...limits });
  };

  it('names each use by its function and types, the same after lines moved', () => {
    const body = (extra: string) => program(`fn f(g, x)\n  return g(x)\n\nfn main()\n${extra}  let k = \${ $0 }\n  do print(f(k, 1))\n  do print(f(k, 0.5))\n  do print(f(\${ $0 }, 1))\n`);
    const a = version(body(''));
    const later = version(body('  note one\n  note two\n'), a);
    const names = (v: Typed) => v.report.functions[0].instances.map((u) => u.key).sort();
    expect(new Set(names(a)).size).toBe(3);
    expect(names(later)).toEqual(names(a));
  });

  it('names the line where two types meet', () => {
    const r = made(program('fn area<T>(T w, T h)\n  return w * h\n\nfn main()\n  let float w = 1.5\n  let int h = 2\n  do print(area(w, h))\n'));
    expect(r.errors.map((e) => [e.causes.map((c) => c.line), e.meets?.line])).toEqual([[[8, 9], 10]]);
  });

  it('says how much each limit left out', () => {
    const text = program(`fn f(x)\n  return x + x * x - x\n\nfn main()\n  do print(f(1))\n  do print(f(2.5))\n${'  do print(nope)\n'.repeat(9)}`);
    const r = made(text, { needs: 1, errors: 4 });
    expect([r.functions[0].needs.length, r.functions[0].moreNeeds]).toEqual([1, made(text).functions[0].needs.length - 1]);
    expect([r.errors.length, r.moreErrors]).toEqual([4, 5]);
    const uses = made(text.replace(/ {2}do print\(nope\)\n/g, ''), { usePlaces: 10 }).functions.flatMap((f) => f.instances);
    expect(uses.length).toBe(3);
    expect(uses.filter((u) => u.places).length).toBeLessThan(3);
    expect(uses.every((u) => (u.places === undefined) === (u.calls === undefined))).toBe(true);
    expect(made(text, { letters: 5 }).errors.every((e) => e.text.length <= 6)).toBe(true);
  });

  it('keeps the report of a program that doubles its needs at each level small', () => {
    const levels = Array.from({ length: 12 }, (_, i) => `fn f${i + 1}(g, x)\n  return f${i}(g, f${i}(g, x))\n`).join('\n');
    const text = program(`fn f0(g, x)\n  return g(x)\n\n${levels}\nfn main()\n  do print(f12(\${ $0 + 1 }, 1))\n`);
    expect(text.length).toBeLessThan(1000);
    expect(JSON.stringify(made(text)).length).toBeLessThan(2_000_000);
  });
});
