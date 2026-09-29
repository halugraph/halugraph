import { afterEach, vi } from 'vitest';
import { PLUS_INDEX, plusDrop, handleId, handleUnder, parseHandleId, parsePlusHandleId, plusHandleId, plusRefFromHandle, portRefFromHandle } from './handles';

describe('handle ids', () => {
  it('formats inputs and outputs', () => {
    expect(handleId('input', 0)).toBe('in:0');
    expect(handleId('output', 12)).toBe('out:12');
  });

  it('parses what it formats', () => {
    for (const side of ['input', 'output'] as const) {
      for (const i of [0, 1, 7, 42, 1000]) expect(parseHandleId(handleId(side, i))).toEqual({ side, index: i });
    }
  });

  it.each([null, undefined, '', 'in', 'in:', 'in:-1', 'in:1.5', 'in:01x', 'out:abc', 'side:1', 'IN:1', ' in:1', 'in:1 ', 'in:1e3', 'in:NaN'])(
    'rejects %j',
    (raw) => {
      expect(parseHandleId(raw as string | null | undefined)).toBeNull();
    },
  );

  it('accepts leading zeros as the same index (xyflow never produces them, but be lenient)', () => {
    expect(parseHandleId('in:007')).toEqual({ side: 'input', index: 7 });
  });

  it('builds port refs from a node id + handle id', () => {
    expect(portRefFromHandle('osc1', 'out:2')).toEqual({ node: 'osc1', side: 'output', index: 2 });
    expect(portRefFromHandle('osc1', 'bogus')).toBeNull();
    expect(portRefFromHandle('', 'in:0')).toBeNull();
    expect(portRefFromHandle(null, 'in:0')).toBeNull();
  });
});

describe('handleUnder: the port handle a press is meant for', () => {
  // canvas root > node > handle, and an edge (wire) drawn over the node, like a selected node's raised wires
  function world() {
    const root = document.createElement('div');
    root.innerHTML =
      '<div class="react-flow__node" data-id="b"><div class="react-flow__handle" data-nodeid="b" data-handleid="out:0"></div></div>' +
      '<svg><g class="react-flow__edge" data-id="b.1->l.0"><path class="react-flow__edge-interaction"></path>' +
      '<circle class="react-flow__edgeupdater react-flow__edgeupdater-source"></circle></g></svg>';
    document.body.append(root);
    const handle = root.querySelector('.react-flow__handle')!;
    const wire = root.querySelector('path')!;
    const updater = root.querySelector('circle')!;
    return { root, handle, wire, updater };
  }
  const original = document.elementsFromPoint;
  afterEach(() => {
    document.elementsFromPoint = original;
    document.body.innerHTML = '';
  });

  it('a press on the handle itself: that handle', () => {
    const { root, handle } = world();
    expect(handleUnder(handle, { x: 1, y: 1 }, root)).toBe(handle);
  });

  it('a press on a wire drawn over a handle: the handle below it (the port wins over the wire)', () => {
    const { root, handle, wire } = world();
    document.elementsFromPoint = vi.fn(() => [wire, handle, root]);
    expect(handleUnder(wire, { x: 5, y: 6 }, root)).toBe(handle);
    expect(document.elementsFromPoint).toHaveBeenCalledWith(5, 6);
  });

  it('a wire-end anchor keeps its own job (re-assigning the wire)', () => {
    const { root, handle, updater } = world();
    document.elementsFromPoint = vi.fn(() => [updater, handle, root]);
    expect(handleUnder(updater, { x: 5, y: 6 }, root)).toBeNull();
  });

  it('a press on a wire with no handle below it, or on anything else: none', () => {
    const { root, wire } = world();
    document.elementsFromPoint = vi.fn(() => [wire, root]);
    expect(handleUnder(wire, { x: 5, y: 6 }, root)).toBeNull();
    expect(handleUnder(root, { x: 5, y: 6 }, root)).toBeNull();
  });

  it('ignores handles of another canvas and copes without elementsFromPoint', () => {
    const { root, wire } = world();
    const other = world();
    document.elementsFromPoint = vi.fn(() => [wire, other.handle]);
    expect(handleUnder(wire, { x: 5, y: 6 }, root)).toBeNull();
    (document as { elementsFromPoint?: unknown }).elementsFromPoint = undefined;
    expect(handleUnder(wire, { x: 5, y: 6 }, root)).toBeNull();
  });
});

describe('the + handles (custom ports, spec §7.3)', () => {
  it('are in:+ / out:+ and parse back to their side', () => {
    expect(plusHandleId('input')).toBe('in:+');
    expect(plusHandleId('output')).toBe('out:+');
    expect(parsePlusHandleId('in:+')).toBe('input');
    expect(parsePlusHandleId('out:+')).toBe('output');
  });

  it.each([null, undefined, '', '+', 'in:', 'in:0', 'in:++', ' in:+', 'IN:+', 'side:+'])('parsePlusHandleId rejects %j', (raw) => {
    expect(parsePlusHandleId(raw as string | null | undefined)).toBeNull();
  });

  it('are never mistaken for a port', () => {
    expect(parseHandleId('in:+')).toBeNull();
    expect(portRefFromHandle('osc1', 'out:+')).toBeNull();
  });

  it('plusRefFromHandle gives the node + side with PLUS_INDEX', () => {
    expect(plusRefFromHandle('osc1', 'out:+')).toEqual({ node: 'osc1', side: 'output', index: PLUS_INDEX, plus: true });
    expect(plusRefFromHandle('osc1', 'out:0')).toBeNull();
    expect(plusRefFromHandle('', 'in:+')).toBeNull();
    expect(PLUS_INDEX).toBeLessThan(0);
  });
});

describe('plusDrop: a connection that ends on a + handle', () => {
  it('a wire from an output onto in:+ makes an input on the + node', () => {
    expect(plusDrop({ source: 's', sourceHandle: 'out:1', target: 't', targetHandle: 'in:+' })).toEqual({ node: 't', side: 'input', peer: { node: 's', index: 1 } });
  });

  it('a wire from an input onto out:+ makes an output on the + node', () => {
    expect(plusDrop({ source: 't', sourceHandle: 'out:+', target: 's', targetHandle: 'in:0' })).toEqual({ node: 't', side: 'output', peer: { node: 's', index: 0 } });
  });

  it.each([
    [{ source: 'a', sourceHandle: 'out:0', target: 'b', targetHandle: 'in:0' }],
    [{ source: 'a', sourceHandle: 'out:+', target: 'b', targetHandle: 'in:+' }],
    [{ source: 'a', sourceHandle: 'in:0', target: 'b', targetHandle: 'in:+' }],
    [{ source: 'a', sourceHandle: 'out:+', target: 'b', targetHandle: 'out:0' }],
    [{ source: 'a', sourceHandle: null, target: 'b', targetHandle: 'in:+' }],
  ])('null for %j', (c) => {
    expect(plusDrop(c)).toBeNull();
  });
});
