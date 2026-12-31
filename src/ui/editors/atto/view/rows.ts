/**
 * The drawing as rows for the keyboard and a screen reader (docs/spec.md §15.7): functions, parameters, lines, blocks and opened
 * calls in the order of the file, and what each key does to the state of the view. Pure.
 */
import type { AttoViewState } from '../../../../shared/atto/viewContract';
import type { AttoPart } from '../../../../shared/atto/contract';
import { eachPart } from './programIndex';
import type { Block, CallBox, FnBox, Inside, Model, Row, TextRow, TreePart } from './model';
import { pathId } from './model';
import { WORDS, errorText, formerWord, givesWord, plural } from './words';

export interface TreeRow {
  id: string;
  path: string[];
  level: number;
  kind: 'fn' | 'param' | 'line' | 'head' | 'frame' | 'call';
  label: string;
  /** Undefined: there is nothing to open. */
  open?: boolean;
  /** Position among its brothers, from 1. */
  pos: number;
  size: number;
  /** Row of the thing around it; -1 at the top. */
  up: number;
  row?: Row;
  call?: CallBox;
  fn?: FnBox;
}

const lineLabel = (row: TextRow, model: Model, node: string): string => {
  const names = model.index.names.get(node);
  const out = [`line ${row.fileLine}, ${node && model.index.at.get(row.node)?.line?.kind === 'note' ? 'note ' : ''}${row.text || 'nothing written'}`];
  if (row.type) out.push(givesWord(row.type));
  if (row.change) out.push(`${row.changed ? `${row.text.slice(...row.changed)}, ` : ''}the type was ${formerWord(row.change)}`);
  for (const m of row.marks.slice(0, 2)) out.push(`error${m.via ? ' further in' : ''}: ${names ? errorText(m.error, names) : m.error.text}`);
  if (row.openers.length) out.push(`${plural(row.openers.length, 'call')} to open`);
  return out.join(', ');
};

export function rowsOf(model: Model): TreeRow[] {
  const out: TreeRow[] = [];
  const add = (r: Omit<TreeRow, 'id'>): number => out.push({ ...r, id: pathId(r.path) }) - 1;

  const inside = (box: Inside, level: number, up: number) => {
    const size = box.params.length + countRows(box.block);
    box.params.forEach((p, i) => add({ path: p.path, level, up, pos: i + 1, size, kind: 'param', label: `takes ${p.name}${p.type ? `, ${p.type}` : ''}${p.needs.length ? `. ${p.needs.map((n) => n.text).join('. ')}` : ''}` }));
    block(box.block, box.node, level, up, box.params.length, size);
  };
  const countRows = (b: Block) => b.rows.reduce((n, r) => n + 1 + r.opened.length, 0);
  const calls = (row: Row, level: number, up: number, pos: number, size: number): number => {
    row.opened.forEach((call, i) => {
      const at = add({ path: call.path, level, up, pos: pos + i + 1, size, kind: 'call', call, open: call.same ? undefined : true, label: `${call.title || 'function'}${call.types ? ` with ${call.types}` : ''}${call.gives ? `, ${call.gives}` : ''}, ${call.same ? WORDS.sameAbove : call.note || 'opened here'}` });
      if (call.inside) inside(call.inside, level + 1, at);
    });
    return pos + row.opened.length;
  };
  const block = (b: Block, node: string, level: number, up: number, before: number, size: number) => {
    let pos = before;
    for (const row of b.rows) {
      pos++;
      const label = lineLabel(row, model, node);
      if (row.kind === 'frame') {
        const at = add({ path: row.path, level, up, pos, size, kind: 'frame', row, open: !row.folded, label: row.folded ? `${label}, ${plural(row.size, 'line')} folded` : label });
        pos = calls(row, level, up, pos, size);
        if (!row.folded) block(row.body, node, level + 1, at, 0, countRows(row.body));
      } else {
        add({ path: row.path, level, up, pos, size, kind: row.kind, row, open: row.openers.length ? row.openers.some((o) => o.open) : undefined, label });
        pos = calls(row, level, up, pos, size);
      }
    }
  };
  model.fns.forEach((fn, i) => {
    const words = [`function ${fn.fn.name}`];
    if (fn.params.length) words.push(`takes ${fn.params.map((p) => (p.type ? `${p.name}, ${p.type}` : p.name)).join('; ')}`);
    if (fn.result) words.push(givesWord(fn.result));
    words.push(fn.starts && fn.used === 0 ? WORDS.starts : WORDS.usedIn(fn.used, model.index.shape.cut));
    if (fn.errors.length) words.push(plural(fn.errors.length, 'error'));
    if (fn.changes) words.push(plural(fn.changes, 'changed type'));
    const at = add({ path: fn.path, level: 1, up: -1, pos: i + 1, size: model.fns.length, kind: 'fn', fn, open: fn.open, label: words.join(', ') });
    if (fn.inside) inside(fn.inside, 2, at);
  });
  return out;
}

/** The row that a selected path stands in: itself, or for a part of an expression its line. */
export function rowIdOf(model: Model, path: readonly string[] | null, has: (id: string) => boolean): string | null {
  if (!path?.length) return null;
  const own = pathId(path);
  if (has(own)) return own;
  const scope = path.slice(0, -1);
  const key = path[path.length - 1];
  const place = model.index.byKey.get(key) ?? model.index.byKey.get(key.replace(/\$\d+$/, ''));
  if (place?.line) {
    const { line, block } = place;
    const tries = [block && block !== line.blocks?.[0] ? block.key : line.key];
    const lambda = scope.length ? model.index.byKey.get(scope[scope.length - 1])?.part : undefined;
    for (const l of [lambda, ...place.lambdas]) if (l?.of[0]) tries.push(l.of[0].key);
    // inside an opened call the scope ends in the call, and what it leads to can be a written function
    for (const t of tries) if (has(pathId([...scope, t]))) return pathId([...scope, t]);
  }
  // it is closed now: the nearest thing around it that is there
  for (let n = scope.length; n > 0; n--) {
    const id = pathId(path.slice(0, n));
    if (has(id)) return id;
    const line = model.index.byKey.get(path[n - 1])?.line;
    if (line && n > 1 && has(pathId([...path.slice(0, n - 1), line.key]))) return pathId([...path.slice(0, n - 1), line.key]);
  }
  return null;
}

// ---- state of the view ------------------------------------------------------------------------------------------------------

type Open = AttoViewState['open'];
export const isOpenIn = (open: Open, path: readonly string[]): boolean => open.some((o) => pathId(o.path) === pathId(path));

/** Opens (or pins what zooming opened). What was open further in stays as it was. */
export function openPath(open: Open, path: readonly string[], by: 'click' | 'zoom' = 'click'): Open {
  const id = pathId(path);
  const old = open.find((o) => pathId(o.path) === id);
  if (old && (old.by === 'click' || by === 'zoom')) return open;
  return [...open.filter((o) => o !== old), { path: [...path], by }];
}
export const closePath = (open: Open, path: readonly string[]): Open => open.filter((o) => pathId(o.path) !== pathId(path));
export const togglePath = (open: Open, path: readonly string[]): Open => (isOpenIn(open, path) ? closePath(open, path) : openPath(open, path));

/** Adds or removes a path from a list of paths, as `folded` and `trees` are. */
export function toggled(list: string[][], path: readonly string[], on?: boolean): string[][] {
  const id = pathId(path);
  const has = list.some((p) => pathId(p) === id);
  if (on !== undefined && on === has) return list;
  return has ? list.filter((p) => pathId(p) !== id) : [...list, [...path]];
}

/** The parts of an expression from left to right, as Left and Right walk them. */
export function partsInOrder(root: TreePart | undefined): TreePart[] {
  const out: TreePart[] = [];
  const visit = (p: TreePart) => {
    out.push(p);
    p.of.forEach(visit);
  };
  if (root) visit(root);
  return out;
}

/** All parts of a row's text, from the outside in. In a written function they count from the start of its own text. */
export function partsOfRow(model: Model, row: Row): AttoPart[] {
  const out: AttoPart[] = [];
  const place = model.index.byKey.get(row.key);
  const roots = place?.part ? [place.part] : row.kind === 'head' ? row.block.parts : (place?.line?.blocks?.[0]?.parts ?? place?.line?.parts ?? []);
  eachPart(roots, (p) => {
    const span = row.spans.get(p.key);
    if (span) out.push({ ...p, from: span[0], to: span[1] });
  });
  return out;
}
