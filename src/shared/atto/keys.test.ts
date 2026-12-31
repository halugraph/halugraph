import { makeRng } from '../testHelpers';
import type { AttoLine, AttoShape } from './contract';
import { assignKeys, commonRow } from './keys';
import { eachLine, eachPart, partsOf, shapeOf } from './shape';
import { damage, randomProgram } from './testPrograms';

const program = (body: string) => `atto core 1\nunit t/x\n\n${body}`;
const first = (body: string) => assignKeys(shapeOf(program(body)), null, 'a');
const next = (last: AttoShape, body: string, fresh = 'b', seen: AttoShape | null = null) => assignKeys(shapeOf(program(body)), last, fresh, seen);

/** Text of each line → its key; `path` tells equal lines apart. */
function lines(s: AttoShape): [string, string][] {
  const out: [string, string][] = [];
  for (const f of s.functions) {
    out.push([f.text, f.key]);
    eachLine(f.body, (l) => out.push([l.text, l.key]));
  }
  return out;
}
const keyOf = (s: AttoShape, text: string) => lines(s).find(([t]) => t === text)?.[1];

function allKeys(s: AttoShape): string[] {
  const out: string[] = [];
  for (const f of s.functions) {
    out.push(f.key, ...f.params.map((p) => p.key));
    eachLine(f.body, (l) => {
      out.push(l.key, ...(l.blocks ?? []).map((b) => b.key));
      eachPart(partsOf(l), (p) => out.push(p.key, ...(p.params ?? []).map((q) => q.key)));
    });
  }
  return out;
}

const BASE = 'fn f(n, k)\n  let a = n + 1\n  var b = a\n  while b < k\n    b += 1\n    if b == 3\n      do print(b)\n    else\n      do print(a)\n  return b\n\nfn main()\n  do print(f(1, 2))\n';

describe('assignKeys (spec §15.3 Keys)', () => {
  const kept = (before: string, after: string, lost: string[] = []) => {
    const a = first(before);
    const b = next(a, after);
    for (const [text, key] of lines(a)) {
      if (lost.includes(text)) expect(lines(b).map(([, k]) => k), text).not.toContain(key);
      else expect(keyOf(b, text), text).toBe(key);
    }
    return b;
  };

  it('keeps every key when nothing, or only the order of functions, changed', () => {
    kept(BASE, BASE);
    const [f, main] = BASE.split('\n\n');
    kept(BASE, `${main}\n${f}\n`);
  });

  it('keeps all others when a line is put in, taken out or edited', () => {
    const b = kept(BASE, BASE.replace('  var b = a\n', '  note new\n  var b = a\n'));
    expect(keyOf(b, 'note new')).toMatch(/^b/);
    kept(BASE, BASE.replace('    b += 1\n', ''), ['b += 1']);
    const a = first(BASE);
    expect(keyOf(next(a, BASE.replace('b += 1', 'b += 2')), 'b += 2')).toBe(keyOf(a, 'b += 1'));
    expect(keyOf(next(a, BASE.replace('while b < k', 'while b < n')), 'b += 1')).toBe(keyOf(a, 'b += 1'));
    expect(keyOf(next(a, BASE.replace('while b < k', 'for i in 0 .. k')), 'b += 1')).toBe(keyOf(a, 'b += 1'));
  });

  it('keeps a line while a person types in it and it cannot be read', () => {
    const a = first(BASE);
    for (const [line, half] of [['let a = n + 1', 'let a = n +'], ['return b', 'return ('], ['b += 1', 'b +'], ['while b < k', 'while b <']]) {
      const b = next(a, BASE.replace(line, half));
      expect(keyOf(b, half), half).toBe(keyOf(a, line));
      expect(keyOf(b, 'if b == 3')).toBe(keyOf(a, 'if b == 3'));
      expect(keyOf(next(b, BASE, 'c'), line)).toBe(keyOf(a, line));
    }
  });

  it('knows a declaration by its name, a line by its id, a parameter by its name and then by its place', () => {
    const a = first('fn f(n, k)\n  let x = 1\n  let y = 2\n  do@abcd print(n)\n  do print(k)\n');
    const b = next(a, 'fn f(int k, m)\n  let float y = 3\n  do print(m)\n  do@abcd print(m + 1)\n  let x = 7\n');
    expect(keyOf(b, 'let float y = 3')).toBe(keyOf(a, 'let y = 2'));
    expect(keyOf(b, 'do print(m + 1)')).toBe(keyOf(a, 'do print(n)'));
    expect(b.functions[0].params.map((p) => p.key)).toEqual([a.functions[0].params[1].key, a.functions[0].params[0].key]);
  });

  it('follows lines that an if is put around, and out of it again', () => {
    const plain = 'fn f(n)\n  let a = n\n  do print(a)\n  do print(n)\n  return a\n';
    const inside = 'fn f(n)\n  let a = n\n  if n == 1\n    do print(a)\n    do print(n)\n  return a\n';
    kept(plain, inside);
    kept(inside, plain, ['if n == 1']);
  });

  it('knows a function by id, by name, and by its body when only the name changed', () => {
    const a = first('fn@abcd one(n)\n  return n\n\nfn two(n)\n  return n * 2\n\nfn three()\n  do print(1)\n');
    const b = next(a, 'fn@abcd uno(n)\n  return n + 7\n\nfn zwei(n)\n  return n * 2\n\nfn three()\n  do print(2)\n');
    expect(b.functions.map((f) => f.key)).toEqual(a.functions.map((f) => f.key));
  });

  it('gives a function back its keys after its header could not be read', () => {
    const seen = first(BASE);
    const broken = next(seen, BASE.replace('fn f(n, k)', 'fn f(n,'), 'b', seen);
    expect(broken.functions.map((f) => f.name)).toEqual(['main']);
    expect(allKeys(next(broken, BASE, 'c', seen))).toEqual(allKeys(seen));
  });

  it('never gives a key again that was gone, not even to an equal line', () => {
    const a = first('fn f(n)\n  do print(1)\n  do print(n)\n');
    const b = next(a, 'fn f(n)\n  do print(n)\n', 'b');
    const c = next(b, 'fn f(n)\n  do print(n)\n  note z\n', 'c');
    expect(allKeys(a)).not.toContain(keyOf(c, 'note z'));
  });

  it('1000 random programs: keys are unique, an edit of one line keeps all others, and damage breaks nothing', () => {
    for (let seed = 1; seed <= 1000; seed++) {
      const r = makeRng(seed);
      const text = randomProgram(r);
      const a = assignKeys(shapeOf(text), null, 'a');
      const all: AttoLine[] = [];
      a.functions.forEach((f) => eachLine(f.body, (l) => all.push(l)));
      const where = `seed ${seed}\n${text}`;
      expect(new Set(allKeys(a)).size, where).toBe(allKeys(a).length);
      expect(allKeys(assignKeys(shapeOf(text), a, 'b')), where).toEqual(allKeys(a));

      // One line gets another expression, or a line is put in above it.
      const file = text.split('\n');
      const line = r.pick(all);
      const put = r.chance(0.5);
      const at = line.line - 1;
      const edited = put ? [...file.slice(0, at), `${' '.repeat(line.column - 1)}note put in`, ...file.slice(at)] : file.map((t, i) => (i === at && /^ *(let|var|do|return) /.test(t) ? `${t} + 1` : t));
      const b = assignKeys(shapeOf(edited.join('\n')), a, 'b');
      const now = new Map<number, AttoLine>();
      b.functions.forEach((f) => eachLine(f.body, (l) => now.set(l.line, l)));
      // Equal neighbours cannot be told apart, so the line that is found may be another one with the same text.
      for (const l of all) {
        const n = now.get(l.line + (put && l.line >= line.line ? 1 : 0))!;
        const twin = all.find((x) => x.key === n.key);
        expect(twin?.text ?? '', `${where}\nline ${l.line}: ${l.text}\nafter ${edited.join('\n')}`).toBe(l.text);
      }

      const c = assignKeys(shapeOf(damage(r, text)), a, 'c');
      expect(new Set(allKeys(c)).size, where).toBe(allKeys(c).length);
      const d = assignKeys(shapeOf(text), c, 'd', a);
      expect(new Set(allKeys(d)).size, where).toBe(allKeys(d).length);
    }
  }, 120_000);
});

describe('commonRow', () => {
  it('finds a longest row, and with a small table still a right one', () => {
    for (let seed = 1; seed <= 500; seed++) {
      const r = makeRng(seed);
      const row = () => Array.from({ length: r.int(9) }, () => r.pick(['a', 'b', 'c']));
      const [a, b] = [row(), row()];
      const longest = (i: number, j: number): number => (i === a.length || j === b.length ? 0 : a[i] === b[j] ? 1 + longest(i + 1, j + 1) : Math.max(longest(i + 1, j), longest(i, j + 1)));
      for (const table of [1e6, 0]) {
        const pairs = commonRow(a, b, table);
        if (table) expect(pairs.length, `seed ${seed}`).toBe(longest(0, 0));
        pairs.forEach(([x, y], i) => {
          expect(a[x]).toBe(b[y]);
          if (i) expect(x > pairs[i - 1][0] && y > pairs[i - 1][1]).toBe(true);
        });
      }
    }
  });
});
