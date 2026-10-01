import {
  emptyGraph,
  emptyNodeType,
  parseGraphYaml,
  parseNodeTypeYaml,
  parseHlgYaml,
  serializeGraphYaml,
  serializeNodeTypeYaml,
  serializeHlgYaml,
} from './yaml';
import type { Attachment, AttachmentHint, GraphDoc, GraphNode, NodeTypeDef, Port, HlgFile } from './types';
import { TRICKY_STRINGS, makeRng, type Rng } from './testHelpers';

const SPEC_EXAMPLE = `description: Tiny synth with a frequency slider
nodes:
  - id: slider1
    type: ui/slider
    action: Frequency slider, 50–2000 Hz, logarithmic feel
    position: { x: 80, y: 120 }
    inputs:
      - name: min
        connection: ""
      - name: max
        connection: ""
    outputs:
      - name: value
        connection: osc1.frequency
      - name: element
        connection: out1.content
  - id: osc1
    type: audio/oscillator
    action: ""
    position: { x: 360, y: 120 }
    inputs:
      - name: frequency
        connection: slider1.value
    outputs:
      - name: signal
        connection:            # several wires → list
          - dac1.left
          - dac1.right
`;

const SPEC_EXAMPLE_CANONICAL = SPEC_EXAMPLE.replace('connection:            # several wires → list', 'connection:');

const port = (name: string, ...connection: string[]): Port => ({ name, connection });

function onlyNode(text: string): GraphNode {
  const r = parseGraphYaml(text);
  expect(r.value.nodes).toHaveLength(1);
  return r.value.nodes[0];
}

function codes(r: { diagnostics: { code: string }[] }): string[] {
  return r.diagnostics.map((d) => d.code);
}

// ---------------------------------------------------------------------------
// parseGraphYaml
// ---------------------------------------------------------------------------

describe('parseGraphYaml: the spec example', () => {
  it('parses into the normalized model', () => {
    const r = parseGraphYaml(SPEC_EXAMPLE, 'synth', 'graphs/synth.yml');
    expect(r.diagnostics).toEqual([]);
    expect(r.value).toEqual({
      description: 'Tiny synth with a frequency slider',
      nodes: [
        {
          id: 'slider1',
          type: 'ui/slider',
          action: 'Frequency slider, 50–2000 Hz, logarithmic feel',
          position: { x: 80, y: 120 },
          inputs: [port('min'), port('max')],
          outputs: [port('value', 'osc1.frequency'), port('element', 'out1.content')],
        },
        {
          id: 'osc1',
          type: 'audio/oscillator',
          action: '',
          position: { x: 360, y: 120 },
          inputs: [port('frequency', 'slider1.value')],
          outputs: [port('signal', 'dac1.left', 'dac1.right')],
        },
      ],
    });
  });

  it('serializes back to the canonical text byte-for-byte', () => {
    const r = parseGraphYaml(SPEC_EXAMPLE);
    expect(serializeGraphYaml(r.value)).toBe(SPEC_EXAMPLE_CANONICAL);
  });
});

describe('parseGraphYaml: connection normalization', () => {
  const withConn = (conn: string) =>
    onlyNode(`nodes:\n  - id: a\n    type: t\n    inputs:\n      - name: x\n${conn}`).inputs[0].connection;

  it('missing → []', () => expect(withConn('')).toEqual([]));
  it('"" → []', () => expect(withConn('        connection: ""\n')).toEqual([]));
  it("'' → []", () => expect(withConn("        connection: ''\n")).toEqual([]));
  it('null / ~ / empty → []', () => {
    expect(withConn('        connection: null\n')).toEqual([]);
    expect(withConn('        connection: ~\n')).toEqual([]);
    expect(withConn('        connection:\n')).toEqual([]);
  });
  it('a string → [string]', () => expect(withConn('        connection: b.y\n')).toEqual(['b.y']));
  it('a list → list', () =>
    expect(withConn('        connection:\n          - b.y\n          - c.#0\n')).toEqual(['b.y', 'c.#0']));
  it('a flow list → list', () => expect(withConn('        connection: [b.y, c.z]\n')).toEqual(['b.y', 'c.z']));
  it('an empty list → []', () => expect(withConn('        connection: []\n')).toEqual([]));
  it('trims whitespace', () => expect(withConn('        connection: "  b.y  "\n')).toEqual(['b.y']));
  it('drops empty and whitespace-only items', () =>
    expect(withConn('        connection: ["", "  ", b.y, null, ~]\n')).toEqual(['b.y']));
  it('de-duplicates while keeping the first occurrence order', () =>
    expect(withConn('        connection: [c.z, b.y, c.z, " b.y", a.x]\n')).toEqual(['c.z', 'b.y', 'a.x']));
  it('stringifies non-string scalars using their source text', () =>
    expect(withConn('        connection: [5, 1.0, true]\n')).toEqual(['5', '1.0', 'true']));
  it('keeps malformed links verbatim (the validator reports them)', () =>
    expect(withConn('        connection: [nodot, "1bad.x"]\n')).toEqual(['nodot', '1bad.x']));

  it('a mapping → [] with a diagnostic', () => {
    const r = parseGraphYaml('nodes:\n  - id: a\n    type: t\n    inputs:\n      - name: x\n        connection: {b: y}\n');
    expect(r.value.nodes[0].inputs[0].connection).toEqual([]);
    expect(codes(r)).toEqual(['yaml-invalid-connection']);
    expect(r.diagnostics[0]).toMatchObject({ severity: 'error', source: 'yaml', node: 'a', line: 6 });
  });

  it('nested collections inside the list are dropped with a diagnostic', () => {
    const r = parseGraphYaml('nodes:\n  - id: a\n    inputs:\n      - name: x\n        connection: [b.y, [c.z], {d: e}]\n');
    expect(r.value.nodes[0].inputs[0].connection).toEqual(['b.y']);
    expect(codes(r)).toEqual(['yaml-invalid-connection', 'yaml-invalid-connection']);
  });
});

describe('parseGraphYaml: ports', () => {
  it('bare-string ports become named ports without connections', () => {
    const n = onlyNode('nodes:\n  - id: a\n    type: t\n    inputs: [freq, gain]\n    outputs:\n      - out\n');
    expect(n.inputs).toEqual([port('freq'), port('gain')]);
    expect(n.outputs).toEqual([port('out')]);
  });

  it('bare scalar ports are stringified; null items become unnamed ports', () => {
    const n = onlyNode('nodes:\n  - id: a\n    inputs:\n      - 5\n      -\n      - ~\n      - true\n');
    expect(n.inputs).toEqual([port('5'), port(''), port(''), port('true')]);
  });

  it('missing / null inputs and outputs → []', () => {
    expect(onlyNode('nodes:\n  - id: a\n    type: t\n')).toMatchObject({ inputs: [], outputs: [] });
    expect(onlyNode('nodes:\n  - id: a\n    inputs:\n    outputs: null\n')).toMatchObject({ inputs: [], outputs: [] });
    expect(onlyNode('nodes:\n  - id: a\n    inputs: []\n    outputs: ""\n')).toMatchObject({ inputs: [], outputs: [] });
  });

  it('missing / null port name → ""', () => {
    const n = onlyNode('nodes:\n  - id: a\n    inputs:\n      - connection: b.y\n      - name: null\n        connection: ""\n');
    expect(n.inputs).toEqual([port('', 'b.y'), port('')]);
  });

  it('non-string port names are stringified with their source text', () => {
    const n = onlyNode('nodes:\n  - id: a\n    inputs:\n      - name: 0x10\n      - name: 1.50\n');
    expect(n.inputs.map((p) => p.name)).toEqual(['0x10', '1.50']);
  });

  it('keeps port descriptions and unknown port keys', () => {
    const n = onlyNode(
      'nodes:\n  - id: a\n    inputs:\n      - name: f\n        connection: ""\n        description: Hz\n        default: 440\n        unit: {si: Hz}\n',
    );
    expect(n.inputs[0]).toEqual({ name: 'f', connection: [], description: 'Hz', extra: { default: 440, unit: { si: 'Hz' } } });
  });

  it('ports lists that are not lists are reported and become []', () => {
    const r = parseGraphYaml('nodes:\n  - id: a\n    inputs: {x: 1}\n    outputs: sig\n');
    expect(r.value.nodes[0].inputs).toEqual([]);
    expect(r.value.nodes[0].outputs).toEqual([]);
    expect(codes(r)).toEqual(['yaml-invalid-ports', 'yaml-invalid-ports']);
    expect(r.diagnostics.every((d) => d.node === 'a' && d.severity === 'error')).toBe(true);
  });

  it('port entries that are lists are skipped with a diagnostic', () => {
    const r = parseGraphYaml('nodes:\n  - id: a\n    inputs:\n      - [x, y]\n      - z\n');
    expect(r.value.nodes[0].inputs).toEqual([port('z')]);
    expect(codes(r)).toEqual(['yaml-invalid-port']);
  });
});

describe('parseGraphYaml: node fields', () => {
  it('matches known node keys case-insensitively', () => {
    const n = onlyNode(
      'NODES:\n  - ID: a\n    Type: t\n    ACTION: do it\n    Inputs:\n      - Name: x\n        Connection: b.y\n        Description: d\n    Outputs: [o]\n    Position: {X: 1, Y: 2}\n    Label: L\n    Graph: g\n    Function: f\n    Approach: ap\n    Deliverables: de\n    Preconditions: pr\n    Size: {Width: 3, Height: 4}\n',
    );
    expect(n).toEqual({
      id: 'a',
      type: 't',
      action: 'do it',
      inputs: [{ name: 'x', connection: ['b.y'], description: 'd' }],
      outputs: [port('o')],
      position: { x: 1, y: 2 },
      label: 'L',
      graph: 'g',
      function: 'f',
      approach: 'ap',
      deliverables: 'de',
      preconditions: 'pr',
      size: { width: 3, height: 4 },
    });
  });

  it('matches the graph-level keys case-insensitively', () => {
    const r = parseGraphYaml('Description: hello\nNodes: []\n');
    expect(r.value).toEqual({ description: 'hello', nodes: [] });
  });

  it('prefers the exact lower-case key and keeps the other spelling in extra with a warning', () => {
    const r = parseGraphYaml('nodes:\n  - id: a\n    Action: upper\n    action: lower\n');
    expect(r.value.nodes[0].action).toBe('lower');
    expect(r.value.nodes[0].extra).toEqual({ Action: 'upper' });
    expect(codes(r)).toEqual(['yaml-duplicate-key']);
    expect(r.diagnostics[0].severity).toBe('warning');
  });

  it('missing / null fields get defaults', () => {
    const n = onlyNode('nodes:\n  - {}\n');
    expect(n).toEqual({ id: '', type: '', action: '', inputs: [], outputs: [] });
    const m = onlyNode('nodes:\n  - id: a\n    type: ~\n    action: null\n    label: null\n    graph:\n');
    expect(m).toEqual({ id: 'a', type: '', action: '', inputs: [], outputs: [] });
  });

  it('stringifies non-string scalars with their exact source text', () => {
    const n = onlyNode('nodes:\n  - id: 123\n    type: 1.0\n    action: 0x10\n    label: true\n    graph: 1e3\n');
    expect(n).toMatchObject({ id: '123', type: '1.0', action: '0x10', label: 'true', graph: '1e3' });
  });

  it('keeps "yes"/"no"/"on" as strings (YAML 1.2)', () => {
    const n = onlyNode('nodes:\n  - id: a\n    action: yes\n    label: no\n    type: on\n');
    expect(n).toMatchObject({ action: 'yes', label: 'no', type: 'on' });
  });

  it('text fields holding collections are reported and become ""', () => {
    const r = parseGraphYaml('nodes:\n  - id: a\n    action: [x, y]\n    type: {a: b}\n    label: [z]\n');
    expect(r.value.nodes[0]).toMatchObject({ action: '', type: '' });
    expect(r.value.nodes[0].label).toBeUndefined();
    expect(codes(r)).toEqual(['yaml-invalid-field', 'yaml-invalid-field', 'yaml-invalid-field']);
  });

  it('preserves multi-line actions exactly, including trailing newlines', () => {
    expect(onlyNode('nodes:\n  - id: a\n    action: |\n      line 1\n      line 2\n').action).toBe('line 1\nline 2\n');
    expect(onlyNode('nodes:\n  - id: a\n    action: |-\n      line 1\n      line 2\n').action).toBe('line 1\nline 2');
    expect(onlyNode('nodes:\n  - id: a\n    action: |+\n      line 1\n\n\n').action).toBe('line 1\n\n\n');
    expect(onlyNode('nodes:\n  - id: a\n    action: |\n      a\n        indented\n      b\n').action).toBe('a\n  indented\nb\n');
  });

  it('parses positions and sizes as numbers, accepting numeric strings', () => {
    const n = onlyNode('nodes:\n  - id: a\n    position: {x: "10", y: -2.5}\n    size: {width: 100, height: "50"}\n');
    expect(n.position).toEqual({ x: 10, y: -2.5 });
    expect(n.size).toEqual({ width: 100, height: 50 });
  });

  it('drops invalid positions / sizes with a warning', () => {
    const r = parseGraphYaml(
      'nodes:\n  - id: a\n    position: {x: abc, y: 1}\n  - id: b\n    position: [1, 2]\n  - id: c\n    size: {width: 1}\n  - id: d\n    position: 5\n',
    );
    for (const n of r.value.nodes) {
      expect(n.position).toBeUndefined();
      expect(n.size).toBeUndefined();
    }
    expect(codes(r)).toEqual(Array(4).fill('yaml-invalid-position'));
    expect(r.diagnostics.map((d) => d.severity)).toEqual(Array(4).fill('warning'));
    expect(r.diagnostics.map((d) => d.node)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('treats an explicit null / ~ / empty / "" position or size as absent, without a diagnostic', () => {
    const r = parseGraphYaml(
      'nodes:\n  - id: a\n    position: null\n    size: ~\n  - id: b\n    position:\n    size: ""\n',
    );
    expect(r.diagnostics).toEqual([]);
    for (const n of r.value.nodes) {
      expect('position' in n).toBe(false);
      expect('size' in n).toBe(false);
    }
  });

  it('keeps unknown node keys (any JSON-like value) in extra', () => {
    const n = onlyNode(
      'nodes:\n  - id: a\n    type: t\n    color: "#fff"\n    weight: 3\n    flags: [x, 1, true, null]\n    meta:\n      nested: {deep: [1, 2]}\n',
    );
    expect(n.extra).toEqual({ color: '#fff', weight: 3, flags: ['x', 1, true, null], meta: { nested: { deep: [1, 2] } } });
  });

  it('does not set extra when there are no unknown keys', () => {
    expect('extra' in onlyNode('nodes:\n  - id: a\n')).toBe(false);
  });

  it('keeps unknown graph-level keys in extra', () => {
    const r = parseGraphYaml('description: d\nversion: 2\nnodes: []\ntags: [a, b]\n');
    expect(r.value).toEqual({ description: 'd', nodes: [], extra: { version: 2, tags: ['a', 'b'] } });
  });

  it('keeps "__proto__" keys as plain data', () => {
    const r = parseGraphYaml('__proto__: {polluted: true}\nnodes: []\n');
    expect(Object.keys(r.value.extra!)).toEqual(['__proto__']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(r.value.extra)).toBe(Object.prototype);
  });

  it('resolves anchors and aliases', () => {
    const r = parseGraphYaml('nodes:\n  - id: a\n    inputs: &ports\n      - x\n      - y\n  - id: b\n    inputs: *ports\n');
    expect(r.value.nodes[1].inputs).toEqual([port('x'), port('y')]);
    expect(r.value.nodes[0].inputs).not.toBe(r.value.nodes[1].inputs);
  });

  it('handles unicode and emoji everywhere', () => {
    const n = onlyNode('nodes:\n  - id: a\n    type: 日本/語\n    action: "🎉 Mach es bunt — ✓"\n    inputs: [fréquence]\n');
    expect(n).toMatchObject({ type: '日本/語', action: '🎉 Mach es bunt — ✓', inputs: [port('fréquence')] });
  });

  it('handles a BOM and CRLF line endings', () => {
    const r = parseGraphYaml('\uFEFFdescription: d\r\nnodes:\r\n  - id: a\r\n    action: x\r\n');
    expect(r.diagnostics).toEqual([]);
    expect(r.value).toEqual({ description: 'd', nodes: [{ id: 'a', type: '', action: 'x', inputs: [], outputs: [] }] });
  });
});

describe('parseGraphYaml: malformed input never throws', () => {
  it('empty text and comment-only text → empty graph without diagnostics', () => {
    for (const t of ['', '   \n', '# just a comment\n', '---\n', '...\n']) {
      const r = parseGraphYaml(t);
      expect(r.value).toEqual(emptyGraph());
      expect(r.diagnostics).toEqual([]);
    }
  });

  it('null top-level values → empty graph', () => {
    expect(parseGraphYaml('~').value).toEqual(emptyGraph());
  });

  it('tabs as indentation → yaml-syntax with line/column', () => {
    const r = parseGraphYaml('description: d\nnodes:\n\t- id: a\n', 'g', 'graphs/g.yml');
    expect(r.diagnostics.length).toBeGreaterThan(0);
    const d = r.diagnostics[0];
    expect(d).toMatchObject({ code: 'yaml-syntax', severity: 'error', source: 'yaml', graph: 'g', file: 'graphs/g.yml', line: 3 });
    expect(d.column).toBeGreaterThanOrEqual(1);
    expect(d.message.length).toBeGreaterThan(0);
  });

  it('unclosed quotes → yaml-syntax', () => {
    const r = parseGraphYaml('description: "unterminated\nnodes: []\n');
    expect(codes(r)).toContain('yaml-syntax');
    expect(r.diagnostics[0].line).toBeGreaterThanOrEqual(1);
  });

  it('unclosed flow collections → yaml-syntax, best-effort value', () => {
    const r = parseGraphYaml('description: d\nnodes: [\n');
    expect(codes(r)).toContain('yaml-syntax');
    expect(r.value.description).toBe('d');
  });

  it('keeps what can be read from a document with errors', () => {
    const r = parseGraphYaml('description: ok\nnodes:\n  - id: a\n    action: "broken\n');
    expect(codes(r)).toContain('yaml-syntax');
    expect(r.value.description).toBe('ok');
    expect(r.value.nodes[0]?.id).toBe('a');
  });

  it('duplicate keys → yaml-syntax', () => {
    const r = parseGraphYaml('description: a\ndescription: b\nnodes: []\n');
    expect(codes(r)).toContain('yaml-syntax');
  });

  it('multiple documents → yaml-syntax, first document used', () => {
    const r = parseGraphYaml('description: one\n---\ndescription: two\n');
    expect(codes(r)).toContain('yaml-syntax');
    expect(r.value.description).toBe('one');
  });

  it('a top-level list → yaml-not-a-mapping', () => {
    const r = parseGraphYaml('- id: a\n- id: b\n', 'g');
    expect(r.value).toEqual(emptyGraph());
    expect(r.diagnostics).toEqual([
      expect.objectContaining({ code: 'yaml-not-a-mapping', severity: 'error', line: 1, column: 1, graph: 'g' }),
    ]);
  });

  it('a top-level scalar → yaml-not-a-mapping', () => {
    for (const t of ['hello', '42', 'true', '"str"', '|\n  block\n']) {
      const r = parseGraphYaml(t);
      expect(r.value).toEqual(emptyGraph());
      expect(codes(r)).toEqual(['yaml-not-a-mapping']);
    }
  });

  it('nodes not a list → yaml-invalid-nodes', () => {
    for (const t of ['nodes: {a: 1}\n', 'nodes: hello\n', 'nodes: 5\n']) {
      const r = parseGraphYaml(t);
      expect(r.value.nodes).toEqual([]);
      expect(codes(r)).toEqual(['yaml-invalid-nodes']);
      expect(r.diagnostics[0].line).toBe(1);
    }
  });

  it('node entries that are scalars or lists are skipped with yaml-invalid-node', () => {
    const r = parseGraphYaml('nodes:\n  - just a string\n  - 42\n  - [a, b]\n  - id: ok\n  -\n');
    expect(r.value.nodes.map((n) => n.id)).toEqual(['ok']);
    expect(codes(r)).toEqual(['yaml-invalid-node', 'yaml-invalid-node', 'yaml-invalid-node', 'yaml-invalid-node']);
    expect(r.diagnostics.map((d) => d.line)).toEqual([2, 3, 4, 6]);
  });

  it('merge keys (<<) are reported as unsupported (YAML 1.2) and kept as an unknown key; a quoted "<<" key is plain data', () => {
    const r = parseGraphYaml('base: &b {type: ui/slider, action: x}\nnodes:\n  - id: s1\n    <<: *b\n');
    expect(r.diagnostics).toEqual([expect.objectContaining({ code: 'yaml-merge-key', severity: 'warning', node: 's1', line: 4, column: 5 })]);
    expect(r.value.nodes[0]).toMatchObject({ id: 's1', type: '', extra: { '<<': { type: 'ui/slider', action: 'x' } } });
    const quoted = parseGraphYaml('nodes: []\n"<<": 1\n');
    expect(quoted.diagnostics).toEqual([]);
    expect(quoted.value.extra).toEqual({ '<<': 1 });
    expect(parseGraphYaml(serializeGraphYaml(quoted.value)).diagnostics).toEqual([]);
  });

  it('undefined aliases → diagnostics, no throw', () => {
    const r = parseGraphYaml('nodes:\n  - id: a\n    inputs: *nope\n    weird: *nope\n');
    expect(r.diagnostics.length).toBeGreaterThan(0);
    expect(r.value.nodes[0].id).toBe('a');
  });

  it('circular aliases in unknown keys are cut with a diagnostic', () => {
    const r = parseGraphYaml('loop: &a [1, *a]\nnodes: []\n');
    expect(r.diagnostics.some((d) => d.code === 'yaml-cyclic-alias')).toBe(true);
    expect(() => JSON.stringify(r.value)).not.toThrow();
    expect(serializeGraphYaml(r.value)).toContain('loop:');
  });

  it('alias bombs do not blow up', () => {
    const bomb = [
      'a: &a ["lol","lol","lol","lol","lol","lol","lol","lol","lol"]',
      'b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]',
      'c: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]',
      'd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]',
      'e: &e [*d,*d,*d,*d,*d,*d,*d,*d,*d]',
      'f: &f [*e,*e,*e,*e,*e,*e,*e,*e,*e]',
      'g: &g [*f,*f,*f,*f,*f,*f,*f,*f,*f]',
      'nodes: []',
    ].join('\n');
    const start = Date.now();
    const r = parseGraphYaml(bomb);
    expect(Date.now() - start).toBeLessThan(2000);
    expect(r.diagnostics.some((d) => d.code === 'yaml-too-complex')).toBe(true);
  });

  it('non-string input is treated as empty text', () => {
    expect(parseGraphYaml(undefined as unknown as string).value).toEqual(emptyGraph());
    expect(parseGraphYaml(null as unknown as string).diagnostics).toEqual([]);
  });

  it('seeded fuzz: random mutations of a valid file never throw', () => {
    const rng = makeRng(1234);
    const alphabet = [':', '-', ' ', '\n', '\t', '"', "'", '[', ']', '{', '}', '#', '&', '*', '!', '|', '>', 'x', '1', '?', ','];
    for (let i = 0; i < 400; i++) {
      const chars = SPEC_EXAMPLE.split('');
      const edits = 1 + rng.int(6);
      for (let e = 0; e < edits; e++) {
        const at = rng.int(chars.length);
        const op = rng.int(3);
        if (op === 0) chars.splice(at, 1);
        else if (op === 1) chars.splice(at, 0, rng.pick(alphabet));
        else chars[at] = rng.pick(alphabet);
      }
      const text = chars.join('');
      const r = parseGraphYaml(text, 'fuzz', 'graphs/fuzz.yml');
      expect(Array.isArray(r.value.nodes)).toBe(true);
      expect(typeof r.value.description).toBe('string');
      for (const n of r.value.nodes) {
        expect(typeof n.id).toBe('string');
        expect(typeof n.action).toBe('string');
        for (const p of [...n.inputs, ...n.outputs]) {
          expect(typeof p.name).toBe('string');
          expect(p.connection.every((l) => typeof l === 'string' && l === l.trim() && l !== '')).toBe(true);
        }
      }
      for (const d of r.diagnostics) {
        expect(d.source).toBe('yaml');
        expect(d.id).toMatch(/^yaml:/);
      }
      // whatever we read must serialize and re-parse to the same model
      expect(parseGraphYaml(serializeGraphYaml(r.value)).value).toEqual(r.value);
    }
  });
});

describe('parseGraphYaml: diagnostics', () => {
  it('ids are deterministic and unique within one result', () => {
    const text = 'nodes:\n  - x\n  - y\n  - z\n';
    const a = parseGraphYaml(text, 'g', 'graphs/g.yml').diagnostics;
    const b = parseGraphYaml(text, 'g', 'graphs/g.yml').diagnostics;
    expect(a.map((d) => d.id)).toEqual(b.map((d) => d.id));
    expect(new Set(a.map((d) => d.id)).size).toBe(a.length);
    expect(a[0].id).toContain('yaml-invalid-node');
  });

  it('node-level diagnostics name the node', () => {
    const r = parseGraphYaml('nodes:\n  - id: osc1\n    inputs: 5\n', 'g');
    expect(r.diagnostics[0]).toMatchObject({ node: 'osc1', graph: 'g', line: 3 });
  });

  it('omits graph and file when not given', () => {
    const d = parseGraphYaml('- x\n').diagnostics[0];
    expect(d.graph).toBeUndefined();
    expect(d.file).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// serializeGraphYaml
// ---------------------------------------------------------------------------

describe('serializeGraphYaml', () => {
  it('writes an empty graph', () => {
    expect(serializeGraphYaml(emptyGraph())).toBe('description: ""\nnodes: []\n');
  });

  it('uses the documented key order and omits undefined optional fields', () => {
    const node: GraphNode = {
      outputs: [port('o')],
      inputs: [port('i')],
      size: { width: 200, height: 100 },
      position: { x: 1, y: 2 },
      preconditions: 'pre',
      deliverables: 'del',
      approach: 'app',
      function: 'fn',
      action: 'act',
      graph: 'g',
      label: 'L',
      type: 'freeform',
      id: 'n1',
      extra: { zeta: 1, alpha: 'two' },
    };
    const text = serializeGraphYaml({ nodes: [node], description: 'd', extra: { after: true } });
    expect(text).toBe(
      [
        'description: d',
        'nodes:',
        '  - id: n1',
        '    type: freeform',
        '    label: L',
        '    graph: g',
        '    action: act',
        '    function: fn',
        '    approach: app',
        '    deliverables: del',
        '    preconditions: pre',
        '    position: { x: 1, y: 2 }',
        '    size: { width: 200, height: 100 }',
        '    inputs:',
        '      - name: i',
        '        connection: ""',
        '    outputs:',
        '      - name: o',
        '        connection: ""',
        '    zeta: 1',
        '    alpha: two',
        'after: true',
        '',
      ].join('\n'),
    );
  });

  it('always writes id, type, action, inputs and outputs', () => {
    const text = serializeGraphYaml({ description: '', nodes: [{ id: 'a', type: '', action: '', inputs: [], outputs: [] }] });
    expect(text).toBe('description: ""\nnodes:\n  - id: a\n    type: ""\n    action: ""\n    inputs: []\n    outputs: []\n');
  });

  it('always writes name and connection for every port', () => {
    const text = serializeGraphYaml({
      description: '',
      nodes: [{ id: 'a', type: 't', action: '', inputs: [port('')], outputs: [{ name: 'o', connection: [], description: 'desc' }] }],
    });
    expect(text).toContain('      - name: ""\n        connection: ""\n');
    expect(text).toContain('      - name: o\n        connection: ""\n        description: desc\n');
  });

  it('writes a single link as a plain string and several as a list', () => {
    const text = serializeGraphYaml({
      description: '',
      nodes: [{ id: 'a', type: 't', action: '', inputs: [port('x', 'b.y')], outputs: [port('o', 'c.#0', 'd.z')] }],
    });
    expect(text).toContain('        connection: b.y\n');
    expect(text).toContain('        connection:\n          - c.#0\n          - d.z\n');
  });

  it('rounds positions and sizes to integers', () => {
    const text = serializeGraphYaml({
      description: '',
      nodes: [{ id: 'a', type: 't', action: '', inputs: [], outputs: [], position: { x: 10.4, y: -0.4 }, size: { width: 99.5, height: 1.2 } }],
    });
    expect(text).toContain('position: { x: 10, y: 0 }');
    expect(text).toContain('size: { width: 100, height: 1 }');
  });

  it('omits non-finite positions', () => {
    const text = serializeGraphYaml({
      description: '',
      nodes: [{ id: 'a', type: 't', action: '', inputs: [], outputs: [], position: { x: Number.NaN, y: 1 } }],
    });
    expect(text).not.toContain('position');
  });

  it('writes multi-line strings as block scalars and preserves trailing newlines exactly', () => {
    for (const action of ['one\ntwo', 'one\ntwo\n', 'one\ntwo\n\n\n', 'para\n\n  indented\n']) {
      const g: GraphDoc = { description: '', nodes: [{ id: 'a', type: 't', action, inputs: [], outputs: [] }] };
      const text = serializeGraphYaml(g);
      expect(text).toMatch(/action: \|/);
      expect(parseGraphYaml(text).value.nodes[0].action).toBe(action);
    }
  });

  it('does not fold long lines', () => {
    const long = 'word '.repeat(100).trim();
    const text = serializeGraphYaml({ description: long, nodes: [] });
    expect(text.split('\n')[0]).toBe(`description: ${long}`);
  });

  it.each(TRICKY_STRINGS.map((s) => [s]))('round-trips the tricky string %j in every text position', (s) => {
    const g: GraphDoc = {
      description: s,
      nodes: [
        {
          id: 'a',
          type: s,
          action: s,
          label: s,
          graph: s,
          function: s,
          inputs: [{ name: s, connection: s.trim() ? [s.trim()] : [], description: s }],
          outputs: [],
          extra: { note: s },
        },
      ],
      extra: { top: s },
    };
    const text = serializeGraphYaml(g);
    const back = parseGraphYaml(text);
    expect(back.diagnostics).toEqual([]);
    expect(back.value).toEqual(g);
  });

  it('quotes strings that YAML 1.1 readers would misinterpret', () => {
    const text = serializeGraphYaml({ description: 'yes', nodes: [{ id: 'a', type: 'on', action: 'null', label: '0x10', inputs: [port('y')], outputs: [] }] });
    expect(text).toContain('description: "yes"');
    expect(text).toContain('type: "on"');
    expect(text).toContain('action: "null"');
    expect(text).toContain('label: "0x10"');
    expect(text).toContain('name: "y"');
  });

  it('writes plain strings without quotes when unambiguous', () => {
    const text = serializeGraphYaml({ description: 'A synth 🎉', nodes: [{ id: 'a', type: 'ui/slider', action: '日本語', inputs: [], outputs: [] }] });
    expect(text).toContain('description: A synth 🎉\n');
    expect(text).toContain('type: ui/slider\n');
    expect(text).toContain('action: 日本語\n');
  });

  it('skips extra keys that collide with known keys', () => {
    const text = serializeGraphYaml({
      description: 'd',
      nodes: [{ id: 'a', type: 't', action: 'real', inputs: [], outputs: [], extra: { action: 'shadow', id: 'x', Action: 'kept' } }],
      extra: { nodes: 'shadow', description: 'shadow' },
    });
    expect(parseGraphYaml(text).diagnostics.filter((d) => d.code === 'yaml-syntax')).toEqual([]);
    expect(text).not.toContain('shadow');
    expect(text).toContain('Action: kept');
  });

  it('skips undefined values in extra', () => {
    const text = serializeGraphYaml({ description: '', nodes: [], extra: { a: undefined, b: 1 } });
    expect(text).toBe('description: ""\nnodes: []\nb: 1\n');
  });

  it('is deterministic regardless of property insertion order', () => {
    const a: GraphNode = { id: 'a', type: 't', action: 'x', inputs: [], outputs: [], label: 'l', position: { x: 1, y: 2 } };
    const b: GraphNode = { position: { y: 2, x: 1 }, label: 'l', outputs: [], inputs: [], action: 'x', type: 't', id: 'a' };
    expect(serializeGraphYaml({ description: '', nodes: [a] })).toBe(serializeGraphYaml({ nodes: [b], description: '' }));
  });

  it('does not mutate its input', () => {
    const g: GraphDoc = Object.freeze({
      description: 'd',
      nodes: Object.freeze([Object.freeze({ id: 'a', type: 't', action: '', inputs: Object.freeze([]), outputs: Object.freeze([]) })]),
    }) as unknown as GraphDoc;
    expect(() => serializeGraphYaml(g)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// round-trip properties (seeded generators)
// ---------------------------------------------------------------------------

function randomText(rng: Rng): string {
  if (rng.chance(0.4)) return rng.pick(TRICKY_STRINGS);
  const words = ['osc', 'slider', 'Frequency', 'Hz', 'ü', '日本', '🎉', 'a.b', '#x', 'x: y', '-', ' ', '\n', '  ', 'end'];
  let s = '';
  const n = rng.int(6);
  for (let i = 0; i < n; i++) s += rng.pick(words) + (rng.chance(0.7) ? ' ' : '');
  return s;
}

function randomExtra(rng: Rng, depth = 0): unknown {
  const kind = rng.int(depth > 2 ? 4 : 6);
  if (kind === 0) return randomText(rng);
  if (kind === 1) return rng.int(1000) - 500;
  if (kind === 2) return rng.chance(0.5);
  if (kind === 3) return null;
  if (kind === 4) return Array.from({ length: rng.int(3) }, () => randomExtra(rng, depth + 1));
  const o: Record<string, unknown> = {};
  for (let i = rng.int(3); i > 0; i--) o[`k${rng.int(9)}${rng.pick(['', '_x', ' sp', '日'])}`] = randomExtra(rng, depth + 1);
  return o;
}

function randomPorts(rng: Rng, ids: string[]): Port[] {
  return Array.from({ length: rng.int(4) }, () => {
    const conn = new Set<string>();
    for (let i = rng.int(3); i > 0; i--) conn.add(`${rng.pick(ids)}.${rng.pick(['a', 'b', '#0', '#2', 'x.y', 'ü'])}`);
    const p: Port = { name: rng.chance(0.2) ? '' : rng.pick(['a', 'b', 'freq', 'x.y', 'ü', 'yes', '#abc']), connection: [...conn] };
    if (rng.chance(0.2)) p.description = randomText(rng);
    if (rng.chance(0.1)) p.extra = { hint: randomExtra(rng) };
    return p;
  });
}

/** Normalized attachments: trimmed non-empty files and names (any text otherwise), a known role. */
function randomAttachments(rng: Rng): Attachment[] {
  const files = ['assets/3f9a2c1be07d44aa-layout.sketch.png', 'assets/0000000000000000-x.wav', 'assets/ffffffffffffffff-日本.csv', 'not/an/asset', '../../etc/passwd', 'yes', '0x10'];
  return Array.from({ length: 1 + rng.int(3) }, () => {
    const a: Attachment = {
      file: rng.pick(files),
      name: rng.chance(0.3) ? rng.pick(['yes', 'layout sketch', '日本 🎉', 'Null', '#1', 'a: b', 'caf\u00e9', 'cafe\u0301', '0.5']) : `n${rng.int(5)}`,
      role: rng.pick(['reference', 'embed'] as const),
    };
    if (rng.chance(0.5)) a.mime = rng.pick(['image/png', 'audio/webm;codecs=opus', 'text/csv', '', 'null']);
    if (rng.chance(0.4)) a.description = randomText(rng);
    if (rng.chance(0.2)) a.extra = { size: rng.int(1000), meta: randomExtra(rng) };
    return a;
  });
}

function randomGraph(rng: Rng): GraphDoc {
  const ids = Array.from({ length: rng.int(6) }, (_, i) => `n${i}`);
  const nodes: GraphNode[] = ids.map((id) => {
    const n: GraphNode = {
      id,
      type: rng.pick(['ui/slider', 'output', 'freeform', 'subgraph', 'comment', 'audio/dac', '']),
      action: randomText(rng),
      inputs: randomPorts(rng, ids),
      outputs: randomPorts(rng, ids),
    };
    if (rng.chance(0.7)) n.position = { x: rng.int(2000) - 1000, y: rng.int(2000) - 1000 };
    if (rng.chance(0.3)) n.label = randomText(rng);
    if (rng.chance(0.2)) n.graph = rng.pick(['synth/voice', 'main']);
    for (const f of ['function', 'approach', 'deliverables', 'preconditions'] as const) {
      if (rng.chance(0.2)) n[f] = randomText(rng);
    }
    if (rng.chance(0.2)) n.size = { width: rng.int(500), height: rng.int(500) };
    if (rng.chance(0.3)) n.attachments = randomAttachments(rng);
    if (rng.chance(0.2)) n.extra = { custom: randomExtra(rng), [`more${rng.int(3)}`]: randomExtra(rng) };
    return n;
  });
  const g: GraphDoc = { description: randomText(rng), nodes };
  if (rng.chance(0.3)) g.extra = { version: rng.int(5), meta: randomExtra(rng) };
  return g;
}

describe('graph round-trip property', () => {
  it('parse(serialize(g)) deep-equals g for 300 generated graphs', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const g = randomGraph(makeRng(seed));
      const text = serializeGraphYaml(g);
      const back = parseGraphYaml(text);
      expect(back.diagnostics, `seed ${seed}\n${text}`).toEqual([]);
      expect(back.value, `seed ${seed}\n${text}`).toEqual(g);
      expect(serializeGraphYaml(back.value)).toBe(text);
    }
  });
});

// ---------------------------------------------------------------------------
// Node types
// ---------------------------------------------------------------------------

const OSC_TYPE = `description: Sine/square/saw/triangle oscillator     # one-liner for the palette (optional)
category: Audio                                       # optional, defaults from folder
color: "#7e57c2"                                      # optional header color
function: |
  Generates a periodic audio-rate signal.
approach: |
  Web Audio API OscillatorNode.
deliverables: |
  An audio source exposing \`signal\` (an AudioNode).
preconditions: |
  Audible only when connected to an audio/dac.
inputs:                       # default ports for new instances (optional)
  - name: frequency
    description: Hz, default 440
outputs:
  - name: signal
`;

describe('parseNodeTypeYaml', () => {
  it('parses the spec example', () => {
    const r = parseNodeTypeYaml(OSC_TYPE, 'audio/oscillator', 'nodes/audio/oscillator.yaml');
    expect(r.diagnostics).toEqual([]);
    expect(r.value).toEqual({
      description: 'Sine/square/saw/triangle oscillator',
      category: 'Audio',
      color: '#7e57c2',
      function: 'Generates a periodic audio-rate signal.\n',
      approach: 'Web Audio API OscillatorNode.\n',
      deliverables: 'An audio source exposing `signal` (an AudioNode).\n',
      preconditions: 'Audible only when connected to an audio/dac.\n',
      inputs: [{ name: 'frequency', description: 'Hz, default 440' }],
      outputs: [{ name: 'signal' }],
    });
  });

  it('matches the core four case-insensitively', () => {
    const r = parseNodeTypeYaml('Function: f\nAPPROACH: a\nDeliverables: d\npreConditions: p\n');
    expect(r.value).toEqual({ function: 'f', approach: 'a', deliverables: 'd', preconditions: 'p' });
  });

  it('missing core fields → ""', () => {
    expect(parseNodeTypeYaml('').value).toEqual(emptyNodeType());
    expect(parseNodeTypeYaml('description: only\n').value).toEqual({ ...emptyNodeType(), description: 'only' });
  });

  it('accepts bare-string ports and keeps unknown port keys', () => {
    const r = parseNodeTypeYaml('inputs: [a, b]\noutputs:\n  - name: o\n    type: number\n');
    expect(r.value.inputs).toEqual([{ name: 'a' }, { name: 'b' }]);
    expect(r.value.outputs).toEqual([{ name: 'o', extra: { type: 'number' } }]);
  });

  it('keeps icon and unknown keys', () => {
    const r = parseNodeTypeYaml('icon: graphic_eq\nfunction: f\nexamples: [1, 2]\n');
    expect(r.value).toEqual({ ...emptyNodeType(), function: 'f', icon: 'graphic_eq', extra: { examples: [1, 2] } });
  });

  it('reports malformed files with nodeType set, never throws', () => {
    const r = parseNodeTypeYaml('function: "oops\n', 'audio/x', 'nodes/audio/x.yaml');
    expect(r.diagnostics[0]).toMatchObject({ code: 'yaml-syntax', nodeType: 'audio/x', file: 'nodes/audio/x.yaml', source: 'yaml' });
    expect(r.diagnostics[0].graph).toBeUndefined();
    const l = parseNodeTypeYaml('- a\n- b\n');
    expect(codes(l)).toEqual(['yaml-not-a-mapping']);
    expect(l.value).toEqual(emptyNodeType());
  });

  it('null / ~ / empty port lists are omitted (no default ports), "" is an empty list', () => {
    expect('inputs' in parseNodeTypeYaml('inputs: null\noutputs:\n').value).toBe(false);
    expect('outputs' in parseNodeTypeYaml('inputs: null\noutputs:\n').value).toBe(false);
    expect(parseNodeTypeYaml('inputs: ~\n').value.inputs).toBeUndefined();
    expect(parseNodeTypeYaml('inputs: ""\n').value.inputs).toEqual([]);
    expect(parseNodeTypeYaml('inputs: []\n').value.inputs).toEqual([]);
  });

  it('reports ports that are not lists', () => {
    const r = parseNodeTypeYaml('inputs: {a: 1}\n');
    expect(r.value.inputs).toEqual([]);
    expect(codes(r)).toEqual(['yaml-invalid-ports']);
  });

  it('stringifies non-string scalars', () => {
    const r = parseNodeTypeYaml('function: 42\ncolor: 0xff00ff\n');
    expect(r.value.function).toBe('42');
    expect(r.value.color).toBe('0xff00ff');
  });
});

describe('serializeNodeTypeYaml', () => {
  it('writes the documented key order, core four always present', () => {
    const def: NodeTypeDef = {
      extra: { z: 1 },
      outputs: [{ name: 'o' }],
      inputs: [{ name: 'i', description: 'd' }],
      preconditions: '',
      deliverables: '',
      approach: '',
      function: 'f',
      icon: 'star',
      color: '#fff',
      category: 'Cat',
      description: 'desc',
    };
    expect(serializeNodeTypeYaml(def)).toBe(
      [
        'description: desc',
        'category: Cat',
        'color: "#fff"',
        'icon: star',
        'function: f',
        'approach: ""',
        'deliverables: ""',
        'preconditions: ""',
        'inputs:',
        '  - name: i',
        '    description: d',
        'outputs:',
        '  - name: o',
        'z: 1',
        '',
      ].join('\n'),
    );
  });

  it('writes an empty node type with the four core fields', () => {
    expect(serializeNodeTypeYaml(emptyNodeType())).toBe('function: ""\napproach: ""\ndeliverables: ""\npreconditions: ""\n');
  });

  it('writes multi-line core fields as block scalars', () => {
    const text = serializeNodeTypeYaml({ ...emptyNodeType(), function: 'Line one.\nLine two.\n' });
    expect(text).toContain('function: |\n  Line one.\n  Line two.\n');
  });

  it('round-trips the spec example text', () => {
    const parsed = parseNodeTypeYaml(OSC_TYPE).value;
    expect(parseNodeTypeYaml(serializeNodeTypeYaml(parsed)).value).toEqual(parsed);
  });

  it('round-trips 200 generated node types', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rng = makeRng(seed * 7919);
      const def: NodeTypeDef = {
        function: randomText(rng),
        approach: randomText(rng),
        deliverables: randomText(rng),
        preconditions: randomText(rng),
      };
      if (rng.chance(0.5)) def.description = randomText(rng);
      if (rng.chance(0.5)) def.category = randomText(rng);
      if (rng.chance(0.5)) def.color = rng.pick(['#fff', '#7e57c2', 'red', '']);
      if (rng.chance(0.3)) def.icon = randomText(rng);
      if (rng.chance(0.6)) def.inputs = Array.from({ length: rng.int(4) }, () => ({ name: randomText(rng) }));
      if (rng.chance(0.6))
        def.outputs = Array.from({ length: rng.int(4) }, () =>
          rng.chance(0.5) ? { name: randomText(rng), description: randomText(rng) } : { name: randomText(rng) },
        );
      if (rng.chance(0.3)) {
        const hint: AttachmentHint = {};
        if (rng.chance(0.7)) hint.accepts = Array.from({ length: rng.int(3) }, () => rng.pick(['audio/*', 'image/png', 'text/csv, application/json', '*/*', 'yes']));
        if (rng.chance(0.6)) hint.role = rng.pick(['reference', 'embed'] as const);
        if (rng.chance(0.5)) hint.hint = randomText(rng);
        if (rng.chance(0.2)) hint.extra = { max: rng.int(9), meta: randomExtra(rng) };
        def.attachments = hint;
      }
      if (rng.chance(0.3)) def.extra = { examples: randomExtra(rng) };
      const text = serializeNodeTypeYaml(def);
      const back = parseNodeTypeYaml(text);
      expect(back.diagnostics, text).toEqual([]);
      expect(back.value, text).toEqual(def);
    }
  });
});

// ---------------------------------------------------------------------------
// .hlg
// ---------------------------------------------------------------------------

describe('.hlg', () => {
  const SPEC_HLG = `# halugraph project marker
halugraph: 0.1.0
name: my-project
description: A reactive synth with a psychedelic visualizer
main: main
created: 2026-09-28T18:00:00.000Z
`;

  it('parses the spec example', () => {
    const r = parseHlgYaml(SPEC_HLG);
    expect(r.diagnostics).toEqual([]);
    expect(r.value).toEqual({
      halugraph: '0.1.0',
      name: 'my-project',
      description: 'A reactive synth with a psychedelic visualizer',
      main: 'main',
      created: '2026-09-28T18:00:00.000Z',
    });
  });

  it('fills defaults for missing fields', () => {
    expect(parseHlgYaml('').value).toEqual({ halugraph: '0.0.0', name: '', description: '', main: 'main' });
    expect(parseHlgYaml('name: x\nmain: null\n').value).toEqual({ halugraph: '0.0.0', name: 'x', description: '', main: 'main' });
  });

  it('stringifies version numbers with their source text', () => {
    expect(parseHlgYaml('halugraph: 1.0\n').value.halugraph).toBe('1.0');
  });

  it('keeps unknown keys and matches keys case-insensitively', () => {
    const r = parseHlgYaml('Name: p\nMAIN: entry\ntheme: dark\n');
    expect(r.value).toEqual({ halugraph: '0.0.0', name: 'p', description: '', main: 'entry', extra: { theme: 'dark' } });
  });

  it('reports malformed .hlg files with file ".hlg"', () => {
    const r = parseHlgYaml('- a\n');
    expect(r.diagnostics[0]).toMatchObject({ code: 'yaml-not-a-mapping', file: '.hlg', source: 'yaml' });
    expect(parseHlgYaml('name: "x\n').diagnostics[0]).toMatchObject({ code: 'yaml-syntax', file: '.hlg' });
  });

  it('serializes with the marker comment first and a stable key order', () => {
    const hlg: HlgFile = {
      extra: { theme: 'dark' },
      created: '2026-09-28T18:00:00.000Z',
      main: 'main',
      description: 'A reactive synth',
      name: 'my-project',
      halugraph: '0.1.0',
    };
    const text = serializeHlgYaml(hlg);
    expect(text).toBe(
      '# halugraph project marker\nhalugraph: 0.1.0\nname: my-project\ndescription: A reactive synth\nmain: main\ncreated: "2026-09-28T18:00:00.000Z"\ntheme: dark\n',
    );
    expect(parseHlgYaml(text).value).toEqual(hlg);
  });

  it('omits created when undefined', () => {
    expect(serializeHlgYaml({ halugraph: '0.1.0', name: 'n', description: '', main: 'main' })).not.toContain('created');
  });

  it('round-trips 100 generated .hlg files', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const rng = makeRng(seed * 31);
      const hlg: HlgFile = {
        halugraph: rng.pick(['0.1.0', '1.0', '2', 'yes']),
        name: randomText(rng),
        description: randomText(rng),
        main: rng.pick(['main', 'synth/voice', 'yes', '']),
      };
      if (rng.chance(0.5)) hlg.created = '2026-01-02T03:04:05.000Z';
      if (rng.chance(0.3)) hlg.extra = { x: randomExtra(rng) };
      const back = parseHlgYaml(serializeHlgYaml(hlg));
      expect(back.diagnostics).toEqual([]);
      expect(back.value).toEqual(hlg);
    }
  });
});

describe('shadowed case-variant keys (a known key written twice with different case)', () => {
  const FILE = 'description: d\nnodes:\n  - id: a\n    type: t\n    action: ""\n    label: x\n    Label: y\n    position: {x: 1, y: 2}\n    POSITION: {x: 3, y: 4}\n    inputs:\n      - name: p\n        connection: ""\n        description: first\n        Description: second\n    outputs: []\n';

  it('survive removing the winning field: the loser stays in extra instead of being promoted on reload', () => {
    const parsed = parseGraphYaml(FILE).value;
    expect(parsed.nodes[0].extra).toEqual({ Label: 'y', POSITION: { x: 3, y: 4 } });
    const node = parsed.nodes[0];
    const edited: GraphDoc = {
      ...parsed,
      nodes: [{ id: node.id, type: node.type, action: node.action, inputs: [{ name: 'p', connection: [], extra: node.inputs[0].extra }], outputs: [], extra: node.extra }],
    };
    const text = serializeGraphYaml(edited);
    const back = parseGraphYaml(text);
    expect(back.value, text).toEqual(edited);
    expect(back.diagnostics.map((d) => d.code)).toEqual(['yaml-duplicate-key', 'yaml-duplicate-key', 'yaml-duplicate-key']);
  });

  it('works for node types and .hlg too', () => {
    const def: NodeTypeDef = { ...emptyNodeType(), extra: { Color: 'red', Inputs: ['x'], ICON: 'i' } };
    expect(parseNodeTypeYaml(serializeNodeTypeYaml(def)).value).toEqual(def);
    const hlg: HlgFile = { halugraph: '0.1.0', name: 'n', description: '', main: 'main', extra: { Created: 'later' } };
    expect(parseHlgYaml(serializeHlgYaml(hlg)).value).toEqual(hlg);
  });

  it('writes no placeholder when there is no case-variant in extra', () => {
    const text = serializeGraphYaml({ description: '', nodes: [{ id: 'a', type: 't', action: '', inputs: [], outputs: [], extra: { note: 1 } }] });
    expect(text).not.toContain('null');
  });
});

describe('emptyGraph / emptyNodeType', () => {
  it('create fresh objects', () => {
    expect(emptyGraph()).toEqual({ description: '', nodes: [] });
    expect(emptyGraph('d').description).toBe('d');
    expect(emptyGraph().nodes).not.toBe(emptyGraph().nodes);
    expect(emptyNodeType()).toEqual({ function: '', approach: '', deliverables: '', preconditions: '' });
  });
});

// ---------------------------------------------------------------------------
// Attachments (M3, spec §12)
// ---------------------------------------------------------------------------

describe('attachments in graph files', () => {
  const H = '3f9a2c1be07d44aa';
  const withAttachments = (lines: string) => `nodes:\n  - id: img\n    type: media/image\n    action: ""\n    attachments:\n${lines}`;

  it('parses the spec example', () => {
    const r = parseGraphYaml(
      withAttachments(
        `      - file: assets/${H}-layout-sketch.svg\n        name: layout sketch            # display name\n        role: reference\n        mime: image/svg+xml\n        description: Two big knobs on top, the waveform below, dark background.\n`,
      ),
    );
    expect(r.diagnostics).toEqual([]);
    expect(r.value.nodes[0].attachments).toEqual([
      { file: `assets/${H}-layout-sketch.svg`, name: 'layout sketch', role: 'reference', mime: 'image/svg+xml', description: 'Two big knobs on top, the waveform below, dark background.' },
    ]);
  });

  it('a bare string item is a reference named after the file (without the hash prefix)', () => {
    const r = parseGraphYaml(withAttachments(`      - assets/${H}-shot.png\n      - " assets/${H}-shot.png "\n`));
    expect(r.diagnostics).toEqual([]);
    expect(r.value.nodes[0].attachments).toEqual([
      { file: `assets/${H}-shot.png`, name: 'shot.png', role: 'reference' },
      { file: `assets/${H}-shot.png`, name: 'shot 2.png', role: 'reference' },
    ]);
  });

  it('missing role → reference; role is case-insensitive; an unknown role warns and reads as reference', () => {
    const r = parseGraphYaml(withAttachments(`      - file: a\n      - file: b\n        role: Embed\n      - file: c\n        role: inline\n      - file: d\n        role: [x]\n`));
    expect(r.value.nodes[0].attachments!.map((a) => a.role)).toEqual(['reference', 'embed', 'reference', 'reference']);
    expect(codes(r)).toEqual(['yaml-invalid-attachment-role', 'yaml-invalid-attachment-role']);
    expect(r.diagnostics[0]).toMatchObject({ severity: 'warning', node: 'img', line: 10, source: 'yaml' });
  });

  it('diagnostics about a kept attachment name it (Diagnostic.attachment; derived names too); dropped items have none', () => {
    const r = parseGraphYaml(withAttachments(`      - file: assets/${H}-a.png\n        role: inline\n      - file: assets/${H}-b.png\n        name: Beat\n        mime: [x]\n      - name: orphan\n`));
    expect(r.diagnostics.map((d) => [d.code, d.attachment])).toEqual([
      ['yaml-invalid-attachment-role', 'a.png'],
      ['yaml-invalid-field', 'Beat'],
      ['yaml-invalid-attachment', undefined],
    ]);
  });

  it('a missing / empty name is derived from the file and made unique; explicit names are trimmed and kept (even duplicates)', () => {
    const r = parseGraphYaml(withAttachments(`      - file: assets/${H}-a.png\n        name: "  "\n      - file: assets/${H}-a.png\n      - file: x/y.png\n        name: " Same "\n      - file: z.png\n        name: same\n`));
    expect(r.diagnostics).toEqual([]);
    expect(r.value.nodes[0].attachments!.map((a) => a.name)).toEqual(['a.png', 'a 2.png', 'Same', 'same']);
  });

  it('names are read as one line (line breaks / control characters → a space), like the ops write them', () => {
    const r = parseGraphYaml(withAttachments(`      - file: assets/${H}-a.png\n        name: |\n          two\n          lines\n      - file: assets/${H}-b.png\n        name: "tab\\there"\n`));
    expect(r.diagnostics).toEqual([]);
    expect(r.value.nodes[0].attachments!.map((a) => a.name)).toEqual(['two lines', 'tab here']);
  });

  it('a derived name never takes an explicit name of a later item (no duplicate the user did not write)', () => {
    const r = parseGraphYaml(withAttachments(`      - assets/${H}-a.png\n      - file: assets/${H}-other.png\n        name: A.PNG\n      - file: assets/${H}-a.png\n`));
    expect(r.value.nodes[0].attachments!.map((a) => a.name)).toEqual(['a 2.png', 'A.PNG', 'a 3.png']);
  });

  it('an item without a file is dropped (error); so are nulls, lists and empty strings', () => {
    const r = parseGraphYaml(withAttachments(`      - name: orphan\n      - file: ""\n      - file: [a]\n      - ~\n      - [a, b]\n      - ""\n      - file: ok.png\n`));
    expect(r.value.nodes[0].attachments).toEqual([{ file: 'ok.png', name: 'ok.png', role: 'reference' }]);
    expect(codes(r)).toEqual([
      'yaml-invalid-attachment', // name only
      'yaml-invalid-attachment', // file: ""
      'yaml-invalid-field', // file: [a] (reported once, as a field of the wrong shape)
      'yaml-invalid-attachment', // ~
      'yaml-invalid-attachment', // a list
      'yaml-invalid-attachment', // ""
    ]);
    expect(r.diagnostics.map((d) => d.line)).toEqual([6, 7, 8, 9, 10, 11]);
    expect(r.diagnostics.every((d) => d.severity === 'error' && d.node === 'img')).toBe(true);
  });

  it('attachments that are not a list → yaml-invalid-attachments (ignored)', () => {
    for (const bad of ['{ file: a }', 'assets/x.png', '42']) {
      const r = parseGraphYaml(`nodes:\n  - id: n\n    attachments: ${bad}\n`);
      expect('attachments' in r.value.nodes[0], bad).toBe(false);
      expect(codes(r), bad).toEqual(['yaml-invalid-attachments']);
      expect(r.diagnostics[0]).toMatchObject({ severity: 'error', node: 'n', line: 3 });
    }
  });

  it('null / ~ / "" / [] mean no attachments (field omitted, no diagnostics)', () => {
    for (const empty of ['', '~', 'null', '""', '[]']) {
      const r = parseGraphYaml(`nodes:\n  - id: n\n    attachments: ${empty}\n`);
      expect(r.diagnostics, empty).toEqual([]);
      expect('attachments' in r.value.nodes[0], empty).toBe(false);
    }
  });

  it('keeps unknown attachment keys in extra; matches known keys case-insensitively; stringifies scalars', () => {
    const r = parseGraphYaml(withAttachments(`      - File: assets/${H}-x.wav\n        NAME: beat\n        Role: embed\n        MIME: audio/wav\n        Description: 120\n        bpm: 120\n        tags: [a, b]\n`));
    expect(r.diagnostics).toEqual([]);
    expect(r.value.nodes[0].attachments).toEqual([
      { file: `assets/${H}-x.wav`, name: 'beat', role: 'embed', mime: 'audio/wav', description: '120', extra: { bpm: 120, tags: ['a', 'b'] } },
    ]);
  });

  it('writes attachments after outputs and before extra, with the documented key order; omitted when empty', () => {
    const node: GraphNode = {
      id: 'img',
      type: 't',
      action: '',
      inputs: [],
      outputs: [],
      extra: { zeta: 1 },
      attachments: [
        { extra: { bpm: 120 }, description: 'multi\nline\n', mime: 'audio/wav', role: 'embed', name: 'yes', file: `assets/${H}-x.wav` },
        { file: `assets/${H}-y.png`, name: 'why', role: 'reference' },
      ],
    };
    expect(serializeGraphYaml({ description: '', nodes: [node] })).toBe(
      [
        'description: ""',
        'nodes:',
        '  - id: img',
        '    type: t',
        '    action: ""',
        '    inputs: []',
        '    outputs: []',
        '    attachments:',
        `      - file: assets/${H}-x.wav`,
        '        name: "yes"',
        '        role: embed',
        '        mime: audio/wav',
        '        description: |',
        '          multi',
        '          line',
        '        bpm: 120',
        `      - file: assets/${H}-y.png`,
        '        name: why',
        '        role: reference',
        '    zeta: 1',
        '',
      ].join('\n'),
    );
    expect(serializeGraphYaml({ description: '', nodes: [{ ...node, attachments: [], extra: undefined }] })).not.toContain('attachments');
  });

  it('a case-variant "Attachments" kept in extra is not promoted after the field is removed', () => {
    const r = parseGraphYaml(`nodes:\n  - id: n\n    attachments: [a.png]\n    Attachments: [b.png]\n`);
    expect(codes(r)).toEqual(['yaml-duplicate-key']);
    const node = { ...r.value.nodes[0] };
    delete node.attachments;
    const text = serializeGraphYaml({ description: '', nodes: [node] });
    expect(text).toContain('attachments: null');
    expect(parseGraphYaml(text).value.nodes[0]).toEqual(node);
  });

  it('seeded fuzz: random attachment blocks never throw and always yield well-formed attachments', () => {
    const PIECES = ['- file: a.png\n', '- b.png\n', '- ~\n', '- name: x\n', '- file: c\n  role: Embed\n', '- file: d\n  role: nope\n', '- [1]\n', '- file: e\n  extra: {x: 1}\n', '- {file: f, name: " "}\n', '- file: g\n  name: G\n', '- file: g\n  name: g\n'];
    for (let seed = 1; seed <= 150; seed++) {
      const rng = makeRng(seed);
      let block = '';
      for (let i = rng.int(8); i > 0; i--) block += rng.pick(PIECES);
      const text = `nodes:\n  - id: n\n    attachments:\n${block.replace(/^/gm, '      ')}`;
      const r = parseGraphYaml(text);
      for (const a of r.value.nodes[0]?.attachments ?? []) {
        expect(a.file, `seed ${seed}\n${text}`).toBe(a.file.trim());
        expect(a.file).not.toBe('');
        expect(a.name).toBe(a.name.trim());
        expect(a.name).not.toBe('');
        expect(['reference', 'embed']).toContain(a.role);
      }
      expect(parseGraphYaml(serializeGraphYaml(r.value)).value, `seed ${seed}`).toEqual(r.value);
    }
  });
});

describe('attachment hints in node type files', () => {
  it('parses a hint; `accepts` given as a string (comma-separated) or a list', () => {
    const r = parseNodeTypeYaml('function: f\noutputs: [signal]\nattachments:\n  accepts: "audio/*, video/webm"\n  role: embed\n  hint: The sound to play\n  max: 3\n');
    expect(r.diagnostics).toEqual([]);
    expect(r.value.attachments).toEqual({ accepts: ['audio/*', 'video/webm'], role: 'embed', hint: 'The sound to play', extra: { max: 3 } });
    const list = parseNodeTypeYaml('attachments:\n  Accepts:\n    - " text/csv "\n    - application/json\n    - ""\n  ROLE: Reference\n');
    expect(list.diagnostics).toEqual([]);
    expect(list.value.attachments).toEqual({ accepts: ['text/csv', 'application/json'], role: 'reference' });
  });

  it('null / missing → omitted; {} and "" are an empty hint / empty accepts', () => {
    expect('attachments' in parseNodeTypeYaml('attachments: ~\n').value).toBe(false);
    expect('attachments' in parseNodeTypeYaml('function: f\n').value).toBe(false);
    expect(parseNodeTypeYaml('attachments: {}\n').value.attachments).toEqual({});
    expect(parseNodeTypeYaml('attachments:\n  accepts: ""\n').value.attachments).toEqual({ accepts: [] });
    expect(parseNodeTypeYaml('attachments:\n  accepts: ~\n').value.attachments).toEqual({});
  });

  it('reports malformed hints and keeps what it can', () => {
    const notMap = parseNodeTypeYaml('attachments: [audio/*]\n', 'media/audio');
    expect(codes(notMap)).toEqual(['yaml-invalid-attachment-hint']);
    expect(notMap.diagnostics[0]).toMatchObject({ severity: 'error', nodeType: 'media/audio', line: 1 });
    expect('attachments' in notMap.value).toBe(false);
    const badAccepts = parseNodeTypeYaml('attachments:\n  accepts: {a: 1}\n  role: embed\n');
    expect(codes(badAccepts)).toEqual(['yaml-invalid-attachment-hint']);
    expect(badAccepts.value.attachments).toEqual({ role: 'embed' });
    const badItem = parseNodeTypeYaml('attachments:\n  accepts: [audio/*, [x], {y: 1}]\n');
    expect(codes(badItem)).toEqual(['yaml-invalid-attachment-hint', 'yaml-invalid-attachment-hint']);
    expect(badItem.value.attachments).toEqual({ accepts: ['audio/*'] });
    const badRole = parseNodeTypeYaml('attachments:\n  role: inline\n');
    expect(codes(badRole)).toEqual(['yaml-invalid-attachment-role']);
    expect(badRole.diagnostics[0].severity).toBe('warning');
    expect(badRole.value.attachments).toEqual({});
  });

  it('writes the hint after outputs and before extra (accepts, role, hint, then extra)', () => {
    const def: NodeTypeDef = { ...emptyNodeType(), function: 'f', outputs: [{ name: 'o' }], extra: { z: 1 }, attachments: { extra: { max: 3 }, hint: 'The sound', role: 'embed', accepts: ['audio/*'] } };
    expect(serializeNodeTypeYaml(def)).toBe(
      ['function: f', 'approach: ""', 'deliverables: ""', 'preconditions: ""', 'outputs:', '  - name: o', 'attachments:', '  accepts:', '    - audio/*', '  role: embed', '  hint: The sound', '  max: 3', 'z: 1', ''].join('\n'),
    );
    expect(parseNodeTypeYaml(serializeNodeTypeYaml({ ...emptyNodeType(), attachments: {} })).value).toEqual({ ...emptyNodeType(), attachments: {} });
  });
});
