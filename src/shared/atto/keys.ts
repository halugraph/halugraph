/**
 * Names lines, parameters and functions across versions of a program (docs/spec.md §15.3 Keys). The checker's numbers shift with
 * every inserted line; selection, open frames and changed types must not.
 *
 * `assignKeys(shape, last, fresh, seen)` writes the keys into a new shape. What was in `last` keeps its key, what finds no partner
 * gets a new one, `fresh` + a number. The caller gives another `fresh` for each version, so no key ever stands for two things.
 *
 * Which is which
 * --------------
 *   functions   by `@id`; by name; by an equal body
 *   lines       in each pair of blocks: by `@id`; the longest common row of equal lines with all that is in them; between those the
 *               longest common row of equal heads; then a declaration of the same name; the same kind in order; and in order
 *               whatever is left where one of the two cannot be read, or both hold blocks
 *   moved       what is left in a function on both sides and reads the same, in order: lines that were put into an `if`
 *   parts       the key of their line and the way from its root
 *
 * A function that is not in `last`, because its header could not be read for a moment, is looked for in `seen`.
 */
import type { AttoBlock, AttoFunction, AttoLine, AttoName, AttoPart, AttoShape } from './contract';

/** The most cells of the table that finds the longest common row. Above it each one takes the next equal one. */
const TABLE = 1_000_000;

function group<T>(at: Map<string, T[]>, key: string, x: T): void {
  const all = at.get(key);
  if (all) all.push(x);
  else at.set(key, [x]);
}

/** Pairs of equal texts in two rows, both in order: as many as can be. */
export function commonRow(a: readonly string[], b: readonly string[], table: number = TABLE): [number, number][] {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const out: [number, number][] = [];
  for (let i = 0; i < start; i++) out.push([i, i]);
  const n = endA - start;
  const m = endB - start;
  if (n * m > table) {
    const at = new Map<string, number[]>();
    for (let j = endB - 1; j >= start; j--) group(at, b[j], j);
    let last = start - 1;
    for (let i = start; i < endA; i++) {
      const all = at.get(a[i]);
      while (all?.length && all[all.length - 1] <= last) all.pop();
      if (all?.length) out.push([i, (last = all.pop()!)]);
    }
  } else if (n && m) {
    const wide = m + 1;
    const best = new Uint32Array((n + 1) * wide);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        best[i * wide + j] = a[start + i] === b[start + j] ? best[(i + 1) * wide + j + 1] + 1 : Math.max(best[(i + 1) * wide + j], best[i * wide + j + 1]);
      }
    }
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (a[start + i] === b[start + j]) out.push([start + i++, start + j++]);
      else if (best[(i + 1) * wide + j] >= best[i * wide + j + 1]) i++;
      else j++;
    }
  }
  for (let i = 0; endA + i < a.length; i++) out.push([endA + i, endB + i]);
  return out;
}

/** The whole text of a line, with everything in its blocks. */
function deepText(l: AttoLine, known: Map<AttoLine, string>): string {
  const old = known.get(l);
  if (old !== undefined) return old;
  const text = l.blocks ? l.blocks.map((b) => `${b.text}\n${b.body.map((x) => ` ${deepText(x, known)}`).join('\n')}`).join('\n') : l.text;
  known.set(l, text);
  return text;
}

const declares = (l: AttoLine) => (l.kind === 'let' || l.kind === 'var' || (l.kind === 'bad' && l.name) ? 'name' : l.kind);

class Matcher {
  private readonly deep = new Map<AttoLine, string>();
  private count = 0;
  private readonly fresh: string;

  constructor(fresh: string) {
    this.fresh = fresh;
  }

  next(): string {
    return `${this.fresh}${++this.count}`;
  }

  fn(now: AttoFunction, old: AttoFunction | undefined): void {
    now.key = old?.key ?? this.next();
    this.names(now.params, old?.params);
    const leftOld: AttoLine[] = [];
    const leftNow: AttoLine[] = [];
    this.body(now.body, old?.body ?? [], leftNow, leftOld);
    this.moved(leftNow, leftOld);
  }

  private names(now: AttoName[], old: AttoName[] | undefined): void {
    const left = [...(old ?? [])];
    for (const p of now) {
      const i = left.findIndex((o) => o.name === p.name);
      if (i >= 0) p.key = left.splice(i, 1)[0].key;
    }
    // A parameter with another name is the same one if all others are.
    const without = now.filter((p) => !p.key);
    for (const p of without) p.key = left.length === without.length && old?.length === now.length ? left.shift()!.key : this.next();
  }

  /** Pairs the lines of two blocks. What finds no partner goes into the two lists. */
  private body(now: AttoLine[], old: AttoLine[], leftNow: AttoLine[], leftOld: AttoLine[]): void {
    const found = new Map<AttoLine, AttoLine>();
    const taken = new Set<AttoLine>();
    const pair = (n: AttoLine, o: AttoLine) => {
      found.set(n, o);
      taken.add(o);
    };
    const tags = new Map(old.filter((l) => l.tag).map((l) => [l.tag, l]));
    for (const n of now) {
      const o = n.tag ? tags.get(n.tag) : undefined;
      if (o && !taken.has(o)) pair(n, o);
    }
    // Lines whose partner stands in order. The gaps between them are searched further.
    const gaps = (a: AttoLine[], b: AttoLine[], text: (l: AttoLine) => string): [AttoLine[], AttoLine[]][] => {
      const out: [AttoLine[], AttoLine[]][] = [];
      let i = 0;
      let j = 0;
      for (const [x, y] of [...commonRow(a.map(text), b.map(text)), [a.length, b.length]]) {
        if (x > i && y > j) out.push([a.slice(i, x), b.slice(j, y)]);
        if (x < a.length) pair(a[x], b[y]);
        [i, j] = [x + 1, y + 1];
      }
      return out;
    };
    const free = [now.filter((l) => !found.has(l)), old.filter((l) => !taken.has(l))];
    const first = gaps(free[0], free[1], (l) => `${l.kind} ${deepText(l, this.deep)}`);
    const rest = first.flatMap(([a, b]) => gaps(a, b, (l) => `${l.kind} ${l.text}`));
    for (const [a, b] of rest) this.gap(a, b, pair);
    for (const n of now) {
      const o = found.get(n);
      if (o) this.line(n, o, leftNow, leftOld);
      else leftNow.push(n);
    }
    leftOld.push(...old.filter((l) => !taken.has(l)));
  }

  /** Two rows of lines between the same neighbours, none of them equal. */
  private gap(now: AttoLine[], old: AttoLine[], pair: (n: AttoLine, o: AttoLine) => void): void {
    let a = now;
    let b = old;
    /** In order: each takes the next one that `key` calls the same. */
    const take = (key: (l: AttoLine) => string | null) => {
      const at = new Map<string, AttoLine[]>();
      for (const o of b) {
        const k = key(o);
        if (k !== null) group(at, k, o);
      }
      const done = new Set<AttoLine>();
      for (const n of a) {
        const k = key(n);
        const o = k === null ? undefined : at.get(k)?.shift();
        if (!o) continue;
        pair(n, o);
        done.add(n).add(o);
      }
      a = a.filter((l) => !done.has(l));
      b = b.filter((l) => !done.has(l));
    };
    take((l) => (l.name ? `${declares(l)} ${l.name}` : null));
    take((l) => declares(l));
    if (a.length !== b.length) return;
    a.forEach((n, i) => {
      if (n.kind === 'bad' || b[i].kind === 'bad' || (n.blocks && b[i].blocks)) pair(n, b[i]);
    });
  }

  private line(now: AttoLine, old: AttoLine, leftNow: AttoLine[], leftOld: AttoLine[]): void {
    now.key = old.key;
    if (!now.blocks && !old.blocks) return;
    const left = [...(old.blocks ?? [])];
    const partner = new Map<AttoBlock, AttoBlock>();
    const take = (same: (b: AttoBlock, o: AttoBlock) => boolean) => {
      for (const b of now.blocks ?? []) {
        if (partner.has(b)) continue;
        const i = left.findIndex((o) => same(b, o));
        if (i >= 0) partner.set(b, left.splice(i, 1)[0]);
      }
    };
    take((b, o) => !!b.tag && b.tag === o.tag);
    take((b, o) => b.text === o.text);
    take((b, o) => b.head === o.head);
    if (now.kind !== old.kind || (now.blocks ?? []).length - partner.size === left.length) take(() => true);
    for (const b of now.blocks ?? []) {
      const o = partner.get(b);
      b.key = o?.key ?? this.next();
      this.body(b.body, o?.body ?? [], leftNow, leftOld);
    }
    for (const o of left) leftOld.push(...o.body);
  }

  /** Lines that stand elsewhere in the function now, for example in an `if` that was put around them. */
  private moved(now: AttoLine[], old: AttoLine[]): void {
    const flat = (all: AttoLine[]): AttoLine[] => all.flatMap((l) => [l, ...(l.blocks ?? []).flatMap((b) => flat(b.body))]);
    const a = flat(now).filter((l) => !l.key);
    const b = flat(old);
    const text = (l: AttoLine) => `${l.kind} ${deepText(l, this.deep)}`;
    const used = new Set<string>();
    const same = (n: AttoLine, o: AttoLine) => {
      if (n.key || used.has(o.key)) return;
      n.key = o.key;
      used.add(o.key);
      n.blocks?.forEach((x, i) => {
        x.key = o.blocks![i].key;
        x.body.forEach((l, j) => same(l, o.blocks![i].body[j]));
      });
    };
    for (const [i, j] of commonRow(a.map(text), b.map(text))) same(a[i], b[j]);
    for (const l of a) {
      l.key ||= this.next();
      l.blocks?.forEach((x) => (x.key ||= this.next()));
    }
  }
}

function partKeys(parts: AttoPart[], above: string): void {
  parts.forEach((p, i) => {
    p.key = `${above}${i}`;
    p.params?.forEach((n, j) => (n.key = `${p.key}$${j}`));
    partKeys(p.of, `${p.key}.`);
  });
}

function lineKeys(body: AttoLine[]): void {
  for (const l of body) {
    partKeys(l.parts, `${l.key}/`);
    l.blocks?.forEach((b) => {
      partKeys(b.parts, `${b.key}/`);
      lineKeys(b.body);
    });
  }
}

function pairFunctions(now: AttoFunction[], old: AttoFunction[], found: Map<AttoFunction, AttoFunction>, used: Set<string>): void {
  const take = (key: (f: AttoFunction) => string | null) => {
    const at = new Map<string, AttoFunction[]>();
    for (const o of old) {
      const k = used.has(o.key) ? null : key(o);
      if (k !== null) group(at, k, o);
    }
    for (const n of now) {
      const k = found.has(n) ? null : key(n);
      const o = k === null ? undefined : at.get(k)?.shift();
      if (!o) continue;
      found.set(n, o);
      used.add(o.key);
    }
  };
  const texts = new Map<AttoLine, string>();
  take((f) => f.tag ?? null);
  take((f) => f.name);
  take((f) => (f.body.length ? f.body.map((l) => deepText(l, texts)).join('\n') : null));
}

/** Writes all keys into `shape`, which is a new one, and returns it. */
export function assignKeys(shape: AttoShape, last: AttoShape | null, fresh: string, seen: AttoShape | null = null): AttoShape {
  const found = new Map<AttoFunction, AttoFunction>();
  const used = new Set<string>();
  if (last) pairFunctions(shape.functions, last.functions, found, used);
  // Whatever is in `last` and found no partner is gone. Only what was not there at all may come back from `seen`.
  last?.functions.forEach((f) => used.add(f.key));
  if (seen) pairFunctions(shape.functions, seen.functions, found, used);
  const matcher = new Matcher(fresh);
  for (const f of shape.functions) {
    matcher.fn(f, found.get(f));
    lineKeys(f.body);
  }
  return shape;
}
