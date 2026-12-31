/** What is told about the selected thing: beside the drawing on a desktop, in a sheet on a phone (docs/spec.md §15.5). Pure. */
import type { AttoError, AttoSpotAt, AttoTypeChange } from '../../../../shared/atto/contract';
import type { AttoUseChoice } from '../../../../shared/atto/viewContract';
import { pathId, type Choice, type Model, type Opener, type ParamBox } from './model';
import { partsOfRow, rowIdOf, type TreeRow } from './rows';
import { NO_NAMES, beadWord, currentWord, errorHelp, errorText, formerWord, givesWord, isOpenType, plural, typeHelp, typeWord, useWord, widest, WORDS, type TypeNames } from './words';

export interface Way {
  text: string;
  /** Where it leads: the function's own place, the thing last. */
  path: string[];
}
export interface Told {
  title: string;
  /** Beside the title. */
  type?: string;
  lines: string[];
  needs: { text: string; way: Way[] }[];
  errors: { text: string; help: string; causes: Way[]; trail: Way[] }[];
  change?: string;
  /** Things that open below the line. */
  openers: Opener[];
  tab?: { path: string[]; fn: string; use: AttoUseChoice };
  choice?: Choice;
  tree?: { path: string[]; shown: boolean };
}

/** The path of a node at its function's own place. */
export function wayTo(model: Model, node: string, line?: number): string[] | null {
  const ix = model.index;
  const place = ix.at.get(node);
  if (!place) {
    const fn = line === undefined ? undefined : ix.shape.functions.find((f) => f.line <= line && line <= f.endLine);
    return fn ? [fn.key] : null;
  }
  const key = place.part?.key ?? place.param?.key ?? place.line?.key;
  return key === undefined ? [place.fn.key] : [place.fn.key, key];
}

const wayOf = (model: Model, spot: AttoSpotAt): Way[] => {
  const path = wayTo(model, spot.node, spot.line);
  if (!path) return [];
  const place = model.index.at.get(spot.node);
  const text = place?.block?.text ?? place?.line?.text ?? place?.param?.name ?? place?.fn.name ?? '';
  return [{ text: `line ${spot.line}: ${text.length > 44 ? `${text.slice(0, 43)}…` : text}`, path }];
};

/** A conversion that would do at an error of two number types: `to<u32>(tiny)`. */
function convertFor(model: Model, e: AttoError): string | undefined {
  const ix = model.index;
  const to = e.code === 'two-types' ? widest(e.text) : undefined;
  if (to === undefined) return undefined;
  const typeAt = (node: string) => {
    const fn = ix.at.get(node)?.fn.id;
    return fn === undefined ? undefined : ix.fnReports.get(fn)?.places.find((p) => p.node === node)?.type;
  };
  const other = (type: string | undefined) => type !== undefined && type !== to && widest(`${type} ${to}`) !== undefined;
  const place = ix.at.get(e.node);
  if (place?.part?.kind === 'binary') {
    const text = place.block?.text ?? place.line!.text;
    const part = place.part.of.find((p) => other(typeAt(p.id)));
    if (part && part.to - part.from <= 24) return `to<${to}>(${text.slice(part.from, part.to)})`;
  }
  for (const c of e.causes) {
    const at = ix.at.get(c.node);
    const name = at?.param?.name ?? (at?.part ? undefined : at?.line?.name);
    if (name !== undefined && name.length <= 24 && other(typeAt(c.node))) return `to<${to}>(${name})`;
  }
  return `to<${to}>( )`;
}

/** What makes the types of a function that cannot be read unknown. */
function unreadLine(model: Model, fn: string): string[] {
  const ix = model.index;
  const own = ix.functions.get(fn);
  const bad = own?.broken && ix.errors.find((e) => e.code === 'syntax' && e.line >= own.line && e.line <= own.endLine);
  return bad ? [`Not all of its types are known, because line ${bad.line} cannot be read.`] : [];
}

const uniq = (ways: Way[]) => ways.filter((w, i) => ways.findIndex((x) => x.text === w.text) === i);
const tellError = (model: Model, e: AttoError, names: TypeNames) => ({
  text: errorText(e, names), help: errorHelp(e, convertFor(model, e)),
  causes: uniq(e.causes.flatMap((c) => wayOf(model, c))), trail: uniq(e.trail.flatMap((t) => wayOf(model, t))),
});
const tellChange = (c: AttoTypeChange, names: TypeNames) => `The type was ${formerWord(c)}, now it is ${currentWord(c, names)}.${c.edited ? '' : ` ${WORDS.notEdited}`}`;

/** With what a parameter that is a function is called, in the types of the open use. */
function calledWith(model: Model, box: ParamBox, node: string, use: string | undefined): string[] {
  const ix = model.index;
  const report = ix.fnReports.get(node) ?? ix.lambdaReports.get(node);
  const uses = (report?.instances ?? []).filter((u) => use === undefined || u.id === use);
  const seen = new Set<string>();
  for (const u of uses) {
    for (const c of u.calls ?? []) {
      const part = ix.at.get(c.node)?.part;
      if (c.to === 'print' || part?.of[0]?.ref !== box.ref) continue;
      const to = c.to;
      const goal = (ix.fnReports.get(to.node) ?? ix.lambdaReports.get(to.node))?.instances.find((i) => i.id === to.id);
      if (goal) seen.add(`with ${useWord(goal, ix.names.get(to.node) ?? NO_NAMES)}, gives ${typeWord(goal.result, ix.names.get(to.node) ?? NO_NAMES)}`);
    }
  }
  return [...seen].slice(0, 6).map((s) => `Called ${s}.`);
}

export function tell(model: Model, rows: readonly TreeRow[], selected: readonly string[] | null): Told | null {
  if (!selected) return null;
  const ix = model.index;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const id = rowIdOf(model, selected, (x) => byId.has(x));
  const row = id === null ? undefined : byId.get(id);
  if (!row) return null;
  const none: Told = { title: '', lines: [], needs: [], errors: [], openers: [] };

  if (row.fn) {
    const { fn } = row.fn;
    const names = ix.names.get(fn.id) ?? NO_NAMES;
    const list = (ids: Set<string> | undefined) => [...(ids ?? [])].flatMap((i) => ix.functions.get(i)?.name ?? []).join(', ');
    const change = ix.changes.get(fn.key);
    const lines = [`${fn.endLine - fn.line} ${fn.endLine - fn.line === 1 ? 'line' : 'lines'}, ${row.fn.starts && row.fn.used === 0 ? WORDS.starts : WORDS.usedIn(row.fn.used, ix.shape.cut)}.`, ...unreadLine(model, fn.id)];
    if (ix.callers.get(fn.id)?.size) lines.push(`Used by ${list(ix.callers.get(fn.id))}.`);
    if (ix.calls.get(fn.id)?.size) lines.push(`Uses ${list(ix.calls.get(fn.id))}.`);
    return { ...none, title: fn.name, type: row.fn.result && givesWord(row.fn.result), lines, errors: row.fn.errors.slice(0, 5).map((e) => tellError(model, e, names)), change: change && tellChange(change, names), tab: { path: [fn.key], fn: fn.key, use: row.fn.choice?.current ?? { kind: 'any' } }, choice: row.fn.choice };
  }
  if (row.call) {
    const { call } = row;
    return { ...none, title: call.title || 'function', type: [call.types && `with ${call.types}`, call.gives].filter(Boolean).join(', ') || undefined, lines: [call.same ? 'It is the same as above, with the same types.' : call.note ? `This is ${call.note}.` : 'It is used only here.'], tab: call.target.fn ? { path: call.path, fn: call.target.fn, use: call.target.use } : undefined, choice: call.choice };
  }
  const scope = scopeOf(model, row.path.slice(0, -1));
  if (row.kind === 'param') {
    const box = scope?.params.find((p) => p.id === row.id);
    if (!scope || !box) return null;
    const raw = scope.typeOf(box.ref);
    const report = ix.fnReports.get(scope.node) ?? ix.lambdaReports.get(scope.node);
    const help = raw === undefined ? '' : typeHelp(raw);
    const lines = [...(help ? [`${box.type}: ${help}.`] : []), ...(raw === '?' ? unreadLine(model, scope.fn.id) : []), ...calledWith(model, box, scope.node, scope.use?.id)];
    return {
      ...none, title: box.name, type: box.type, lines,
      needs: box.needs.map((n) => ({ text: n.text, way: [...n.need.trail.flatMap((t) => wayOf(model, { node: t, line: lineOf(model, t), column: 1 })), ...wayOf(model, n.need)] })),
      errors: box.marks.map((m) => tellError(model, m.error, scope.names)), change: box.change && tellChange(box.change, scope.names),
      choice: report && row.up >= 0 ? rows[row.up].fn?.choice ?? rows[row.up].call?.choice : undefined,
    };
  }
  const text = row.row!;
  const names = ix.names.get(scope?.node ?? '') ?? NO_NAMES;
  const key = selected[selected.length - 1];
  const part = key === text.key ? undefined : partsOfRow(model, text).find((p) => p.key === key);
  if (part) {
    const raw = scope?.typeOf(part.id);
    const isFn = part.ref !== undefined && ix.functions.has(part.ref);
    const lines: string[] = [];
    if (part.kind === 'name' && !isFn && part.ref !== undefined) {
      const at = ix.at.get(part.ref);
      const line = at?.param?.line ?? at?.line?.line;
      const n = ix.shape.wires.filter((w) => w.from === part.ref && w.to !== part.ref).length;
      const from = at?.param ? at.fn.text : (at?.block?.text ?? at?.line?.text ?? '');
      if (line !== undefined) lines.push(`Comes from line ${line}: ${from.length > 60 ? `${from.slice(0, 59)}…` : from}. Read in ${plural(n, 'place')}.`);
    }
    if (part.kind === 'to') {
      const c = (scope?.use?.conversions ?? ix.fnReports.get(scope?.node ?? '')?.conversions ?? []).find((x) => x.node === part.id);
      const b = beadWord(c?.to ?? part.word ?? '', c?.loses, names);
      lines.push(`Converts ${b.text}: ${b.help}.`);
    }
    if (part.exact !== undefined && part.kind !== 'number') lines.push(`Is always ${part.exact}.`);
    const type = raw === undefined || isFn ? undefined : typeWord(raw, names);
    const help = raw === undefined ? '' : typeHelp(raw);
    if (help) lines.push(`${type}: ${help}.`);
    else if (raw !== undefined && isOpenType(raw)) lines.push('Its type depends on the use.');
    const fn = isFn ? ix.functions.get(part.ref!) : undefined;
    const errors = text.marks.filter((m) => m.from <= part.from && part.to <= m.to).map((m) => m.error);
    if (fn) lines.push(`A function, ${WORDS.usedIn(ix.used.get(fn.id) ?? 0, ix.shape.cut)}.`);
    const opener = text.openers.filter((o) => o.key === part.key || ix.byKey.get(o.key)?.part?.of[0]?.key === part.key);
    for (const o of opener) if (o.said) lines.push(`Here it is called ${o.said}.`.replace('called gives', 'called and gives'));
    return {
      ...none, title: text.text.slice(part.from, part.to), type, lines, change: text.changed && text.change?.part === part.key ? tellChange(text.change, names) : undefined, errors: errors.map((e) => tellError(model, e, names)), openers: opener,
      tab: fn && { path: opener[0]?.path ?? [...row.path.slice(0, -1), part.key], fn: fn.key, use: { kind: 'any' } },
    };
  }
  const lines: string[] = [];
  const help = text.rawType === undefined ? '' : typeHelp(text.rawType);
  if (help) lines.push(`${text.type}: ${help}.`);
  const parts = partsOfRow(model, text);
  for (const o of text.openers) if (o.said) lines.push(`${o.name === 'function' ? 'The function here' : o.name}: ${o.said}.`);
  for (const w of text.words) {
    const p = w.converts && parts.find((x) => x.key === w.key);
    if (p) lines.push(`${short(text.text.slice(p.from, p.to))}: ${w.converts!.help}.`);
  }
  const changed = text.changed && text.change ? `${short(text.text.slice(...text.changed))}: ` : '';
  const marks = text.marks.filter((m, i) => text.marks.findIndex((x) => x.error === m.error) === i);
  return { ...none, title: `Line ${text.fileLine}`, type: text.type, lines, errors: marks.map((m) => tellError(model, m.error, names)), change: text.change && `${changed}${tellChange(text.change, names)}`, openers: text.openers, tree: text.tree || parts.length > 1 ? { path: text.path, shown: text.tree !== undefined } : undefined };
}

const short = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
const lineOf = (model: Model, node: string): number => model.index.at.get(node)?.part?.line ?? model.index.at.get(node)?.line?.line ?? 0;

/** The open inside at a path. */
export function scopeOf(model: Model, path: readonly string[]) {
  const id = pathId(path);
  const inBlock = (rows: Model['fns'][number]['inside']): NonNullable<typeof rows> | null => {
    if (!rows) return null;
    if (pathId(rows.path) === id) return rows;
    if (!id.startsWith(`${pathId(rows.path)}\u0001`)) return null;
    const stack = [...rows.block.rows];
    for (let r = stack.pop(); r; r = stack.pop()) {
      for (const c of r.opened) {
        const hit = inBlock(c.inside);
        if (hit) return hit;
      }
      if (r.kind === 'frame') stack.push(...r.body.rows);
    }
    return null;
  };
  for (const f of model.fns) {
    const hit = f.id === path[0] ? inBlock(f.inside) : null;
    if (hit) return hit;
  }
  return null;
}
