/**
 * Final integration check of what `halugraph init` seeds, against the REAL shared model library
 * (src/shared) and against docs/spec.md itself.
 *
 * The template is first seeded into a temp project exactly as spec §2 describes (`_` segments become
 * dots, placeholders substituted in text files), into a path with spaces and unicode. Then the files
 * are loaded the way the server does (names from paths, `.yml`/`.yaml`, dotfiles ignored) and checked:
 *
 *  - zero YAML diagnostics for every graph, node type and `.hlg`;
 *  - `validateProject` → zero errors, and warnings/infos exactly the ALLOWED list below (each with a reason);
 *  - canonical form: `serialize(parse(x)) === x` (the first save produces no noisy diff), links normalized;
 *  - `resolveProjectGraph` works for every graph (what `graph NAME --resolved` hands the compiler agent);
 *  - poly-synth's subgraph nodes carry exactly `graphInterface(examples/lib/voice)`;
 *  - instances carry the ports the editor would give a fresh node of that type;
 *  - the node library and the documented client commands match the tables in docs/spec.md (§3.4, §4,
 *    §4.3, §6.1) — parsed from the spec, not from a hand-written mirror.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createNode,
  entityNameFromRelPath,
  findSubgraphCycles,
  getEdges,
  graphInterface,
  graphUsers,
  isValidEntityName,
  normalizeGraph,
  parseGraphYaml,
  parseNodeTypeYaml,
  parseHlgYaml,
  resolveGraph,
  resolveProjectGraph,
  serializeGraphYaml,
  serializeNodeTypeYaml,
  serializeHlgYaml,
  syncSubgraphPorts,
  typesUsedBy,
  validateGraph,
  validateNodeType,
  validateProject,
} from '../src/shared/index';
import { acceptsMime, assetFileName, defaultAttachmentRole, isAssetPath, nodeTypeForMime, referencedAssets, unusedAssets } from '../src/shared/attachments';
import { SPECIAL_TYPES, type AssetInfo, type Diagnostic, type GraphDoc, type NodeTypeDef, type ProjectContext, type HlgFile } from '../src/shared/types';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.join(HERE, 'project');
const SPEC = fs.readFileSync(path.join(HERE, '..', 'docs', 'spec.md'), 'utf8');

// ---------------------------------------------------------------------------
// Allowed validator findings on the seeded project. Everything else (any error, any other warning or
// info) fails the test. Prefer fixing content over growing this list; every entry needs a reason.
// ---------------------------------------------------------------------------

interface AllowedFinding {
  severity: Diagnostic['severity'];
  code: string;
  graph: string;
  node: string;
  reason: string;
}

const ALLOWED: AllowedFinding[] = [
  {
    severity: 'warning',
    code: 'unconnected-output-node',
    graph: 'main',
    node: 'app',
    reason:
      'spec §4.3 seeds main as an App (output) node plus a "Start here" comment and nothing else; wiring the ' +
      'first element into its content is the artist\'s first step (tutorial, spec §7.8 step 7). The App\'s ' +
      'action describes a placeholder page, so main still compiles.',
  },
];

// ---------------------------------------------------------------------------
// Seeding (spec §2), simulated
// ---------------------------------------------------------------------------

type Placeholders = Record<'PROJECT_NAME' | 'PROJECT_DESCRIPTION' | 'HALUGRAPH_VERSION' | 'CREATED', string>;

const SAMPLE: Placeholders = {
  PROJECT_NAME: 'Kλang — "wobbly" synth: #1',
  PROJECT_DESCRIPTION: 'A reactive synth with a psychedelic visualizer ✨ (yes: really)',
  HALUGRAPH_VERSION: '0.1.0',
  CREATED: '2026-09-28T18:00:00.000Z',
};

/** Awkward values that must not change graph or node files (they get substitution too: .yml/.yaml). */
const AWKWARD: Placeholders[] = [
  SAMPLE,
  { PROJECT_NAME: '{{CREATED}}', PROJECT_DESCRIPTION: '$& $1 $$', HALUGRAPH_VERSION: '9.9.9-beta', CREATED: '' },
  { PROJECT_NAME: '', PROJECT_DESCRIPTION: 'x'.repeat(2000), HALUGRAPH_VERSION: '0.1.0', CREATED: 'yes' },
];

/** Relative template paths (forward slashes), tools/** included — init copies everything. */
function templateFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else out.push(path.relative(TEMPLATE, abs).split(path.sep).join('/'));
    }
  };
  walk(TEMPLATE);
  return out.sort();
}

/** spec §2: path segments starting with `_` map to a leading dot. */
function seededPath(rel: string): string {
  return rel
    .split('/')
    .map((seg) => (seg.startsWith('_') ? `.${seg.slice(1)}` : seg))
    .join('/');
}

/** spec §2: `.md .yml .yaml .json _hlg _gitignore` get placeholder substitution. */
function isTextTemplate(rel: string): boolean {
  const base = rel.split('/').pop() ?? '';
  return /\.(md|ya?ml|json)$/.test(base) || base === '_hlg' || base === '_gitignore';
}

/** Single-pass substitution (a value containing `{{…}}` or `$&` is inserted literally). */
function substitute(text: string, values: Placeholders): string {
  return text.replace(/\{\{(PROJECT_NAME|PROJECT_DESCRIPTION|HALUGRAPH_VERSION|CREATED)\}\}/g, (_m, key: keyof Placeholders) => values[key]);
}

/** Seeds the template into `dest` like `halugraph init` does (spec §2). */
function seedProject(dest: string, values: Placeholders): void {
  for (const rel of templateFiles()) {
    const target = path.join(dest, ...seededPath(rel).split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const source = path.join(TEMPLATE, ...rel.split('/'));
    if (rel.startsWith('tools/cmd/')) {
      fs.copyFileSync(source, target);
      fs.chmodSync(target, 0o755);
    } else if (isTextTemplate(rel)) {
      fs.writeFileSync(target, substitute(fs.readFileSync(source, 'utf8'), values));
    } else {
      fs.copyFileSync(source, target);
    }
  }
}

// ---------------------------------------------------------------------------
// Loading, the way the server does (spec §3.2, §3.3, §5.5)
// ---------------------------------------------------------------------------

interface Loaded<T> {
  file: string;
  text: string;
  value: T;
  diagnostics: Diagnostic[];
}

interface SeededProject {
  root: string;
  hlg: Loaded<HlgFile>;
  graphs: Record<string, Loaded<GraphDoc>>;
  nodes: Record<string, Loaded<NodeTypeDef>>;
  /** Every file under graphs/ and nodes/ (project-relative), including ones the loader skipped. */
  allFiles: string[];
  ctx: ProjectContext;
}

/** Files below `dir` (project-relative, forward slashes). */
function filesBelow(root: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = path.join(abs, entry.name);
      if (entry.isDirectory()) walk(child);
      else out.push(path.relative(root, child).split(path.sep).join('/'));
    }
  };
  if (fs.existsSync(path.join(root, dir))) walk(path.join(root, dir));
  return out.sort();
}

function loadEntities<T>(root: string, dir: 'graphs' | 'nodes', parse: (text: string, name: string, file: string) => { value: T; diagnostics: Diagnostic[] }) {
  const out: Record<string, Loaded<T>> = {};
  for (const file of filesBelow(root, dir)) {
    const rel = file.slice(dir.length + 1);
    if (rel.split('/').some((seg) => seg.startsWith('.'))) continue; // the watcher ignores dotfiles
    const name = entityNameFromRelPath(rel);
    if (name === null) continue;
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const { value, diagnostics } = parse(text, name, file);
    out[name] = { file, text, value, diagnostics };
  }
  return out;
}

/**
 * The files in `assets/` with the facts the server computes (spec §12, AssetInfo): size, sha256, MIME from
 * the magic bytes, pixel size of PNGs (IHDR), duration of PCM WAVs (data bytes / byte rate).
 */
function loadAssets(root: string): Record<string, AssetInfo> {
  const out: Record<string, AssetInfo> = {};
  for (const file of filesBelow(root, 'assets')) {
    if (!isAssetPath(file)) continue; // like the server's listing: assets/README.md is not an attachment file
    const bytes = fs.readFileSync(path.join(root, file));
    const info: AssetInfo = { file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), mime: 'application/octet-stream' };
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      info.mime = 'image/png';
      info.width = bytes.readUInt32BE(16);
      info.height = bytes.readUInt32BE(20);
    } else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') {
      info.mime = 'audio/wav';
      info.duration = bytes.readUInt32LE(40) / bytes.readUInt32LE(28);
    }
    out[file] = info;
  }
  return out;
}

function loadProject(root: string): SeededProject {
  const hlgText = fs.readFileSync(path.join(root, '.hlg'), 'utf8');
  const hlgParsed = parseHlgYaml(hlgText);
  const graphs = loadEntities(root, 'graphs', parseGraphYaml);
  const nodes = loadEntities(root, 'nodes', parseNodeTypeYaml);
  const ctx: ProjectContext = {
    graphs: Object.fromEntries(Object.entries(graphs).map(([k, v]) => [k, v.value])),
    nodeTypes: Object.fromEntries(Object.entries(nodes).map(([k, v]) => [k, v.value])),
    main: hlgParsed.value.main,
    assets: loadAssets(root),
  };
  return {
    root,
    hlg: { file: '.hlg', text: hlgText, ...hlgParsed },
    graphs,
    nodes,
    allFiles: [...filesBelow(root, 'graphs'), ...filesBelow(root, 'nodes')],
    ctx,
  };
}

// ---------------------------------------------------------------------------
// Spec tables (docs/spec.md), parsed
// ---------------------------------------------------------------------------

/** The markdown section starting at `heading` up to the next heading of the same or higher level. */
function specSection(heading: string): string {
  const start = SPEC.indexOf(heading);
  if (start < 0) throw new Error(`docs/spec.md has no heading "${heading}"`);
  const level = /^#+/.exec(heading)![0].length;
  const rest = SPEC.slice(start + heading.length);
  const next = rest.search(new RegExp(`\\n#{1,${level}} `));
  return next < 0 ? rest : rest.slice(0, next);
}

/** Table rows (cells trimmed) of a markdown section, header and separator rows removed. */
function tableRows(section: string): string[][] {
  return section
    .split('\n')
    .filter((l) => l.startsWith('|'))
    .map((l) =>
      l
        .replace(/\\\|/g, '\u0000')
        .split('|')
        .slice(1, -1)
        .map((c) => c.replace(/\u0000/g, '|').trim()),
    )
    .filter((cells) => !cells.every((c) => /^-*$/.test(c)))
    .slice(1);
}

/** "element, clicked (bang), pressed (bool)" → ["element", "clicked", "pressed"]; "—" → []. */
function specPortList(cell: string): string[] {
  if (cell === '—' || cell === '') return [];
  return cell.split(',').map((p) => p.replace(/\(.*?\)/g, '').trim());
}

/** spec §4 table: type → [inputs, outputs]. */
function specLibrary(): Record<string, [string[], string[]]> {
  const out: Record<string, [string[], string[]]> = {};
  for (const [type, inputs, outputs] of tableRows(specSection('## 4. Standard node library'))) {
    out[type.replace(/`/g, '')] = [specPortList(inputs), specPortList(outputs)];
  }
  return out;
}

/** spec §6.1 table: command → flags (from the synopsis cells, `--root`/`--help` are global). */
function specClientCommands(): Record<string, Set<string>> {
  const out: Record<string, Set<string>> = {};
  for (const [synopsis] of tableRows(specSection('### 6.1 Client'))) {
    for (const m of synopsis.matchAll(/`([^`]+)`/g)) {
      const form = m[1];
      const command = form.split(/\s+/)[0];
      const flags = out[command] ?? new Set<string>();
      for (const f of form.match(/--[a-z][a-z-]*/g) ?? []) flags.add(f);
      out[command] = flags;
    }
  }
  return out;
}

const GLOBAL_FLAGS = ['--root', '--help'];

/**
 * Client flags the template documents before spec §6.1 lists them (the spec change was requested from
 * its owner in M2). The real client implements them (docs-client.test.ts runs every documented line
 * through it). Delete an entry once the spec table lists the flag.
 */
const PENDING_SPEC_FLAGS: Record<string, readonly string[]> = {};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

let tmp: string;
let project: SeededProject;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg seed ✨ '));
  const root = path.join(tmp, 'my project — Kλang');
  seedProject(root, SAMPLE);
  project = loadProject(root);
});

afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

const graphNames = () => Object.keys(project.graphs).sort();
const nodeNames = () => Object.keys(project.nodes).sort();

/** Seeded graph and node files, listed from the template (usable in it.each before beforeAll runs). */
const TEMPLATE_GRAPHS = templateFiles().filter((f) => f.startsWith('graphs/'));
const TEMPLATE_NODES = templateFiles().filter((f) => f.startsWith('nodes/'));
const GRAPH_NAMES = TEMPLATE_GRAPHS.map((f) => entityNameFromRelPath(f.slice('graphs/'.length))!).sort();
const NODE_NAMES = TEMPLATE_NODES.map((f) => entityNameFromRelPath(f.slice('nodes/'.length))!).sort();

describe('seeding like halugraph init (spec §2)', () => {
  it('only _hlg, _gitignore, _gitattributes, _claude/, _codex/ and _mcp.json become dotfiles — no graph or node path starts with "_"', () => {
    const underscored = templateFiles().filter((f) => f.split('/').some((seg) => seg.startsWith('_')));
    const roots = new Set(underscored.map((f) => f.split('/')[0]));
    expect([...roots].sort()).toEqual(['_claude', '_codex', '_gitattributes', '_gitignore', '_hlg', '_mcp.json']);
    expect(fs.existsSync(path.join(project.root, '.mcp.json'))).toBe(true);
    for (const f of underscored) expect(f.split('/').slice(1).some((seg) => seg.startsWith('_')), f).toBe(false);
  });

  it('seeds .gitattributes, both client launchers and the MCP relay byte for byte (the .cmd keeps its CRLF, spec §10)', () => {
    const same = (rel: string, seeded: string) =>
      expect(fs.readFileSync(path.join(project.root, seeded)).equals(fs.readFileSync(path.join(TEMPLATE, rel))), seeded).toBe(true);
    same('_gitattributes', '.gitattributes');
    same('tools/cmd/halugraph-client', 'tools/cmd/halugraph-client');
    same('tools/cmd/halugraph-client.cmd', 'tools/cmd/halugraph-client.cmd');
    same('tools/cmd/halugraph-mcp.mjs', 'tools/cmd/halugraph-mcp.mjs'); // (M6) the MCP relay: LF, run by node
    expect(fs.readFileSync(path.join(project.root, 'tools/cmd/halugraph-mcp.mjs'), 'latin1')).not.toContain('\r');
    const cmd = fs.readFileSync(path.join(project.root, 'tools/cmd/halugraph-client.cmd'), 'latin1');
    expect(cmd.replace(/\r\n/g, '')).not.toContain('\n');
    expect(fs.readFileSync(path.join(project.root, 'tools/cmd/halugraph-client'), 'latin1')).not.toContain('\r');
  });

  it('*(OpenCode)* seeds opencode.json at the root under its own name, unchanged by substitution (it has no placeholder)', () => {
    for (const values of AWKWARD) expect(substitute(fs.readFileSync(path.join(TEMPLATE, 'opencode.json'), 'utf8'), values)).toBe(fs.readFileSync(path.join(TEMPLATE, 'opencode.json'), 'utf8'));
    expect(isTextTemplate('opencode.json')).toBe(true); // substituted like every .json — so it must never contain {{
    expect(fs.readFileSync(path.join(project.root, 'opencode.json'), 'utf8')).toBe(fs.readFileSync(path.join(TEMPLATE, 'opencode.json'), 'utf8'));
    expect(fs.existsSync(path.join(project.root, '.opencode'))).toBe(false);
  });

  it('seeds .hlg, graphs/ and nodes/ into a project path with spaces and unicode', () => {
    expect(fs.existsSync(path.join(project.root, '.hlg'))).toBe(true);
    expect(graphNames()).toEqual(GRAPH_NAMES);
    expect(nodeNames()).toEqual(NODE_NAMES);
  });

  it('every file under graphs/ and nodes/ is YAML the server loads (nothing is silently ignored)', () => {
    const loaded = new Set([...Object.values(project.graphs), ...Object.values(project.nodes)].map((e) => e.file));
    expect(project.allFiles.filter((f) => !loaded.has(f))).toEqual([]);
  });

  it('names from paths are valid entity names, unique, and distinct ignoring case (macOS/Windows)', () => {
    for (const names of [GRAPH_NAMES, NODE_NAMES]) {
      for (const n of names) expect(isValidEntityName(n), n).toBe(true);
      expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
    }
    // a.yml next to a.yaml would be two files for one name
    expect(new Set(GRAPH_NAMES).size).toBe(TEMPLATE_GRAPHS.length);
    expect(new Set(NODE_NAMES).size).toBe(TEMPLATE_NODES.length);
  });

  it.each(AWKWARD.map((v, i) => [i, v] as const))(
    'placeholder substitution leaves every graph and node type file unchanged (value set %i)',
    (_i, values) => {
      for (const f of [...TEMPLATE_GRAPHS, ...TEMPLATE_NODES]) {
        const text = fs.readFileSync(path.join(TEMPLATE, f), 'utf8');
        expect(substitute(text, values) === text, f).toBe(true);
      }
    },
  );
});

describe('.hlg after substitution', () => {
  it('parses without diagnostics to the substituted values; main names a seeded graph', () => {
    expect(project.hlg.diagnostics).toEqual([]);
    expect(project.hlg.value).toEqual({
      halugraph: SAMPLE.HALUGRAPH_VERSION,
      name: SAMPLE.PROJECT_NAME,
      description: SAMPLE.PROJECT_DESCRIPTION,
      main: 'main',
      created: SAMPLE.CREATED,
    });
    expect(project.graphs[project.hlg.value.main]).toBeDefined();
  });

  it('round-trips through serializeHlgYaml (the seeded file is folded-scalar, not byte-canonical, by design)', () => {
    // `_hlg` writes name/description as `>-` blocks so raw substitution stays valid YAML for any
    // single-line value; the server's first `.hlg` write (e.g. "Set as main graph") reformats it.
    const again = parseHlgYaml(serializeHlgYaml(project.hlg.value));
    expect(again.diagnostics).toEqual([]);
    expect(again.value).toEqual(project.hlg.value);
  });
});

describe('YAML diagnostics (spec §4.3)', () => {
  it.each(GRAPH_NAMES)('graph %s parses with zero diagnostics', (name) => {
    expect(project.graphs[name].diagnostics).toEqual([]);
  });

  it.each(NODE_NAMES)('node type %s parses with zero diagnostics', (name) => {
    expect(project.nodes[name].diagnostics).toEqual([]);
  });
});

describe('validation (spec §4.3: all seeded graphs validate with zero errors)', () => {
  const summary = (d: Diagnostic) => ({ severity: d.severity, code: d.code, graph: d.graph ?? d.nodeType ?? '', node: d.node ?? '' });

  it('validateProject: zero errors; warnings and infos exactly the documented ALLOWED list', () => {
    const diagnostics = validateProject(project.ctx);
    expect(diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(diagnostics.map(summary)).toEqual(ALLOWED.map(({ reason: _reason, ...rest }) => rest));
    for (const a of ALLOWED) expect(a.reason.length, `${a.code}: say why it is allowed`).toBeGreaterThan(40);
  });

  it.each(GRAPH_NAMES)('validateGraph(%s) — what the editor tab shows — agrees with validateProject', (name) => {
    const own = validateGraph(project.ctx.graphs[name], name, project.ctx).map(summary);
    expect(own).toEqual(ALLOWED.filter((a) => a.graph === name).map(({ reason: _reason, ...rest }) => rest));
  });

  it.each(NODE_NAMES)('validateNodeType(%s) is clean', (name) => {
    expect(validateNodeType(project.ctx.nodeTypes[name], name)).toEqual([]);
  });

  it('every type used by a graph is seeded; no subgraph cycles', () => {
    for (const name of GRAPH_NAMES) {
      for (const type of typesUsedBy(project.ctx.graphs[name])) expect(project.ctx.nodeTypes[type], `${name}: ${type}`).toBeDefined();
    }
    expect(findSubgraphCycles(project.ctx)).toEqual([]);
  });
});

describe('canonical form (the first save produces no noisy diff)', () => {
  it.each(GRAPH_NAMES)('graph %s: serializeGraphYaml(parseGraphYaml(x)) === x', (name) => {
    const { text, value } = project.graphs[name];
    expect(serializeGraphYaml(value)).toBe(text);
  });

  it.each(NODE_NAMES)('node type %s: serializeNodeTypeYaml(parseNodeTypeYaml(x)) === x', (name) => {
    const { text, value } = project.nodes[name];
    expect(serializeNodeTypeYaml(value)).toBe(text);
  });

  it.each(GRAPH_NAMES)('graph %s: links are already normalized (normalizeGraph is a no-op)', (name) => {
    const g = project.ctx.graphs[name];
    expect(normalizeGraph(g)).toEqual(g);
  });

  it.each(GRAPH_NAMES)('graph %s: every wire is stored on both ends, exactly once each', (name) => {
    const g = project.ctx.graphs[name];
    const outputSide = g.nodes.reduce((n, node) => n + node.outputs.reduce((m, p) => m + p.connection.length, 0), 0);
    const inputSide = g.nodes.reduce((n, node) => n + node.inputs.reduce((m, p) => m + p.connection.length, 0), 0);
    const edges = getEdges(g);
    expect(outputSide).toBe(edges.length);
    expect(inputSide).toBe(edges.length);
  });
});

describe('resolution (what `halugraph-client graph NAME --resolved` hands the compiler agent)', () => {
  it.each(GRAPH_NAMES)('%s resolves to plain data with every node definition inlined', (name) => {
    const ctx = project.ctx;
    const resolved = resolveProjectGraph(name, ctx);
    expect(JSON.parse(JSON.stringify(resolved))).toEqual(resolved);
    expect(resolved.name).toBe(name);
    expect(resolved.description).toBe(ctx.graphs[name].description);
    expect(resolved.nodes.map((n) => n.id)).toEqual(ctx.graphs[name].nodes.map((n) => n.id));
    for (const n of resolved.nodes) {
      expect(n.definition, `${name}/${n.id}`).toEqual(ctx.nodeTypes[n.type]);
    }
    expect(resolved.edges).toEqual(getEdges(ctx.graphs[name]));
    expect(resolved.interface).toEqual(graphInterface(ctx.graphs[name]));
    expect(resolved.diagnostics).toEqual(validateGraph(ctx.graphs[name], name, ctx));
    expect(Object.keys(resolved.subgraphs ?? {})).toEqual(resolved.dependencies);
    for (const dep of resolved.dependencies) expect(resolved.subgraphs![dep]).toEqual(resolveGraph(dep, ctx));
  });

  it('only examples/poly-synth has dependencies (examples/lib/voice); only it uses the voice', () => {
    for (const name of GRAPH_NAMES) {
      const deps = resolveProjectGraph(name, project.ctx).dependencies;
      expect(deps, name).toEqual(name === 'examples/poly-synth' ? ['examples/lib/voice'] : []);
    }
    expect(graphUsers(project.ctx, 'examples/lib/voice')).toEqual(['examples/poly-synth']);
  });

  it('the resolved voice exposes frequency, gate → signal, described by its graph-input/-output actions', () => {
    const voice = resolveProjectGraph('examples/poly-synth', project.ctx).subgraphs!['examples/lib/voice'];
    expect(voice.interface.inputs.map((p) => p.name)).toEqual(['frequency', 'gate']);
    expect(voice.interface.outputs.map((p) => p.name)).toEqual(['signal']);
    for (const p of [...voice.interface.inputs, ...voice.interface.outputs]) expect(p.description?.trim(), p.name).toBeTruthy();
  });
});

describe('examples/poly-synth subgraph nodes (spec §3.4: ports mirror graphInterface)', () => {
  const subgraphNodes = () => project.ctx.graphs['examples/poly-synth'].nodes.filter((n) => n.type === 'subgraph');

  it('has two subgraph nodes calling examples/lib/voice', () => {
    expect(subgraphNodes().map((n) => [n.id, n.graph])).toEqual([
      ['voice1', 'examples/lib/voice'],
      ['voice2', 'examples/lib/voice'],
    ]);
  });

  it('their ports equal graphInterface(examples/lib/voice), in order', () => {
    const iface = graphInterface(project.ctx.graphs['examples/lib/voice']);
    for (const n of subgraphNodes()) {
      expect(n.inputs.map((p) => p.name), n.id).toEqual(iface.inputs.map((p) => p.name));
      expect(n.outputs.map((p) => p.name), n.id).toEqual(iface.outputs.map((p) => p.name));
    }
  });

  it('syncSubgraphPorts (what the editor runs when the target changes) is a no-op', () => {
    const poly = project.ctx.graphs['examples/poly-synth'];
    const iface = graphInterface(project.ctx.graphs['examples/lib/voice']);
    for (const n of subgraphNodes()) expect(syncSubgraphPorts(poly, n.id, iface), n.id).toEqual(poly);
  });

  it('a fresh subgraph node from the editor would get the same ports', () => {
    const iface = graphInterface(project.ctx.graphs['examples/lib/voice']);
    const fresh = createNode('subgraph', project.ctx.nodeTypes.subgraph, { graph: 'examples/lib/voice', graphInterface: iface });
    for (const n of subgraphNodes()) {
      expect(n.inputs.map((p) => p.name)).toEqual(fresh.inputs.map((p) => p.name));
      expect(n.outputs.map((p) => p.name)).toEqual(fresh.outputs.map((p) => p.name));
    }
  });
});

describe('instances carry the ports a fresh node of their type gets in the editor', () => {
  it.each(GRAPH_NAMES)('%s', (name) => {
    for (const node of project.ctx.graphs[name].nodes) {
      const where = `${name}/${node.id} (${node.type})`;
      if (node.type === 'subgraph') continue; // checked against the target's interface above
      if (node.type === 'graph-input' || node.type === 'graph-output') {
        // renamed from the default "in"/"out" to the interface name — exactly one port on the right side
        const [own, other] = node.type === 'graph-input' ? [node.outputs, node.inputs] : [node.inputs, node.outputs];
        expect([own.length, other.length], where).toEqual([1, 0]);
        continue;
      }
      const fresh = createNode(node.type, project.ctx.nodeTypes[node.type]);
      expect(node.inputs.map((p) => p.name), where).toEqual(fresh.inputs.map((p) => p.name));
      expect(node.outputs.map((p) => p.name), where).toEqual(fresh.outputs.map((p) => p.name));
    }
  });
});

describe('attachments (spec §12): the seeded assets, hints and example, through the real src/shared', () => {
  it('assets/ holds exactly the files the seeded graphs reference, content-addressed (no unused asset, no missing file)', () => {
    const assets = project.ctx.assets!;
    expect(Object.keys(assets).length).toBe(2);
    const referenced = referencedAssets(project.ctx.graphs);
    expect([...referenced.keys()].sort()).toEqual(Object.keys(assets).sort());
    expect(unusedAssets(project.ctx.graphs, assets)).toEqual([]);
    for (const a of Object.values(assets)) expect(a.file).toBe(assetFileName(a.sha256, a.file.replace(/^assets\/[0-9a-f]{16}-/, '')));
    expect([...referenced.entries()].map(([file, where]) => [file.replace(/[0-9a-f]{16}-/, ''), where]).sort()).toEqual([
      ['assets/chime.wav', [{ graph: 'examples/sketch-to-app', node: 'chime', name: 'chime' }]],
      ['assets/tap-the-bell.sketch.png', [{ graph: 'examples/sketch-to-app', node: 'app', name: 'layout sketch' }]],
    ]);
  });

  it('the declared MIME types match the files (what the server sniffs at upload)', () => {
    for (const node of project.ctx.graphs['examples/sketch-to-app'].nodes) {
      for (const a of node.attachments ?? []) expect(a.mime, `${node.id}/${a.name}`).toBe(project.ctx.assets![a.file].mime);
    }
  });

  it('the resolved example lists each attachment with its role, description and file facts (what `graph --resolved` gives the agent)', () => {
    const resolved = resolveProjectGraph('examples/sketch-to-app', project.ctx);
    const byId = Object.fromEntries(resolved.nodes.map((n) => [n.id, n]));
    expect(byId.chime.attachments).toEqual([
      expect.objectContaining({ name: 'chime', role: 'embed', mime: 'audio/wav', size: expect.any(Number), duration: expect.closeTo(0.8, 3) }),
    ]);
    expect(byId.app.attachments).toEqual([
      expect.objectContaining({ name: 'layout sketch', role: 'reference', mime: 'image/png', width: 1280, height: 800, size: expect.any(Number) }),
    ]);
    for (const a of [...byId.chime.attachments!, ...byId.app.attachments!]) expect(a.description?.length).toBeGreaterThan(30);
  });

  it('the seeded hints give the documented default roles: embed where the type accepts the file, else reference', () => {
    const t = project.ctx.nodeTypes;
    expect(defaultAttachmentRole(t['media/audio'], 'audio/wav')).toBe('embed');
    expect(defaultAttachmentRole(t['media/audio'], 'image/png')).toBe('reference');
    expect(defaultAttachmentRole(t['media/image'], 'image/svg+xml')).toBe('embed');
    expect(defaultAttachmentRole(t['media/video'], 'video/mp4')).toBe('embed');
    expect(defaultAttachmentRole(t['data/csv'], 'text/csv')).toBe('embed');
    expect(defaultAttachmentRole(t['data/json'], 'application/json')).toBe('embed');
    expect(defaultAttachmentRole(t['data/file'], 'font/woff2')).toBe('embed');
    // data/file ships any file (`*/*`): a text, PDF or zip attached to it defaults to embed …
    for (const m of ['text/plain', 'application/pdf', 'application/zip', 'text/markdown', 'audio/midi']) expect(defaultAttachmentRole(t['data/file'], m), m).toBe('embed');
    // … while media/audio only embeds what HTML audio can play
    expect(defaultAttachmentRole(t['media/audio'], 'audio/midi')).toBe('reference');
    expect(defaultAttachmentRole(t['media/audio'], 'audio/webm;codecs=opus')).toBe('embed');
    expect(defaultAttachmentRole(t['graphics/shader'], 'image/jpeg')).toBe('embed');
    expect(defaultAttachmentRole(t.output, 'image/png')).toBe('reference');
    expect(defaultAttachmentRole(t['ui/button'], 'image/png')).toBe('reference');
    expect(acceptsMime(t['data/csv'].attachments, 'TEXT/CSV')).toBe(true);
  });

  it('embedding: data/file ships any file without a role warning; media/audio warns about a sound HTML audio cannot play', () => {
    const embed = (id: string, type: string, mime: string) => ({ id, type, action: '', inputs: [], outputs: [], attachments: [{ file: `assets/0123456789abcdef-${id}.bin`, name: id, role: 'embed' as const, mime }] });
    const g: GraphDoc = {
      description: 'embeds',
      nodes: [embed('notes', 'data/file', 'text/plain'), embed('manual', 'data/file', 'application/pdf'), embed('song', 'data/file', 'audio/midi'), embed('tune', 'media/audio', 'audio/midi'), embed('take', 'media/audio', 'audio/webm')],
    };
    const mismatches = validateGraph(g, 'embeds', project.ctx).filter((d) => d.code === 'attachment-role-mismatch');
    expect(mismatches.map((d) => d.node)).toEqual(['tune']);
    expect(mismatches[0].message).toContain('audio/midi');
  });

  it('dropping a file on empty canvas creates the type spec §12 names (nodeTypeForMime with the seeded hints)', () => {
    const t = project.ctx.nodeTypes;
    const cases: Array<[string, string]> = [
      ['image/png', 'media/image'],
      ['image/svg+xml', 'media/image'],
      ['audio/wav', 'media/audio'],
      ['audio/webm', 'media/audio'],
      ['video/mp4', 'media/video'],
      ['text/csv', 'data/csv'],
      ['application/json', 'data/json'],
      ['application/pdf', 'comment'],
      ['text/markdown', 'comment'],
      // "anything else → a comment holding it as a reference": plain text (notes, .glsl, .srt, .log — the
      // server sniffs them as text/plain), Office documents (.docx/.xlsx/.pptx sniff as application/zip) and
      // unknown binaries are references, never a CSV parser or a shipped data/file embed
      ['text/plain', 'comment'],
      ['application/zip', 'comment'],
      ['application/octet-stream', 'comment'],
      // content a built-in file node ships (a deliberate addition to the spec's list: fonts and 3D models
      // have no media node, and as a reference they could never reach the app)
      ['font/woff2', 'data/file'],
      ['model/gltf-binary', 'data/file'],
      // every sound HTML audio plays (what the server sniffs, what MediaRecorder records) → media/audio;
      // MIDI, AIFF, 3GPP/AMR… are files a module must parse or convert → data/file (never a silent player)
      ...['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm', 'audio/flac', 'audio/aac', 'audio/mp4', 'audio/webm;codecs=opus'].map((m): [string, string] => [m, 'media/audio']),
      ['audio/midi', 'data/file'],
      ['audio/aiff', 'data/file'],
      ['audio/3gpp', 'data/file'],
    ];
    for (const [mime, type] of cases) expect(nodeTypeForMime(mime, t), mime).toBe(type);
  });
});

describe('docs/spec.md tables (parsed from the spec itself)', () => {
  it('§4: the library node types and their default ports equal the spec table', () => {
    const spec = specLibrary();
    expect(Object.keys(spec).length).toBeGreaterThan(60);
    const library = NODE_NAMES.filter((n) => !(SPECIAL_TYPES as readonly string[]).includes(n));
    expect(library).toEqual(Object.keys(spec).sort());
    for (const [type, [inputs, outputs]] of Object.entries(spec)) {
      const def = project.ctx.nodeTypes[type];
      expect((def.inputs ?? []).map((p) => p.name), `${type} inputs`).toEqual(inputs);
      expect((def.outputs ?? []).map((p) => p.name), `${type} outputs`).toEqual(outputs);
    }
  });

  it('§3.4: the six special types are seeded under their exact names', () => {
    const special = tableRows(specSection('### 3.4 Special node types')).map(([type]) => type.replace(/`/g, ''));
    expect(special.sort()).toEqual([...SPECIAL_TYPES].sort());
    for (const type of special) expect(project.ctx.nodeTypes[type], type).toBeDefined();
  });

  it('§4.3: exactly the graphs the spec lists are seeded', () => {
    const listed = [...specSection('### 4.3 Seeded graphs').matchAll(/`graphs\/([^`]+)\.yml`/g)].map((m) => m[1]);
    expect([...new Set(listed)].sort()).toEqual(GRAPH_NAMES);
  });

  it('§6.1: every client command and flag used in the project docs exists in the spec table', () => {
    const commands = specClientCommands();
    expect(Object.keys(commands).length).toBeGreaterThan(20);
    const problems: string[] = [];
    const docs = templateFiles().filter((f) => f.endsWith('.md'));
    for (const f of docs) {
      const text = fs.readFileSync(path.join(TEMPLATE, f), 'utf8');
      for (const m of text.matchAll(/tools\/cmd\/halugraph-client\s+([a-z][a-z-]*)([^\n`]*)/g)) {
        const flags = commands[m[1]];
        if (!flags) {
          problems.push(`${f}: "${m[1]}" is not a spec §6.1 command`);
          continue;
        }
        const rest = m[2].split(/\s+\|\s+|\s+&&\s+|\s{2,}#/)[0].replace(/"[^"]*"|'[^']*'/g, '""');
        for (const flag of rest.match(/(?<=\s|^)--[a-z][a-z-]*/g) ?? []) {
          if (!flags.has(flag) && !GLOBAL_FLAGS.includes(flag) && !(PENDING_SPEC_FLAGS[m[1]] ?? []).includes(flag)) {
            problems.push(`${f}: "${m[1]}" has no flag ${flag} in spec §6.1`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('§6.1: PENDING_SPEC_FLAGS only lists flags the spec does not have yet (delete an entry once it does)', () => {
    const commands = specClientCommands();
    for (const [command, flags] of Object.entries(PENDING_SPEC_FLAGS)) {
      expect(commands[command], `${command} is not a spec §6.1 command`).toBeDefined();
      for (const flag of flags) expect(commands[command].has(flag), `spec §6.1 now lists ${command} ${flag}: remove it from PENDING_SPEC_FLAGS`).toBe(false);
    }
  });

  it('§6.1: (manual split) process/client.md has every spec command, and AGENTS.md §8 names each one', () => {
    const client = fs.readFileSync(path.join(TEMPLATE, 'process', 'client.md'), 'utf8');
    const agents = fs.readFileSync(path.join(TEMPLATE, 'AGENTS.md'), 'utf8');
    const tools = agents.slice(agents.indexOf('## 8. Tools'), agents.indexOf('## 9.'));
    for (const command of Object.keys(specClientCommands())) {
      expect(client, command).toMatch(new RegExp(`halugraph-client ${command}(\\s|\`|$)`, 'm'));
      expect(tools, command).toMatch(new RegExp(`\`${command}(?: [a-z]+(?:\\|[a-z]+)*)?\``));
    }
  });

  it('process/review.md §2 tells the agent what every validator code of src/shared/validate.ts means for a compile', () => {
    const source = fs.readFileSync(path.join(HERE, '..', 'src', 'shared', 'validate.ts'), 'utf8');
    const codes = new Set([
      ...[...source.matchAll(/\bc\.add\(\s*'([a-z]+(?:-[a-z]+)+)'/g)].map((m) => m[1]),
      ...[...source.matchAll(/checkDuplicatePorts\([^;]*?'([a-z]+(?:-[a-z]+)+)'/g)].map((m) => m[1]),
    ]);
    expect(codes.size).toBeGreaterThan(20);
    const review = fs.readFileSync(path.join(TEMPLATE, 'process', 'review.md'), 'utf8');
    const start = review.indexOf('## 2. Findings the validator already reported');
    expect(start).toBeGreaterThanOrEqual(0);
    const table = review.slice(start, review.indexOf('\n## ', start + 1));
    expect([...codes].filter((code) => !table.includes(`\`${code}\``)).sort()).toEqual([]);
  });

  it('§6.2: AGENTS.md has a row for every event type of the spec, and nothing for "save"', () => {
    const events = tableRows(specSection('### 6.2 Events')).map(([type]) => type.replace(/`/g, ''));
    expect(events.sort()).toEqual(['answer', 'cancel', 'compile', 'message', 'shutdown', 'task', 'timeout']);
    const agents = fs.readFileSync(path.join(TEMPLATE, 'AGENTS.md'), 'utf8');
    for (const e of events) expect(agents, e).toMatch(new RegExp(`^\\|\\s*\`${e}\`\\s*\\|`, 'm'));
    expect(agents).not.toMatch(/^\|\s*`save`/m);
  });
});
