/**
 * The drawing of an atto program (docs/spec.md §15.5 to §15.7): toolbar, canvas, details and the text beside it. It changes no
 * program. Everything it shows comes in as props, and everything a person does to it goes out through `onView` and `actions`.
 *
 *   programIndex.ts  lookups      model.ts   what is drawn      layout.ts   where      mounted.ts  which boxes are in the page
 *   rows.ts          keyboard     tell.ts what is told       words.ts    sentences  textMarks.ts the text beside it
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Box as Div, Button, ButtonBase, IconButton, Menu, ToggleButton, ToggleButtonGroup, Tooltip } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import ArticleOutlined from '@mui/icons-material/ArticleOutlined';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import FitScreenOutlined from '@mui/icons-material/FitScreenOutlined';
import LockOutlined from '@mui/icons-material/LockOutlined';
import { ReactFlowProvider } from '@xyflow/react';
import { ATTO_LIMITS, type AttoError } from '../../../../shared/atto/contract';
import type { AttoStep, AttoUseChoice, AttoViewProps, AttoViewState } from '../../../../shared/atto/viewContract';
import { Sheet } from '../../../components/Sheet';
import { monoFont } from '../../../theme';
import { BoxContext, UseItems, type BoxActions, type BoxLook } from './boxes';
import { Canvas, type CanvasHandle } from './Canvas';
import { tell, scopeOf, wayTo, type Told } from './tell';
import { DetailsBody, DetailsCard, DetailsHead } from './Details';
import { attoActionFor } from './keys';
import { CHAR, layoutModel, type Layout } from './layout';
import { buildModel, pathId, type Choice, type Model, type TextRow } from './model';
import { indexProgram, useById } from './programIndex';
import { isOpenIn, openPath, partsInOrder, rowIdOf, rowsOf, toggled, togglePath, type TreeRow } from './rows';
import { attoStyles } from './styles';
import { TextPane } from './TextPane';
import { pathAt, rangeOf } from './textMarks';
import { NO_NAMES, WORDS, changeSentence, errorText, plural, useWord } from './words';

/** The text stands beside the drawing from this width on, if nobody chose. */
const TEXT_FROM = 1100;
/** Below this the drawing is one column. */
const NARROW = 600;
/** Rows that a screen reader is given around the current one. */
const LISTED = 200;
/** A second tap within this time opens instead of telling. */
const TAP_MS = 280;

/** The lines around a line of a function, the outermost first. */
function around(model: Model, fnKey: string, key: string): string[] {
  const place = model.index.byKey.get(key);
  const fn = model.index.shape.functions.find((f) => f.key === fnKey);
  const target = place?.line;
  if (!fn || !target) return [];
  const visit = (lines: typeof fn.body): string[] | null => {
    for (const l of lines) {
      if (l === target) return [];
      for (const b of l.blocks ?? []) {
        const inner = visit(b.body);
        if (inner) return [l.key, ...inner];
      }
    }
    return null;
  };
  return visit(fn.body) ?? [];
}

/** The name that lights up with the selected thing, and the inside in which it does. */
function litBy(layout: Layout, model: Model, selected: string[] | null): BoxLook['lit'] {
  if (!selected) return null;
  const id = pathId(selected);
  const own = layout.byId.get(id);
  if (own?.kind === 'param') return { scope: pathId(selected.slice(0, -1)), ref: own.param.ref };
  const rowId = rowIdOf(model, selected, (x) => layout.byId.has(x));
  const item = rowId === null ? undefined : layout.byId.get(rowId);
  if (item?.kind !== 'text') return null;
  const word = item.row.words.find((w) => (item.id === id ? w.makes : w.id === id));
  return word?.ref === undefined ? null : { scope: pathId(item.row.path.slice(0, -1)), ref: word.ref };
}

/** Dashed lines from what brought the types to the line with the error, past the right of what is between. */
function causeLines(layout: Layout, model: Model, selected: string[] | null): [number, number][][] {
  const id = rowIdOf(model, selected, (x) => layout.byId.has(x));
  const item = id === null ? undefined : layout.byId.get(id);
  if (item?.kind !== 'text') return [];
  const scope = item.row.path.slice(0, -1);
  const from = new Set(item.row.marks.filter((m) => !m.via).flatMap((m) => m.error.causes.map((c) => c.node)));
  const out: [number, number][][] = [];
  for (const node of from) {
    const place = model.index.at.get(node);
    const key = place?.line?.key ?? place?.param?.key;
    const cause = key === undefined ? undefined : layout.byId.get(pathId([...scope, key]));
    if (!cause || cause === item) continue;
    const [a, b] = [cause.y + 16, item.y + 16];
    const between = layout.items.filter((i) => i.kind === 'text' && i.y < Math.max(a, b) + 16 && i.y + i.h > Math.min(a, b) - 16 && i.parent === item.parent);
    const x = Math.max(cause.x + cause.w, item.x + item.w, ...between.map((i) => i.x + i.w)) + 7 + out.length * 5;
    out.push([[cause.x + cause.w, a], [x, a], [x, b], [item.x + item.w, b]]);
  }
  return out;
}

export function AttoView(props: AttoViewProps) {
  return (
    <ReactFlowProvider>
      <View {...props} />
    </ReactFlowProvider>
  );
}

function View({ file, fn, path, view, onView, actions, phone, focusRequest }: AttoViewProps) {
  const theme = useTheme();
  const styles = useMemo(() => attoStyles(theme), [theme]);
  const root = useRef<HTMLDivElement>(null);
  const tree = useRef<HTMLDivElement>(null);
  const canvas = useRef<CanvasHandle>(null);
  const [width, setWidth] = useState(1200);
  /** Selected by the drawing itself. Another selection came from outside, and is brought in sight. */
  const mine = useRef(view.camera ? view.selected : null);
  const set = useCallback((patch: Partial<AttoViewState>) => {
    if ('selected' in patch) mine.current = patch.selected ?? null;
    send.current(patch);
  }, []);
  const send = useRef(onView);
  send.current = onView;
  const [allNeeds, setAllNeeds] = useState<ReadonlySet<string>>(() => new Set());
  const [asks, setAsks] = useState<BoxLook['asks']>(null);
  const [far, setFar] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [spoken, setSpoken] = useState('');
  const [useMenu, setUseMenu] = useState<{ choice: Choice; x: number; y: number } | null>(null);
  const [fromText, setFromText] = useState(false);
  const listId = useId();
  // the real advance of the font: with it every character is as wide as the layout says
  const [space, setSpace] = useState(0);

  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const read = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setWidth(w);
    };
    read();
    const o = new ResizeObserver(read);
    o.observe(el);
    return () => o.disconnect();
  }, []);
  useEffect(() => {
    let live = true;
    const measure = () => {
      const context = document.createElement('canvas').getContext?.('2d');
      if (!live || !context) return;
      context.font = `13px ${monoFont}`;
      const w = context.measureText('0'.repeat(50)).width / 50;
      if (w > 0) setSpace(CHAR - w);
    };
    measure();
    void document.fonts?.ready.then(measure);
    return () => {
      live = false;
    };
  }, []);

  const index = useMemo(() => indexProgram(file.shape, file.report, file.changes), [file.shape, file.report, file.changes]);
  const model = useMemo(() => buildModel(index, { open: view.open, folded: view.folded, trees: view.trees, uses: view.uses }, fn), [index, view.open, view.folded, view.trees, view.uses, fn]);
  const textShown = !phone && (view.text ?? width >= TEXT_FROM);
  const drawing = phone ? width : textShown ? width * 0.62 : width;
  const narrow = phone || drawing < NARROW ? Math.max(280, Math.floor(drawing) - 16) : null;
  const layout = useMemo(() => {
    const namesOf = (node: string) => index.names.get(node) ?? NO_NAMES;
    return layoutModel(model, { narrow, errorText: (row: TextRow, i: number) => errorText(row.marks[i].error, namesOf(row.node)) }, allNeeds);
  }, [model, narrow, allNeeds, index]);
  const rows = useMemo(() => rowsOf(model), [model]);
  const rowAt = useMemo(() => new Map(rows.map((r, i) => [r.id, i])), [rows]);
  const told = useMemo(() => tell(model, rows, view.selected), [model, rows, view.selected]);
  const lit = useMemo(() => litBy(layout, model, view.selected), [layout, model, view.selected]);
  const causes = useMemo(() => causeLines(layout, model, view.selected), [layout, model, view.selected]);
  const selectedId = view.selected && pathId(view.selected);
  const current = rowIdOf(model, view.selected, (id) => rowAt.has(id));
  const lines = useMemo(() => file.text.split('\n'), [file.text]);
  const marked = useMemo(() => (view.selected ? rangeOf(index, view.selected[view.selected.length - 1], lines) : null), [index, view.selected, lines]);

  const beside = useMemo(() => {
    const out = new Map<string, string>();
    const own = view.selected?.length === 1 ? index.byKey.get(view.selected[0])?.fn : undefined;
    if (!own) return out;
    for (const id of index.callers.get(own.id) ?? []) if (id !== own.id) out.set(id, `uses ${own.name}`);
    for (const id of index.calls.get(own.id) ?? []) if (id !== own.id) out.set(id, `used by ${own.name}`);
    return out;
  }, [index, view.selected]);

  // the newest of everything, for handlers that never change
  const now = useRef({ view, onView: set, actions, model, layout, rows, rowAt, index, fn, path, phone, lines, allNeeds, asks });
  now.current = { view, onView: set, actions, model, layout, rows, rowAt, index, fn, path, phone, lines, allNeeds, asks };
  /** What comes into sight after the next drawing. */
  const reveal = useRef<{ path: string[]; wide: boolean; card?: boolean } | null>(null);
  const [, again] = useState(0);
  const tap = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(tap.current), []);

  useEffect(() => {
    if (view.selected !== mine.current) {
      mine.current = view.selected;
      if (view.selected) reveal.current = { path: view.selected, wide: false };
    }
    const want = reveal.current;
    if (!want) return;
    reveal.current = null;
    const id = rowIdOf(model, want.path, (x) => layout.byId.has(x));
    if (id === null) return;
    const item = layout.byId.get(id);
    if (want.card) return canvas.current?.uncover(id);
    // what brought the types of an error comes in sight with it
    const scope = item?.kind === 'text' ? item.row.path.slice(0, -1) : [];
    const also = item?.kind !== 'text' ? [] : item.row.marks.filter((m) => !m.via).flatMap((m) => m.error.causes).flatMap((c) => {
      const place = model.index.at.get(c.node);
      const key = place?.param?.key ?? place?.line?.key;
      return key === undefined ? [] : [pathId([...scope, key])];
    });
    // a frame's own box is only its head; the frame around it is what was opened
    canvas.current?.reveal(want.wide && item?.kind === 'text' && item.row.kind === 'frame' ? (item.parent ?? id) : id, want.wide, also);
  });

  /** Applies a change of what is open, unless the drawing would get too large. */
  const change = useCallback((patch: Partial<AttoViewState>): boolean => {
    const n = now.current;
    if (patch.open || patch.trees || patch.folded) {
      const next = { ...n.view, ...patch };
      if (buildModel(n.index, next, n.fn).boxes > ATTO_LIMITS.boxes) {
        setSpoken(WORDS.tooMany);
        return false;
      }
    }
    n.onView(patch);
    return true;
  }, []);

  const select = useCallback((to: readonly string[] | null, by: 'drawing' | 'text' = 'drawing') => {
    setFromText(by === 'text');
    setAsks(null);
    // what zooming in opened stays open once somebody has pointed at something in it
    const id = to && pathId(to);
    const { open } = now.current.view;
    const inside = (o: (typeof open)[number]) => o.by === 'zoom' && id !== null && `${id}\u0001`.startsWith(`${pathId(o.path)}\u0001`);
    now.current.onView({ selected: to && [...to], ...(open.some(inside) && { open: open.map((o) => (inside(o) ? { ...o, by: 'click' as const } : o)) }) });
  }, []);

  const toggle = useCallback(
    (at: readonly string[]) => {
      const n = now.current;
      clearTimeout(tap.current);
      if (n.fn !== null && at.length === 1) return;
      const opens = !isOpenIn(n.view.open, at);
      const name = n.index.functions.get(n.index.byKey.get(at[at.length - 1])?.fn.id ?? '')?.name;
      if (!change({ open: togglePath(n.view.open, at) })) return;
      if (opens) reveal.current = { path: [...at], wide: true };
      setSpoken(`${at.length === 1 ? (name ?? 'function') : 'Call'} ${opens ? 'opened' : 'closed'}`);
      again((x) => x + 1);
    },
    [change],
  );

  /** Goes to a thing wherever it is: opens and unfolds what is closed around it. */
  const goTo = useCallback(
    (to: readonly string[], by: 'drawing' | 'text' = 'drawing') => {
      const n = now.current;
      const [fnKey, ...rest] = to;
      if (n.fn !== null && fnKey !== n.fn) {
        n.actions.openProgram([...to]);
        return;
      }
      setAsks(null);
      setFromText(by === 'text');
      let { open, folded } = n.view;
      if (rest.length && n.fn === null) open = openPath(open, [fnKey]);
      if (rest.length === 1) for (const line of around(n.model, fnKey, rest[0])) folded = toggled(folded, [fnKey, line], false);
      if (change({ open, folded, selected: [...to] })) reveal.current = { path: [...to], wide: false };
      again((x) => x + 1);
    },
    [change],
  );

  /** The functions that lead to a place in the drawing, for the path of a new tab. */
  const stepsTo = useCallback((at: readonly string[]): AttoStep[] => {
    const n = now.current;
    if (at.length <= 1) return n.fn !== null && at[0] !== n.fn ? [...n.path] : [];
    const steps: AttoStep[] = n.fn === null ? [] : [...n.path];
    for (let i = 1; i < at.length; i++) {
      const scope = scopeOf(n.model, at.slice(0, i));
      if (scope && !scope.lambda) steps.push({ fn: scope.fn.key, use: scope.use ? { kind: 'use', use: scope.use.key } : { kind: 'any' } });
    }
    return steps;
  }, []);

  const act = useMemo<BoxActions>(
    () => ({
      select: (to) => {
        select(to);
        reveal.current = { path: [...to], wide: false, card: true };
        tree.current?.focus({ preventScroll: true });
        if (!now.current.phone) return;
        clearTimeout(tap.current);
        tap.current = setTimeout(() => setSheet(true), TAP_MS);
      },
      toggle,
      fold: (at) => {
        change({ folded: toggled(now.current.view.folded, at) });
      },
      tree: (at) => {
        clearTimeout(tap.current);
        const trees = toggled(now.current.view.trees, at);
        if (change({ trees })) reveal.current = { path: [...at], wide: true };
        again((x) => x + 1);
      },
      tab: (at, target, use) => {
        if (target !== undefined) now.current.actions.openFunction(target, use, stepsTo(at));
      },
      choose: (key, use) => {
        const n = now.current;
        n.onView({ uses: { ...n.view.uses, [key]: use } });
      },
      allNeeds: (id) => setAllNeeds((all) => new Set([...all, id])),
      need: (param, i) => {
        const n = now.current;
        const box = scopeOf(n.model, param.slice(0, -1))?.params.find((p) => p.id === pathId(param));
        const need = box?.needs[i]?.need;
        if (!box || !need) return;
        if (i >= 2) setAllNeeds((all) => new Set([...all, box.id]));
        // asked further in: here it is the call that leads there
        const node = need.trail[0] ?? need.node;
        const place = n.index.at.get(node);
        setFromText(false);
        n.onView({ selected: [...param] });
        setAsks({ part: place?.part?.key ?? place?.line?.key ?? '', param: box.id, index: i });
        const line = place?.line;
        if (line) reveal.current = { path: [...param.slice(0, -1), line.key], wide: false };
        setSpoken(`${box.needs[i].text}. ${line ? `Line ${place?.part?.line ?? line.line}, ${line.text}` : ''}`);
      },
    }),
    [select, toggle, change, stepsTo],
  );

  const look = useMemo<BoxLook>(
    () => ({
      cut: index.shape.cut, selected: selectedId, lit, beside, asks, wired: layout.wired, far, only: fn !== null,
      namesOf: (node) => index.names.get(node) ?? NO_NAMES,
      keyOf: (ref) => index.at.get(ref)?.param?.key ?? index.at.get(ref)?.line?.key ?? '',
    }),
    [selectedId, lit, beside, asks, layout, far, index, fn],
  );
  const context = useMemo(() => ({ act, look }), [act, look]);

  // a new version is said once
  const version = useRef(file.info.version);
  useEffect(() => {
    if (version.current === file.info.version || !file.report) return;
    version.current = file.info.version;
    setSpoken(`The file changed${file.changes.length ? `, ${plural(file.changes.length + file.moreChanges, 'changed type')}` : ''}`);
  }, [file]);
  useEffect(() => {
    if (focusRequest > 0) tree.current?.focus({ preventScroll: true });
  }, [focusRequest]);

  // ---- errors and changed types, one after the other -----------------------------------------------------------------------
  const errors: AttoError[] = index.errors;
  const at = useRef({ error: -1, change: -1 });
  const step = (kind: 'error' | 'change', by: 1 | -1) => {
    const list = kind === 'error' ? errors.map((e) => wayTo(model, e.node, e.line)) : file.changes.map((c) => (c.key === c.fn ? [c.fn] : [c.fn, c.key]));
    const ways = list.filter((w): w is string[] => w !== null);
    if (ways.length === 0) {
      setSpoken(kind === 'error' ? 'No errors' : 'No changed types');
      return;
    }
    const was = ways.findIndex((w) => pathId(w) === (view.selected && pathId(view.selected)));
    const from = was >= 0 ? was : at.current[kind];
    const next = from < 0 ? (by > 0 ? 0 : ways.length - 1) : (from + by + ways.length) % ways.length;
    at.current[kind] = next;
    goTo(ways[next]);
    if (phone) setSheet(true);
  };

  const choiceAt = (row: TreeRow | undefined): Choice | undefined => {
    for (let r = row; r; r = r.up >= 0 ? rows[r.up] : undefined) {
      const c = r.fn?.choice ?? r.call?.choice;
      if (c) return c;
    }
    return undefined;
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    const action = attoActionFor(e);
    if (!action) return;
    const i = current === null ? -1 : (rowAt.get(current) ?? -1);
    const row = i < 0 ? undefined : rows[i];
    e.preventDefault();
    e.stopPropagation();
    const go = (r: TreeRow | undefined) => {
      if (!r) return;
      select(r.path);
      reveal.current = { path: r.path, wide: false };
    };
    const branch = row?.row?.tree && view.selected ? partsInOrder(row.row.tree) : null;
    const walking = branch?.findIndex((p) => p.id === selectedId) ?? -1;
    switch (action.kind) {
      case 'move':
        return go(rows[i < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, i + action.by))]);
      case 'first':
        return go(rows[0]);
      case 'last':
        return go(rows[rows.length - 1]);
      case 'in':
        if (!row) return go(rows[0]);
        if (branch && row.kind !== 'frame') return walking + 1 < branch.length ? select(branch[walking + 1].id.split('\u0001')) : undefined;
        if (row.open === false) return row.kind === 'frame' ? act.fold(row.path) : toggle(row.row?.openers[0]?.path ?? row.path);
        return go(rows[i + 1]?.up === i || row.row?.opened.length ? rows[i + 1] : undefined);
      case 'out':
        if (!row) return;
        if (branch && walking >= 0) return select(walking === 0 ? row.path : branch[walking - 1].id.split('\u0001'));
        if (row.open && row.kind === 'frame') return act.fold(row.path);
        if (row.open && (row.kind === 'fn' || row.kind === 'call') && fn !== row.path[0]) return toggle(row.path);
        return go(rows[row.up]);
      case 'open': {
        if (!row) return;
        if (row.call?.same) return goTo(row.call.same);
        if (row.kind === 'frame') return act.fold(row.path);
        const chosen = row.row?.openers.find((o) => pathId(o.path) === selectedId) ?? row.row?.openers[0];
        if (chosen) return toggle(chosen.path);
        if (row.kind === 'fn' || row.kind === 'call') toggle(row.path);
        return;
      }
      case 'tab': {
        const tab = row?.kind === 'fn' || row?.kind === 'call' ? told?.tab : undefined;
        if (tab) return act.tab(tab.path, tab.fn, tab.use);
        const o = row?.row?.openers.find((x) => index.byKey.get(x.key)?.part?.kind === 'call');
        const call = o && index.byKey.get(o.key)?.part;
        const known = o && scopeOf(model, o.path.slice(0, -1))?.use?.calls?.find((c) => c.node === call?.id)?.to;
        const node = known && known !== 'print' ? known.node : call?.of[0]?.ref;
        const goal = node === undefined ? undefined : index.functions.get(node);
        const use = known && known !== 'print' ? useById(index, known.node, known.id) : null;
        if (o && goal) act.tab(o.path, goal.key, use ? { kind: 'use', use: use.key } : { kind: 'any' });
        return;
      }
      case 'up':
        return actions.goUp();
      case 'tree':
        if (row?.row && row.kind !== 'frame' && row.row.spans.size > 1) act.tree(row.path);
        return;
      case 'error':
      case 'change':
        return step(action.kind, action.by);
      case 'need': {
        const scope = row && scopeOf(model, row.kind === 'fn' ? row.path : row.path.slice(0, -1));
        const own = scope?.params.find((p) => p.id === row?.id);
        const box = own?.needs.length ? own : scope?.params.find((p) => p.needs.length > 0);
        if (box) act.need(box.path, asks?.param === box.id ? (asks.index + 1) % box.needs.length : 0);
        return;
      }
      case 'use': {
        const choice = choiceAt(row);
        const r = tree.current?.getBoundingClientRect();
        if (choice && r) setUseMenu({ choice, x: r.left + r.width / 3, y: r.top + 80 });
        return;
      }
      case 'text':
        return set(phone ? { side: 'text' } : { text: !textShown });
      case 'fit':
        return canvas.current?.fit();
      case 'pan':
        return canvas.current?.pan(action.dx, action.dy);
      case 'clear':
        return select(null);
      case 'readOnly':
        return setSpoken(WORDS.readOnlyHelp(file.info.file));
    }
  };

  const zoomOpen = useCallback(
    (p: { x: number; y: number }) => {
      const n = now.current;
      for (const item of n.layout.items) {
        if (p.x < item.x || p.x > item.x + item.w || p.y < item.y || p.y > item.y + item.h) continue;
        if (item.kind === 'fn' && !item.fn.open) {
          change({ open: openPath(n.view.open, item.fn.path, 'zoom') });
          return;
        }
        if (item.kind !== 'text') continue;
        const x = (p.x - item.x - item.text.padX) / CHAR + item.text.lines[0][0];
        const o = item.row.openers.find((k) => !k.open && x >= k.at && x <= k.at + Math.max(3, k.name.length));
        if (o) {
          change({ open: openPath(n.view.open, o.path, 'zoom') });
          return;
        }
      }
    },
    [change],
  );
  const zoomClose = useCallback(() => {
    const { open } = now.current.view;
    if (open.some((o) => o.by === 'zoom')) now.current.onView({ open: open.filter((o) => o.by !== 'zoom') });
  }, []);
  const onCamera = useCallback((camera: NonNullable<AttoViewState['camera']>) => now.current.onView({ camera }), []);
  const onPane = useCallback(() => {
    select(null);
    tree.current?.focus({ preventScroll: true });
  }, [select]);
  const onBead = useCallback((id: string) => act.select(id.split('\u0001')), [act]);
  const onCaret = useCallback(
    (line: number, column: number) => {
      const n = now.current;
      const to = pathAt(n.index, line, column, n.lines);
      if (to && (n.fn === null || to[0] === n.fn)) goTo(to, 'text');
    },
    [goTo],
  );

  const own = fn === null ? undefined : index.byKey.get(fn)?.fn;
  const noFunctions = file.shape.functions.length === 0;
  const readable = file.shape.unit !== '';
  const showDrawing = readable && !(phone && view.side === 'text');
  const showText = phone ? view.side === 'text' || !readable : textShown || !readable;
  const loose = index.loose;
  const start = Math.max(0, Math.min(rows.length - LISTED, (current === null ? 0 : (rowAt.get(current) ?? 0)) - LISTED / 2));
  const detailsProps = told && {
    told, phone,
    onGo: (to: string[]) => {
      setSheet(false);
      goTo(to);
    },
    onOpen: (o: Told['openers'][number]) => {
      setSheet(false);
      toggle(o.path);
    },
    onTab: (tab: NonNullable<Told['tab']>) => {
      setSheet(false);
      const o = told.openers[0];
      const known = o && scopeOf(model, o.path.slice(0, -1))?.use?.calls?.find((c) => pathId(o.path).endsWith(index.at.get(c.node)?.part?.key ?? '\u0000'))?.to;
      const use = known && known !== 'print' ? useById(index, known.node, known.id) : null;
      act.tab(tab.path, tab.fn, use ? { kind: 'use', use: use.key } : tab.use);
    },
    onTree: (at: string[]) => {
      setSheet(false);
      act.tree(at);
    },
    onChoose: act.choose,
    onClose: () => select(null),
  };

  const errorButton = errors.length > 0 && (
    <Tooltip describeChild title="Go to the next error (E)">
      <Button size="small" color="error" startIcon={<ErrorOutlined />} onClick={() => step('error', 1)} sx={{ minWidth: 0, flex: 'none', ...(phone && { minHeight: 44 }) }}>
        {plural(errors.length + (file.report?.moreErrors ?? 0), 'error')}
      </Button>
    </Tooltip>
  );
  const readOnly = (
    <Tooltip describeChild title={WORDS.readOnlyHelp(file.info.file)}>
      <Div component="span" tabIndex={0} sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, color: 'text.secondary', fontSize: 12, flex: 'none', px: 0.75, borderRadius: 0.5 }}>
        <LockOutlined sx={{ fontSize: 13 }} />
        {WORDS.readOnly}
      </Div>
    </Tooltip>
  );

  return (
    <Div ref={root} data-testid="atto-view" sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, bgcolor: 'hlg.editor', color: 'text.primary', ...styles }} style={{ '--atto-space': `${space}px` } as object}>
      <Div role="toolbar" aria-label={`Program ${file.info.name}`} sx={(t) => ({ display: 'flex', alignItems: 'center', gap: 0.5, height: phone ? 48 : 34, px: 1, flex: 'none', borderBottom: `1px solid ${t.palette.hlg.border}`, minWidth: 0, overflow: 'hidden' })}>
        {phone ? (
          <ToggleButtonGroup exclusive size="small" value={showText ? 'text' : 'drawing'} onChange={(_, side: 'drawing' | 'text' | null) => side && set({ side })} aria-label="Shown side" sx={{ '& .MuiToggleButton-root': { height: 40, minWidth: 84, textTransform: 'none', fontSize: 14 } }}>
            <ToggleButton value="drawing" disabled={!readable}>
              Drawing
            </ToggleButton>
            <ToggleButton value="text">Text</ToggleButton>
          </ToggleButtonGroup>
        ) : (
          <Path name={file.info.name} index={index} fn={fn} path={path} own={own?.name} use={fn === null ? undefined : view.uses[fn]} actions={actions} />
        )}
        <Div sx={{ flex: 1 }} />
        {!file.report && !file.stopped && readable && <FindingTypes />}
        {errorButton}
        {readOnly}
        {!phone && (
          <>
            <Tooltip title="Fit (F)">
              <IconButton aria-label="Fit" onClick={() => canvas.current?.fit()} sx={{ width: 26, height: 26, '& svg': { fontSize: 17 } }}>
                <FitScreenOutlined />
              </IconButton>
            </Tooltip>
            <Tooltip title="Text beside the drawing (T)">
              <IconButton aria-label="Text" aria-pressed={textShown} color={textShown ? 'primary' : 'default'} onClick={() => set({ text: !textShown })} sx={{ width: 26, height: 26, '& svg': { fontSize: 17 } }}>
                <ArticleOutlined />
              </IconButton>
            </Tooltip>
          </>
        )}
      </Div>

      {file.stopped && (
        <Div role="status" sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.5, fontSize: 12.5, borderBottom: 1, borderColor: 'hlg.border', bgcolor: 'hlg.sidebar' }}>
          <span>{file.stopped === 'time' ? WORDS.overTime : WORDS.crashed}</span>
          <Button size="small" onClick={actions.tryAgain}>
            {WORDS.tryAgain}
          </Button>
        </Div>
      )}
      {file.shape.cut > 0 && (
        <Div role="status" sx={{ px: 1.5, py: 0.5, fontSize: 12.5, borderBottom: 1, borderColor: 'hlg.border', bgcolor: 'hlg.sidebar' }}>
          {WORDS.cut(file.shape.cut)}
        </Div>
      )}
      {file.changes.length > 0 && <Changes file={file} index={index} onGo={goTo} onSeen={actions.markSeen} />}
      {(loose.length > 0 || !readable) && (
        <Div role="status" sx={{ px: 1.5, py: 0.75, fontSize: 12.5, color: 'error.main', borderBottom: 1, borderColor: 'hlg.border' }}>
          {loose.length ? loose.slice(0, 3).map((e, i) => <div key={i}>{`Line ${e.line}: ${errorText(e, NO_NAMES)}`}</div>) : errors.length === 0 ? 'This is not an atto program.' : null}
        </Div>
      )}

      <Div sx={{ flex: 1, minHeight: 0, display: 'flex' }}>
        {showDrawing && (
          <Div
            ref={tree}
            className="atto-canvas"
            role="tree"
            tabIndex={0}
            aria-label={own ? `Function ${own.name}` : `Program ${file.info.name}`}
            aria-activedescendant={current === null ? undefined : `${listId}${rowAt.get(current)}`}
            onKeyDown={onKeyDown}
            data-far={far}
            sx={{ position: 'relative', flex: '1 1 62%', minWidth: 0, overflow: 'hidden' }}
          >
            <Div className="atto-hidden" role="none">
              {rows.slice(start, start + LISTED).map((r, i) => (
                <div key={r.id} id={`${listId}${start + i}`} role="treeitem" aria-level={r.level} aria-posinset={r.pos} aria-setsize={r.size} aria-expanded={r.open} aria-selected={r.id === current} onClick={() => act.select(r.path)}>
                  {r.label}
                </div>
              ))}
            </Div>
            {noFunctions ? (
              <Div sx={{ p: 3, color: 'text.secondary' }}>This program has no functions yet.</Div>
            ) : (
              <BoxContext.Provider value={context}>
                <Canvas ref={canvas} layout={layout} camera={view.camera} onCamera={onCamera} anchor={current} selected={current} lit={lit} causes={causes} phone={phone} onZoomOpen={zoomOpen} onZoomClose={zoomClose} onFar={setFar} onPane={onPane} onBead={onBead} />
              </BoxContext.Provider>
            )}
            {!phone && !showText && detailsProps && <DetailsCard {...detailsProps} floating />}
          </Div>
        )}
        {showText && (
          <Div sx={{ flex: showDrawing ? '0 0 38%' : '1 1 100%', minWidth: 0, borderLeft: showDrawing ? 1 : 0, borderColor: 'hlg.border', display: 'flex', flexDirection: 'column' }}>
            <Div sx={{ flex: 1, minHeight: 0 }}>
              <TextPane text={file.text} index={index} marked={marked} own={fromText} phone={phone} onCaret={onCaret} />
            </Div>
            {!phone && detailsProps && <DetailsCard {...detailsProps} floating={false} />}
          </Div>
        )}
      </Div>

      {phone && detailsProps && (
        <Sheet open={sheet && told !== null} label="Selected" title={<DetailsHead told={detailsProps.told} />} onClose={() => setSheet(false)}>
          <Div sx={{ p: 2, pt: 1, overflow: 'auto' }}>
            <DetailsBody {...detailsProps} />
          </Div>
        </Sheet>
      )}
      <Menu open={useMenu !== null} onClose={() => setUseMenu(null)} anchorReference="anchorPosition" anchorPosition={useMenu ? { left: useMenu.x, top: useMenu.y } : undefined}>
        {useMenu && (
          <UseItems
            choice={useMenu.choice}
            onPick={(use) => {
              act.choose(useMenu.choice.key, use);
              setUseMenu(null);
            }}
          />
        )}
      </Menu>
      <div className="atto-hidden" role="status" aria-live="polite">
        {spoken}
      </div>
    </Div>
  );
}

/** Only for a check that takes a while, so that nothing blinks. */
function FindingTypes() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLate(true), 300);
    return () => clearTimeout(t);
  }, []);
  return late ? (
    <Div role="status" sx={{ color: 'text.secondary', fontSize: 12 }}>
      {WORDS.finding}
    </Div>
  ) : null;
}

type Index = ReturnType<typeof indexProgram>;

/** `env › main › average (float, u64)`; without a way in `env › average`. */
function Path({ name, index, fn, path, own, use, actions }: { name: string; index: Index; fn: string | null; path: AttoStep[]; own?: string; use?: AttoUseChoice; actions: AttoViewProps['actions'] }) {
  const link = { minWidth: 0, px: 0.375, borderRadius: 0.5, font: 'inherit', color: 'text.secondary', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'block', '&:hover, &:focus-visible': { color: 'text.primary', bgcolor: 'action.hover' } } as const;
  const words = (key: string, choice: AttoUseChoice | undefined) => {
    const f = index.byKey.get(key)?.fn;
    const u = choice?.kind === 'use' && f ? index.fnReports.get(f.id)?.instances.find((x) => x.key === choice.use) : undefined;
    return u?.args.length ? ` (${useWord(u, index.names.get(f!.id) ?? NO_NAMES)})` : '';
  };
  const sign = (
    <Div component="span" aria-hidden sx={{ color: 'text.disabled', flex: 'none', px: 0.125 }}>
      ›
    </Div>
  );
  const base = name.slice(name.lastIndexOf('/') + 1);
  return (
    <Div component="nav" aria-label="Path of the function" data-testid="atto-path" sx={{ display: 'flex', alignItems: 'center', minWidth: 0, fontFamily: monoFont, fontSize: 12.5 }}>
      {fn === null ? (
        <Div component="span" aria-current="page" title={name} sx={{ fontWeight: 600 }}>
          {base}
        </Div>
      ) : (
        <>
          <ButtonBase onClick={() => actions.openProgram([fn])} title={`Open ${name}`} sx={link}>
            {base}
          </ButtonBase>
          {path.map((s, i) => {
            const f = index.byKey.get(s.fn)?.fn;
            return f ? (
              <Div key={i} component="span" sx={{ display: 'contents' }}>
                {sign}
                <ButtonBase onClick={() => actions.openFunction(s.fn, s.use, path.slice(0, i))} title={`Open ${f.name}`} sx={link}>
                  {f.name}
                </ButtonBase>
              </Div>
            ) : null;
          })}
          {sign}
          <Div component="span" aria-current="page" sx={{ px: 0.375, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            <strong>{own ?? ''}</strong>
            {words(fn, use)}
          </Div>
        </>
      )}
    </Div>
  );
}

/** `2 types changed: sum in mix was int, now float`, with a button for each and **Seen**. */
function Changes({ file, index, onGo, onSeen }: { file: AttoViewProps['file']; index: Index; onGo(path: string[]): void; onSeen(): void }) {
  const shown = file.changes.slice(0, 3);
  const left = file.changes.length + file.moreChanges - shown.length;
  return (
    <Div role="region" aria-label="Changed types" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1, px: 1.5, py: 0.25, fontSize: 12.5, borderBottom: 1, borderColor: 'hlg.border', bgcolor: 'hlg.sidebar' }}>
      <Div component="span" sx={{ color: 'warning.main', fontWeight: 600 }}>
        {`${plural(file.changes.length + file.moreChanges, 'type')} changed:`}
      </Div>
      {shown.map((c) => {
        const f = index.byKey.get(c.fn)?.fn;
        const place = c.part === undefined ? undefined : index.byKey.get(c.part);
        const text = place?.block?.text ?? place?.line?.text ?? '';
        const words = place?.part ? text.slice(place.part.from, place.part.to) : '';
        const where = place?.part && place.line ? { text: words.length > 40 ? `${words.slice(0, 39)}…` : words, line: place.part.line } : undefined;
        return (
          <ButtonBase key={`${c.key}${c.part ?? ''}`} onClick={() => onGo(c.key === c.fn ? [c.fn] : [c.fn, c.key])} title={c.label} sx={{ font: 'inherit', px: 0.5, borderRadius: 0.5, textAlign: 'left', '&:hover, &:focus-visible': { bgcolor: 'action.hover' } }}>
            {changeSentence(c, index.names.get(f?.id ?? '') ?? NO_NAMES, f?.name ?? '', where)}
          </ButtonBase>
        );
      })}
      {left > 0 && <span>{`and ${left} more`}</span>}
      <Div sx={{ flex: 1 }} />
      <Button size="small" onClick={onSeen}>
        Seen
      </Button>
    </Div>
  );
}
