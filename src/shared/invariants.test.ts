/**
 * Property test: seeded random graphs + random op sequences. After EVERY op:
 *  - links are symmetric, node ids unique, no duplicate link strings in a port
 *  - no op adds a dangling link (the count never grows; dangling links seeded at the start may come alive
 *    when a node / port with their name appears, and must then become real, symmetric wires)
 *  - the graph is canonical (normalizeGraph returns it unchanged)
 *  - the validator agrees: no asymmetric-link, and one unresolvable-link diagnostic per dangling link
 *  - serialize → parse round-trips to a deep-equal graph
 *  - the input graph was not mutated (it is deep-frozen), and a no-op returns the same reference
 */
import {
  addNode,
  addPort,
  connect,
  copyNodes,
  createNode,
  disconnect,
  disconnectPort,
  extractSubgraph,
  getEdges,
  graphInterface,
  moveConnections,
  moveNodes,
  movePort,
  normalizeGraph,
  pasteNodes,
  reconnectEdge,
  removeEdges,
  removeNodes,
  removePort,
  renameGraphReferences,
  renameNode,
  renamePort,
  renameTypeReferences,
  syncSubgraphPorts,
  updateNode,
} from './graph';
import { addDescribedPort, addWiredPort, editPort, generatedPortSpec, setPortDescription, type NewPortWire } from './customPorts';
import { addAttachments, moveAttachment, removeAttachment, updateAttachment } from './attachments';
import type { Attachment, GraphDoc, GraphInterface, NodeTypeDef, PortRef, Side } from './types';
import { parseGraphYaml, serializeGraphYaml } from './yaml';
import { deepEqual } from './util';
import { validateGraph } from './validate';
import { parseLink } from './links';
import { danglingLinks, deepFreeze, invariantProblems, makeRng, resolveRaw, type Rng } from './testHelpers';

const SEEDS = 25;
const OPS_PER_SEED = 100;

const DEFS: Record<string, NodeTypeDef> = {
  'ui/slider': { function: 'f', approach: '', deliverables: '', preconditions: '', inputs: [{ name: 'min' }, { name: 'max' }], outputs: [{ name: 'value' }, { name: 'element' }] },
  'audio/oscillator': { function: 'f', approach: '', deliverables: '', preconditions: '', inputs: [{ name: 'frequency' }, { name: '' }], outputs: [{ name: 'signal' }] },
  'audio/mixer': { function: 'f', approach: '', deliverables: '', preconditions: '', inputs: [{ name: '' }, { name: '' }, { name: 'a' }], outputs: [{ name: '' }, { name: 'x.y' }] },
  output: { function: 'f', approach: '', deliverables: '', preconditions: '', inputs: [{ name: 'content' }, { name: 'title' }], outputs: [] },
};
const TYPES = [...Object.keys(DEFS), 'graph-input', 'graph-output', 'freeform', 'comment', 'subgraph'];
const PORT_NAMES = ['', '', 'a', 'b', 'value', 'x.y', '#abc', '#1', ' padded ', 'ü', 'a'];
/** Ids for renames / odd additions; "ghost" and "zz_ghost" are named by the seeded dangling links. */
const ID_POOL = ['a', 'b', 'osc9', 'renamed', 'n_1', 'z-z', '1bad', '', 'has.dot', 'ghost', 'zz_ghost', '__proto__'];
const TEXTS = ['', 'do it', 'multi\nline\n', 'yes', '#x', ' lead', '日本 🎉'];
const DANGLING = ['ghost.a', 'ghost.#1', 'zz_ghost.value', 'ghost.in', 'ghost.out'];
/** Attachment names (case variants, padding, unicode, an unknown one) and files for the attachment ops. */
const ATT_NAMES = ['layout', 'Layout', ' beat ', 'beat.wav', 'Beat.WAV', '日本', '', 'nope', '__proto__', 'caf\u00e9', 'CAFE\u0301', 'two\nlines', 'tab\there', '\u2028'];
const ATT_FILES = ['assets/3f9a2c1be07d44aa-layout.sketch.png', 'assets/0000000000000000-beat.wav', 'not/an/asset.png'];

function randomAttachment(rng: Rng): Attachment {
  const a: Attachment = { file: rng.pick(ATT_FILES), name: rng.pick(ATT_NAMES), role: rng.pick(['reference', 'embed'] as const) };
  if (rng.chance(0.5)) a.mime = rng.pick(['image/png', 'audio/wav']);
  if (rng.chance(0.3)) a.description = rng.pick(TEXTS);
  return a;
}

/** A node id to edit attachments on: usually one that has some, sometimes any / an unknown one. */
function attachmentTarget(rng: Rng, g: GraphDoc): string {
  const holders = g.nodes.filter((n) => n.attachments?.length);
  if (holders.length && rng.chance(0.8)) return rng.pick(holders).id;
  return rng.pick([...g.nodes.map((n) => n.id), 'nope']);
}

/** An attachment name on `id` (any case), or a random one. */
function attachmentName(rng: Rng, g: GraphDoc, id: string): string {
  const names = g.nodes.find((n) => n.id === id)?.attachments?.map((a) => a.name) ?? [];
  if (names.length && rng.chance(0.8)) {
    const name = rng.pick(names);
    return rng.chance(0.2) ? name.toUpperCase() : name;
  }
  return rng.pick(ATT_NAMES);
}

/** Port parts of dangling links seeded against EXISTING nodes (ports with these names / indices may appear later). */
const FUTURE_PORTS = ['b', 'value', 'x.y', '#abc', 'ü', '#3', '#5', 'a'];

function allPorts(g: GraphDoc, side?: Side): PortRef[] {
  const refs: PortRef[] = [];
  for (const n of g.nodes) {
    for (const s of side ? [side] : (['input', 'output'] as Side[])) {
      (s === 'input' ? n.inputs : n.outputs).forEach((_, index) => refs.push({ node: n.id, side: s, index }));
    }
  }
  return refs;
}

function randomPort(rng: Rng, g: GraphDoc, side?: Side): PortRef {
  const ports = allPorts(g, side);
  if (ports.length === 0 || rng.chance(0.05)) return { node: rng.pick(['nope', g.nodes[0]?.id ?? 'x']), side: side ?? 'input', index: rng.int(4) };
  return rng.pick(ports);
}

function portOf(g: GraphDoc, p: PortRef) {
  const node = g.nodes.find((n) => n.id === p.node)!;
  return (p.side === 'input' ? node.inputs : node.outputs)[p.index];
}

function randomIds(rng: Rng, g: GraphDoc): string[] {
  const ids = g.nodes.map((n) => n.id).filter(() => rng.chance(0.3));
  if (rng.chance(0.1)) ids.push('nope');
  return ids;
}

function randomIface(rng: Rng): GraphInterface {
  const names = () => Array.from({ length: rng.int(4) }, () => ({ name: rng.pick(PORT_NAMES) }));
  return { inputs: names(), outputs: names() };
}

function intPos(rng: Rng) {
  return { x: rng.int(2000) - 1000, y: rng.int(2000) - 1000 };
}

type Op = { name: string; run: (g: GraphDoc) => GraphDoc };

/** Parsed dangling links: which node / port they name and which side the NAMED port must be on. */
function danglingTargets(g: GraphDoc) {
  const out: { node: string; side: Side; name?: string; index?: number }[] = [];
  for (const n of g.nodes) {
    for (const side of ['input', 'output'] as Side[]) {
      for (const port of side === 'input' ? n.inputs : n.outputs) {
        for (const link of port.connection) {
          const parsed = parseLink(link);
          if (!parsed || resolveRaw(g, link, side)) continue;
          const peerSide: Side = side === 'input' ? 'output' : 'input';
          out.push(parsed.port.kind === 'name' ? { node: parsed.node, side: peerSide, name: parsed.port.name } : { node: parsed.node, side: peerSide, index: parsed.port.index });
        }
      }
    }
  }
  return out;
}

/** Make a dangling link resolve: rename / add the node it names, or add / rename the port it names. */
function revive(rng: Rng, x: GraphDoc): GraphDoc {
  const targets = danglingTargets(x);
  if (!targets.length) return x;
  const t = rng.pick(targets);
  const node = x.nodes.find((n) => n.id === t.node);
  const wanted = t.index !== undefined ? t.index + 1 : 1;
  if (!node) {
    if (x.nodes.length && rng.chance(0.5)) return renameNode(x, rng.pick(x.nodes).id, t.node);
    const names = Array.from({ length: Math.min(wanted, 6) }, (_, i) => (i === 0 && t.name !== undefined ? t.name : ''));
    const ports = names.map((name) => ({ name, connection: [] }));
    return addNode(x, { id: t.node, type: 'freeform', action: '', inputs: t.side === 'input' ? ports : [], outputs: t.side === 'output' ? ports : [] });
  }
  const len = (t.side === 'input' ? node.inputs : node.outputs).length;
  if (t.name !== undefined) {
    return len && rng.chance(0.5) ? renamePort(x, t.node, t.side, rng.int(len), t.name) : addPort(x, t.node, t.side, t.name, rng.int(len + 1));
  }
  let g = x;
  for (let i = len; i < Math.min(wanted, len + 6); i++) g = addPort(g, t.node, t.side, rng.pick(['', 'p']), rng.int(i + 1));
  return g;
}

function randomOp(rng: Rng, extracted: { child: GraphDoc; maxDangling: number }[]): Op {
  const ops: Op[] = [
    {
      name: 'addNode',
      run: (x) => {
        const type = rng.pick(TYPES);
        const node = createNode(type, DEFS[type], {
          existingIds: x.nodes.map((n) => n.id),
          position: intPos(rng),
          graph: type === 'subgraph' ? 'lib/voice' : undefined,
          graphInterface: type === 'subgraph' ? randomIface(rng) : undefined,
        });
        return addNode(x, rng.chance(0.05) ? { ...node, id: rng.pick(ID_POOL) } : node);
      },
    },
    { name: 'removeNodes', run: (x) => removeNodes(x, randomIds(rng, x)) },
    { name: 'updateNode', run: (x) => updateNode(x, rng.pick([...x.nodes.map((n) => n.id), 'nope']), rng.chance(0.5) ? { action: rng.pick(TEXTS) } : { label: rng.chance(0.5) ? undefined : rng.pick(TEXTS) }) },
    { name: 'moveNodes', run: (x) => moveNodes(x, Object.fromEntries(randomIds(rng, x).map((id) => [id, intPos(rng)]))) },
    { name: 'renameNode', run: (x) => renameNode(x, rng.pick([...x.nodes.map((n) => n.id), 'nope']), rng.pick(ID_POOL)) },
    {
      name: 'connect',
      run: (x) => {
        const from = randomPort(rng, x, 'output');
        const to = randomPort(rng, x, 'input');
        return connect(x, from, to);
      },
    },
    {
      name: 'disconnect',
      run: (x) => {
        const edges = getEdges(x);
        if (edges.length && rng.chance(0.8)) {
          const e = rng.pick(edges);
          return disconnect(x, e.source, e.target);
        }
        return disconnect(x, randomPort(rng, x, 'output'), randomPort(rng, x, 'input'));
      },
    },
    { name: 'removeEdges', run: (x) => removeEdges(x, [...getEdges(x).filter(() => rng.chance(0.3)).map((e) => e.id), 'garbage']) },
    { name: 'disconnectPort', run: (x) => disconnectPort(x, randomPort(rng, x)) },
    {
      name: 'moveConnections',
      run: (x) => {
        const from = randomPort(rng, x);
        const to = rng.chance(0.9) ? randomPort(rng, x, from.side) : randomPort(rng, x);
        return moveConnections(x, from, to);
      },
    },
    {
      name: 'reconnectEdge',
      run: (x) => {
        const edges = getEdges(x);
        if (!edges.length) return x;
        const side: Side = rng.chance(0.5) ? 'input' : 'output';
        return reconnectEdge(x, rng.pick(edges), randomPort(rng, x, side));
      },
    },
    {
      name: 'addPort',
      run: (x) => {
        const p = randomPort(rng, x);
        const n = x.nodes.find((m) => m.id === p.node);
        const len = n ? (p.side === 'input' ? n.inputs : n.outputs).length : 0;
        return addPort(x, p.node, p.side, rng.pick(PORT_NAMES), rng.chance(0.3) ? undefined : rng.int(len + 3) - 1);
      },
    },
    { name: 'removePort', run: (x) => { const p = randomPort(rng, x); return removePort(x, p.node, p.side, p.index); } },
    { name: 'renamePort', run: (x) => { const p = randomPort(rng, x); return renamePort(x, p.node, p.side, p.index, rng.pick(PORT_NAMES)); } },
    { name: 'movePort', run: (x) => { const p = randomPort(rng, x); return movePort(x, p.node, p.side, p.index, rng.int(5)); } },
    { name: 'normalizeGraph', run: (x) => normalizeGraph(x) },
    {
      // damage a copy (drop one side of a link, respell a link as #index, or duplicate one) and repair it
      name: 'repair',
      run: (x) => {
        const damaged = JSON.parse(JSON.stringify(x)) as GraphDoc;
        const ports = allPorts(damaged).filter((p) => portOf(damaged, p).connection.length > 0);
        if (!ports.length) return x;
        const port = portOf(damaged, rng.pick(ports));
        const i = rng.int(port.connection.length);
        const kind = rng.int(3);
        if (kind === 0) port.connection.splice(i, 1);
        else if (kind === 1) port.connection.push(port.connection[i]);
        else {
          const [node] = port.connection[i].split('.');
          const peer = damaged.nodes.find((n) => n.id === node);
          if (peer) port.connection[i] = `${node}.#0`;
        }
        const repaired = normalizeGraph(damaged);
        return deepEqual(repaired, x) ? x : repaired;
      },
    },
    { name: 'syncSubgraphPorts', run: (x) => syncSubgraphPorts(x, rng.pick([...x.nodes.map((n) => n.id), 'nope']), randomIface(rng)) },
    { name: 'paste', run: (x) => pasteNodes(x, copyNodes(x, randomIds(rng, x)), intPos(rng)).graph },
    {
      name: 'extractSubgraph',
      run: (x) => {
        const r = extractSubgraph(x, randomIds(rng, x), rng.pick(['lib/voice', 'sub', 'bad name']));
        if (r.parent !== x) {
          extracted.push({ child: r.child, maxDangling: danglingLinks(x).length });
          expect(syncSubgraphPorts(r.parent, r.subgraphNodeId, graphInterface(r.child))).toBe(r.parent);
        }
        return r.parent;
      },
    },
    { name: 'reviveDangling', run: (x) => revive(rng, x) },
    { name: 'renameTypeReferences', run: (x) => renameTypeReferences(x, rng.pick(TYPES), rng.pick(TYPES)) },
    // custom ports (spec §7.3): the canvas `+` handle
    {
      name: 'addDescribedPort',
      run: (x) => {
        const p = randomPort(rng, x);
        return addDescribedPort(x, p.node, p.side, { name: rng.pick(PORT_NAMES), ...(rng.chance(0.5) ? { description: rng.pick(TEXTS) } : {}) });
      },
    },
    {
      name: 'editPort',
      run: (x) => {
        const p = randomPort(rng, x);
        return editPort(x, p.node, p.side, p.index, { ...(rng.chance(0.6) ? { name: rng.pick(PORT_NAMES) } : {}), ...(rng.chance(0.6) ? { description: rng.pick(TEXTS) } : {}) });
      },
    },
    { name: 'setPortDescription', run: (x) => { const p = randomPort(rng, x); return setPortDescription(x, p.node, p.side, p.index, rng.pick(TEXTS)); } },
    {
      name: 'addWiredPort',
      run: (x) => {
        if (!x.nodes.length) return x;
        const target = rng.pick([...x.nodes.map((n) => n.id), 'nope']);
        const side: Side = rng.chance(0.5) ? 'input' : 'output';
        const edges = getEdges(x);
        const kind = rng.int(3);
        const wire: NewPortWire =
          kind === 0 || !edges.length
            ? { kind: 'connect', peer: randomPort(rng, x, side === 'input' ? 'output' : 'input') }
            : kind === 1
              ? { kind: 'reconnect', edge: rng.pick(edges) }
              : { kind: 'move', from: randomPort(rng, x, rng.chance(0.9) ? side : undefined) };
        const spec = generatedPortSpec(x, target, side, wire, (n) => DEFS[n.type]) ?? { name: rng.pick(PORT_NAMES) };
        return addWiredPort(x, target, side, spec, wire);
      },
    },
    { name: 'renameGraphReferences', run: (x) => renameGraphReferences(x, 'lib/voice', rng.pick(['lib/voice2', 'lib/voice'])) },
    // attachments (spec §12)
    {
      name: 'addAttachments',
      run: (x) => addAttachments(x, rng.pick([...x.nodes.map((n) => n.id), 'nope']), Array.from({ length: rng.int(3) }, () => randomAttachment(rng))),
    },
    {
      name: 'updateAttachment',
      run: (x) => {
        const id = attachmentTarget(rng, x);
        const patch: Partial<Attachment> = {};
        if (rng.chance(0.4)) patch.name = rng.pick(ATT_NAMES);
        if (rng.chance(0.4)) patch.role = rng.pick(['reference', 'embed'] as const);
        if (rng.chance(0.3)) patch.description = rng.pick([...TEXTS, undefined as unknown as string]);
        if (rng.chance(0.2)) patch.file = rng.pick(ATT_FILES);
        return updateAttachment(x, id, attachmentName(rng, x, id), patch);
      },
    },
    { name: 'removeAttachment', run: (x) => { const id = attachmentTarget(rng, x); return removeAttachment(x, id, attachmentName(rng, x, id)); } },
    { name: 'moveAttachment', run: (x) => { const id = attachmentTarget(rng, x); return moveAttachment(x, id, attachmentName(rng, x, id), rng.int(4) - 1); } },
  ];
  return rng.pick(ops);
}

/**
 * A random starting graph built with the ops themselves, plus seeded dangling links: to missing nodes
 * (DANGLING) and to not-yet-existing ports of existing nodes (FUTURE_PORTS).
 */
function startGraph(rng: Rng): GraphDoc {
  let g: GraphDoc = { description: 'random', nodes: [] };
  const count = 2 + rng.int(6);
  for (let i = 0; i < count; i++) {
    const type = rng.pick(Object.keys(DEFS));
    g = addNode(g, createNode(type, DEFS[type], { existingIds: g.nodes.map((n) => n.id), position: intPos(rng) }));
  }
  for (let i = rng.int(8); i > 0; i--) g = connect(g, randomPort(rng, g, 'output'), randomPort(rng, g, 'input'));
  const withDangling = JSON.parse(JSON.stringify(g)) as GraphDoc;
  const seed = (link: string, p: PortRef) => {
    if (resolveRaw(withDangling, link, p.side)) return; // must really dangle
    const node = withDangling.nodes.find((n) => n.id === p.node)!;
    const port = (p.side === 'input' ? node.inputs : node.outputs)[p.index];
    if (!port.connection.includes(link)) port.connection.push(link);
  };
  for (const link of DANGLING) {
    const ports = allPorts(withDangling);
    if (ports.length && rng.chance(0.7)) seed(link, rng.pick(ports));
  }
  for (let i = rng.int(4); i > 0; i--) {
    const ports = allPorts(withDangling);
    if (ports.length) seed(`${rng.pick(withDangling.nodes).id}.${rng.pick(FUTURE_PORTS)}`, rng.pick(ports));
  }
  return withDangling;
}

/** Links the validator reports as unresolvable (one diagnostic per link occurrence). */
const UNRESOLVED_CODES = ['malformed-link', 'dangling-link', 'wrong-direction'];

/**
 * Attachment lists are never empty; names are one trimmed line, non-empty and unique per node the way the app
 * runtime's ctx.attachment matches them (trimmed, NFC, case-insensitive).
 */
function attachmentProblems(g: GraphDoc): string[] {
  const problems: string[] = [];
  for (const n of g.nodes) {
    if (!('attachments' in n)) continue;
    if (!n.attachments?.length) problems.push(`${n.id}: empty attachments list`);
    const keys = (n.attachments ?? []).map((a) => a.name.trim().normalize('NFC').toLowerCase());
    if (new Set(keys).size !== keys.length) problems.push(`${n.id}: duplicate attachment names ${JSON.stringify(keys)}`);
    // eslint-disable-next-line no-control-regex
    for (const a of n.attachments ?? []) if (a.name !== a.name.trim() || a.name === '' || /[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(a.name) || a.file === '') problems.push(`${n.id}: bad attachment ${JSON.stringify(a)}`);
  }
  return problems;
}

function check(g: GraphDoc, context: string, maxDangling: number): void {
  expect(invariantProblems(g), context).toEqual([]);
  expect(attachmentProblems(g), context).toEqual([]);
  const dangling = danglingLinks(g);
  expect(dangling.length, `${context}: new dangling links ${JSON.stringify(dangling)}`).toBeLessThanOrEqual(maxDangling);
  // every op leaves the graph canonical: normalizing it again changes nothing
  expect(normalizeGraph(g), `${context}: not normalized`).toBe(g);
  const diagnostics = validateGraph(g, 'g', { graphs: {}, nodeTypes: DEFS });
  expect(diagnostics.filter((d) => d.code === 'asymmetric-link'), context).toEqual([]);
  expect(diagnostics.filter((d) => UNRESOLVED_CODES.includes(d.code)).length, `${context}: validator vs dangling links`).toBe(dangling.length);
  const text = serializeGraphYaml(g);
  const back = parseGraphYaml(text);
  expect(back.diagnostics, context).toEqual([]);
  expect(back.value, `${context}\n${text}`).toEqual(g);
}

describe('graph op invariants (seeded random sequences)', () => {
  it(`hold after every op for ${SEEDS} seeds × ${OPS_PER_SEED} ops`, () => {
    const stats = new Map<string, { runs: number; changed: number }>();
    let total = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rng = makeRng(seed * 104729);
      let g = startGraph(rng);
      check(g, `seed ${seed} start`, danglingLinks(g).length);
      const extracted: { child: GraphDoc; maxDangling: number }[] = [];
      for (let i = 0; i < OPS_PER_SEED; i++) {
        const before = deepFreeze(g);
        const snapshot = JSON.stringify(before);
        const op = randomOp(rng, extracted);
        const next = op.run(before);
        const context = `seed ${seed} op #${i} ${op.name}`;
        expect(JSON.stringify(before), context).toBe(snapshot);
        if (deepEqual(next, before)) expect(next, `${context}: a no-op must return the same reference`).toBe(before);
        check(next, context, danglingLinks(before).length);
        const s = stats.get(op.name) ?? { runs: 0, changed: 0 };
        s.runs++;
        if (next !== before) s.changed++;
        stats.set(op.name, s);
        total++;
        g = next;
      }
      for (const { child, maxDangling } of extracted) check(child, `seed ${seed} extracted child`, maxDangling);
    }
    expect(total).toBeGreaterThanOrEqual(2000);
    // every op kind must have been exercised AND must have really changed a graph at least once
    for (const [name, s] of stats) {
      if (name === 'normalizeGraph') expect(s.changed, 'ops must leave graphs normalized').toBe(0);
      else expect(s.changed, `${name} never changed anything`).toBeGreaterThan(0);
    }
    expect(stats.size).toBe(31);
  });
});

describe('robustness on hand-edited, non-canonical graphs', () => {
  const IDS = ['a', 'b', 'c', 'a', 'x-1', '1bad', '', 'has.dot', '__proto__'];
  const NAMES = ['', 'a', 'b', ' a ', '#1', '#abc', 'x.y', 'a'];

  function messyGraph(rng: Rng): GraphDoc {
    const link = () => `${rng.pick(IDS)}${rng.pick(['.', '.', '', '..'])}${rng.pick([...NAMES, '#0', '#9'])}`;
    const ports = () => Array.from({ length: rng.int(4) }, () => ({ name: rng.pick(NAMES), connection: Array.from({ length: rng.int(4) }, link) }));
    return {
      description: '',
      nodes: Array.from({ length: 1 + rng.int(5) }, () => ({
        id: rng.pick(IDS),
        type: rng.pick(['t', 'subgraph', 'graph-input', 'graph-output', 'output', '']),
        action: '',
        ...(rng.chance(0.5) ? { graph: rng.pick(['g', 'main']) } : {}),
        ...(rng.chance(0.4)
          ? { attachments: Array.from({ length: rng.int(4) }, () => ({ file: rng.pick(['assets/0000000000000000-a.png', '../../etc/passwd', '', ' x ']), name: rng.pick(NAMES), role: rng.pick(['embed', 'reference'] as const) })) }
          : {}),
        inputs: ports(),
        outputs: ports(),
      })),
    };
  }

  it('no op, query, validation or resolution throws or mutates its input (duplicate ids, one-sided / malformed / dangling links)', () => {
    const rng = makeRng(77);
    const sides: Side[] = ['input', 'output'];
    for (let i = 0; i < 3000; i++) {
      const g = deepFreeze(messyGraph(rng));
      const snapshot = JSON.stringify(g);
      const ref = (): PortRef => ({ node: rng.pick(IDS), side: rng.pick(sides), index: rng.int(4) - 1 });
      const ops: [string, () => unknown][] = [
        ['addNode', () => addNode(g, { id: rng.pick(IDS), type: 't', action: '', inputs: [{ name: 'a', connection: ['b.a', 'a.#0'] }], outputs: [] })],
        ['removeNodes', () => removeNodes(g, [rng.pick(IDS)])],
        ['renameNode', () => renameNode(g, rng.pick(IDS), rng.pick(['z', 'a', 'b']))],
        ['connect', () => connect(g, ref(), ref())],
        ['disconnect', () => disconnect(g, ref(), ref())],
        ['removeEdges', () => removeEdges(g, getEdges(g).map((e) => e.id))],
        ['disconnectPort', () => disconnectPort(g, ref())],
        ['moveConnections', () => { const a = ref(); return moveConnections(g, a, { ...ref(), side: a.side }); }],
        ['reconnectEdge', () => { const e = getEdges(g); return e.length ? reconnectEdge(g, rng.pick(e), ref()) : g; }],
        ['addPort', () => addPort(g, rng.pick(IDS), rng.pick(sides), rng.pick(NAMES), rng.int(5) - 1)],
        ['removePort', () => removePort(g, rng.pick(IDS), rng.pick(sides), rng.int(4))],
        ['renamePort', () => renamePort(g, rng.pick(IDS), rng.pick(sides), rng.int(4), rng.pick(NAMES))],
        ['movePort', () => movePort(g, rng.pick(IDS), rng.pick(sides), rng.int(4), rng.int(4))],
        ['normalizeGraph', () => normalizeGraph(g)],
        ['syncSubgraphPorts', () => syncSubgraphPorts(g, rng.pick(IDS), randomIface(rng))],
        ['copy/paste', () => pasteNodes(g, copyNodes(g, [rng.pick(IDS), rng.pick(IDS)]), intPos(rng))],
        ['extractSubgraph', () => extractSubgraph(g, [rng.pick(IDS), rng.pick(IDS)], 'sub')],
        ['addDescribedPort', () => addDescribedPort(g, rng.pick(IDS), rng.pick(sides), { name: rng.pick(NAMES), description: rng.pick(NAMES) })],
        ['editPort', () => editPort(g, rng.pick(IDS), rng.pick(sides), rng.int(4), { name: rng.pick(NAMES), description: rng.pick(NAMES) })],
        [
          'addWiredPort',
          () => {
            const side = rng.pick(sides);
            const e = getEdges(g);
            const wire: NewPortWire = e.length && rng.chance(0.5) ? { kind: 'reconnect', edge: rng.pick(e) } : rng.chance(0.5) ? { kind: 'move', from: { ...ref(), side } } : { kind: 'connect', peer: ref() };
            const spec = generatedPortSpec(g, rng.pick(IDS), side, wire, () => undefined);
            return addWiredPort(g, rng.pick(IDS), side, spec ?? { name: 'x' }, wire);
          },
        ],
        ['addAttachments', () => addAttachments(g, rng.pick(IDS), [{ file: rng.pick(['assets/0000000000000000-a.png', '', '../x']), name: rng.pick(NAMES), role: 'embed' }])],
        ['updateAttachment', () => updateAttachment(g, rng.pick(IDS), rng.pick(NAMES), { name: rng.pick(NAMES), role: rng.pick(['embed', 'x'] as 'embed'[]), description: rng.pick(NAMES) })],
        ['removeAttachment', () => removeAttachment(g, rng.pick(IDS), rng.pick(NAMES))],
        ['moveAttachment', () => moveAttachment(g, rng.pick(IDS), rng.pick(NAMES), rng.int(4) - 1)],
        ['graphInterface', () => graphInterface(g)],
        ['validateGraph', () => validateGraph(g, 'main', { graphs: { main: g, g }, nodeTypes: DEFS, main: 'main' })],
        ['serialize/parse', () => parseGraphYaml(serializeGraphYaml(g))],
      ];
      const [name, op] = rng.pick(ops);
      expect(op, `#${i} ${name} on ${snapshot}`).not.toThrow();
      expect(JSON.stringify(g), `#${i} ${name} mutated its input`).toBe(snapshot);
    }
  });
});
