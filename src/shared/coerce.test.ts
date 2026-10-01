import { MAX_EXTRA_DEPTH, coerceGraphDoc, coerceGraphNode, coerceNodeTypeDef, coerceHlgFile } from './coerce';
import type { GraphDoc, NodeTypeDef, HlgFile } from './types';
import { deepFreeze, makeRng, type Rng } from './testHelpers';
import { parseGraphYaml, parseNodeTypeYaml, parseHlgYaml, serializeGraphYaml, serializeNodeTypeYaml, serializeHlgYaml } from './yaml';

const WELL_FORMED: GraphDoc = {
  description: 'Tiny synth',
  nodes: [
    {
      id: 'slider1',
      type: 'ui/slider',
      action: 'Frequency slider\nlog feel\n',
      label: 'Freq',
      position: { x: 80.5, y: -120 },
      size: { width: 200, height: 90 },
      inputs: [{ name: 'min', connection: [] }, { name: '', connection: ['osc1.#0'], description: 'lower bound', extra: { type: 'number' } }],
      outputs: [{ name: 'value', connection: ['osc1.frequency', 'dac1.left'] }],
      extra: { color: 'red', nested: { list: [1, 'two', null, true, { deep: [] }] } },
      attachments: [
        { file: 'assets/3f9a2c1be07d44aa-layout.sketch.png', name: 'layout', role: 'reference', mime: 'image/png', description: 'two knobs', extra: { strokes: 12 } },
        { file: 'assets/0000000000000000-beat.wav', name: 'beat', role: 'embed' },
      ],
    },
    { id: 'f1', type: 'freeform', action: '', function: 'f', approach: 'a', deliverables: 'd', preconditions: 'p', graph: 'x', inputs: [], outputs: [] },
  ],
  extra: { version: 2 },
};

describe('coerceGraphDoc', () => {
  it('is the identity (deep-equal, fresh objects) for a well-formed graph', () => {
    const g = deepFreeze(structuredClone(WELL_FORMED));
    const c = coerceGraphDoc(g);
    expect(c).toEqual(g);
    expect(c).not.toBe(g);
    expect(c.nodes[0]).not.toBe(g.nodes[0]);
    expect(c.nodes[0].inputs[1].extra).not.toBe(g.nodes[0].inputs[1].extra);
    expect(c.nodes[0].extra!.nested).not.toBe(g.nodes[0].extra!.nested);
    expect(c.nodes[0].attachments).not.toBe(g.nodes[0].attachments);
    expect(c.nodes[0].attachments![0].extra).not.toBe(g.nodes[0].attachments![0].extra);
  });

  it.each([null, undefined, 5, 'text', true, [], [1, 2]])('turns %j into an empty graph', (v) => {
    expect(coerceGraphDoc(v)).toEqual({ description: '', nodes: [] });
  });

  it('stringifies scalar text fields and defaults null / collections', () => {
    const c = coerceGraphDoc({ description: 42, nodes: [{ id: 7, type: true, action: null, label: 0, graph: ['x'], function: { a: 1 }, approach: 10n, inputs: [], outputs: [] }] });
    expect(c.description).toBe('42');
    expect(c.nodes[0]).toEqual({ id: '7', type: 'true', action: '', label: '0', approach: '10', inputs: [], outputs: [] });
  });

  it('normalizes connection like the YAML reader: string, list, trimming, empties, duplicates', () => {
    const node = (connection: unknown) => coerceGraphNode({ id: 'a', type: 't', action: '', inputs: [{ name: 'x', connection }], outputs: [] })!.inputs[0].connection;
    expect(node('b.y')).toEqual(['b.y']);
    expect(node('  b.y  ')).toEqual(['b.y']);
    expect(node('')).toEqual([]);
    expect(node(null)).toEqual([]);
    expect(node(undefined)).toEqual([]);
    expect(node(['b.y', ' c.z ', '', '  ', 'b.y', null, 5, ['nested'], { a: 1 }])).toEqual(['b.y', 'c.z', '5']);
    expect(node({ a: 'b.y' })).toEqual([]);
  });

  it('accepts bare scalar ports and null (unnamed) ports; drops lists', () => {
    const c = coerceGraphNode({ id: 'a', type: 't', action: '', inputs: ['freq', 3, null, ['x'], { name: null }], outputs: 'nope' })!;
    expect(c.inputs).toEqual([
      { name: 'freq', connection: [] },
      { name: '3', connection: [] },
      { name: '', connection: [] },
      { name: '', connection: [] },
    ]);
    expect(c.outputs).toEqual([]);
  });

  it('keeps finite (or numeric-string) positions and sizes, drops the rest', () => {
    const pos = (position: unknown) => coerceGraphNode({ id: 'a', type: 't', action: '', inputs: [], outputs: [], position })!.position;
    expect(pos({ x: 1.5, y: -2 })).toEqual({ x: 1.5, y: -2 });
    expect(pos({ x: '12', y: ' 3 ' })).toEqual({ x: 12, y: 3 });
    for (const bad of [null, 5, 'x', [], { x: 1 }, { x: Number.NaN, y: 1 }, { x: Infinity, y: 1 }, { x: '', y: 1 }, { x: 'a', y: 1 }, { x: true, y: 1 }]) {
      expect(pos(bad)).toBeUndefined();
    }
    const size = coerceGraphNode({ id: 'a', type: 't', action: '', inputs: [], outputs: [], size: { width: 10, height: '20' } })!.size;
    expect(size).toEqual({ width: 10, height: 20 });
  });

  it('keeps only a mapping-valued extra, without keys of known fields; ignores unknown top-level props', () => {
    const c = coerceGraphDoc({
      description: '',
      nodes: [{ id: 'a', type: 't', action: '', inputs: [], outputs: [], selected: true, extra: { action: 'x', Action: 'kept', ok: 1 } }],
      extra: ['not', 'a', 'map'],
      uiState: { zoom: 2 },
    });
    expect(c).toEqual({ description: '', nodes: [{ id: 'a', type: 't', action: '', inputs: [], outputs: [], extra: { Action: 'kept', ok: 1 } }] });
    expect(coerceGraphDoc({ nodes: [], extra: 'ab' }).extra).toBeUndefined();
    expect(coerceGraphDoc({ nodes: [], extra: {} }).extra).toBeUndefined();
  });

  it('copies extra values as JSON-like data (unsupported values → null, undefined keys dropped, "__proto__" kept as data)', () => {
    const extra = JSON.parse('{"__proto__": {"polluted": 1}, "fn": null}') as Record<string, unknown>;
    extra.fn = () => 1;
    extra.sym = Symbol('s');
    extra.gone = undefined;
    extra.big = 5n;
    const c = coerceGraphDoc({ description: '', nodes: [], extra });
    expect(Object.keys(c.extra!)).toEqual(['__proto__', 'fn', 'sym', 'big']);
    expect(c.extra!.fn).toBeNull();
    expect(c.extra!.sym).toBeNull();
    expect(c.extra!.big).toBe(5);
    expect(Object.getPrototypeOf(c.extra)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it(`cuts cycles and nesting deeper than ${MAX_EXTRA_DEPTH} levels (so serializers cannot overflow the stack)`, () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    let deep: unknown = 'bottom';
    for (let i = 0; i < 5000; i++) deep = [deep];
    const c = coerceGraphDoc({ description: '', nodes: [], extra: { cyclic, deep } });
    expect((c.extra!.cyclic as Record<string, unknown>).a).toBe(1);
    let depth = 0;
    let cur: unknown = c.extra!.deep;
    while (Array.isArray(cur)) {
      cur = cur[0];
      depth++;
    }
    expect(depth).toBeLessThanOrEqual(MAX_EXTRA_DEPTH);
    expect(cur).toBeNull();
    expect(() => serializeGraphYaml(c)).not.toThrow();
  });

  it('normalizes attachments like the YAML reader (bare strings, trimming, derived unique names, roles, junk dropped)', () => {
    const H = '3f9a2c1be07d44aa';
    const c = coerceGraphNode({
      id: 'a',
      type: 't',
      attachments: [
        `assets/${H}-shot.png`,
        { file: ` assets/${H}-shot.png `, name: '  ' },
        { file: 'x.wav', name: ' Beat ', role: ' EMBED ', mime: 5, description: null, extra: { bpm: 120, file: 'shadow' }, selected: true },
        { file: 'y.wav', role: 'inline' },
        { name: 'no file' },
        { file: '' },
        { file: ['a'] },
        null,
        42,
        '',
        ['nested'],
      ],
    })!;
    expect(c.attachments).toEqual([
      { file: `assets/${H}-shot.png`, name: 'shot.png', role: 'reference' },
      { file: `assets/${H}-shot.png`, name: 'shot 2.png', role: 'reference' },
      { file: 'x.wav', name: 'Beat', role: 'embed', mime: '5', extra: { bpm: 120 } },
      { file: 'y.wav', name: 'y.wav', role: 'reference' },
      { file: '42', name: '42', role: 'reference' },
    ]);
  });

  it('omits attachments that are not a list or end up empty', () => {
    for (const v of [undefined, null, 'assets/x', { file: 'a' }, [], [null, { name: 'x' }]]) {
      expect('attachments' in coerceGraphNode({ id: 'a', type: 't', attachments: v })!, JSON.stringify(v)).toBe(false);
    }
  });

  it('names are one line; a derived name never takes a later explicit name', () => {
    const c = coerceGraphNode({ id: 'n', type: 't', attachments: ['assets/0000000000000000-a.png', { file: 'x', name: 'A.PNG' }, { file: 'y', name: 'two\nlines\t!' }] })!;
    expect(c.attachments!.map((a) => a.name)).toEqual(['a 2.png', 'A.PNG', 'two lines !']);
  });

  it('agrees with the YAML reader on attachments (seeded)', () => {
    const rng = makeRng(4242);
    const ITEMS: unknown[] = ['a.png', ' b.png ', '', { file: 'c' }, { file: 'c', name: 'C' }, { file: 'x', name: 'a.png' }, { file: 'x', name: 'multi\nline' }, { file: 'd', role: 'Embed' }, { file: 'e', role: 'x' }, { name: 'z' }, { file: 'f', mime: 'image/png', description: 'd', k: 1 }];
    for (let i = 0; i < 200; i++) {
      const list = Array.from({ length: rng.int(6) }, () => rng.pick(ITEMS));
      const node = { id: 'n', type: 't', action: '', inputs: [], outputs: [], attachments: list.map((x) => (typeof x === 'object' && x !== null && 'k' in x ? { ...(x as object), extra: { k: 1 } } : x)) };
      const viaJson = coerceGraphNode(node)!;
      const viaYaml = parseGraphYaml(`nodes:\n  - id: n\n    type: t\n    action: ""\n    attachments: ${JSON.stringify(list)}\n`).value.nodes[0];
      expect(viaJson, JSON.stringify(list)).toEqual(viaYaml);
    }
  });

  it('skips node entries that are not mappings', () => {
    const c = coerceGraphDoc({ nodes: [null, 5, 'x', [], { id: 'ok', type: 't' }] });
    expect(c.nodes).toEqual([{ id: 'ok', type: 't', action: '', inputs: [], outputs: [] }]);
  });

  it('never throws and always yields a document that serializes and re-parses cleanly (seeded fuzz)', () => {
    const rng = makeRng(20260928);
    for (let i = 0; i < 400; i++) {
      const raw = randomJson(rng, 0);
      const c = coerceGraphDoc({ description: randomJson(rng, 3), nodes: [raw, { id: 'n', type: 't', inputs: [raw], outputs: raw, extra: raw }] });
      const text = serializeGraphYaml(c);
      const back = parseGraphYaml(text);
      expect(back.diagnostics.filter((d) => d.severity === 'error'), text).toEqual([]);
      expect(coerceGraphDoc(back.value)).toEqual(back.value);
    }
  });
});

describe('coerceGraphNode', () => {
  it('returns null for non-mappings', () => {
    for (const v of [null, undefined, 1, 'a', [], [{ id: 'a' }]]) expect(coerceGraphNode(v)).toBeNull();
  });

  it('fills required fields', () => {
    expect(coerceGraphNode({})).toEqual({ id: '', type: '', action: '', inputs: [], outputs: [] });
  });
});

describe('coerceNodeTypeDef', () => {
  const WELL_FORMED_TYPE: NodeTypeDef = {
    description: 'osc',
    category: 'Audio',
    color: '#fff',
    icon: 'graphic_eq',
    function: 'f\n',
    approach: 'a',
    deliverables: 'd',
    preconditions: 'p',
    inputs: [{ name: 'frequency', description: 'Hz' }, { name: '', extra: { default: 440 } }],
    outputs: [],
    attachments: { accepts: ['audio/*', 'video/webm'], role: 'embed', hint: 'The sound to play', extra: { max: 1 } },
    extra: { examples: [1, 2] },
  };

  it('is the identity for a well-formed node type', () => {
    const d = deepFreeze(structuredClone(WELL_FORMED_TYPE));
    expect(coerceNodeTypeDef(d)).toEqual(d);
    expect(coerceNodeTypeDef({ function: '', approach: '', deliverables: '', preconditions: '' })).toEqual({
      function: '',
      approach: '',
      deliverables: '',
      preconditions: '',
    });
  });

  it('defaults the core four, omits null optionals, coerces port specs like the reader', () => {
    expect(coerceNodeTypeDef(null)).toEqual({ function: '', approach: '', deliverables: '', preconditions: '' });
    const c = coerceNodeTypeDef({ function: 5, color: null, inputs: ['a', null, { name: 'b', connection: 'x.y' }, [1]], outputs: 'bad' });
    expect(c).toEqual({
      function: '5',
      approach: '',
      deliverables: '',
      preconditions: '',
      inputs: [{ name: 'a' }, { name: '' }, { name: 'b' }],
      outputs: [],
    });
    expect(coerceNodeTypeDef({ inputs: null }).inputs).toBeUndefined();
  });

  it('coerces the attachment hint like the reader: accepts as a comma-separated string or a list; unknown role omitted', () => {
    const hint = (attachments: unknown) => coerceNodeTypeDef({ attachments }).attachments;
    expect(hint({ accepts: 'audio/*, video/webm', role: 'EMBED', hint: 5 })).toEqual({ accepts: ['audio/*', 'video/webm'], role: 'embed', hint: '5' });
    expect(hint({ accepts: [' text/csv ', '', null, ['x'], 'application/json'], role: 'inline' })).toEqual({ accepts: ['text/csv', 'application/json'] });
    expect(hint({ accepts: { a: 1 } })).toEqual({});
    expect(hint({})).toEqual({});
    for (const v of [undefined, null, 'audio/*', ['audio/*'], 5]) expect(hint(v), JSON.stringify(v)).toBeUndefined();
    const viaYaml = parseNodeTypeYaml('attachments:\n  accepts: "audio/*, video/webm"\n  role: EMBED\n  hint: 5\n').value.attachments;
    expect(hint({ accepts: 'audio/*, video/webm', role: 'EMBED', hint: 5 })).toEqual(viaYaml);
  });
});

describe('coerceHlgFile', () => {
  it('applies the parseHlgYaml defaults', () => {
    expect(coerceHlgFile(undefined)).toEqual({ halugraph: '0.0.0', name: '', description: '', main: 'main' });
    expect(coerceHlgFile({ halugraph: 0.1, name: 5, main: null, created: null })).toEqual({ halugraph: '0.1', name: '5', description: '', main: 'main' });
  });

  it('is the identity for a well-formed .hlg', () => {
    const hlg: HlgFile = { halugraph: '0.1.0', name: 'p', description: 'd', main: 'lib/main', created: '2026-09-28T18:00:00.000Z', extra: { k: [1] } };
    expect(coerceHlgFile(hlg)).toEqual(hlg);
  });
});

describe('serializers accept untrusted JSON (they coerce first and never throw)', () => {
  it('graph: mistyped fields are written the way the YAML reader would read them', () => {
    const untrusted = {
      description: 5,
      nodes: [
        null,
        { id: 'a', type: 't', action: 5, inputs: [{ name: 'x', connection: 'b.y' }, 'bare', null, { name: 3, connection: [7, null, 'c.z'] }], outputs: { a: 1 } },
      ],
    };
    const text = serializeGraphYaml(untrusted as unknown as GraphDoc);
    expect(parseGraphYaml(text).value).toEqual({
      description: '5',
      nodes: [
        {
          id: 'a',
          type: 't',
          action: '5',
          inputs: [
            { name: 'x', connection: ['b.y'] },
            { name: 'bare', connection: [] },
            { name: '', connection: [] },
            { name: '3', connection: ['7', 'c.z'] },
          ],
          outputs: [],
        },
      ],
    });
  });

  it.each([null, undefined, 5, 'x', [], { nodes: {} }, { nodes: [null] }, { description: {}, nodes: 'x' }])('graph: %j does not throw', (v) => {
    expect(() => serializeGraphYaml(v as unknown as GraphDoc)).not.toThrow();
  });

  it('node type and .hlg: mistyped fields do not throw and round-trip through the reader', () => {
    const nt = serializeNodeTypeYaml({ function: 5, inputs: 'x', outputs: ['a'], extra: 3 } as unknown as NodeTypeDef);
    expect(parseNodeTypeYaml(nt).value).toEqual({ function: '5', approach: '', deliverables: '', preconditions: '', inputs: [], outputs: [{ name: 'a' }] });
    const hlg = serializeHlgYaml({ halugraph: 1, name: 5, main: null } as unknown as HlgFile);
    expect(parseHlgYaml(hlg).value).toEqual({ halugraph: '1', name: '5', description: '', main: 'main' });
    expect(() => serializeNodeTypeYaml(null as unknown as NodeTypeDef)).not.toThrow();
    expect(() => serializeHlgYaml(null as unknown as HlgFile)).not.toThrow();
  });
});

/** Random JSON-ish value (including values JSON cannot hold) for fuzzing. */
function randomJson(rng: Rng, depth: number): unknown {
  const kind = rng.int(depth > 3 ? 7 : 9);
  switch (kind) {
    case 0:
      return rng.pick(['', ' ', 'a.b', 'yes', '#1', 'x\ny\n', '日本', '0x10', ' pad ']);
    case 1:
      return rng.pick([0, -1, 1.5, 1e21, Number.NaN, Infinity]);
    case 2:
      return rng.chance(0.5);
    case 3:
      return null;
    case 4:
      return undefined;
    case 5:
      return rng.pick([5n, Symbol('s'), () => 1]);
    case 6:
      return rng.pick(['id', 'name', 'connection']);
    case 7:
      return Array.from({ length: rng.int(4) }, () => randomJson(rng, depth + 1));
    default: {
      const o: Record<string, unknown> = {};
      for (let i = rng.int(5); i > 0; i--) {
        o[rng.pick(['id', 'type', 'action', 'name', 'connection', 'inputs', 'outputs', 'position', 'extra', 'x', 'y', 'label', 'k'])] = randomJson(rng, depth + 1);
      }
      return o;
    }
  }
}
