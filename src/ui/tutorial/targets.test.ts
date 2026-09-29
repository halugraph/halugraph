import { makeServerState } from '../test/fixtures';
import type { TargetContext } from './engine';
import { byTour, canvasNodes, cssAttrValue, graphEditor, graphNodeElement, inspectorAction, libraryItem, revealInScroller, resolveTargets, visibleRect } from './targets';

function ctx(): TargetContext {
  return {
    graph: 'my "odd" graph\\x',
    state: { graphs: {}, selection: { graph: null, nodes: [], edges: [] }, server: makeServerState() },
    doc: document,
  };
}

beforeEach(() => {
  document.body.innerHTML = `
    <div data-tour="explorer" id="explorer"></div>
    <div data-tour="inspector" id="inspector"><div data-tour="inspector-action" id="action"></div></div>
    <div data-tour='graph:my "odd" graph\\x' id="editor">
      <svg><g class="react-flow__edge" data-id="label1" id="edge"></g></svg>
      <div class="react-flow__handle" data-id="label1" id="handle"></div>
      <div class="react-flow__node" data-id="label1" id="label1"></div>
      <div class="react-flow__node" data-id='we"ird' id="weird"></div>
    </div>
    <div class="react-flow__node" data-id="label1" id="outside"></div>`;
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('targets', () => {
  it('escapes attribute values', () => {
    expect(cssAttrValue('a"b\\c')).toBe('a\\"b\\\\c');
    expect(cssAttrValue('line\nbreak')).toBe('line break');
  });

  it('finds data-tour hooks, also with quotes and backslashes in names', () => {
    expect(byTour(document, 'explorer')?.id).toBe('explorer');
    expect(byTour(document, 'nope')).toBeNull();
    expect(graphEditor(document, 'my "odd" graph\\x')?.id).toBe('editor');
  });

  it('finds a node only inside its graph editor (never an edge or handle with the same data-id)', () => {
    expect(graphNodeElement(document, 'my "odd" graph\\x', 'label1')?.id).toBe('label1');
    expect(graphNodeElement(document, 'my "odd" graph\\x', 'we"ird')?.id).toBe('weird');
    expect(graphNodeElement(document, 'other', 'label1')).toBeNull();
    document.getElementById('label1')!.remove();
    expect(graphNodeElement(document, 'my "odd" graph\\x', 'label1')).toBeNull();
  });

  it('lists every node of a graph editor', () => {
    expect(canvasNodes(document, 'my "odd" graph\\x').map((e) => e.id)).toEqual(['label1', 'weird']);
    expect(canvasNodes(document, 'other')).toEqual([]);
  });

  it('finds a node type in the Library: the first visible row of it (recent, category or search result)', () => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `<div data-tour="library" id="library">
         <div data-item="h:cat:ui"></div>
         <div data-item="e:recent:ui/button" id="recent"></div>
         <div data-item="e:cat:ui:ui/button" id="cat"></div>
         <div data-item="e:cat:ui:ui/button-group" id="other"></div>
       </div>
       <div data-item="e:cat:ui:ui/button" id="elsewhere"></div>`,
    );
    const rect = (id: string, r: DOMRect) => (document.getElementById(id)!.getBoundingClientRect = () => r);
    rect('recent', new DOMRect(0, 0, 0, 0)); // collapsed / hidden
    rect('cat', new DOMRect(0, 100, 240, 40));
    expect(libraryItem(document, 'ui/button')?.id).toBe('cat');
    rect('recent', new DOMRect(0, 50, 240, 40));
    expect(libraryItem(document, 'ui/button')?.id).toBe('recent');
    expect(libraryItem(document, 'ui/button-group')?.id).toBe('other');
    expect(libraryItem(document, 'ui/nope')).toBeNull();
    // none visible: the first one (it will not be ringed)
    rect('recent', new DOMRect(0, 0, 0, 0));
    rect('cat', new DOMRect(0, 0, 0, 0));
    expect(libraryItem(document, 'ui/button')?.id).toBe('recent');
    document.getElementById('library')!.remove();
    expect(libraryItem(document, 'ui/button')).toBeNull();
  });

  it('prefers the Inspector action field, else the Inspector', () => {
    expect(inspectorAction(document)?.id).toBe('action');
    document.getElementById('action')!.remove();
    expect(inspectorAction(document)?.id).toBe('inspector');
  });

  it('resolves strings, lists and functions; drops missing and duplicate elements', () => {
    expect(resolveTargets(undefined, ctx())).toEqual([]);
    expect(resolveTargets('explorer', ctx()).map((e) => e.id)).toEqual(['explorer']);
    expect(resolveTargets('missing', ctx())).toEqual([]);
    expect(resolveTargets(['inspector', 'missing', 'explorer', 'inspector'], ctx()).map((e) => e.id)).toEqual(['inspector', 'explorer']);
    expect(resolveTargets((c) => graphEditor(c.doc, c.graph), ctx()).map((e) => e.id)).toEqual(['editor']);
    expect(resolveTargets(() => null, ctx())).toEqual([]);
    const both = (c: TargetContext) => [byTour(c.doc, 'explorer')!, byTour(c.doc, 'explorer')!];
    expect(resolveTargets(both, ctx())).toHaveLength(1);
  });

  it('treats a throwing target function as no target', () => {
    expect(
      resolveTargets(() => {
        throw new Error('boom');
      }, ctx()),
    ).toEqual([]);
  });
});

function withRect<T extends HTMLElement>(el: T, x: number, y: number, width: number, height: number): T {
  el.getBoundingClientRect = () => new DOMRect(x, y, width, height);
  return el;
}

describe('visibleRect', () => {
  it('is the element rect when nothing clips it', () => {
    const el = withRect(document.createElement('div'), 10, 20, 30, 40);
    document.body.appendChild(el);
    expect(visibleRect(el)).toEqual({ x: 10, y: 20, width: 30, height: 40 });
  });

  it('is clipped by scrolling / overflow-hidden ancestors, not by visible ones', () => {
    const panel = withRect(document.createElement('div'), 0, 0, 300, 200);
    panel.style.overflow = 'hidden';
    const plain = withRect(document.createElement('div'), 0, 0, 10, 10); // overflow visible: ignored
    const scroller = withRect(document.createElement('div'), 0, 50, 300, 100);
    scroller.style.overflowY = 'auto';
    const el = withRect(document.createElement('div'), 20, 120, 200, 90);
    panel.appendChild(plain);
    plain.appendChild(scroller);
    scroller.appendChild(el);
    document.body.appendChild(panel);
    expect(visibleRect(el)).toEqual({ x: 20, y: 120, width: 200, height: 30 });
  });

  it('is null when the element is scrolled out of sight or has no size', () => {
    const panel = withRect(document.createElement('div'), 0, 0, 300, 200);
    panel.style.overflow = 'hidden';
    const out = withRect(document.createElement('div'), 0, 400, 50, 50);
    const empty = withRect(document.createElement('div'), 5, 5, 0, 0);
    panel.append(out, empty);
    document.body.appendChild(panel);
    expect(visibleRect(out)).toBeNull();
    expect(visibleRect(empty)).toBeNull();
  });

  it('reuses ancestor clips through the cache (one lookup per ancestor and pass)', () => {
    const panel = withRect(document.createElement('div'), 0, 0, 100, 100);
    panel.style.overflow = 'hidden';
    const a = withRect(document.createElement('div'), 50, 50, 100, 100);
    const b = withRect(document.createElement('div'), -20, 10, 40, 40);
    panel.append(a, b);
    document.body.appendChild(panel);
    const cache = new Map<Element, { x: number; y: number; width: number; height: number } | null>();
    expect(visibleRect(a, cache)).toEqual({ x: 50, y: 50, width: 50, height: 50 });
    expect(visibleRect(b, cache)).toEqual({ x: 0, y: 10, width: 20, height: 40 });
    expect(cache.get(panel)).toEqual({ x: 0, y: 0, width: 100, height: 100 });
  });
});

describe('revealInScroller', () => {
  function setup(elTop: number, elHeight: number) {
    const scroller = withRect(document.createElement('div'), 0, 100, 300, 200);
    scroller.style.overflowY = 'auto';
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000 });
    Object.defineProperty(scroller, 'clientHeight', { value: 200 });
    const el = withRect(document.createElement('div'), 0, elTop, 300, elHeight);
    scroller.appendChild(el);
    document.body.appendChild(scroller);
    return { scroller, el };
  }

  it('scrolls the nearest scroll container just enough to show a field cut off at the bottom', () => {
    const { scroller, el } = setup(250, 120); // bottom at 370, scroller bottom at 300
    expect(revealInScroller(el)).toBe(true);
    expect(scroller.scrollTop).toBe(370 - 300 + 8);
  });

  it('scrolls up for a field cut off at the top, and never past its top edge', () => {
    const { scroller, el } = setup(60, 50);
    scroller.scrollTop = 200;
    expect(revealInScroller(el)).toBe(true);
    expect(scroller.scrollTop).toBe(200 - (100 - 60) - 8);
    const tall = setup(250, 400); // taller than the scroller: align its top
    expect(revealInScroller(tall.el)).toBe(true);
    expect(tall.scroller.scrollTop).toBe(250 - 100 - 8);
  });

  it('does nothing for a fully visible field or without a scroll container', () => {
    const { scroller, el } = setup(150, 50);
    expect(revealInScroller(el)).toBe(false);
    expect(scroller.scrollTop).toBe(0);
    const lone = withRect(document.createElement('div'), 0, 900, 10, 10);
    document.body.appendChild(lone);
    expect(revealInScroller(lone)).toBe(false);
  });
});
