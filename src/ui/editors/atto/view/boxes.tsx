/** The boxes of the drawing: functions, opened calls, frames, lines, parameters and ports. They carry places and classes; styles.ts has the looks. */
import { createContext, memo, useContext, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { Menu, MenuItem } from '@mui/material';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import ExpandMore from '@mui/icons-material/ExpandMore';
import ChevronRight from '@mui/icons-material/ChevronRight';
import LoopOutlined from '@mui/icons-material/LoopOutlined';
import OpenInNew from '@mui/icons-material/OpenInNew';
import type { AttoUseChoice } from '../../../../shared/atto/viewContract';
import { CHAR, LINE_HEIGHT, shownParams, shownUses, tagWidth, type Placed, type TreeLayout } from './layout';
import { pathId, type CallBox, type Choice, type FnBox, type Mark, type ParamBox, type TextRow, type Word } from './model';
import type { TypeNames } from './words';
import { WORDS, errorText, formerWord, givesWord, plural } from './words';

/** What a person can do to a box. Stable for the life of the view. */
export interface BoxActions {
  select(path: readonly string[]): void;
  toggle(path: readonly string[]): void;
  fold(path: readonly string[]): void;
  tree(path: readonly string[]): void;
  /** Open what a function or call shows in its own tab. */
  tab(path: readonly string[], fn: string | undefined, use: AttoUseChoice): void;
  choose(key: string, use: AttoUseChoice): void;
  allNeeds(id: string): void;
  /** Select a need: the part that asks lights up. */
  need(param: readonly string[], index: number): void;
}
export interface BoxLook {
  selected: string | null;
  /** The declaration that is lit up, and the inside it belongs to. */
  lit: { scope: string; ref: string } | null;
  /** Functions beside the selected one, by id: it calls them, or they call it. */
  beside: ReadonlyMap<string, string>;
  /** The part that a selected need speaks of, and which need it is. */
  asks: { part: string; param: string; index: number } | null;
  wired: ReadonlySet<string>;
  /** From afar the texts are bars. */
  far: boolean;
  /** A tab for one function: it does not close. */
  only: boolean;
  namesOf(node: string): TypeNames;
  /** Lines without parts, see `AttoShape.cut`. */
  cut: number;
  /** Key of a declaration, by its id. */
  keyOf(ref: string): string;
}
export const BoxContext = createContext<{ act: BoxActions; look: BoxLook } | null>(null);
const useBox = () => {
  const c = useContext(BoxContext);
  if (!c) throw new Error('a box outside of the drawing');
  return c;
};

const place = (i: Placed, extra?: CSSProperties): CSSProperties => ({ left: i.x, top: i.y, width: i.w, height: i.h, ...extra });
/** A CSS variable, which React's CSSProperties does not know. */
const colorVar = (color: number | undefined): CSSProperties => (color === undefined ? {} : ({ '--c': `var(--n${color % 8})` } as CSSProperties));
const cls = (...names: (string | false | undefined)[]) => names.filter(Boolean).join(' ');
const stop = (fn: () => void) => (e: MouseEvent) => {
  e.stopPropagation();
  fn();
};

function Button({ label, onClick, className = 'atto-button', style, children }: { label: string; onClick(): void; className?: string; style?: CSSProperties; children: ReactNode }) {
  return (
    <button type="button" tabIndex={-1} className={className} style={style} aria-label={label} title={label} onClick={stop(onClick)} onDoubleClick={(e) => e.stopPropagation()}>
      {children}
    </button>
  );
}

/** *Show types for*: any type, or one of the uses. */
function Uses({ choice, width }: { choice: Choice; width: number }) {
  const { act } = useBox();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const { current, uses } = choice;
  const n = shownUses(uses.map((u) => u.text), width);
  const shown = uses.slice(0, n);
  // a chosen use that has no button of its own takes the place of the last one
  const chosen = current.kind === 'use' ? uses.find((u) => u.key === current.use) : undefined;
  if (chosen && !shown.includes(chosen)) shown.splice(Math.max(0, shown.length - 1), 1, chosen);
  const pick = (use: AttoUseChoice) => {
    setAnchor(null);
    act.choose(choice.key, use);
  };
  return (
    <div className="atto-uses" role="radiogroup" aria-label={WORDS.showTypes}>
      <span className="atto-muted" style={{ flex: 'none' }}>
        {WORDS.showTypes}
      </span>
      <button type="button" tabIndex={-1} role="radio" className="atto-use" aria-checked={current.kind === 'any'} onClick={stop(() => pick({ kind: 'any' }))}>
        {WORDS.anyType}
      </button>
      {shown.map((u) => (
        <button key={u.key} type="button" tabIndex={-1} role="radio" className="atto-use" aria-checked={u === chosen} title={`${u.text}: ${WORDS.usedIn(u.from)}`} onClick={stop(() => pick({ kind: 'use', use: u.key }))}>
          {u.text}
        </button>
      ))}
      {uses.length > shown.length && (
        <button type="button" tabIndex={-1} className="atto-use" aria-haspopup="menu" onClick={(e) => (e.stopPropagation(), setAnchor(e.currentTarget))}>
          {uses.length - shown.length} more
        </button>
      )}
      <Menu anchorEl={anchor} open={anchor !== null} onClose={() => setAnchor(null)}>
        <UseItems choice={choice} onPick={pick} />
      </Menu>
    </div>
  );
}
/** The same choice as entries of a menu, also for the key U. */
export function UseItems({ choice, onPick }: { choice: Choice; onPick(use: AttoUseChoice): void }) {
  const { current } = choice;
  return [
    <MenuItem key="" role="menuitemradio" aria-checked={current.kind === 'any'} dense autoFocus={current.kind === 'any'} selected={current.kind === 'any'} onClick={() => onPick({ kind: 'any' })}>
      {WORDS.anyType}
    </MenuItem>,
    ...choice.uses.map((u) => (
      <MenuItem key={u.key} role="menuitemradio" aria-checked={current.kind === 'use' && current.use === u.key} dense autoFocus={current.kind === 'use' && current.use === u.key} selected={current.kind === 'use' && current.use === u.key} onClick={() => onPick({ kind: 'use', use: u.key })}>
        {u.text}, {plural(u.from, 'place')}
      </MenuItem>
    )),
  ];
}

const Triangle = ({ open }: { open: boolean }) => (open ? <ExpandMore /> : <ChevronRight />);

function FnCard({ item, fn }: { item: Placed; fn: FnBox }) {
  const { act, look } = useBox();
  const beside = look.beside.get(fn.fn.id);
  const use: AttoUseChoice = fn.choice?.current ?? { kind: 'any' };
  const shown = shownParams(fn.params.map((p) => `${p.name} ${p.type ?? p.written ?? ''}, `.length), item.w);
  return (
    <div
      className={cls('atto-at', 'atto-fn', !fn.open && 'atto-fn--closed', look.selected === fn.id && 'atto-selected', beside !== undefined && 'atto-lit', fn.errors.length > 0 && 'atto-wrong')}
      style={place(item)}
      data-atto={fn.id}
      data-kind="fn"
      onClick={stop(() => act.select(fn.path))}
      onDoubleClick={stop(() => act.toggle(fn.path))}
    >
      <div className="atto-title" style={look.only ? { paddingRight: 18 } : undefined}>
        {look.only ? (
          <span style={{ width: 8 }} />
        ) : (
          <Button label={fn.open ? `Close ${fn.fn.name}` : `Open ${fn.fn.name}`} onClick={() => act.toggle(fn.path)}>
            <Triangle open={fn.open} />
          </Button>
        )}
        <span className="atto-name" title={fn.fn.name} style={look.far ? { fontSize: 22 } : undefined}>
          {fn.fn.name}
        </span>
        {fn.result !== undefined && <span className="atto-muted">{givesWord(fn.result)}</span>}
        <span className="atto-space" />
        {beside && <span className="atto-muted" style={{ flex: 'none' }}>{beside}</span>}
        {fn.changes > 0 && <span className="atto-new">{plural(fn.changes, 'new type')}</span>}
        {fn.errors.length > 0 && (
          <span className="atto-count">
            <ErrorOutlined />
            {plural(fn.errors.length, 'error')}
          </span>
        )}
        {!beside && <span className="atto-muted atto-small" style={{ flex: 'none' }}>{fn.starts && fn.used === 0 ? WORDS.starts : WORDS.usedIn(fn.used, look.cut)}</span>}
        {!look.only && (
          <Button label={WORDS.openTab} onClick={() => act.tab(fn.path, fn.fn.key, use)}>
            <OpenInNew style={{ fontSize: 14 }} />
          </Button>
        )}
      </div>
      {fn.open && fn.choice && <Uses choice={fn.choice} width={item.w} />}
      {!fn.open && fn.params.length > 0 && (
        <div className="atto-sign">
          {fn.params.slice(0, shown).map((p, i) => (
            <span key={i} style={colorVar(p.color)}>
              <span className="atto-param-name">{p.name}</span> <span className="atto-muted">{p.type ?? p.written ?? ''}</span>
              {i < shown - 1 && <span className="atto-muted">,&nbsp;</span>}
            </span>
          ))}
          {fn.params.length > shown && <span className="atto-muted"> and {fn.params.length - shown} more</span>}
        </div>
      )}
      {!fn.open && (fn.errors.length > 0 || fn.need) && (
        <div className="atto-need-line" style={fn.errors.length ? { color: 'inherit' } : undefined}>
          {fn.errors.length ? errorText(fn.errors[0], look.namesOf(fn.fn.id)) : `${fn.need}${fn.moreNeeds ? `, and ${fn.moreNeeds} more` : ''}`}
        </div>
      )}
    </div>
  );
}

function CallFrame({ item, call, noteLines }: { item: Placed; call: CallBox; noteLines: string[] }) {
  const { act, look } = useBox();
  return (
    <div className={cls('atto-at', 'atto-call', look.selected === call.id && 'atto-selected')} style={place(item)} data-atto={call.id} data-kind="call" onClick={stop(() => act.select(call.same ?? call.path))}>
      <div className="atto-title">
        <Button label={WORDS.closeHere} onClick={() => act.toggle(call.path)}>
          <Triangle open />
        </Button>
        {call.title && (
          <span className="atto-name" title={call.title}>
            {call.title}
          </span>
        )}
        <span className="atto-muted" title={[call.types, call.gives].filter(Boolean).join(', ')}>
          {call.same ? WORDS.sameAbove : [call.types && `${call.title ? 'with' : 'called with'} ${call.types}`, call.gives].filter(Boolean).join(', ')}
        </span>
        <span className="atto-space" />
        {call.target.fn && (
          <Button label={WORDS.openTab} onClick={() => act.tab(call.path, call.target.fn, call.target.use)}>
            <OpenInNew style={{ fontSize: 14 }} />
          </Button>
        )}
      </div>
      {noteLines.map((l, i) => (
        <div key={i} className="atto-note-line">
          {l}
        </div>
      ))}
      {call.choice && <Uses choice={call.choice} width={item.w} />}
    </div>
  );
}

/** A text in its coloured words, one layout line of it. */
function Words({ row, from, to, marks }: { row: TextRow; from: number; to: number; marks: readonly Mark[] }) {
  const { act, look } = useBox();
  const scope = pathId(row.path.slice(0, -1));
  const out: ReactNode[] = [];
  const asked = look.asks ? row.spans.get(look.asks.part) : undefined;
  let at = from;
  const word = (w: Word, a: number, b: number) => {
    const id = w.id;
    const mark = marks.find((m) => m.from <= a && b <= m.to);
    const lit = look.lit !== null && w.ref === look.lit.ref && (look.lit.scope === scope || w.cls === 'function');
    const isNew = row.changed && row.changed[0] <= a && b <= row.changed[1];
    const asks = look.asks !== null && asked && asked[0] <= a && b <= asked[1];
    const path = w.key === undefined ? undefined : [...row.path.slice(0, -1), w.key];
    out.push(
      <span
        key={a}
        className={cls(`atto-w-${w.cls}`, w.makes && 'atto-w-makes', w.cls === 'name' && !w.makes && id !== undefined && !look.wired.has(id) && 'atto-w-chip', lit && 'atto-w-lit', id !== undefined && look.selected === id && !w.makes && 'atto-w-on', mark && (mark.via ? 'atto-w-via' : 'atto-w-wrong'), asks && 'atto-w-asks', isNew && 'atto-w-new', w.converts && 'atto-w-converts', w.converts?.loses && 'atto-w-converts--loses')}
        title={w.converts?.help}
        style={colorVar(w.color)}
        onClick={path && (w.cls === 'name' || w.cls === 'function' || w.cls === 'number' || w.converts) ? stop(() => act.select(path)) : undefined}
      >
        {row.text.slice(a, b)}
      </span>,
    );
  };
  const plain = (a: number, b: number) => {
    if (a >= b) return;
    // blanks inside a wrong part are marked with it
    const mark = marks.find((m) => !m.via && m.from <= a && b <= m.to);
    const asks = asked && asked[0] <= a && b <= asked[1];
    out.push(
      <span key={`p${a}`} className={cls(mark && 'atto-w-wrong', asks && 'atto-w-asks', row.changed && row.changed[0] <= a && b <= row.changed[1] && 'atto-w-new') || undefined}>
        {row.text.slice(a, b)}
      </span>,
    );
  };
  for (const w of row.words) {
    const a = Math.max(w.from, from);
    const b = Math.min(w.to, to);
    if (a >= b) continue;
    plain(at, a);
    word(w, a, b);
    at = b;
  }
  plain(at, to);
  return <>{out}</>;
}

function Tree({ tree, top }: { tree: TreeLayout; top: number }) {
  const { act, look } = useBox();
  return (
    <div className="atto-tree" style={{ top, height: tree.h + 4 }}>
      <svg className="atto-lines">
        {tree.spots.map((s) => {
          if (!s.parent) return null;
          const p = s.parent;
          const d = tree.outline ? `M${p.x + 7},${p.y + 26} V${s.y + 15} H${s.x}` : `M${s.x + s.w},${s.y + 15} H${p.x - 16} L${p.x},${p.y + 15}`;
          return <path key={s.part.key} className="atto-edge" d={d} />;
        })}
        {!tree.outline && <path className="atto-edge" d={`M${tree.spots[0].x + tree.spots[0].w},${tree.spots[0].y + 15} h${tagWidth(tree.spots[0].part.type) + 6}`} />}
      </svg>
      {tree.spots.map((s) => (
        <div key={s.part.key}>
          <div
            className={cls('atto-branch', `atto-w-${s.part.cls}`, s.part.wrong && 'atto-wrong', look.selected === s.part.id && 'atto-selected')}
            style={{ left: s.x, top: s.y + 4, width: s.w, ...colorVar(s.part.color) }}
            onClick={stop(() => act.select(s.part.id.split('\u0001')))}
          >
            {s.part.word}
          </div>
          {s.part.type && (
            <span className="atto-edge-type" style={tree.outline ? { left: s.x + s.w + 8, top: s.y + 8 } : { left: s.x + s.w + 3, top: s.y - 1, width: tagWidth(s.part.type) }}>
              {s.part.type}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

function TextBox({ item }: { item: Placed & { kind: 'text' } }) {
  const { act, look } = useBox();
  const { row, text } = item;
  const { lines, padX } = text;
  const wrong = row.marks.some((m) => !m.via) || (row.kind === 'frame' && row.folded && row.wrongInside > 0);
  const kind = row.kind === 'line' ? row.line.kind : row.kind === 'head' ? 'head' : 'frame';
  const names = look.namesOf(row.node);
  const seen = new Set<string>();
  const texts = row.marks.filter((m) => !seen.has(m.error.text) && seen.add(m.error.text));
  return (
    <div
      className={cls('atto-at', 'atto-text', `atto-text--${kind === 'frame' ? 'head' : kind}`, look.selected === row.id && 'atto-selected', wrong && 'atto-wrong')}
      style={place(item)}
      data-atto={row.id}
      data-kind={row.kind}
      onClick={stop(() => act.select(row.path))}
      onDoubleClick={stop(() => (row.kind === 'frame' ? act.fold(row.path) : act.tree(row.path)))}
    >
      {row.kind === 'frame' && (
        <span className="atto-triangle">
          <Button label={row.folded ? 'Unfold' : 'Fold'} onClick={() => act.fold(row.path)}>
            <Triangle open={!row.folded} />
          </Button>
        </span>
      )}
      {look.far
        ? lines.map(([a, b], i) => <div key={a} className="atto-bar" style={{ left: padX, top: 13 + i * LINE_HEIGHT, width: Math.max(12, (b - a) * CHAR) }} />)
        : lines.map(([a, b], i) => (
            <div key={a} className="atto-line" style={{ left: padX, top: 6 + i * LINE_HEIGHT }}>
              <Words row={row} from={a} to={b} marks={row.marks} />
              {text.cut && i === lines.length - 1 && ' …'}
            </div>
          ))}
      {!look.far && row.tag && (
        <span className={cls('atto-tag', row.tag !== row.type && !!row.change && 'atto-tag--new')} title={row.tag} style={text.typeBelow ? { right: 'auto', left: padX, top: text.height - 24 } : undefined}>
          {row.tag}
        </span>
      )}
      {row.kind === 'frame' && row.folded && !look.far && row.tag === undefined && <span className="atto-tag">{plural(row.size, 'line')}</span>}
      {!look.far && item.tree && <Tree tree={item.tree} top={text.treeTop} />}
      {!look.far && text.errors.length > 0 && (
        <div className="atto-errors">
          {text.errors.map((e, i) => (
            <div key={i} title={texts[i] && errorText(texts[i].error, names)}>
              <ErrorOutlined />
              {e.map((l, k) => (
                <div key={k}>{l}</div>
              ))}
            </div>
          ))}
        </div>
      )}
      {!look.far &&
        row.openers.map((o) => {
          const last = lines[lines.length - 1];
          const line = lines.find(([a, b]) => o.at >= a && o.at < b) ?? last;
          return (
            <Button key={o.key} className={cls('atto-opener', o.open && 'atto-opener--open')} label={o.open ? `Close ${o.name}` : `Open ${o.name} here`} style={{ left: padX + (Math.min(o.at, line[1]) - line[0]) * CHAR - 3 }} onClick={() => act.toggle(o.path)}>
              <Triangle open={o.open} />
            </Button>
          );
        })}
    </div>
  );
}

function Needs({ id, path, needs, shown, more, color }: { id: string; path: readonly string[]; needs: ParamBox['needs']; shown: { lines: string[]; index: number }[]; more: number; color?: number }) {
  const { act, look } = useBox();
  return (
    <div className="atto-needs" style={colorVar(color)}>
      {shown.map((n) => (
        <button key={n.index} type="button" tabIndex={-1} className={cls('atto-need', look.asks?.param === id && look.asks.index === n.index && 'atto-need--on')} title={needs[n.index].need.trail.length ? 'asked further in' : undefined} onClick={stop(() => act.need(path, n.index))}>
          {n.lines.map((l, i) => (
            <div key={i}>{l}</div>
          ))}
        </button>
      ))}
      {more > 0 && (
        <button type="button" tabIndex={-1} className="atto-need atto-need--more" onClick={stop(() => act.allNeeds(id))}>
          {more} more
        </button>
      )}
    </div>
  );
}

function Param({ item }: { item: Placed & { kind: 'param' } }) {
  const { act, look } = useBox();
  const { param } = item;
  const lit = look.lit?.ref === param.ref && look.lit.scope === pathId(param.path.slice(0, -1));
  return (
    <div className={cls('atto-at', 'atto-param', look.selected === param.id && 'atto-selected', param.marks.length > 0 && 'atto-wrong')} style={place(item, colorVar(param.color))} data-atto={param.id} data-kind="param" onClick={stop(() => act.select(param.path))}>
      <div className="atto-param-head">
        <span className={cls('atto-param-name', lit && 'atto-w-lit')} title={param.name}>
          {param.name}
        </span>
        <span className={param.change ? 'atto-new' : 'atto-muted'} title={param.type}>
          {param.type ?? ''}
          {param.change && ` was ${formerWord(param.change)}`}
        </span>
      </div>
      {!look.far && (item.needs.length > 0 || item.more > 0) && <Needs id={param.id} path={param.path} needs={param.needs} shown={item.needs} more={item.more} color={param.color} />}
    </div>
  );
}

/** One box of the layout. */
export const Box = memo(function Box({ item, fold }: { item: Placed; fold?: number }) {
  const { act, look } = useBox();
  const cover = fold !== undefined && (
    <div className="atto-at atto-fold" style={{ left: item.x + 6, top: item.y + Math.min(item.h * 0.3, 44), width: item.w - 12, height: Math.max(14, item.h - Math.min(item.h * 0.3, 44) - 6) }}>
      {WORDS.fold(fold)}
    </div>
  );
  let box: ReactNode = null;
  if (item.kind === 'fn') box = <FnCard item={item} fn={item.fn} />;
  else if (item.kind === 'call') box = <CallFrame item={item} call={item.call} noteLines={item.noteLines} />;
  else if (item.kind === 'frame') box = <div className={cls('atto-at', 'atto-frame', (item.row.line.kind === 'for' || item.row.line.kind === 'while') && 'atto-frame--round', item.row.wrongInside > 0 && item.row.folded && 'atto-wrong')} style={place(item)} onClick={stop(() => act.select(item.row.path))} />;
  else if (item.kind === 'text') box = <TextBox item={item} />;
  else if (item.kind === 'param') box = <Param item={item} />;
  else if (item.kind === 'needs') {
    box = (
      <div className="atto-at atto-param" style={place(item, { borderLeftColor: 'transparent' })}>
        <div className="atto-param-head atto-muted">it also needs</div>
        <Needs id={item.id} path={item.inside.path} needs={item.inside.needs} shown={item.needs} more={item.more} />
      </div>
    );
  } else {
    const lit = look.lit?.ref === item.port.ref;
    box = (
      <div className="atto-at atto-port" style={place(item, colorVar(item.port.color))} title={item.out ? `${item.port.name}, after this` : item.port.round ? `${item.port.name}, ${WORDS.round}` : `${item.port.name}, from outside`} onClick={stop(() => act.select([...item.port.scope, look.keyOf(item.port.ref)]))}>
        <span className={cls('atto-param-name', lit && 'atto-w-lit')}>{item.port.name}</span>
        {item.port.type && <span className="atto-muted atto-small">{item.port.type}</span>}
        {item.port.round && <LoopOutlined />}
        {item.out && <ExpandMore />}
      </div>
    );
  }
  return (
    <>
      {box}
      {cover}
    </>
  );
});
