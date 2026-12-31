/**
 * Where everything stands (docs/spec.md §15.5). Pure: sizes come from the texts and fixed widths of characters, so nothing is
 * measured, nothing jumps after the first frame, and the same model gives the same places.
 *
 * Rows run down a rail, each line in a row of its own. A wire never runs behind a box. It has three free ways:
 *   right   out of the right edge of its line, over, and down into the word that reads it. The reader is moved to the right for it
 *   next    out of the bottom, through the gap, into the row right below
 *   gutter  through the lanes left of the rail: from parameters and ports, and into and out of frames
 * What finds no way is no wire, and its word stays a chip.
 */
import type { Bead, Block, CallBox, FnBox, FrameRow, HeadRow, Inside, LineRow, Link, Model, ParamBox, Port, Row, TextRow, TreePart } from './model';

export const CHAR = 7.8;
export const LINE_HEIGHT = 20;
/** Width of a character of the page's font at 12 px, a little too wide so that a text always fits. */
const SMALL = 6.5;
export const PAD_X = 12;
const PAD_Y = 7;
const GAP = 24;
const BEAD_GAP = 20;
const STEP = 80;
const COLUMNS = 48;
const MAX_LINES = 3;
const RAIL = 18;
const GUTTER = 46;
const LANES = 8;
const LANE = 5;
const PARAM_WIDTH = 236;
const PORT_HEIGHT = 24;
export const CARD_WIDTH = 560;
const FRAME_PAD = 14;
const HEAD_PAD = 30;
/** At most so far to the right, and so many readers in a row, before a line starts at the rail again. */
const MAX_RIGHT = 720;
const MAX_STEPS = 4;
/** A line stands at most so far to the right of the one that it reads; else its wire takes another way. */
const MAX_SHIFT = 264;
export const SMALL_LINE = 17;
const TREE_ROW = 30;
const USES_HEIGHT = 34;
/** From this depth on the drawing saves width: less to the left in one column, and the ports of a frame above its lines. */
const TIGHT_DEPTH = 4;
const PORTS_ABOVE_DEPTH = 3;
const PORTS_ABOVE_WIDTH = 560;
/** A box in one column gets no narrower: rather the whole drawing is a little wider than the window. */
const MIN_ROOM = 180;
/** Letters of a name that a port or a head makes room for. */
const NAME_ROOM = 30;

export interface TextLayout {
  /** Piece of the text on each line. */
  lines: [number, number][];
  cut: boolean;
  padX: number;
  /** The type stands below the text and not beside it. */
  typeBelow: boolean;
  errors: string[][];
  /** Height of the text part. */
  height: number;
  treeTop: number;
}

export interface TreeSpot {
  part: TreePart;
  x: number;
  y: number;
  w: number;
  parent: TreeSpot | null;
}
export interface TreeLayout {
  spots: TreeSpot[];
  w: number;
  h: number;
  outline: boolean;
}

interface At {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 0: the outline. */
  depth: number;
  /** The frame, call or function around it. */
  parent: string | null;
}
export type Placed = At &
  (
    | { kind: 'fn'; fn: FnBox; header: number }
    | { kind: 'call'; call: CallBox; header: number; noteLines: string[] }
    | { kind: 'frame'; row: FrameRow; rail: Rail | null }
    | { kind: 'text'; row: Row; text: TextLayout; tree: TreeLayout | null }
    | { kind: 'param'; param: ParamBox; needs: { lines: string[]; index: number }[]; more: number; quiet: boolean }
    /** `above`: it stands in a row over the lines, and its wire comes in from above, along this height. */
    | { kind: 'port'; port: Port; out: boolean; above?: number }
    | { kind: 'needs'; inside: Inside; needs: { lines: string[]; index: number }[]; more: number }
  );

export interface Rail {
  x: number;
  from: number;
  to: number;
  /** The file's line for each row, and how far to the right its box starts. */
  dots: { y: number; to: number; line: number }[];
}
export interface Wire {
  id: string;
  points: [number, number][];
  color: number;
  /** Id of the declaration and path of the inside, for lighting up what belongs together. */
  ref: string;
  scope: string;
  bead?: Bead & { x: number; y: number };
  wrong: boolean;
  depth: number;
  parent: string | null;
}
export interface Connector {
  id: string;
  points: [number, number][];
  parent: string | null;
}

export interface Layout {
  items: Placed[];
  byId: Map<string, Placed>;
  wires: Wire[];
  /** From a call to the frame that it opened. */
  connectors: Connector[];
  rails: (Rail & { parent: string | null })[];
  /** Ids of the words that a wire ends in. The other names are chips. */
  wired: Set<string>;
  width: number;
  height: number;
}

export interface LayoutOptions {
  /** One column of this width, all names as chips. Null: as wide as it gets. */
  narrow: number | null;
  /** Text of an error, wrapped here so that its height is known. */
  errorText(row: TextRow, index: number): string;
}

/** Breaks a text at blanks; a word that is longer than a line is cut. */
export function wrap(text: string, columns: number): [number, number][] {
  const max = Math.max(4, Math.floor(columns));
  const out: [number, number][] = [];
  let from = 0;
  while (text.length - from > max) {
    let to = text.lastIndexOf(' ', from + max);
    if (to <= from + max * 0.4) to = from + max;
    out.push([from, to]);
    from = text[to] === ' ' ? to + 1 : to;
  }
  out.push([from, text.length]);
  return out;
}
const wrapped = (text: string, columns: number): string[] => wrap(text, columns).map(([a, b]) => text.slice(a, b));
const up = (n: number, step: number) => Math.ceil(n / step) * step;
export const tagWidth = (type: string | undefined): number => (type ? Math.ceil(type.length * 6.4) + 14 : 0);

interface TextSize {
  w: number;
  h: number;
  text: TextLayout;
  tree: TreeLayout | null;
}

function treeLayout(root: TreePart, outline: boolean): TreeLayout {
  const spots: TreeSpot[] = [];
  const width = (p: TreePart) => Math.ceil(p.word.length * CHAR) + 18;
  if (outline) {
    let y = 0;
    const visit = (part: TreePart, depth: number, parent: TreeSpot | null) => {
      const s: TreeSpot = { part, x: Math.min(depth, 9) * 16, y, w: width(part), parent };
      spots.push(s);
      y += TREE_ROW;
      for (const c of part.of) visit(c, depth + 1, s);
    };
    visit(root, 0, null);
    return { spots, w: Math.max(...spots.map((s) => s.x + s.w + tagWidth(s.part.type) + 8)), h: y, outline };
  }
  const columns: number[] = [];
  const measure = (p: TreePart, depth: number) => {
    columns[depth] = Math.max(columns[depth] ?? 0, width(p) + (depth === 0 ? 0 : tagWidth(p.type) + 26));
    p.of.forEach((c) => measure(c, depth + 1));
  };
  measure(root, 0);
  // data runs to the right: the deepest part stands first
  const right: number[] = [];
  let x = 0;
  for (let d = columns.length - 1; d >= 0; d--) {
    x += columns[d];
    right[d] = x;
  }
  let y = 0;
  const visit = (part: TreePart, depth: number, parent: TreeSpot | null): TreeSpot => {
    const w = width(part);
    const s: TreeSpot = { part, x: right[depth] - (columns[depth] - 0), y: 0, w, parent };
    spots.push(s);
    if (part.of.length === 0) {
      s.y = y;
      y += TREE_ROW;
    } else {
      const kids = part.of.map((c) => visit(c, depth + 1, s));
      s.y = (kids[0].y + kids[kids.length - 1].y) / 2;
    }
    return s;
  };
  visit(root, 0, null);
  return { spots, w: x + tagWidth(root.type) + 12, h: y, outline };
}

function textSize(row: TextRow, options: LayoutOptions, room: number | null, padX = PAD_X, full = false): TextSize {
  const tag = tagWidth(row.tag);
  const columns = room === null ? COLUMNS : Math.max(12, Math.floor((room - padX - PAD_X) / CHAR));
  let lines = wrap(row.text, columns);
  const most = room === null ? MAX_LINES : MAX_LINES * 2;
  const cut = lines.length > most;
  if (cut) lines = lines.slice(0, most);
  const chars = Math.max(1, ...lines.map(([a, b]) => b - a)) + (cut ? 2 : 0);
  const textWidth = padX + PAD_X + chars * CHAR;
  const typeBelow = tag > 0 && room !== null && textWidth + tag + 8 > room;
  const tree = row.tree ? treeLayout(row.tree, room !== null) : null;
  let w = Math.max(textWidth + (tag && !typeBelow ? tag + 10 : 0), tree ? tree.w + 2 * PAD_X : 0);
  if (row.marks.length) w = Math.max(w, 300);
  w = room === null ? up(Math.max(w, full ? 0 : 120), STEP) : room;
  // once for each error: a use can bring the same one several times
  const texts = [...new Set(row.marks.map((_, i) => options.errorText(row, i)))].slice(0, 3);
  const errors = texts.map((t) => wrapped(t, (w - 2 * PAD_X - 18) / SMALL));
  const height = 2 * PAD_Y + lines.length * LINE_HEIGHT + (typeBelow ? 20 : 0);
  const treeTop = height;
  const h = height + (tree ? tree.h + 10 : 0) + (errors.length ? errors.reduce((n, e) => n + e.length * SMALL_LINE, 0) + 7 : 0);
  return { w, h, text: { lines, cut, padX, typeBelow, errors, height, treeTop }, tree };
}

/** Middle of a word on the first line of a text; null if it stands on another line. */
export function wordX(item: Placed, from: number, to: number): number | null {
  if (item.kind !== 'text') return null;
  const [a, b] = item.text.lines[0];
  return from >= a && to <= b ? item.x + item.text.padX + ((from + to) / 2 - a) * CHAR : null;
}
/** The place of a piece of text: line of the box and x of both ends. */
export function spanAt(item: Placed, from: number, to: number): { x: number; y: number; w: number } | null {
  if (item.kind !== 'text') return null;
  const i = item.text.lines.findIndex(([a, b]) => from >= a && from < Math.max(b, a + 1));
  if (i < 0) return null;
  const [a, b] = item.text.lines[i];
  return { x: item.x + item.text.padX + (from - a) * CHAR, y: item.y + PAD_Y + i * LINE_HEIGHT, w: (Math.min(to, b) - from) * CHAR };
}

const needLines = (needs: ParamBox['needs'], w: number, all: boolean) => {
  const shown = all ? needs : needs.slice(0, 2);
  return { needs: shown.map((n, index) => ({ lines: wrapped(n.text, (w - 2 * PAD_X - 12) / SMALL), index })), more: needs.length - shown.length };
};
const needHeight = (n: { needs: { lines: string[] }[]; more: number }) => (n.needs.length ? 5 : 0) + n.needs.reduce((h, x) => h + x.lines.length * SMALL_LINE + 2, 0) + (n.more > 0 ? SMALL_LINE + 2 : 0);

/** Ids of the parameters whose needs are all shown. */
export type AllNeeds = ReadonlySet<string>;

export function layoutModel(model: Model, options: LayoutOptions, allNeeds: AllNeeds = new Set()): Layout {
  const items: Placed[] = [];
  const byId = new Map<string, Placed>();
  const wires: Wire[] = [];
  const connectors: Connector[] = [];
  const rails: Layout['rails'] = [];
  const wired = new Set<string>();
  const { narrow } = options;
  const add = <T extends Placed>(item: T): T => {
    items.push(item);
    byId.set(item.id, item);
    return item;
  };

  /** What stands in one row of a block: the box and all that is opened below it. */
  interface Spot {
    row: Row;
    box: Placed;
    /** Where wires come in from above. */
    top: number;
    bottom: number;
    /** Below everything that belongs to it. */
    end: number;
    right: number;
    steps: number;
  }

  const blocked = (spots: readonly Spot[], from: number, to: number, x: number): boolean => {
    for (let i = from; i < to; i++) {
      const s = spots[i];
      const edge = i === from ? (s.end > s.bottom ? s.right : -Infinity) : s.right;
      if (x < edge + 6 && x > s.box.x - 6) return true;
    }
    return false;
  };

  /** Rows of a block with its rail at `x - RAIL`. `left`: boxes of the parameters or ports, by id. */
  const layoutBlock = (block: Block, x: number, y: number, depth: number, parent: string, scope: string, left: Map<string, Placed>, room: number | null, head: Placed | null, tail: { ports: Port[]; at(y: number): Map<string, Placed> } | null): { right: number; bottom: number } => {
    const spots: Spot[] = [];
    const index = new Map<string, number>();
    const ports = new Map<string, number>();
    const outs = new Map<string, number>();
    const incoming = new Map<string, Link[]>();
    for (const l of block.links) {
      const all = incoming.get(l.to);
      if (all) all.push(l);
      else incoming.set(l.to, [l]);
    }
    const beads = new Set(narrow === null ? block.links.filter((l) => l.bead && l.word).map((l) => l.to) : []);
    let top = y + (block.links.length && narrow === null ? 20 : 6);
    let right = x;
    block.rows.forEach((row, i) => {
      if (i > 0) top += narrow === null ? GAP : row.kind === 'head' ? 12 : 10;
      if (beads.has(row.id)) top += BEAD_GAP;
      const links = (incoming.get(row.id) ?? []).filter((l) => l.fromKind === 'line' && l.word && narrow === null);
      let shift = 0;
      let steps = 0;
      if (row.kind !== 'frame' && links.length) {
        const size = textSize(row, options, room);
        const ways = links.flatMap((l) => {
          const from = index.get(l.from);
          const word = row.words.find((w) => w.id === l.word);
          if (from === undefined || !word || word.to > size.text.lines[0][1]) return [];
          const at = size.text.padX + ((word.from + word.to) / 2) * CHAR;
          const source = spots[from];
          return source.box.w + 16 - at > MAX_SHIFT ? [] : [{ from, at, source }];
        });
        let use = ways;
        for (let round = 0; round < 3; round++) {
          shift = Math.max(0, ...use.map((w) => up(w.source.box.x + w.source.box.w + 16 - w.at - x, 8)));
          steps = shift === 0 ? 0 : 1 + Math.max(...use.map((w) => w.source.steps));
          if (steps > MAX_STEPS || shift + size.w > MAX_RIGHT) {
            shift = 0;
            steps = 0;
            break;
          }
          const free = use.filter((w) => !blocked(spots, w.from, i, x + shift + w.at));
          if (free.length === use.length) break;
          use = free;
        }
      }
      const at = x + shift;
      const spot = row.kind === 'frame' ? layoutFrame(row, at, top, depth, parent, scope, room) : layoutLine(row, at, top, depth, parent, room);
      index.set(row.id, i);
      if (row.kind === 'frame') {
        row.ports.forEach((p) => ports.set(p.id, i));
        row.outs.forEach((p) => outs.set(p.id, i));
      }
      const s: Spot = { row, top, steps, ...spot };
      // what is open at a call stands below the line, in the same row
      let end = s.bottom;
      row.opened.forEach((call, n) => {
        const frame = layoutCall(call, at + (narrow === null ? 24 : 0), end + 18, depth + 1, parent, room);
        const opener = row.openers.find((o) => o.open && o.key === call.key);
        const span = opener && spanAt(s.box, opener.at, opener.at + 1);
        const ox = span ? span.x + 6 : at + 40;
        const ys = s.box.y + s.box.h;
        if (n === 0 && ox >= frame.x + 8 && ox <= frame.x + frame.w - 8) connectors.push({ id: call.id, points: [[ox, ys], [ox, frame.y]], parent });
        else connectors.push({ id: call.id, points: [[ox, ys], [ox, ys + 9], [frame.x - 10, ys + 9], [frame.x - 10, frame.y + 18], [frame.x, frame.y + 18]], parent });
        end = frame.y + frame.h;
        s.right = Math.max(s.right, frame.x + frame.w);
      });
      s.end = end;
      spots.push(s);
      right = Math.max(right, s.right);
      top = end;
    });
    const last = top;
    const tailBoxes = tail && tail.ports.length && narrow === null ? tail.at(last + GAP) : null;
    // a note is not in the order of the lines
    const dots = spots.filter((s) => s.row.kind !== 'line' || s.row.line.kind !== 'note').map((s) => ({ y: s.box.y + 17, to: s.box.x, line: s.row.fileLine }));
    if (dots.length) rails.push({ x: x - RAIL, from: dots[0].y, to: dots[dots.length - 1].y, dots, parent });
    if (narrow === null) route(block, spots, { index, ports, outs, x, left, head, tail: tailBoxes, tailTop: last + GAP, depth, parent, scope });
    if (tailBoxes) for (const b of tailBoxes.values()) right = Math.max(right, b.x + b.w);
    return { right, bottom: tailBoxes ? last + GAP + PORT_HEIGHT : last };
  };

  interface Ways {
    index: Map<string, number>;
    ports: Map<string, number>;
    outs: Map<string, number>;
    x: number;
    left: Map<string, Placed>;
    head: Placed | null;
    tail: Map<string, Placed> | null;
    tailTop: number;
    depth: number;
    parent: string;
    scope: string;
  }

  const route = (block: Block, spots: readonly Spot[], ways: Ways) => {
    interface Plan {
      link: Link;
      /** Way out: x, y and the row after which it runs in the gap; -1 for the left column and the head. */
      start: [number, number];
      row: number;
      left: boolean;
      /** Row above which it comes in, x of its end. A port is entered from the left. */
      goal: number;
      end: [number, number];
      port: boolean;
    }
    const plans: Plan[] = [];
    const draw = (link: Link, points: [number, number][]) => {
      if (link.word) wired.add(link.word);
      const [ex, ey] = points[points.length - 1];
      wires.push({
        id: `${ways.scope}\u0004${link.id}`, points, color: link.color, ref: link.ref, scope: ways.scope, wrong: link.wrong, depth: ways.depth, parent: ways.parent,
        bead: link.bead && link.word ? { ...link.bead, x: ex, y: ey - 13 } : undefined,
      });
    };
    for (const link of block.links) {
      const from = ways.index.get(link.from) ?? ways.outs.get(link.from);
      const source = link.fromKind === 'line' && from !== undefined ? spots[from] : null;
      let goal: number;
      let end: [number, number];
      if (link.toKind === 'word') {
        const to = ways.index.get(link.to);
        if (to === undefined) continue;
        const word = spots[to].row.words.find((w) => w.id === link.word);
        const wx = word ? wordX(spots[to].box, word.from, word.to) : null;
        if (wx === null) continue;
        goal = to;
        end = [wx, spots[to].top];
        if (source && from !== undefined) {
          const right = source.box.x + source.box.w;
          if (wx >= right + 8 && !blocked(spots, from, to, wx)) {
            draw(link, [[right, source.box.y + 17], [wx, source.box.y + 17], [wx, spots[to].top]]);
            continue;
          }
        }
      } else if (link.toKind === 'port') {
        const to = ways.ports.get(link.to);
        const box = byId.get(link.to);
        if (to === undefined || !box) continue;
        goal = to;
        end = box.kind === 'port' && box.above !== undefined ? [box.x + box.w / 2, box.above] : [box.x, box.y + PORT_HEIGHT / 2];
      } else {
        const box = ways.tail?.get(link.to);
        if (!box) continue;
        goal = spots.length;
        end = [box.x + box.w / 2, box.y];
      }
      const port = link.toKind === 'port';
      const plan = { link, goal, end, port };
      const box = ways.left.get(link.from);
      if (box?.kind === 'port' && box.above !== undefined) plans.push({ ...plan, start: [box.x + box.w / 2, box.y + box.h], row: -1, left: false });
      else if (box) plans.push({ ...plan, start: [box.x + box.w, box.y + Math.min(box.h / 2, 16)], row: -1, left: true });
      else if (link.fromKind === 'head' && ways.head?.kind === 'text') {
        const w = ways.head.row.words.find((k) => k.makes);
        const wx = w ? wordX(ways.head, w.from, w.to) : null;
        if (wx !== null) plans.push({ ...plan, start: [wx, ways.head.y + ways.head.h], row: -1, left: false });
      } else if (link.fromKind === 'out' && from !== undefined) {
        const out = byId.get(link.from);
        if (out) plans.push({ ...plan, start: [out.x + out.w / 2, spots[from].bottom], row: from, left: false });
      } else if (source && from !== undefined) {
        const w = source.row.words.find((k) => k.makes);
        const wx = w ? wordX(source.box, w.from, w.to) : null;
        if (wx !== null) plans.push({ ...plan, start: [wx, source.bottom], row: from, left: false });
      }
    }
    // in each gap every source has a line of its own, so that two wires never lie on each other
    const gaps = new Map<number, string[]>();
    const track = (gap: number, source: string): number => {
      const all = gaps.get(gap) ?? gaps.set(gap, []).get(gap)!;
      if (!all.includes(source)) all.push(source);
      return all.indexOf(source);
    };
    const goalTop = (goal: number) => (goal < spots.length ? spots[goal].top : ways.tailTop);
    const beaded = new Set(block.links.flatMap((l) => (l.bead && l.word ? (ways.index.get(l.to) ?? []) : [])));
    const goalY = (p: Plan) => goalTop(p.goal) - (beaded.has(p.goal) ? 24 : 6) - (track(p.goal, p.link.from) % 4) * 4;
    const lanes: { from: number; to: number; source: string }[][] = Array.from({ length: LANES }, () => []);
    const bySource = new Map<string, Plan[]>();
    for (const p of plans) {
      // through the one gap, if nothing stands between
      if (!p.left && !p.port && p.goal === p.row + 1 && (p.row < 0 || spots[p.row].end === spots[p.row].bottom)) {
        const y = goalY(p);
        if (y > p.start[1]) {
          draw(p.link, [p.start, [p.start[0], y], [p.end[0], y], p.end]);
          continue;
        }
      }
      const all = bySource.get(p.link.from);
      if (all) all.push(p);
      else bySource.set(p.link.from, [p]);
    }
    for (const [source, all] of bySource) {
      const out = all[0].left ? all[0].start[1] : all[0].start[1] + 6 + (track(all[0].row + 1, source) % 4) * 4;
      const ends = all.map((p) => (p.port ? p.end[1] : goalY(p)));
      const from = Math.min(out, ...ends);
      const to = Math.max(out, ...ends);
      const lane = lanes.findIndex((l) => l.every((k) => k.to < from - 4 || k.from > to + 4));
      if (lane < 0) continue;
      lanes[lane].push({ from, to, source });
      const lx = ways.x - RAIL - 8 - lane * LANE;
      all.forEach((p, i) => {
        const first: [number, number][] = p.left ? [p.start] : [p.start, [p.start[0], out]];
        const into = p.port ? byId.get(p.link.to) : undefined;
        const down: [number, number][] = into?.kind === 'port' && into.above !== undefined ? [[p.end[0], into.y]] : [];
        draw(p.link, p.port ? [...first, [lx, out], [lx, p.end[1]], p.end, ...down] : [...first, [lx, out], [lx, ends[i]], [p.end[0], ends[i]], p.end]);
      });
    }
  };

  const layoutLine = (row: LineRow | HeadRow, x: number, y: number, depth: number, parent: string, room: number | null) => {
    const size = textSize(row, options, room);
    const box = add({ kind: 'text', id: row.id, x, y, w: size.w, h: size.h, depth, parent, row, text: size.text, tree: size.tree });
    return { box: box as Placed, bottom: y + size.h, end: y + size.h, right: x + size.w };
  };

  const needsGutter = (block: Block): boolean => narrow === null && block.links.length > 0;

  const layoutFrame = (row: FrameRow, x: number, y: number, depth: number, parent: string, scope: string, room: number | null) => {
    const frame = add({ kind: 'frame', id: `${row.id}\u0005`, x, y, w: 0, h: 0, depth, parent, row, rail: null });
    const size = textSize(row, options, room, HEAD_PAD, true);
    const head = add({ kind: 'text', id: row.id, x, y, w: size.w, h: size.h, depth: depth + 1, parent: frame.id, row, text: size.text, tree: size.tree });
    let right = x + size.w;
    let bottom = y + size.h;
    if (!row.folded) {
      const top = y + size.h + 4;
      const left = new Map<string, Placed>();
      const pad = narrow !== null && depth >= TIGHT_DEPTH ? 4 : FRAME_PAD;
      let bodyX = x + pad + RAIL;
      let bodyY = top;
      let portsBottom = top;
      const widths = row.ports.map((p) => up(Math.min(NAME_ROOM, p.name.length) * CHAR + tagWidth(p.type) + (p.round ? 20 : 0) + 20, 20));
      if (narrow === null && depth >= PORTS_ABOVE_DEPTH && row.ports.length && widths.reduce((n, w) => n + w + 10, 0) <= PORTS_ABOVE_WIDTH) {
        bodyX = x + 4 + GUTTER + RAIL;
        const py = top + 12 + 4 * Math.min(6, row.ports.length);
        // what a `for` counts comes straight down out of the head: the ports stand right of it
        const counts = row.line.kind === 'for' ? row.words.find((w) => w.makes) : undefined;
        let px = Math.max(bodyX, counts ? (wordX(head, counts.from, counts.to) ?? 0) + 14 : 0);
        row.ports.forEach((port, i) => {
          left.set(port.id, add({ kind: 'port', id: port.id, x: px, y: py, w: widths[i], h: PORT_HEIGHT, depth: depth + 1, parent: frame.id, port, out: false, above: py - 8 - 4 * (i % 6) }));
          px += widths[i] + 10;
        });
        right = Math.max(right, px + 4);
        portsBottom = py + PORT_HEIGHT;
        bodyY = portsBottom + 16;
      } else if (narrow === null) {
        const w = row.ports.length ? up(Math.max(...widths), 40) : 0;
        row.ports.forEach((port, i) => {
          left.set(port.id, add({ kind: 'port', id: port.id, x: x + 10, y: top + 18 + i * (PORT_HEIGHT + 8), w, h: PORT_HEIGHT, depth: depth + 1, parent: frame.id, port, out: false }));
          portsBottom = top + 18 + (i + 1) * (PORT_HEIGHT + 8);
        });
        bodyX = x + (w ? 10 + w : 4) + (needsGutter(row.body) ? GUTTER : 10) + RAIL;
      }
      const tail = { ports: row.outs, at: (ty: number) => {
        const out = new Map<string, Placed>();
        let px = bodyX;
        for (const port of row.outs) {
          const w = up(Math.min(NAME_ROOM, port.name.length) * CHAR + 38, 20);
          out.set(port.id, add({ kind: 'port', id: port.id, x: px, y: ty, w, h: PORT_HEIGHT, depth: depth + 1, parent: frame.id, port, out: true }));
          px += w + 10;
        }
        return out;
      } };
      const inner = layoutBlock(row.body, bodyX, bodyY, depth + 1, frame.id, scope, left, room === null ? null : Math.max(MIN_ROOM, room - pad - RAIL - Math.min(pad, 8)), head, tail);
      right = Math.max(right, inner.right + (narrow === null ? FRAME_PAD : Math.min(pad, 8)));
      bottom = Math.max(inner.bottom, portsBottom) + (row.outs.length && narrow === null ? 0 : FRAME_PAD);
      if (row.outs.length && narrow === null) bottom = inner.bottom + 6;
      bottom = Math.max(bottom, portsBottom + 6);
    }
    frame.w = Math.max(room ?? 0, right - x);
    frame.h = bottom - y;
    return { box: head as Placed, bottom, end: bottom, right: x + frame.w };
  };

  /** Parameters at the left, the rows beside them. In one column the parameters stand above. */
  const layoutInside = (inside: Inside, x: number, y: number, depth: number, parent: string, room: number | null, compact: boolean): { right: number; bottom: number } => {
    const left = new Map<string, Placed>();
    const pad = compact ? 12 : 14;
    let w = PARAM_WIDTH;
    if (room !== null) w = room;
    else if (inside.params.every((p) => p.needs.length === 0)) w = Math.min(320, Math.max(112, up(Math.max(0, ...inside.params.map((p) => p.name.length * CHAR + tagWidth(p.type) + 34)), 40)));
    let top = y + (narrow === null ? 6 : 4);
    for (const param of inside.params) {
      const n = needLines(param.needs, w, allNeeds.has(param.id));
      const h = 32 + needHeight(n) + (n.needs.length ? 5 : 0);
      left.set(param.id, add({ kind: 'param', id: param.id, x, y: top, w, h, depth, parent, param, needs: n.needs, more: n.more, quiet: n.needs.length === 0 }));
      top += h + 10;
    }
    if (inside.needs.length) {
      const id = `${parent}\u0006`;
      const n = needLines(inside.needs, w, allNeeds.has(id));
      const h = needHeight(n) + 28;
      add({ kind: 'needs', id, x, y: top, w, h, depth, parent, inside, needs: n.needs, more: n.more });
      top += h + 10;
    }
    const column = inside.params.length > 0 || inside.needs.length > 0;
    if (narrow !== null) {
      const body = layoutBlock(inside.block, x + RAIL, column ? top + 2 : y, depth, parent, parent, left, Math.max(MIN_ROOM, room! - RAIL), null, null);
      return { right: Math.max(x + room!, body.right), bottom: body.bottom + pad };
    }
    const bodyX = x + (column ? w : 0) + (needsGutter(inside.block) ? GUTTER : column ? 20 : 0) + RAIL;
    const body = layoutBlock(inside.block, bodyX, y - (inside.block.links.length ? 12 : 0), depth, parent, parent, left, null, null, null);
    return { right: body.right, bottom: Math.max(body.bottom, top - 10) + pad };
  };

  const layoutCall = (call: CallBox, x: number, y: number, depth: number, parent: string, room: number | null): Placed => {
    const wanted = Math.min(640, 34 + (call.title.length + call.types.length + 2) * CHAR + call.gives.length * SMALL + 84);
    const w0 = room ?? up(Math.max(320, wanted, Math.min(480, call.same ? 0 : call.note.length * SMALL + 44)), 40);
    const noteLines = call.same || !call.note ? [] : wrapped(call.note, (w0 - 40) / SMALL);
    const header = 34 + noteLines.length * SMALL_LINE + (noteLines.length ? 3 : 0) + (call.choice ? USES_HEIGHT : 0);
    const frame = add({ kind: 'call', id: call.id, x, y, w: w0, h: header, depth, parent, call, header, noteLines });
    if (call.inside) {
      const inner = layoutInside(call.inside, x + (room === null ? FRAME_PAD : 8), y + header + 6, depth + 1, call.id, room === null ? null : Math.max(MIN_ROOM, room - 16), true);
      frame.w = Math.max(w0, inner.right - x + (room === null ? FRAME_PAD : 8));
      frame.h = inner.bottom - y;
    }
    return frame;
  };

  let y = 0;
  let width = 0;
  for (const fn of model.fns) {
    const w0 = narrow ?? CARD_WIDTH;
    if (!fn.open || !fn.inside) {
      const h = 40 + (fn.params.length ? 24 : 0) + (fn.need || fn.errors.length ? 22 : 0) + (fn.params.length || fn.need || fn.errors.length ? 6 : 0);
      add({ kind: 'fn', id: fn.id, x: 0, y, w: w0, h, depth: 0, parent: null, fn, header: h });
      y += h + 14;
      width = Math.max(width, w0);
      continue;
    }
    const header = 46 + (fn.choice ? USES_HEIGHT : 0);
    const card = add({ kind: 'fn', id: fn.id, x: 0, y, w: w0, h: 0, depth: 0, parent: null, fn, header });
    const inner = layoutInside(fn.inside, narrow === null ? 16 : 8, y + header + 8, 1, fn.id, narrow === null ? null : narrow - 16, false);
    card.w = Math.max(w0, inner.right + (narrow === null ? 18 : 8));
    card.h = inner.bottom - y;
    y += card.h + 22;
    width = Math.max(width, card.w);
  }
  return { items, byId, wires, connectors, rails, wired, width, height: Math.max(0, y - 14) };
}

/** Uses that stand as buttons in the head of a frame; the rest is in a menu. */
export const SHOWN_USES = 4;
/** The row of uses is one line; what does not fit in it is in the menu. */
export function shownUses(texts: readonly string[], w: number): number {
  let left = w - 130 - 74;
  let n = 0;
  for (const t of texts.slice(0, SHOWN_USES)) {
    left -= t.length * SMALL + 26;
    if (left < (n + 1 < texts.length ? 70 : 0)) break;
    n++;
  }
  return n;
}

/** Parameters that a closed function names; `letters`: of each with its type. A function can have thousands. */
export function shownParams(letters: readonly number[], w: number): number {
  let left = (w - 42) / 7 - 12;
  let n = 0;
  for (const l of letters) {
    left -= l;
    if (left < 0 && n > 0) break;
    n++;
  }
  return n;
}
