/**
 * Which types are other ones than in the version the person has seen (docs/spec.md §15.3 Changed types). The language lets a later line
 * decide the type of a number, on the condition that the view shows every type that changes.
 *
 * Compared by key: parameters, also those of a `${ x -> .. }`; results; what a line declares; and in a line where that says nothing
 * the outermost part with another type. A change is told once, where it is made: `print(sum * 2)` is not told again when `sum` went from
 * `int` to `float` just like the product did.
 *
 * No change: another number of an open type, if it is so in the whole function; a type that is not known on one side; a number that
 * each use decides, as long as the uses give it the type of the other side. A function that cannot be read on one side is left out, see
 * `carrySeen`.
 *
 * A line that was written after the seen version is compared with the first types that it had (`seenLater`). Else a program that is
 * being written would change its new lines without a word until somebody says **Seen**.
 */
import { ATTO_LIMITS, type AttoFunction, type AttoLater, type AttoLine, type AttoPart, type AttoReport, type AttoShape, type AttoTypeChange } from './contract';
import { keysOf, stableType } from './cut';
import { eachLine, eachPart, partsOf } from './shape';

export interface Typed {
  shape: AttoShape;
  report: AttoReport;
  later?: AttoLater;
}

/** One version of one function. */
interface Side {
  f: AttoFunction;
  /** Key → type. The function's own key stands for its result. */
  types: Map<string, string>;
  /** Key → its types in the uses. */
  used: Map<string, Set<string>>;
  /** Open type → what fits. */
  open: Map<string, string>;
  lines: Map<string, AttoLine>;
  /** Id of a line that sets a `var` → id of its declaration. */
  sets: Map<string, string>;
}

function sides(v: Typed): Map<string, Side> {
  const keys = keysOf(v.shape);
  const all = new Map<string, Pick<Side, 'types' | 'used' | 'open'>>();
  const sideOf = (node: string) => {
    const fn = node.slice(0, node.indexOf('#'));
    let of = all.get(fn);
    if (!of) all.set(fn, (of = { types: new Map(), used: new Map(), open: new Map() }));
    return of;
  };
  const add = (node: string, type: string) => {
    const key = keys.get(node);
    if (key !== undefined) sideOf(node).types.set(key, stableType(type, keys));
  };
  for (const r of [...v.report.lambdas, ...v.report.functions]) {
    const { open, used } = sideOf(r.node);
    r.open?.forEach((o) => open.set(o.name, o.fits));
    for (const u of r.instances) for (const p of u.places ?? []) {
      const key = keys.get(p.node);
      if (key !== undefined) used.set(key, (used.get(key) ?? new Set()).add(stableType(p.type, keys)));
    }
  }
  for (const l of v.report.lambdas) {
    l.places?.forEach((p) => add(p.node, p.type));
    // `$0` has no declaration: its node is the lambda, which has a type of its own.
    l.params?.forEach((p) => p.node !== l.node && add(p.node, p.type));
  }
  for (const f of v.report.functions) {
    f.places.forEach((p) => add(p.node, p.type));
    f.params.forEach((p) => add(p.node, p.type));
    add(f.node, f.result);
  }
  const out = new Map<string, Side>();
  const sets = new Map(v.shape.wires.filter((w) => w.kind === 'assign').map((w) => [w.from, w.to]));
  const count = new Map<string, number>();
  for (const f of v.shape.functions) count.set(f.name, (count.get(f.name) ?? 0) + 1);
  for (const f of v.shape.functions) {
    // Of two functions with one name nobody can say whose a type is.
    if (count.get(f.name)! > 1) continue;
    const lines = new Map<string, AttoLine>();
    eachLine(f.body, (l) => lines.set(l.key, l));
    out.set(f.key, { f, ...sideOf(f.id), lines, sets });
  }
  return out;
}

const unknown = (t: string | undefined): t is undefined => t === undefined || t.endsWith('?');
/** A number that nothing in its function has decided. */
const undecided = (t: string): boolean => /^-?[\d.]/.test(t);

/** Whether two types are the same one, if each open type of one side is one open type of the other. */
function comparer(): (a: string, b: string) => boolean {
  const there = new Map<string, string>();
  const back = new Map<string, string>();
  const words = (t: string) => t.match(/lambda \S+|\w+|\W/g) ?? [];
  return (a, b) => {
    const [x, y] = [words(a), words(b)];
    if (x.length !== y.length) return false;
    return x.every((w, i) => {
      if (!/^[A-Z]/.test(w) || !/^[A-Z]/.test(y[i])) return w === y[i];
      if (!there.has(w) && !back.has(y[i])) {
        there.set(w, y[i]);
        back.set(y[i], w);
      }
      return there.get(w) === y[i] && back.get(y[i]) === w;
    });
  };
}

const joined = (s: { before: string; after: string }) => `${s.before}\n${s.after}`;

/** The two types, if they are two. A number that each use decides has the types of the uses. */
function changed(x: Former, y: string, usedX: ReadonlySet<string> | undefined, usedY: ReadonlySet<string> | undefined, same: (a: string, b: string) => boolean): Pick<AttoTypeChange, 'before' | 'after' | 'beforeOpen'> | null {
  if (!undecided(x.type) && !undecided(y)) return same(x.type, y) ? null : { before: x.type, after: y, ...(x.open && { beforeOpen: x.open }) };
  if (undecided(x.type) && undecided(y)) return null;
  const known = (all: ReadonlySet<string> | undefined) => [...(all ?? [])].filter((t) => !unknown(t)).sort();
  if (undecided(x.type)) {
    const uses = known(usedX);
    return uses.every((t) => t === y) ? null : { before: uses.join(' or '), after: y };
  }
  const uses = known(usedY);
  if (uses.length && uses.every((t) => t === x.type)) return null;
  return { before: x.type, after: uses.join(' or ') || y, ...(x.open && { beforeOpen: x.open }) };
}
const headText = (l: AttoLine) => (l.blocks ? l.blocks.map((b) => b.text).join('\n') : l.text);

/** What a key had: in the seen version, or else in the later one that had it first. */
interface Former {
  type: string;
  from: string;
  open?: Record<string, string>;
}

/** The open types in a text, with what fits. */
function openIn(type: string, open: ReadonlyMap<string, string>): Record<string, string> | undefined {
  const names = type.replace(/lambda \S+/g, '').match(/\b[A-Z]\w*\b/g);
  return names ? Object.fromEntries(names.map((n) => [n, open.get(n) ?? 'any type'])) : undefined;
}

type Later = AttoLater[string];

/** The former type of each key. `line`: the key of its line, or of the function for its header; `text`: how that reads now. */
function former(a: Side, later: Later | undefined): (line: string, text: string, key: string, edited: boolean) => Former | null {
  return (line, text, key, edited) => {
    const seen = a.types.get(key);
    if (!edited && !unknown(seen)) return { type: seen, from: '', open: openIn(seen, a.open) };
    const of = later?.[line];
    const own = of?.text === text && Object.hasOwn(of.types, key) ? of.types[key] : null;
    return own && { type: own[0], from: own[1], open: own[2] };
  };
}

/** `results`: what became of the result of each function, by its id. */
function compare(a: Side, b: Side, results: ReadonlyMap<string, string>, later: Later | undefined): AttoTypeChange[] {
  const out: AttoTypeChange[] = [];
  // the names of open types belong to one version
  const sames = new Map<string, ReturnType<typeof comparer>>();
  const same = (from: string) => sames.get(from) ?? sames.set(from, comparer()).get(from)!;
  const was = former(a, later);
  const header = a.f.text !== b.f.text;
  /** What a change was, by the id of the name or function that has the type. */
  const told = new Map<string, string>(results);
  type Step = Pick<AttoTypeChange, 'before' | 'after' | 'beforeOpen'>;
  const step = (key: string, x: Former | null): Step | null => {
    const y = b.types.get(key);
    return x && !unknown(y) ? changed(x, y, a.used.get(key), b.used.get(key), same(x.from)) : null;
  };
  const tell = (at: { id: string; key: string }, what: AttoTypeChange['what'], label: string, edited: boolean, x: Former | null) => {
    const s = step(at.key, x);
    if (!s) return;
    told.set(at.id, joined(s));
    out.push({ key: at.key, fn: b.f.key, what, label, ...shown(s), edited });
  };
  const head = b.f.text;

  for (const p of b.f.params) tell(p, 'parameter', p.name, header, was(b.f.key, head, p.key, false));
  tell(b.f, 'result', b.f.name, header, was(b.f.key, head, b.f.key, false));
  eachLine(b.f.body, (l) => {
    const old = a.lines.get(l.key);
    const text = headText(l);
    const edited = old !== undefined && headText(old) !== text;
    if (l.kind === 'let' || l.kind === 'var' || l.kind === 'for') tell(l, 'name', l.name ?? '', edited, was(l.key, text, l.key, false));
    if (told.has(l.id)) return;
    // In an edited line the parts are other parts than the seen ones: they go by the first types they had with this text.
    const part = (key: string) => step(key, was(l.key, text, key, edited));
    /** The changes that the names in this line went through: what they lead to here is no news. */
    const known = new Set<string | undefined>([told.get(b.sets.get(l.id) ?? ''), l.kind === 'return' ? told.get(b.f.id) : undefined]);
    eachPart(partsOf(l), (p) => {
      p.params?.forEach((q) => tell(q, 'parameter', q.name, false, was(l.key, text, q.key, edited)));
      if (p.ref !== undefined) known.add(told.get(p.ref));
    });
    const first = (parts: AttoPart[]): AttoTypeChange | null => {
      for (const p of parts) {
        const s = part(p.key);
        const news = s && !known.has(joined(s)) && !(p.kind === 'name' && p.ref !== undefined);
        const found = news ? { key: l.key, fn: b.f.key, what: 'value' as const, part: p.key, label: l.text, ...shown(s), edited: false } : first(p.of);
        if (found) return found;
      }
      return null;
    };
    const found = first(partsOf(l));
    if (found) out.push(found);
  });
  return out;
}

/** A lambda's key is no text for a person. */
const shown = <T extends { before: string; after: string }>(s: T): T => ({ ...s, before: s.before.replace(/lambda \S+/g, 'lambda'), after: s.after.replace(/lambda \S+/g, 'lambda') });

/** The changed types in the order of the text, and how many more there are. */
export function typeChanges(seen: Typed, now: Typed, limit: number = ATTO_LIMITS.changes): { changes: AttoTypeChange[]; moreChanges: number } {
  const before = sides(seen);
  const pairs = [...sides(now)].flatMap(([key, b]): [Side, Side][] => {
    const a = before.get(key);
    return a && !a.f.broken && !b.f.broken ? [[a, b]] : [];
  });
  const results = new Map<string, string>();
  for (const [a, b] of pairs) {
    const x = former(a, seen.later?.[b.f.key])(b.f.key, b.f.text, b.f.key, false);
    const y = b.types.get(b.f.key);
    const s = x && !unknown(y) ? changed(x, y, a.used.get(b.f.key), b.used.get(b.f.key), comparer()) : null;
    if (s) results.set(b.f.id, joined(s));
  }
  const all = pairs.flatMap(([a, b]) => compare(a, b, results, seen.later?.[b.f.key]));
  return { changes: all.slice(0, limit), moreChanges: Math.max(0, all.length - limit) };
}

/**
 * What the seen version lacks: for each line that is new or edited since then, the first types that it had with its text; and for
 * the others the types that were not known then.
 */
export function seenLater(seen: Typed, now: Typed, version: string): AttoLater {
  const before = sides(seen);
  const out: AttoLater = {};
  for (const [key, b] of sides(now)) {
    const a = before.get(key);
    const known = seen.later?.[key];
    if (!a || a.f.broken) continue;
    if (b.f.broken) {
      if (known) out[key] = known;
      continue;
    }
    const of: Later = {};
    const note = (line: string, text: string, edited: boolean, keys: string[]) => {
      const old = known?.[line]?.text === text ? known[line].types : {};
      const types: Later[string]['types'] = {};
      for (const k of keys) {
        if (!edited && !unknown(a.types.get(k))) continue;
        const uses = [...(b.used.get(k) ?? [])];
        let type = b.types.get(k);
        if (type !== undefined && undecided(type)) type = uses.length === 1 ? uses[0] : undefined;
        if (Object.hasOwn(old, k)) types[k] = old[k];
        else if (!unknown(type)) types[k] = [type, version, openIn(type, b.open)];
      }
      if (Object.keys(types).length) of[line] = { text, types };
    };
    note(key, b.f.text, false, [key, ...b.f.params.map((p) => p.key)]);
    eachLine(b.f.body, (l) => {
      const old = a.lines.get(l.key);
      const text = headText(l);
      const keys = [l.key];
      eachPart(partsOf(l), (p) => keys.push(p.key, ...(p.params ?? []).map((q) => q.key)));
      note(l.key, text, old !== undefined && headText(old) !== text, keys);
    });
    if (Object.keys(of).length) out[key] = of;
  }
  return out;
}

/**
 * The version to compare with from now on. A function that could not be read in the seen version, or was not there, has no types in
 * it, so its first readable version takes that place; else nothing in it would ever be told.
 */
export function carrySeen<T extends Typed>(seen: T, now: Typed): T {
  const fresh = new Map(now.shape.functions.filter((f) => !f.broken).map((f) => [f.key, f]));
  const swap = seen.shape.functions.filter((f) => f.broken && fresh.has(f.key));
  const old = new Set(seen.shape.functions.map((f) => f.key));
  const added = [...fresh.values()].filter((f) => !old.has(f.key) && !seen.shape.functions.some((x) => x.name === f.name));
  if (!swap.length && !added.length) return seen;
  const out = { shape: { ...seen.shape }, report: { ...seen.report } };
  for (const old of swap) {
    const f = fresh.get(old.key)!;
    // Ids hold the name of their function. If the new name is another function's there, the two cannot stand side by side.
    if (f.name !== old.name && out.shape.functions.some((x) => x.name === f.name)) continue;
    const mine = (name: string) => (x: { node: string }) => x.node.startsWith(`${name}#`);
    const other = (name: string) => (x: { node: string }) => !x.node.startsWith(`${name}#`);
    out.shape.functions = out.shape.functions.map((x) => (x === old ? f : x));
    out.report.functions = [...out.report.functions.filter(other(old.name)), ...now.report.functions.filter(mine(f.name))];
    out.report.lambdas = [...out.report.lambdas.filter(other(old.name)), ...now.report.lambdas.filter(mine(f.name))];
  }
  for (const f of added) {
    if (out.shape.functions.some((x) => x.name === f.name)) continue;
    const mine = (x: { node: string }) => x.node.startsWith(`${f.name}#`);
    out.shape.functions = [...out.shape.functions, f];
    out.shape.wires = [...out.shape.wires, ...now.shape.wires.filter((w) => w.from.startsWith(`${f.name}#`))];
    out.report.functions = [...out.report.functions, ...now.report.functions.filter(mine)];
    out.report.lambdas = [...out.report.lambdas, ...now.report.lambdas.filter(mine)];
  }
  return { ...seen, ...out };
}
