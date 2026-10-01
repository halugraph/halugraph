import { connect, copyNodes, type ClipboardData, type GraphDoc, type GraphNode } from '../../../shared';
import { clipboardOrigin, clipboardToText, getInternalClipboard, offsetTo, parseClipboardText, setInternalClipboard } from './clipboard';

const port = (name: string, connection: string[] = []) => ({ name, connection });

function node(id: string, x: number, y: number, patch: Partial<GraphNode> = {}): GraphNode {
  return { id, type: 'ui/slider', action: '', inputs: [port('min')], outputs: [port('value')], position: { x, y }, ...patch };
}

function sample(): ClipboardData {
  let g: GraphDoc = {
    description: '',
    nodes: [node('a', 10, 20, { action: 'Line one\nline: two ✨', label: 'yes' }), node('b', 300, 40), node('c', 0, 0)],
  };
  g = connect(g, { node: 'a', index: 0 }, { node: 'b', index: 0 });
  g = connect(g, { node: 'b', index: 0 }, { node: 'c', index: 0 });
  return copyNodes(g, ['a', 'b']);
}

describe('clipboard text', () => {
  it('round-trips through YAML text exactly', () => {
    const data = sample();
    const text = clipboardToText(data);
    expect(text.startsWith('# halugraph nodes')).toBe(true);
    expect(text).toContain('halugraphClipboard: 1');
    expect(parseClipboardText(text)).toEqual(data);
  });

  it('keeps internal wires and drops external ones (copyNodes semantics)', () => {
    const data = sample();
    const parsed = parseClipboardText(clipboardToText(data))!;
    expect(parsed.nodes.find((n) => n.id === 'a')!.outputs[0].connection).toEqual(['b.min']);
    expect(parsed.nodes.find((n) => n.id === 'b')!.outputs[0].connection).toEqual([]);
  });

  it('accepts the JSON form', () => {
    const data = sample();
    expect(parseClipboardText(JSON.stringify(data))).toEqual(data);
    expect(parseClipboardText(`  ${JSON.stringify(data)}\n`)).toEqual(data);
  });

  it('accepts plain graph YAML (e.g. copied from a file)', () => {
    const text = 'description: x\nnodes:\n  - id: s1\n    type: ui/slider\n    action: hi\n';
    const r = parseClipboardText(text);
    expect(r?.nodes.map((n) => n.id)).toEqual(['s1']);
    expect(r?.halugraphClipboard).toBe(1);
  });

  it.each([
    ['empty', ''],
    ['whitespace', '  \n '],
    ['plain text', 'hello world'],
    ['a number', '42'],
    ['a YAML list', '- a\n- b'],
    ['a graph without nodes', 'description: nothing\nnodes: []'],
    ['broken YAML', 'nodes: [\n'],
    ['JSON that is not a clipboard', '{"a": 1}'],
    ['a clipboard with junk nodes', '{"halugraphClipboard":1,"nodes":[1,"x",null]}'],
    ['a clipboard with the wrong version', '{"halugraphClipboard":2,"nodes":[{"id":"a","type":"x"}]}'],
    ['nodes without ids', 'nodes:\n  - type: ui/slider\n'],
    ['a tab-indented YAML', 'nodes:\n\t- id: a'],
  ])('rejects %s', (_label, text) => {
    expect(parseClipboardText(text)).toBeNull();
  });

  it('rejects non-strings and huge input without throwing', () => {
    expect(parseClipboardText(undefined)).toBeNull();
    expect(parseClipboardText(null)).toBeNull();
    expect(parseClipboardText({ halugraphClipboard: 1, nodes: [] })).toBeNull();
    expect(parseClipboardText('x'.repeat(5_000_001))).toBeNull();
  });

  it('survives alias bombs', () => {
    const bomb = 'a: &a ["x","x","x","x","x","x","x","x","x"]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]\nnodes: [*d,*d,*d,*d,*d,*d,*d,*d,*d]\n';
    expect(() => parseClipboardText(bomb)).not.toThrow();
  });
});

describe('positions', () => {
  it('computes the top-left of the clipboard', () => {
    expect(clipboardOrigin(sample())).toEqual({ x: 10, y: 20 });
    expect(clipboardOrigin({ halugraphClipboard: 1, nodes: [] })).toEqual({ x: 0, y: 0 });
    expect(clipboardOrigin({ halugraphClipboard: 1, nodes: [node('a', 0, 0, { position: undefined })] })).toEqual({ x: 0, y: 0 });
  });

  it('offsets the clipboard to a point', () => {
    expect(offsetTo(sample(), { x: 110, y: 20.4 })).toEqual({ x: 100, y: 0 });
  });
});

describe('internal clipboard', () => {
  afterEach(() => setInternalClipboard(null));
  it('stores the last copy', () => {
    expect(getInternalClipboard()).toBeNull();
    const d = sample();
    setInternalClipboard(d);
    expect(getInternalClipboard()).toBe(d);
  });
});
