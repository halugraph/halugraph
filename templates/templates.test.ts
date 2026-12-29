/**
 * Content tests for the project template seeded by `halugraph init` (templates/project/**).
 *
 * These files are read by the AI compiler agent and by artists, so the tests check both
 * structure (formats from docs/spec.md §2–§4, §8) and content quality (non-empty definitions,
 * exact default ports, symmetric links, valid client commands in the docs, no stray placeholders).
 * The checks against the real shared model (validator, resolver, canonical serializer format) and
 * against the tables parsed from docs/spec.md live in seed.test.ts.
 *
 * tools/** is owned by the client engineer and is deliberately not checked here.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, parseDocument } from 'yaml';
import { parseHlgYaml } from '../src/shared/index';
import { isAssetPath } from '../src/shared/attachments';
import { AGENTS_MD_BUDGET } from './agentsMdBudget';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, 'project');

// ---------------------------------------------------------------------------
// Spec data (docs/spec.md §3.4 + §4)
// ---------------------------------------------------------------------------

type Ports = [inputs: string[], outputs: string[]];

/** Standard node library, exactly as in the spec §4 table. */
const SPEC_TYPES: Record<string, Ports> = {
  'ui/button': [['label', 'enabled'], ['element', 'clicked', 'pressed']],
  'ui/slider': [['min', 'max', 'value'], ['element', 'value']],
  'ui/knob': [['min', 'max', 'value'], ['element', 'value']],
  'ui/toggle': [['value'], ['element', 'value']],
  'ui/number-box': [['value'], ['element', 'value']],
  'ui/text-input': [['placeholder', 'value'], ['element', 'text', 'submitted']],
  'ui/label': [['text'], ['element']],
  'ui/dropdown': [['options', 'value'], ['element', 'value']],
  'ui/color-picker': [['value'], ['element', 'color']],
  'ui/xy-pad': [['x', 'y'], ['element', 'x', 'y']],
  'ui/keyboard': [['octave'], ['element', 'note', 'velocity', 'gate']],
  'ui/layout': [['children', 'direction'], ['element']],
  'ui/panel': [['children', 'title'], ['element']],
  'ui/list': [['items'], ['element', 'selected']],
  'ui/chart': [['data'], ['element']],
  'audio/dac': [['left', 'right', 'volume'], []],
  'audio/adc': [[], ['left', 'right']],
  'audio/oscillator': [['frequency', 'type', 'detune'], ['signal']],
  'audio/noise': [['color'], ['signal']],
  'audio/gain': [['signal', 'gain'], ['signal']],
  'audio/filter': [['signal', 'cutoff', 'resonance', 'type'], ['signal']],
  'audio/envelope': [['gate', 'attack', 'decay', 'sustain', 'release'], ['envelope']],
  'audio/delay': [['signal', 'time', 'feedback', 'mix'], ['signal']],
  'audio/reverb': [['signal', 'size', 'mix'], ['signal']],
  'audio/mixer': [['a', 'b', 'c', 'd'], ['signal']],
  'audio/analyser': [['signal'], ['spectrum', 'waveform', 'level']],
  'audio/sequencer': [['clock', 'steps'], ['note', 'gate']],
  'media/audio': [['source', 'play', 'loop', 'rate'], ['signal', 'playing']],
  'media/image': [['source'], ['image', 'element']],
  'media/video': [['source', 'play'], ['video', 'element']],
  'media/webcam': [['enabled'], ['video', 'element']],
  'graphics/shader': [['time', 'resolution', 'texture', 'params'], ['texture', 'element']],
  'graphics/canvas': [['draw', 'background', 'width', 'height'], ['element', 'pointer']],
  'graphics/shape': [['x', 'y', 'size', 'color'], ['shape']],
  'graphics/color': [['r', 'g', 'b', 'a'], ['color']],
  'graphics/image-filter': [['image', 'amount'], ['image']],
  'graphics/scene-3d': [['objects', 'camera'], ['element']],
  'graphics/mesh': [['geometry', 'material', 'position', 'rotation'], ['object']],
  'graphics/particles': [['emit', 'rate', 'color'], ['element']],
  'data/file': [['accept', 'url'], ['element', 'content', 'name', 'type']],
  'data/value': [[], ['value']],
  'data/json': [['input', 'path'], ['value']],
  'data/fetch': [['url', 'trigger'], ['response', 'error']],
  'data/store': [['value', 'key'], ['value']],
  'data/list': [['list', 'item'], ['list']],
  'data/csv': [['text'], ['rows']],
  'math/math': [['a', 'b', 'c'], ['result']],
  'math/map-range': [['value', 'in-min', 'in-max', 'out-min', 'out-max'], ['value']],
  'math/random': [['trigger', 'min', 'max'], ['value']],
  'math/counter': [['increment', 'reset'], ['count']],
  'math/lfo': [['frequency', 'shape'], ['value']],
  'math/smooth': [['value', 'amount'], ['value']],
  'math/compare': [['a', 'b'], ['result']],
  'logic/gate': [['value', 'open'], ['value']],
  'logic/switch': [['index', 'a', 'b', 'c'], ['value']],
  'logic/trigger': [['value'], ['bang']],
  'logic/if': [['condition', 'value'], ['then', 'else']],
  'logic/state': [['set', 'reset'], ['value']],
  'time/metro': [['interval', 'on'], ['tick']],
  'time/clock': [['running'], ['time', 'delta', 'frame']],
  'time/delay': [['event', 'time'], ['event']],
  'time/tween': [['target', 'duration', 'easing'], ['value']],
  'text/text': [['a', 'b'], ['text']],
  'text/speech': [['text', 'speak'], ['speaking']],
  'text/speech-recognition': [['listen'], ['text']],
  'midi/midi-in': [['device'], ['note', 'velocity', 'cc', 'gate']],
  'midi/midi-out': [['note', 'velocity', 'cc'], []],
  'input/mouse': [[], ['x', 'y', 'down']],
  'input/keyboard': [[], ['key', 'down']],
};

/** The six special types (§3.4) and their default ports. */
const SPECIAL_TYPES: Record<string, Ports> = {
  output: [['content', 'title', 'style', 'url', 'description'], []],
  freeform: [[], []],
  'graph-input': [[], ['in']],
  'graph-output': [['out'], []],
  subgraph: [[], []],
  comment: [[], []],
};

const ALL_TYPES: Record<string, Ports> = { ...SPEC_TYPES, ...SPECIAL_TYPES };

/** Palette category per top-level folder (matches `defaultCategory` in src/shared/names.ts). */
const FOLDER_CATEGORY: Record<string, string> = {
  ui: 'UI',
  audio: 'Audio',
  media: 'Media',
  graphics: 'Graphics',
  data: 'Data',
  math: 'Math',
  logic: 'Logic',
  time: 'Time',
  text: 'Text',
  midi: 'MIDI',
  input: 'Input',
};

const CORE_FIELDS = ['function', 'approach', 'deliverables', 'preconditions'] as const;
const NODE_TYPE_KEYS = new Set([
  'description',
  'category',
  'color',
  'icon',
  ...CORE_FIELDS,
  'inputs',
  'outputs',
  'attachments',
]);

/**
 * Node type attachment hints (spec §12, `NodeTypeDef.attachments`): exactly these types carry one. A hint
 * only sets the default role of a new attachment and the canvas drop target (`nodeTypeForMime` in
 * src/shared/attachments.ts: the first type by name whose embed hint accepts the file, media/* before
 * data/*; `comment` when none) — so `accepts` lists must not overlap in a way that steals a drop:
 * data/file must not accept CSV, JSON or anything a comment should hold (PDF, text).
 */
const ATTACHMENT_HINTS: Record<string, { accepts?: string[]; role: 'embed' | 'reference'; hint: string }> = {
  // what HTML audio plays in every browser, as the server sniffs it (aliases like audio/x-wav never reach a
  // graph: uploads get the sniffed type) — MIDI, AIFF, AMR/3GPP, WMA… are no playable sound, they go to
  // data/file (media/audio would warn: attachment-role-mismatch)
  'media/audio': {
    accepts: ['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm', 'audio/flac', 'audio/aac', 'audio/mp4'],
    role: 'embed',
    hint: 'The sound to play',
  },
  'media/image': { accepts: ['image/*'], role: 'embed', hint: 'The picture to show' },
  'media/video': { accepts: ['video/*'], role: 'embed', hint: 'The video to play' },
  'data/file': {
    accepts: ['image/*', 'audio/*', 'audio/midi', 'video/*', 'font/*', 'model/*', '*/*'],
    role: 'embed',
    hint: 'A built-in file, used until the user picks one',
  },
  'data/csv': { accepts: ['text/csv', 'text/tab-separated-values'], role: 'embed', hint: 'The table (CSV or TSV) to read' },
  'data/json': { accepts: ['application/json'], role: 'embed', hint: 'The JSON data to read' },
  'graphics/shader': { accepts: ['image/*'], role: 'embed', hint: 'Textures (sampler uniforms)' },
  output: { role: 'reference', hint: 'App mock-ups, sketches and screenshots of the look you want' },
};

const ALLOWED_PLACEHOLDERS = ['PROJECT_NAME', 'PROJECT_DESCRIPTION', 'HALUGRAPH_VERSION', 'CREATED'];

/** Client commands and their flags (spec §6.1). `--root`/`--help` are accepted everywhere. */
const CLIENT_COMMANDS: Record<string, string[]> = {
  hello: ['--name'],
  wait: ['--timeout'],
  ask: ['--title', '--choice', '--input', '--no-input', '--timeout'],
  dialog: ['--title', '--markdown', '--file', '--action', '--input', '--no-wait', '--timeout'],
  'dialog-wait': ['--timeout'],
  'dialog-cancel': [],
  notify: ['--level', '--title'],
  status: ['--state', '--progress', '--clear'],
  error: ['--severity', '--code', '--graph', '--node', '--port', '--side', '--node-type', '--file', '--line', '--compile'],
  errors: ['--compile'],
  log: ['--level'],
  compile: ['--progress', '--failed', '--summary', '--graph', '--reason'], // (agent compiles) `compile request [--graph G] [--reason R]`
  task: ['--compile', '--kind', '--progress', '--state'], // (discussion first) `task start|update|show`
  edit: ['--file', '--ops'], // (graphs by default)
  info: [],
  project: [],
  graphs: [],
  nodes: [],
  graph: ['--resolved', '--compile'],
  node: [],
  validate: ['--graph'],
  events: [],
  ping: ['--wait'],
};
const GLOBAL_FLAGS = ['--root', '--help'];

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

/** All files under templates/project (project-relative, forward slashes), excluding tools/**. */
function listTemplateFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(ROOT, abs).split(path.sep).join('/');
      if (rel === 'tools' || rel.startsWith('tools/')) continue;
      if (entry.isDirectory()) walk(abs);
      else out.push(rel);
    }
  };
  if (fs.existsSync(ROOT)) walk(ROOT);
  return out.sort();
}

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function exists(rel: string): boolean {
  return fs.existsSync(path.join(ROOT, rel));
}

/** Files that receive placeholder substitution at init (spec §2). */
function isTextTemplate(rel: string): boolean {
  const base = rel.split('/').pop() ?? '';
  return /\.(md|yml|yaml|json)$/.test(base) || base === '_hlg' || base === '_gitignore';
}

function substitute(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{(PROJECT_NAME|PROJECT_DESCRIPTION|HALUGRAPH_VERSION|CREATED)\}\}/g, (_m, k: string) => values[k] ?? '');
}

const SAMPLE_VALUES = {
  PROJECT_NAME: 'my-project',
  PROJECT_DESCRIPTION: 'A reactive synth with a psychedelic visualizer',
  HALUGRAPH_VERSION: '0.1.0',
  CREATED: '2026-09-28T18:00:00.000Z',
};

function yamlFiles(prefix: string, exts: string[]): string[] {
  return listTemplateFiles().filter((f) => f.startsWith(prefix) && exts.some((e) => f.endsWith(e)));
}

function entityName(rel: string, prefix: string): string {
  return rel.slice(prefix.length).replace(/\.(ya?ml)$/, '');
}

// ---------------------------------------------------------------------------
// Graph helpers (a small, independent link checker)
// ---------------------------------------------------------------------------

interface RawPort {
  name?: unknown;
  connection?: unknown;
  description?: unknown;
}
interface RawNode {
  id?: unknown;
  type?: unknown;
  action?: unknown;
  label?: unknown;
  graph?: unknown;
  position?: { x?: unknown; y?: unknown };
  size?: { width?: unknown; height?: unknown };
  inputs?: RawPort[];
  outputs?: RawPort[];
  [key: string]: unknown;
}
interface RawGraph {
  description?: unknown;
  nodes?: RawNode[];
}

function connections(port: RawPort): string[] {
  const c = port.connection;
  if (c === '' || c === null || c === undefined) return [];
  if (typeof c === 'string') return [c];
  if (Array.isArray(c)) return c.map(String);
  return [String(c)];
}

/** Parse `<nodeId>.<port>` / `<nodeId>.#<index>`; splits at the first dot. */
function parseLink(link: string): { node: string; port: string | number } | null {
  const trimmed = link.trim();
  const dot = trimmed.indexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return null;
  const node = trimmed.slice(0, dot);
  const rest = trimmed.slice(dot + 1);
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(node)) return null;
  const idx = /^#(\d+)$/.exec(rest);
  return { node, port: idx ? Number(idx[1]) : rest };
}

function findPortIndex(ports: RawPort[], sel: string | number): number {
  if (typeof sel === 'number') return sel < ports.length ? sel : -1;
  return ports.findIndex((p) => p.name === sel);
}

/** Returns human-readable link problems of one graph (empty = well-formed, resolvable, symmetric). */
function checkLinks(graph: RawGraph): string[] {
  const problems: string[] = [];
  const nodes = new Map<string, RawNode>();
  for (const n of graph.nodes ?? []) nodes.set(String(n.id), n);
  for (const node of graph.nodes ?? []) {
    for (const side of ['inputs', 'outputs'] as const) {
      const peerSide = side === 'inputs' ? 'outputs' : 'inputs';
      (node[side] ?? []).forEach((port, index) => {
        const links = connections(port);
        if (new Set(links).size !== links.length) problems.push(`${node.id}.${port.name}: duplicate links`);
        for (const link of links) {
          const parsed = parseLink(link);
          const where = `${node.id} ${side}[${index}] "${link}"`;
          if (!parsed) {
            problems.push(`${where}: malformed`);
            continue;
          }
          const peer = nodes.get(parsed.node);
          if (!peer) {
            problems.push(`${where}: unknown node`);
            continue;
          }
          const peerPorts = peer[peerSide] ?? [];
          const peerIndex = findPortIndex(peerPorts, parsed.port);
          if (peerIndex < 0) {
            problems.push(`${where}: no ${peerSide} port "${parsed.port}" on ${parsed.node}`);
            continue;
          }
          const back = connections(peerPorts[peerIndex]);
          const backOk = back.some((b) => {
            const p = parseLink(b);
            return !!p && p.node === node.id && findPortIndex(node[side] ?? [], p.port) === index;
          });
          if (!backOk) problems.push(`${where}: not symmetric (peer does not link back)`);
        }
      });
    }
  }
  return problems;
}

function loadGraphs(): Record<string, RawGraph> {
  const out: Record<string, RawGraph> = {};
  for (const f of yamlFiles('graphs/', ['.yml', '.yaml'])) out[entityName(f, 'graphs/')] = parseYaml(read(f)) as RawGraph;
  return out;
}

function loadNodeTypes(): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const f of yamlFiles('nodes/', ['.yaml', '.yml'])) out[entityName(f, 'nodes/')] = parseYaml(read(f)) as Record<string, unknown>;
  return out;
}

function portNames(list: unknown): string[] {
  return Array.isArray(list) ? list.map((p) => String((p as RawPort).name)) : [];
}

/** Interface of a graph: graph-input output names / graph-output input names, in node order. */
function graphInterface(graph: RawGraph): Ports {
  const inputs: string[] = [];
  const outputs: string[] = [];
  for (const n of graph.nodes ?? []) {
    if (n.type === 'graph-input') inputs.push(...portNames(n.outputs));
    if (n.type === 'graph-output') outputs.push(...portNames(n.inputs));
  }
  return [inputs, outputs];
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/** *(plugins, spec §2.1)* halugraph's own skills (skills.test.ts checks their rules). */
const HLG_SKILLS = ['hlg-web-audio', 'hlg-audio-reactive', 'hlg-shaders', 'hlg-three', 'hlg-generative-art', 'hlg-web-midi', 'hlg-capture', 'hlg-render-performance'];

describe('template file tree (spec §2)', () => {
  const required = [
    '_hlg',
    '_gitignore',
    '_gitattributes',
    'AGENTS.md',
    'CLAUDE.md',
    'README.md',
    '_claude/settings.json',
    // (plugins, spec §2.1) halugraph's skills, byte for byte twice: Claude Code and OpenCode read .claude/skills/, Codex .codex/skills/
    ...HLG_SKILLS.flatMap((name) => [`_claude/skills/${name}/SKILL.md`, `_codex/skills/${name}/SKILL.md`]),
    '_codex/config.toml',
    '_codex/rules/halugraph.rules',
    '_mcp.json',
    'opencode.json',
    'tools/cmd/halugraph-mcp.mjs',
    'tools/doc/halugraph-mcp.md',
    'tools/cmd/halugraph-picture.mjs',
    'tools/doc/halugraph-picture.md',
    'graphs/main.yml',
    'graphs/examples/hello-button.yml',
    'graphs/examples/synth.yml',
    'graphs/examples/shader-art.yml',
    'graphs/examples/image-filter.yml',
    'graphs/examples/audio-visualizer.yml',
    'graphs/examples/lib/voice.yml',
    'graphs/examples/poly-synth.yml',
    'graphs/examples/sketch-to-app.yml',
    'agents/README.md',
    'agents/memory.md',
    'agents/notes/README.md',
    'agents/tmp/README.md',
    'agents/compiles/README.md',
    'agents/compiles/package.json',
    'process/compile.md',
    'process/review.md',
    'process/graphs.md',
    'process/node-authoring.md',
    // (manual split, spec §2.3) the client's commands and each agent's notes
    'process/client.md',
    'process/agent-claude-code.md',
    'process/agent-codex.md',
    'process/agent-opencode.md',
    'process/templates/vite-app/package.json',
    'process/templates/vite-app/index.html',
    'process/templates/vite-app/tsconfig.json',
    'process/templates/vite-app/vite.config.ts',
    'process/templates/vite-app/src/main.ts',
    'process/templates/vite-app/src/style.css',
    'process/templates/vite-app/src/hlg-runtime.ts',
    'process/templates/vite-app/src/vite-env.d.ts',
    'process/templates/vite-app/README.md',
    'process/templates/vite-app/public/manifest.webmanifest',
    'process/templates/vite-app/public/icon.svg',
    'util/README.md',
    'assets/README.md',
  ];

  it.each(required)('has %s', (rel) => {
    expect(exists(rel)).toBe(true);
  });

  it('ships every node type as nodes/<type>.yaml', () => {
    for (const type of Object.keys(ALL_TYPES)) expect(exists(`nodes/${type}.yaml`), type).toBe(true);
  });

  it('contains no JavaScript sources: generated apps and the template are TypeScript', () => {
    expect(listTemplateFiles().filter((f) => /\.(m?js|cjs|jsx)$/.test(f))).toEqual([]);
  });

  it('never points the agent at a JavaScript source of a generated app (docs, node types, the client and its help)', () => {
    const stale: string[] = [];
    // listTemplateFiles() leaves tools/ out: add the client, its reference and the tools README
    for (const f of [...listTemplateFiles(), 'tools/cmd/halugraph-client', 'tools/doc/halugraph-client.md', 'tools/README.md']) {
      if (!/\.(md|ya?ml|json|ts)$/.test(f) && f !== 'tools/cmd/halugraph-client') continue;
      for (const m of read(f).matchAll(/\b(?:src|app)\/[^\s`'"|)\]]*\.js\b/g)) stale.push(`${f}: ${m[0]}`);
    }
    expect(stale).toEqual([]);
  });

  it('contains no test files, dotfiles or node_modules (the folder is copied into user projects)', () => {
    for (const f of listTemplateFiles()) {
      expect(f, f).not.toMatch(/\.test\.|\.spec\./);
      expect(f.split('/').some((seg) => seg.startsWith('.')), f).toBe(false);
      expect(f, f).not.toMatch(/node_modules/);
    }
  });

  it('text files are UTF-8 without tabs in YAML, end with a newline and have no CRLF', () => {
    for (const f of listTemplateFiles()) {
      if (!/\.(md|ya?ml|json|ts|css|html)$/.test(f) && !['_hlg', '_gitignore', '_gitattributes'].includes(f)) continue;
      const text = read(f);
      expect(text.endsWith('\n'), `${f} ends with newline`).toBe(true);
      expect(text.includes('\r'), `${f} has CR`).toBe(false);
      if (/\.ya?ml$|^_hlg$/.test(f)) expect(text.includes('\t'), `${f} has a tab`).toBe(false);
    }
  });
});

/** Binary files (attachment assets: images, sounds) are copied verbatim by init and never read as text. */
const isBinary = (rel: string) => /\.(png|jpe?g|gif|webp|wav|mp3|ogg|webm|mp4|pdf|woff2?)$/i.test(rel);

describe('placeholders', () => {
  it('only the four allowed placeholders appear anywhere', () => {
    for (const f of listTemplateFiles().filter((x) => !isBinary(x))) {
      const text = read(f);
      for (const m of text.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) {
        expect(ALLOWED_PLACEHOLDERS, `${f}: {{${m[1]}}}`).toContain(m[1]);
      }
      // A stray "{{" without a closing pair is also suspicious in a template.
      const opens = (text.match(/\{\{/g) ?? []).length;
      const allowed = (text.match(/\{\{(PROJECT_NAME|PROJECT_DESCRIPTION|HALUGRAPH_VERSION|CREATED)\}\}/g) ?? []).length;
      expect(opens, `${f}: unmatched {{`).toBe(allowed);
    }
  });

  it('placeholders only appear in files that get substituted', () => {
    for (const f of listTemplateFiles()) {
      if (isTextTemplate(f) || isBinary(f)) continue;
      expect(read(f), f).not.toMatch(/\{\{(PROJECT_NAME|PROJECT_DESCRIPTION|HALUGRAPH_VERSION|CREATED)\}\}/);
    }
  });

  it('no JSON file uses placeholders (names with spaces/quotes would break JSON)', () => {
    for (const f of listTemplateFiles().filter((x) => x.endsWith('.json'))) expect(read(f), f).not.toMatch(/\{\{/);
  });
});

describe('.hlg (spec §3.1)', () => {
  it('uses all four placeholders and starts with the marker comment', () => {
    const text = read('_hlg');
    expect(text.split('\n')[0]).toMatch(/^# halugraph project marker/);
    for (const p of ALLOWED_PLACEHOLDERS) expect(text).toContain(`{{${p}}}`);
  });

  it('parses to the expected HlgFile after substitution', () => {
    const hlg = parseYaml(substitute(read('_hlg'), SAMPLE_VALUES));
    expect(hlg).toEqual({
      halugraph: '0.1.0',
      name: 'my-project',
      description: 'A reactive synth with a psychedelic visualizer',
      main: 'main',
      created: '2026-09-28T18:00:00.000Z',
    });
  });

  it.each([
    ['colons and quotes', 'Synth: "wobbly" pads', 'A: b # not a comment'],
    ['yaml keywords/numbers', 'yes', '123'],
    ['unicode', 'Kλang — 音', 'Ψυχεδελικό visualizer ✨'],
    ['leading specials', '- dash', '[bracket] {brace} & *star'],
    ['empty description', 'x', ''],
    ['spaces', 'my project with spaces', 'two  spaces and a tab\there'],
    ['YAML indicator characters first', '@home', '`tick` %YAML !tag |pipe >fold ?q'],
    ['long text', 'n'.repeat(300), 'word '.repeat(200).trim()],
  ])('round-trips awkward name/description values (%s)', (_label, name, description) => {
    const text = substitute(read('_hlg'), { ...SAMPLE_VALUES, PROJECT_NAME: name, PROJECT_DESCRIPTION: description });
    const hlg = parseYaml(text);
    expect(hlg.name).toBe(name);
    expect(hlg.description).toBe(description);
    expect(hlg.main).toBe('main');
    // …and halugraph's own reader agrees, without diagnostics.
    const parsed = parseHlgYaml(text);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.value).toMatchObject({ name, description, main: 'main', halugraph: '0.1.0', created: SAMPLE_VALUES.CREATED });
  });
});

describe('.gitignore (spec §2)', () => {
  it('ignores runtime, build and scratch files but keeps the READMEs and compile sources (real git)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg gitignore ✨ '));
    try {
      fs.writeFileSync(path.join(dir, '.gitignore'), read('_gitignore'));
      execFileSync('git', ['init', '-q'], { cwd: dir });
      const ignored = (rel: string) => {
        try {
          execFileSync('git', ['check-ignore', '-q', '--no-index', rel], { cwd: dir });
          return true;
        } catch {
          return false;
        }
      };
      for (const rel of [
        'node_modules/x/index.js',
        'util/halugraph.sock',
        'util/instance.json',
        'agents/tmp/draft.md',
        'agents/tmp/sub dir/file.txt',
        'agents/compiles/build/20260928-180000/index.html',
        'agents/compiles/build/latest/index.html',
        'agents/compiles/node_modules/vite/package.json',
        'agents/compiles/20260928-180000/app/node_modules/x.js',
        // `npm run build` inside an app folder (agents/compiles/README.md) writes app/dist/
        'agents/compiles/20260928-180000/app/dist/index.html',
        'agents/compiles/20260928-180000/app/dist/assets/index-abc123.js',
        // OpenCode's plan mode writes its plans into the work tree (spec §11.10)
        '.opencode/plans/1759400000000-tidy-synth.md',
        // (plugins) Claude Code's personal files: local settings ("don't ask again", --scope local plugins) and notes
        '.claude/settings.local.json',
        'CLAUDE.local.md',
      ]) {
        expect(ignored(rel), `${rel} should be ignored`).toBe(true);
      }
      for (const rel of [
        'agents/tmp/README.md',
        'util/README.md',
        'agents/memory.md',
        'agents/compiles/package.json',
        'agents/compiles/20260928-180000/plan.md',
        'agents/compiles/20260928-180000/app/src/nodes/main/app.ts',
        'agents/compiles/20260928-180000/app/src/nodes/main/dist.ts',
        'agents/compiles/20260928-180000/app/tsconfig.json',
        'agents/compiles/20260928-180000/input/graphs/main.yml',
        'graphs/main.yml',
        '.hlg',
        'opencode.json',
        // the rest of an artist's .opencode/ folder stays committable (OpenCode's own .opencode/.gitignore covers its packages)
        '.opencode/agents/reviewer.md',
        '.opencode/commands/tidy.md',
        // (plugins) the project's own Claude Code settings and skills are shared
        '.claude/settings.json',
        '.claude/skills/hlg-three/SKILL.md',
        '.codex/skills/hlg-three/SKILL.md',
        'CLAUDE.md',
      ]) {
        expect(ignored(rel), `${rel} should be tracked`).toBe(false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('contains every required entry', () => {
    const lines = read('_gitignore').split('\n').map((l) => l.trim());
    for (const entry of [
      'node_modules/',
      'util/*.sock',
      'util/instance.json',
      'agents/tmp/*',
      '!agents/tmp/README.md',
      'agents/compiles/build/',
      'agents/compiles/node_modules/',
      '.opencode/plans/',
      // (plugins, spec §2) Claude Code's personal files
      '.claude/settings.local.json',
      'CLAUDE.local.md',
    ]) {
      expect(lines, entry).toContain(entry);
    }
  });
});

describe('.gitattributes (spec §10)', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'core.autocrlf=true', '-c', 'core.safecrlf=false', '-c', 'user.name=hlg', '-c', 'user.email=hlg@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

  it('keeps every text file LF and batch files CRLF', () => {
    const lines = read('_gitattributes').split('\n').map((l) => l.trim());
    expect(lines).toContain('* text=auto eol=lf');
    expect(lines).toContain('*.[cC][mM][dD] text eol=crlf');
    expect(lines).toContain('*.[bB][aA][tT] text eol=crlf');
    expect(lines).toContain('assets/** binary');
    expect(read('_gitattributes')).not.toContain('{{'); // copied verbatim (no placeholder substitution)
  });

  it('git reads the attributes the way the project needs them (real git check-attr)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg gitattributes ✨ '));
    try {
      fs.writeFileSync(path.join(dir, '.gitattributes'), read('_gitattributes'));
      git(dir, 'init', '-q');
      const attrs = (rel: string) => {
        const out = git(dir, 'check-attr', 'text', 'eol', 'diff', '--', rel);
        return Object.fromEntries(out.trim().split('\n').map((l) => l.split(': ').slice(1) as [string, string]));
      };
      for (const rel of ['graphs/main.yml', 'nodes/ui/button.yaml', '.hlg', 'AGENTS.md', 'tools/cmd/halugraph-client', 'agents/compiles/20260928-180000/app/src/main.ts', 'assets/README.md', 'agents/memory.md']) {
        expect(attrs(rel), rel).toMatchObject({ eol: 'lf' });
        expect(['auto', 'set'], rel).toContain(attrs(rel).text);
      }
      expect(attrs('tools/cmd/halugraph-client.cmd')).toMatchObject({ text: 'set', eol: 'crlf' });
      // any letter case: git matches case-sensitively where core.ignorecase is false (Linux), so a SETUP.BAT
      // committed there would otherwise be LF — and cmd.exe misreads labels in an LF batch file
      for (const rel of ['tools/cmd/SETUP.BAT', 'tools/cmd/Run.Cmd']) expect(attrs(rel), rel).toMatchObject({ text: 'set', eol: 'crlf' });
      for (const rel of [
        'assets/4c6c216fde7979a9-chime.wav',
        'assets/0123456789abcdef-notes.md', // a text attachment is still content-addressed: bytes stay as they are
        'assets/0123456789abcdef-data.json',
        'agents/compiles/20260928-180000/input/assets/0123456789abcdef-notes.txt',
        'agents/compiles/20260928-180000/app/public/assets/switch/0123456789abcdef-logo.svg',
        'agents/notes/reference.png',
        'agents/compiles/build/latest/assets/font.woff2',
      ]) {
        expect(attrs(rel), rel).toMatchObject({ text: 'unset', diff: 'unset' });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a checkout with core.autocrlf=true (the Git for Windows default) gives back exactly the committed bytes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg autocrlf ✨ '));
    try {
      const files: Record<string, Buffer> = {
        '.gitattributes': Buffer.from(read('_gitattributes')),
        'graphs/main.yml': Buffer.from('nodes:\n  - id: app\n'),
        'tools/cmd/halugraph-client': fs.readFileSync(path.join(ROOT, 'tools', 'cmd', 'halugraph-client')),
        'tools/cmd/halugraph-client.cmd': fs.readFileSync(path.join(ROOT, 'tools', 'cmd', 'halugraph-client.cmd')),
        'assets/3cc0cd5b86f24ceb-tap-the-bell.sketch.png': fs.readFileSync(path.join(ROOT, 'assets', '3cc0cd5b86f24ceb-tap-the-bell.sketch.png')),
        'assets/0123456789abcdef-notes.md': Buffer.from('# notes\r\nwritten on Windows\r\nmixed\nlone\r'),
        'assets/fedcba9876543210-raw.bin': Buffer.from([0x0d, 0x0a, 0x0a, 0x0d, 0x00, 0x41, 0x0d, 0x0a]),
      };
      git(dir, 'init', '-q');
      for (const [rel, data] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), data);
      }
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'seed');
      expect(git(dir, 'status', '--porcelain')).toBe(''); // nothing is "modified" right after the commit
      for (const rel of Object.keys(files)) fs.rmSync(path.join(dir, rel));
      git(dir, 'checkout', '--', '.');
      for (const [rel, data] of Object.entries(files)) expect(fs.readFileSync(path.join(dir, rel)).equals(data), rel).toBe(true);
      // what git stores: LF for text (the .cmd too), the attachment bytes untouched
      expect(git(dir, 'show', 'HEAD:tools/cmd/halugraph-client.cmd')).not.toContain('\r');
      expect(git(dir, 'cat-file', '-p', 'HEAD:assets/0123456789abcdef-notes.md')).toBe('# notes\r\nwritten on Windows\r\nmixed\nlone\r');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CLAUDE.md', () => {
  it('is "@AGENTS.md", (manual split) "@process/agent-claude-code.md" and exactly one explanatory line', () => {
    const lines = read('CLAUDE.md').split('\n').filter((l) => l.trim() !== '');
    expect(lines[0]).toBe('@AGENTS.md');
    expect(lines[1]).toBe('@process/agent-claude-code.md');
    expect(lines).toHaveLength(3);
    expect(lines[2].length).toBeGreaterThan(20);
  });
});

describe('.claude/settings.json', () => {
  type Settings = { permissions: { allow: string[]; deny?: string[] } };
  const loadSettings = () => JSON.parse(read('_claude/settings.json')) as Settings;

  it('is valid JSON with a permissions.allow list of well-formed rules', () => {
    const settings = loadSettings();
    expect(Array.isArray(settings.permissions.allow)).toBe(true);
    for (const rule of [...settings.permissions.allow, ...(settings.permissions.deny ?? [])]) {
      // (M6) plus the one MCP rule: every tool of the project's own halugraph server (mcp-template.test.ts)
      expect(rule, rule).toMatch(/^(Bash|PowerShell|Read|Edit|Write|Glob|Grep)(\([^()]+\))?$|^mcp__halugraph$/);
      expect(rule, `${rule} uses the deprecated ":*" syntax`).not.toMatch(/:\*\)$/);
    }
    expect(new Set(settings.permissions.allow).size).toBe(settings.permissions.allow.length);
  });

  it.each([
    'Bash(tools/cmd/halugraph-client *)',
    'Bash(./tools/cmd/halugraph-client *)',
    'Bash(python3 tools/cmd/halugraph-client *)',
    'Bash(python tools/cmd/halugraph-client *)', // Windows: python3 may be the Microsoft Store stub
    'Bash(npm install *)',
    'Bash(npm ci *)',
    'Bash(npm run *)',
    'Bash(npm exec *)',
    'Bash(npx vite *)',
    'Bash(node *)',
    'Bash(mkdir *)',
    'Bash(cp *)',
    'Bash(rsync *)',
    'Bash(diff *)',
    'Bash(ls *)',
    'Bash(cat *)',
    'Bash(find *)',
    'Bash(grep *)',
    'Bash(command -v *)', // AGENTS.md §8 Browsers: look for playwright / chromium before saying there is none
    'Read(agents/**)',
    'Edit(agents/**)',
    'Write(agents/**)',
    'Read(process/**)',
    'Edit(graphs/**)',
    'Write(graphs/**)',
    'Edit(nodes/**)',
    'Write(nodes/**)',
  ])('allows %s', (rule) => {
    expect(loadSettings().permissions.allow).toContain(rule);
  });

  it('pre-approves the client in the PowerShell tool too (Claude Code on Windows), and nothing else there', () => {
    // Claude Code on Windows has a PowerShell tool next to the Bash tool (Git Bash). AGENTS.md §11 sends every
    // command to the Bash tool; should the agent still run the client in PowerShell, `tools/cmd/halugraph-client`
    // resolves to tools\cmd\halugraph-client.cmd there (verified on real Windows: client/tests/test_launcher.py).
    const ps = loadSettings().permissions.allow.filter((r) => r.startsWith('PowerShell('));
    expect(ps).toEqual(
      expect.arrayContaining([
        'PowerShell(tools/cmd/halugraph-client *)',
        'PowerShell(tools\\cmd\\halugraph-client *)',
        'PowerShell(tools\\cmd\\halugraph-client.cmd *)',
        'PowerShell(.\\tools\\cmd\\halugraph-client.cmd *)',
      ]),
    );
    for (const rule of ps) expect(rule, rule).toMatch(/^PowerShell\((\.[\\/])?tools[\\/]cmd[\\/]halugraph-client(\.cmd)? \*\)$/);
  });

  it('keeps process/ read-only (no pre-approved edits) and protects compile snapshots', () => {
    const settings = loadSettings();
    expect(settings.permissions.allow.some((r) => /^(Edit|Write)\(process/.test(r))).toBe(false);
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining(['Edit(agents/compiles/*/input/**)', 'Edit(agents/compiles/*/compile.json)']),
    );
  });

  it('denies file changes with Edit(...) rules only — Claude Code warns at every start that Write(...) deny rules are not matched by file permission checks (Edit covers every built-in file-changing tool)', () => {
    expect((loadSettings().permissions.deny ?? []).filter((r) => r.startsWith('Write('))).toEqual([]);
  });

  it('lets the agent look at attachments but never change them (assets/ is content-addressed, spec §12)', () => {
    const settings = loadSettings();
    expect(settings.permissions.allow).toContain('Read(assets/**)');
    expect(settings.permissions.allow.some((r) => /^(Edit|Write)\(assets/.test(r))).toBe(false);
    expect(settings.permissions.deny).toContain('Edit(assets/**)');
  });

  it('never pre-approves destructive or history-rewriting commands', () => {
    for (const rule of loadSettings().permissions.allow) {
      expect(rule, rule).not.toMatch(/Bash\((rm|sudo|git (push|reset|commit|checkout|clean)|curl|wget)\b/);
    }
  });
});

describe('agents/ and util/', () => {
  it('agents/compiles/package.json is the shared toolchain', () => {
    const pkg = JSON.parse(read('agents/compiles/package.json'));
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe('module');
    expect(pkg.devDependencies?.vite).toBe('^8.3.1');
    // TypeScript for the type check (compile.md Step 8): node node_modules/typescript/bin/tsc
    expect(pkg.devDependencies?.typescript).toMatch(/^\^(5\.9|[6-9])\./);
    expect(pkg.description).toContain('typescript/bin/tsc');
  });

  it('memory.md is a structured template seeded with the project description', () => {
    const text = read('agents/memory.md');
    for (const heading of ['Project understanding', 'User preferences', 'Decisions', 'Lessons']) {
      expect(text).toMatch(new RegExp(`^## .*${heading}`, 'mi'));
    }
    expect(text).toContain('{{PROJECT_DESCRIPTION}}');
  });

  it.each(['agents/README.md', 'agents/notes/README.md', 'agents/tmp/README.md', 'agents/compiles/README.md', 'util/README.md'])(
    '%s is a real explanation',
    (rel) => {
      expect(read(rel).trim().length).toBeGreaterThan(200);
    },
  );

  it('assets/README.md tells the artist what the folder is — and is itself never an attachment file (spec §12)', () => {
    const text = read('assets/README.md');
    expect(text.trim().length).toBeGreaterThan(200);
    // what the server, the snapshot, the clean-up and the UI treat as an asset: only content addresses
    expect(isAssetPath('assets/README.md')).toBe(false);
    for (const f of fs.readdirSync(path.join(ROOT, 'assets')).filter((n) => n !== 'README.md')) expect(isAssetPath(`assets/${f}`), f).toBe(true);
    expect(text).toMatch(/<hash>-<name>|content-addressed/i); // how the names are made
    expect(text).toMatch(/never rename|do not rename|don't rename/i);
    expect(text).toMatch(/never (edit|change)|do not edit|don't edit/i);
    expect(text).toMatch(/Inspector/); // how to attach
    expect(text).toContain('Clean up unused attachments'); // the File menu command
    expect(text).toMatch(/Git LFS/);
    expect(text).not.toMatch(/\{\{/); // no placeholders
  });

  it('util/README.md explains the runtime files', () => {
    const text = read('util/README.md');
    expect(text).toContain('halugraph.sock');
    expect(text).toContain('instance.json');
  });
});

describe('node types (spec §3.3, §3.4, §4)', () => {
  const types = loadNodeTypes();

  it('every node type file parses without YAML errors or warnings', () => {
    for (const f of yamlFiles('nodes/', ['.yaml', '.yml'])) {
      const doc = parseDocument(read(f));
      expect(doc.errors, f).toEqual([]);
      expect(doc.warnings, f).toEqual([]);
      expect(typeof doc.toJS(), f).toBe('object');
    }
  });

  it('the node set equals the spec §4 table plus the six special types', () => {
    expect(Object.keys(types).sort()).toEqual(Object.keys(ALL_TYPES).sort());
  });

  it('node type files use the .yaml extension', () => {
    for (const f of yamlFiles('nodes/', ['.yml'])) expect(f).toMatch(/\.yaml$/);
  });

  describe.each(Object.keys(ALL_TYPES).sort())('%s', (type) => {
    const def = types[type] ?? {};

    it('has only known, lowercase keys', () => {
      for (const key of Object.keys(def)) {
        expect(key).toBe(key.toLowerCase());
        expect(NODE_TYPE_KEYS.has(key), `unknown key ${key}`).toBe(true);
      }
    });

    it('has the four substantive core fields', () => {
      // Substantive = written for an AI compiler, not a stub. `function` is a role statement,
      // `approach` carries the implementation guidance and is the richest.
      const minLength: Record<(typeof CORE_FIELDS)[number], number> = {
        function: 80,
        approach: type === 'comment' ? 100 : 250,
        deliverables: 100,
        preconditions: 100,
      };
      for (const field of CORE_FIELDS) {
        const value = def[field];
        expect(typeof value, `${type}.${field}`).toBe('string');
        expect((value as string).trim().length, `${type}.${field} too short`).toBeGreaterThan(minLength[field]);
      }
    });

    it('has a one-line description, a category and a hex color', () => {
      expect(typeof def.description).toBe('string');
      expect((def.description as string).trim().length).toBeGreaterThan(10);
      expect(def.description as string).not.toMatch(/\n/);
      expect(typeof def.category).toBe('string');
      expect(def.color as string).toMatch(/^#[0-9a-f]{6}$/i);
      const folder = type.includes('/') ? type.split('/')[0] : '';
      expect(def.category).toBe(folder ? FOLDER_CATEGORY[folder] : 'Core');
      if (def.icon !== undefined) expect(def.icon as string).toMatch(/^[a-z0-9]+(_[a-z0-9]+)*$/);
    });

    it('declares exactly the default ports from the spec, each with a description', () => {
      const [inputs, outputs] = ALL_TYPES[type];
      expect(portNames(def.inputs ?? [])).toEqual(inputs);
      expect(portNames(def.outputs ?? [])).toEqual(outputs);
      for (const p of [...((def.inputs as RawPort[]) ?? []), ...((def.outputs as RawPort[]) ?? [])]) {
        expect(Object.keys(p).sort()).toEqual(['description', 'name']);
        expect(typeof p.description).toBe('string');
        expect((p.description as string).trim().length, `${type}.${p.name}`).toBeGreaterThan(8);
      }
    });

    it('mentions every default port by name in its definition', () => {
      const [inputs, outputs] = ALL_TYPES[type];
      const body = CORE_FIELDS.map((f) => String(def[f] ?? '')).join('\n');
      for (const name of [...inputs, ...outputs]) expect(body, `${type} never explains port "${name}"`).toContain(name);
    });
  });

  it('uses one consistent color per category (special types may differ)', () => {
    const byCategory = new Map<string, Set<string>>();
    for (const [name, def] of Object.entries(types)) {
      if (name in SPECIAL_TYPES) continue;
      const set = byCategory.get(String(def.category)) ?? new Set();
      set.add(String(def.color).toLowerCase());
      byCategory.set(String(def.category), set);
    }
    for (const [cat, colors] of byCategory) expect([...colors], cat).toHaveLength(1);
    const distinct = new Set([...byCategory.values()].map((s) => [...s][0]));
    expect(distinct.size).toBe(byCategory.size);
  });

  it('UI node types expose an element output documented as a DOM element', () => {
    for (const [name, [, outputs]] of Object.entries(SPEC_TYPES)) {
      if (!outputs.includes('element')) continue;
      const def = types[name];
      const port = (def.outputs as RawPort[]).find((p) => p.name === 'element');
      expect(String(port?.description), name).toMatch(/element/i);
    }
  });

  it('attachment hints (spec §12): exactly the documented types have one, with the documented accepts / role / hint', () => {
    const actual = Object.fromEntries(Object.entries(types).filter(([, def]) => def.attachments !== undefined).map(([name, def]) => [name, def.attachments]));
    expect(actual).toEqual(ATTACHMENT_HINTS);
  });

  it.each(Object.keys(ATTACHMENT_HINTS))('%s: the hint is written accepts → role → hint, short and one line', (type) => {
    const raw = read(`nodes/${type}.yaml`);
    const block = /^attachments:\n((?: {2}.*\n)+)/m.exec(raw);
    expect(block, 'attachments block').not.toBeNull();
    const keys = block![1].split('\n').filter((l) => /^ {2}[a-z]/.test(l)).map((l) => l.trim().split(':')[0]);
    expect(keys).toEqual(['accepts', 'role', 'hint'].filter((k) => k in ATTACHMENT_HINTS[type]));
    // the key comes after outputs (serializer order: known keys, then attachments, then extra)
    expect(raw.indexOf('\nattachments:')).toBeGreaterThan(raw.indexOf('\noutputs:'));
    const hint = ATTACHMENT_HINTS[type].hint;
    expect(hint.length).toBeLessThanOrEqual(64);
    expect(hint).not.toMatch(/[.\n]$/);
  });

  it.each(Object.entries(ATTACHMENT_HINTS).filter(([, h]) => h.role === 'embed').map(([t]) => t))(
    '%s: its texts tell the compiler how to use an embedded attachment (ctx.attachment) and what a wired input changes',
    (type) => {
      const def = types[type];
      const body = CORE_FIELDS.map((f) => String(def[f] ?? '')).join('\n');
      expect(body).toContain('ctx.attachment(');
      expect(body).toMatch(/embed/);
      expect(String(def.preconditions)).toMatch(/embedded/);
    },
  );

  it('output: its texts treat reference attachments as the design brief the compiler looks at', () => {
    const body = CORE_FIELDS.map((f) => String(types.output[f] ?? '')).join('\n');
    expect(body).toMatch(/reference attachments/);
    expect(body).toMatch(/sketch/);
    expect(body).toMatch(/plan\.md/);
  });

  it('accepts patterns are lower-case type/subtype or type/*; */* only last, next to explicit patterns (it accepts any embed, never claims a drop)', () => {
    for (const [type, h] of Object.entries(ATTACHMENT_HINTS)) {
      const accepts = h.accepts ?? [];
      for (const a of accepts) expect(a, type).toMatch(/^([a-z]+\/(\*|[a-z0-9.+-]+)|\*\/\*)$/);
      if (accepts.includes('*/*')) {
        expect(accepts.indexOf('*/*'), `${type}: */* goes last`).toBe(accepts.length - 1);
        expect(accepts.filter((a) => a !== '*/*').length, `${type}: */* only next to explicit patterns (the drop targets)`).toBeGreaterThan(0);
      }
    }
    expect(Object.entries(ATTACHMENT_HINTS).filter(([, h]) => h.accepts?.includes('*/*')).map(([t]) => t)).toEqual(['data/file']);
  });

  it('audio node types talk about Web Audio', () => {
    for (const name of Object.keys(SPEC_TYPES).filter((n) => n.startsWith('audio/'))) {
      const def = types[name];
      expect(`${def.approach}\n${def.deliverables}`, name).toMatch(/AudioNode|AudioContext|Web Audio|AudioParam/);
    }
  });
});

describe('graphs (spec §3.2, §4.3)', () => {
  const graphs = loadGraphs();
  const types = loadNodeTypes();
  const exampleNames = Object.keys(graphs).filter((g) => g.startsWith('examples/') && !g.startsWith('examples/lib/'));

  it('has exactly the seeded graphs', () => {
    expect(Object.keys(graphs).sort()).toEqual(
      [
        'main',
        'examples/hello-button',
        'examples/synth',
        'examples/shader-art',
        'examples/image-filter',
        'examples/audio-visualizer',
        'examples/lib/voice',
        'examples/poly-synth',
        'examples/sketch-to-app',
      ].sort(),
    );
  });

  it('every graph file parses without YAML errors or warnings', () => {
    for (const f of yamlFiles('graphs/', ['.yml', '.yaml'])) {
      const doc = parseDocument(read(f));
      expect(doc.errors, f).toEqual([]);
      expect(doc.warnings, f).toEqual([]);
    }
  });

  describe.each(Object.keys(graphs).sort())('%s', (name) => {
    const graph = graphs[name];
    const nodes = graph.nodes ?? [];

    it('has a description and nodes', () => {
      expect(typeof graph.description).toBe('string');
      expect(String(graph.description).trim().length).toBeGreaterThan(10);
      expect(nodes.length).toBeGreaterThan(0);
    });

    it('node ids are valid and unique', () => {
      const ids = nodes.map((n) => n.id);
      for (const id of ids) expect(String(id)).toMatch(/^[A-Za-z_][A-Za-z0-9_-]*$/);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('every node has id, type, action, integer position, inputs and outputs', () => {
      for (const n of nodes) {
        expect(typeof n.id).toBe('string');
        expect(typeof n.type, String(n.id)).toBe('string');
        expect(typeof n.action, String(n.id)).toBe('string');
        expect(String(n.action).trim().length, `${n.id} has an empty action`).toBeGreaterThan(3);
        expect(Number.isInteger(n.position?.x), `${n.id}.position.x`).toBe(true);
        expect(Number.isInteger(n.position?.y), `${n.id}.position.y`).toBe(true);
        expect(n.position!.x as number).toBeGreaterThanOrEqual(0);
        expect(n.position!.y as number).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(n.inputs), `${n.id}.inputs`).toBe(true);
        expect(Array.isArray(n.outputs), `${n.id}.outputs`).toBe(true);
      }
    });

    it('every port has a name and a connection key', () => {
      for (const n of nodes) {
        for (const p of [...(n.inputs ?? []), ...(n.outputs ?? [])]) {
          expect(typeof p.name, `${n.id}`).toBe('string');
          expect(String(p.name).length, `${n.id} has an unnamed port`).toBeGreaterThan(0);
          expect('connection' in p, `${n.id}.${p.name} lacks connection`).toBe(true);
        }
        for (const side of ['inputs', 'outputs'] as const) {
          const names = portNames(n[side]);
          expect(new Set(names).size, `${n.id} duplicate ${side}`).toBe(names.length);
        }
      }
    });

    it('every node type exists and ports match the type (or the subgraph interface)', () => {
      for (const n of nodes) {
        const type = String(n.type);
        expect(types[type], `${n.id}: unknown type ${type}`).toBeDefined();
        const ins = portNames(n.inputs);
        const outs = portNames(n.outputs);
        if (type === 'subgraph') {
          expect(typeof n.graph, `${n.id}.graph`).toBe('string');
          const target = graphs[String(n.graph)];
          expect(target, `${n.id}: unknown subgraph ${n.graph}`).toBeDefined();
          expect(String(n.graph)).not.toBe(name);
          expect([ins, outs]).toEqual(graphInterface(target));
        } else if (type === 'graph-input') {
          expect(ins).toEqual([]);
          expect(outs).toHaveLength(1);
        } else if (type === 'graph-output') {
          expect(ins).toHaveLength(1);
          expect(outs).toEqual([]);
        } else if (type !== 'freeform') {
          expect([ins, outs], `${n.id} (${type}) ports`).toEqual(ALL_TYPES[type]);
        }
      }
    });

    it('links are well-formed, resolvable and symmetric', () => {
      expect(checkLinks(graph)).toEqual([]);
    });

    // The canvas renders nodes 190–320 px wide (src/ui/editors/graph/graphStyles.ts .hlg-node) and, with a
    // wrapped action text, up to ~210 px tall for 5 port rows (measured in Chromium). The boxes here are
    // a little larger than that, and neighbours keep a gap for the wires, so an example opens clean.
    it('nodes are laid out without overlaps at their rendered size (with room for wires)', () => {
      const NODE_W = 320;
      const GAP = 24;
      const boxes = nodes.map((n) => {
        const ports = Math.max(n.inputs?.length ?? 0, n.outputs?.length ?? 0);
        const w = typeof n.size?.width === 'number' ? n.size.width : NODE_W;
        const h = typeof n.size?.height === 'number' ? n.size.height : 120 + 24 * ports;
        return { id: n.id, x: n.position!.x as number, y: n.position!.y as number, w: w + GAP, h: h + GAP };
      });
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i];
          const b = boxes[j];
          const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
          expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false);
        }
      }
    });

    it('comment nodes have no ports (and are the only nodes that may be unwired)', () => {
      for (const n of nodes.filter((x) => x.type === 'comment')) {
        expect(n.inputs).toEqual([]);
        expect(n.outputs).toEqual([]);
      }
    });

    it('graph-input / graph-output port names are unique', () => {
      const [ins, outs] = graphInterface(graph);
      expect(new Set(ins).size).toBe(ins.length);
      expect(new Set(outs).size).toBe(outs.length);
    });
  });

  it('main.yml: output node "app" plus a "Start here" comment', () => {
    const main = graphs.main;
    const app = main.nodes!.find((n) => n.id === 'app');
    expect(app?.type).toBe('output');
    expect(portNames(app!.inputs)).toEqual(['content', 'title', 'style', 'url', 'description']);
    const comment = main.nodes!.find((n) => n.type === 'comment');
    expect(String(comment?.action)).toMatch(/Start here/);
    expect(String(comment?.action)).toContain('Help → Hands-on tour walks you through it'); // Help → Tutorial is the guide in the chat
    expect(main.nodes!.filter((n) => n.type === 'output')).toHaveLength(1);
  });

  it.each(exampleNames)('%s has exactly one output node, wired', (name) => {
    const outs = graphs[name].nodes!.filter((n) => n.type === 'output');
    expect(outs).toHaveLength(1);
    const content = outs[0].inputs!.find((p) => p.name === 'content');
    expect(connections(content!).length).toBeGreaterThan(0);
  });

  it.each(exampleNames)('%s wires every UI element into the page and leaves no orphan nodes', (name) => {
    for (const n of graphs[name].nodes!) {
      if (n.type === 'comment') continue;
      const wired = [...(n.inputs ?? []), ...(n.outputs ?? [])].some((p) => connections(p).length > 0);
      expect(wired, `${n.id} is not connected`).toBe(true);
      const element = (n.outputs ?? []).find((p) => p.name === 'element');
      if (String(n.type).startsWith('ui/') && element) {
        expect(connections(element).length, `${n.id}.element not shown`).toBeGreaterThan(0);
      }
    }
  });

  it.each(exampleNames)('%s has an explanatory comment', (name) => {
    expect(graphs[name].nodes!.some((n) => n.type === 'comment')).toBe(true);
  });

  it('examples using audio nodes reach an audio/dac', () => {
    for (const name of exampleNames) {
      const nodes = graphs[name].nodes!;
      const usesAudio = nodes.some((n) => /^(audio\/(oscillator|noise)|media\/audio)$/.test(String(n.type)) || n.type === 'subgraph');
      if (usesAudio) expect(nodes.some((n) => n.type === 'audio/dac'), name).toBe(true);
    }
  });

  it('examples/lib/voice exposes frequency, gate → signal and contains no output node', () => {
    const voice = graphs['examples/lib/voice'];
    expect(graphInterface(voice)).toEqual([['frequency', 'gate'], ['signal']]);
    expect(voice.nodes!.some((n) => n.type === 'output')).toBe(false);
  });

  it('examples/poly-synth calls examples/lib/voice through two subgraph nodes', () => {
    const subs = graphs['examples/poly-synth'].nodes!.filter((n) => n.type === 'subgraph');
    expect(subs).toHaveLength(2);
    for (const s of subs) expect(s.graph).toBe('examples/lib/voice');
  });

  it('matches the example wiring described in the spec', () => {
    const typesIn = (g: string) => new Set(graphs[g].nodes!.map((n) => String(n.type)));
    expect([...typesIn('examples/hello-button')]).toEqual(expect.arrayContaining(['ui/button', 'ui/label', 'output']));
    expect([...typesIn('examples/synth')]).toEqual(
      expect.arrayContaining(['ui/keyboard', 'audio/oscillator', 'audio/envelope', 'audio/filter', 'audio/gain', 'audio/dac', 'ui/slider', 'output']),
    );
    expect([...typesIn('examples/shader-art')]).toEqual(expect.arrayContaining(['time/clock', 'input/mouse', 'graphics/shader', 'output']));
    expect([...typesIn('examples/image-filter')]).toEqual(
      expect.arrayContaining(['data/file', 'media/image', 'graphics/image-filter', 'ui/slider', 'output']),
    );
    expect([...typesIn('examples/audio-visualizer')]).toEqual(
      expect.arrayContaining(['media/audio', 'audio/analyser', 'graphics/canvas', 'audio/dac', 'output']),
    );
    expect([...typesIn('examples/sketch-to-app')]).toEqual(expect.arrayContaining(['ui/button', 'media/audio', 'ui/label', 'audio/dac', 'output']));
  });

  it('examples/sketch-to-app shows both attachment roles: a reference sketch on the App, an embedded sound on the chime (spec §12)', () => {
    const nodes = graphs['examples/sketch-to-app'].nodes!;
    const withAttachments = nodes.filter((n) => Array.isArray(n.attachments));
    expect(withAttachments.map((n) => n.id)).toEqual(['chime', 'app']);
    const [chime, app] = withAttachments.map((n) => n.attachments as Array<Record<string, unknown>>);
    expect(chime).toEqual([
      { file: expect.stringMatching(/^assets\/[0-9a-f]{16}-chime\.wav$/), name: 'chime', role: 'embed', mime: 'audio/wav', description: expect.any(String) },
    ]);
    expect(app).toEqual([
      {
        file: expect.stringMatching(/^assets\/[0-9a-f]{16}-tap-the-bell\.sketch\.png$/),
        name: 'layout sketch',
        role: 'reference',
        mime: 'image/png',
        description: expect.stringMatching(/Tap the bell/),
      },
    ]);
    for (const a of [...chime, ...app]) {
      expect(exists(String(a.file)), String(a.file)).toBe(true);
      expect(String(a.description).length).toBeGreaterThan(30);
    }
    // the actions say how the attachments are used; the embed is played by a wired button
    expect(String(nodes.find((n) => n.id === 'app')!.action)).toMatch(/attached sketch/);
    expect(String(nodes.find((n) => n.id === 'chime')!.action)).toMatch(/attached chime/);
    expect(connections(nodes.find((n) => n.id === 'chime')!.inputs!.find((p) => p.name === 'play')!)).toEqual(['bell.clicked']);
  });

  it('graph attachments are written file → name → role → mime → description, after outputs (the canonical order, spec §12)', () => {
    for (const f of yamlFiles('graphs/', ['.yml', '.yaml'])) {
      const text = read(f);
      for (const m of text.matchAll(/\n( {4})attachments:\n((?:\1 {2}.*\n)+)/g)) {
        const keys = m[2].split('\n').filter((l) => /^ {6}(- | {2})?[a-z]+:/.test(l)).map((l) => l.trim().replace(/^- /, '').split(':')[0]);
        expect(keys.join(','), f).toMatch(/^(file,name,role(,mime)?(,description)?,?)+$/);
      }
      // every node's attachments come after its outputs
      for (const block of text.split('\n  - id: ').slice(1)) {
        if (block.includes('\n    attachments:')) expect(block.indexOf('\n    attachments:'), f).toBeGreaterThan(block.indexOf('\n    outputs:'));
      }
    }
  });

  it('the hello-button example is the tutorial end state (button.clicked → label.text)', () => {
    const g = graphs['examples/hello-button'];
    const button = g.nodes!.find((n) => n.type === 'ui/button')!;
    const label = g.nodes!.find((n) => n.type === 'ui/label')!;
    const clicked = button.outputs!.find((p) => p.name === 'clicked')!;
    expect(connections(clicked)).toContain(`${label.id}.text`);
    expect(String(label.action)).toMatch(/how many times the button was clicked/i);
  });
});

describe('agent documentation', () => {
  const readOrEmpty = (rel: string) => (exists(rel) ? read(rel) : '');
  const agents = readOrEmpty('AGENTS.md');
  const docs = listTemplateFiles().filter((f) => f.endsWith('.md'));

  it('(manual split) AGENTS.md §8 names every client command; process/client.md has each command and sub-command', () => {
    const tools = between(agents, '## 8. Tools', '## 9.');
    for (const cmd of Object.keys(CLIENT_COMMANDS)) {
      // `cmd`, `cmd a|b…` (`errors list|clear`, `compile start|…`) or `info` (`project`)
      expect(tools, cmd).toMatch(new RegExp(`\`${cmd}(?: [a-z]+(?:\\|[a-z]+)*)?\``));
    }
    expect(tools).toContain('`errors list|clear`');
    expect(tools).toContain('`compile start|progress|done|list|request`');
    expect(tools).toContain('`task start|update|show`');
    expect(tools).toContain('`info` (`project`)');
    const client = readOrEmpty('process/client.md');
    for (const cmd of Object.keys(CLIENT_COMMANDS)) {
      expect(client, cmd).toMatch(new RegExp(`halugraph-client ${cmd}(\\s|\`|$)`, 'm'));
    }
    // a sub-command in its own form: `tools/cmd/halugraph-client compile start ID` · `compile done ID …` (one table row)
    for (const sub of ['compile start', 'compile progress', 'compile done', 'compile list', 'compile request', 'task start', 'task update', 'task show', 'errors list', 'errors clear', 'dialog-wait', 'dialog-cancel']) {
      expect(client, sub).toMatch(new RegExp(`(\`|halugraph-client )${sub}\\b`));
    }
  });

  it('(agent compiles) the manual: a compile may be one the agent requested (§3); §5 requests one only when asked, after validate, else Compile (F5); process/client.md has the row', () => {
    const one = (text: string) => text.replace(/\s+/g, ' ');
    expect(between(agents, '## 3. Events', '## 4.')).toContain('| `compile` | the user pressed **Compile** (F5), or you requested it (§5) |');
    const s5 = one(between(agents, '## 5. Handling a `message`', '## 6.'));
    expect(s5).toContain('- **"…and compile" / "build it"** → only when asked (the event\'s steps say what counts): after `validate`, `tools/cmd/halugraph-client compile request`. Refused or unsure → ask for **Compile (F5)**.');
    expect(s5).not.toContain('you cannot start');
    // the command stays on one line, so docs-client.test.ts runs it through the real parser (exit 3 = parsed)
    expect(agents).toMatch(/^ {2}`tools\/cmd\/halugraph-client compile request`\. /m);
    expect(between(agents, '## 8. Tools', '## 9.')).toContain('`compile start|progress|done|list|request`');
    const row = readOrEmpty('process/client.md').split('\n').find((l) => l.includes('halugraph-client compile start'));
    expect(row).toContain('· `compile request [--graph G] [--reason R]` | compile lifecycle; `request`: only while a message asks (AGENTS.md §5) |');
  });

  it('AGENTS.md covers the operating essentials', () => {
    for (const needle of [
      'tools/doc/halugraph-client.md',
      'tools/doc/<name>.md',
      '600000',
      '--timeout 100',
      'agents/memory.md',
      'agents/notes/',
      'agents/tmp/',
      'process/compile.md',
      'process/review.md',
      'process/node-authoring.md',
      'process/client.md',
      'plan.md',
      'exit code 3',
      '--state idle',
      '--state busy',
      '"Agent ready"',
      '--level success',
    ]) {
      expect(agents, needle).toContain(needle);
    }
    for (const event of ['compile', 'message', 'answer', 'cancel', 'task', 'timeout', 'shutdown']) {
      expect(agents, event).toMatch(new RegExp(`\\|\\s*\`${event}\``));
    }
    expect(agents).toMatch(/never end the loop/i);
    expect(agents).toMatch(/instructions/);
  });

  it('process/compile.md contains the exact build command and the key conventions', () => {
    const compile = read('process/compile.md');
    expect(compile).toContain(
      'node ../../node_modules/vite/bin/vite.js build --outDir ../../build/<id> --emptyOutDir --base ./ 2>&1 | tee ../build.log',
    );
    expect(compile).toContain('node ../../node_modules/typescript/bin/tsc --noEmit -p .');
    for (const needle of [
      'diff -r',
      'app/src/nodes/<graph>/<nodeId>.ts',
      'app/src/graphs/<graph>.ts',
      'hlg-runtime.ts',
      'tsc --noEmit',
      'Never write `any`',
      'agents/compiles/build/<id>/index.html',
      'npm install',
      'plan.md',
      'agents/memory.md',
      '/preview/<id>/',
      'user gesture',
      'CDN',
    ]) {
      expect(compile, needle).toContain(needle);
    }
  });

  it('process/compile.md gives safe identifier rules and a build command that runs from the project root', () => {
    const compile = read('process/compile.md');
    for (const needle of ['node_<id>', 'graph_<name>', 'reserved words', 'node agents/compiles/node_modules/vite/bin/vite.js build agents/compiles/<id>/app', 'error during build', '✓ built in']) {
      expect(compile, needle).toContain(needle);
    }
  });

  it('no procedure changes the working directory (the shell keeps it; every command is root-relative)', () => {
    for (const f of ['AGENTS.md', 'process/compile.md', 'process/review.md', 'process/graphs.md', 'process/node-authoring.md', 'process/client.md', 'process/agent-claude-code.md', 'process/agent-codex.md', 'process/agent-opencode.md']) {
      for (const block of read(f).matchAll(/```bash\n([\s\S]*?)```/g)) {
        for (const line of block[1].split('\n')) expect(line, `${f}: ${line}`).not.toMatch(/(^|[;&(|]\s*)cd\s/);
      }
    }
  });

  it('AGENTS.md is cheap to load: startup does not read the long client reference; (manual split) process/client.md §1 has every command with its flags', () => {
    const startup = between(agents, '## 1. Startup', '## 2.');
    // The long reference is opened on demand only (it costs ~35 KB of context per read).
    for (const line of startup.split('\n').filter((l) => l.startsWith('- ['))) expect(line).not.toContain('tools/doc/halugraph-client.md');
    expect(startup).toMatch(/tools\/doc\/halugraph-client\.md[^\n]*\n?[^\n]*(only|details)/);
    expect(startup).toContain('`process/client.md`');
    const commands = between(readOrEmpty('process/client.md'), '## 1. Commands', '## 2.');
    // each flag in its own command's usage cell (the first one of its row), never only in a purpose cell
    const usage = (cmd: string) =>
      commands
        .split('\n')
        .filter((l) => l.startsWith('| `'))
        .map((l) => l.replace(/\\\|/g, '\u0000').split('|')[1])
        .find((cell) => new RegExp(`halugraph-client ${cmd}(\\s|\`)`).test(cell));
    for (const [cmd, flags] of Object.entries(CLIENT_COMMANDS)) {
      const cell = usage(cmd);
      expect(cell, `process/client.md §1 has a row for ${cmd}`).toBeDefined();
      for (const flag of flags) {
        if (['--no-input', '--timeout'].includes(flag) && cmd !== 'wait') continue; // rarely needed: in the reference
        expect(cell, `${cmd} ${flag}`).toMatch(new RegExp(`${flag}(?![a-z-])`));
      }
    }
    expect(between(agents, '## 8. Tools', '## 9.')).toMatch(/Exit codes/);
    // Keep the manual itself compact: it is loaded into every session through CLAUDE.md (and Codex reads
    // only its first 32 KiB). 18000 until M4; M5 added the Codex section (§12); M7 the browser rule (§8 Browsers:
    // an agent on halugraph.com said there was no browser without looking where Playwright is); + OpenCode
    // (§1 tool names and hello name, §7, §13). One constant for every test: agentsMdBudget.ts.
    expect(Buffer.byteLength(agents, 'utf8')).toBeLessThan(AGENTS_MD_BUDGET);
  });

  it('AGENTS.md has a short Windows section: Git Bash runs every command unchanged, cmd/PowerShell use the .cmd (spec §10)', () => {
    const windows = agents.slice(agents.indexOf('## 11. Windows'));
    expect(agents).toContain('## 11. Windows');
    expect(windows).toContain('Git Bash');
    expect(windows).toMatch(/unchanged/);
    // Claude Code on Windows also has a PowerShell tool (primary when enabled), where the POSIX commands of
    // process/ break (`cp a b dir/`, `diff -rq`, `grep`, `node -e` quoting): the agent must pick the Bash tool.
    expect(windows).toContain('**Bash tool**');
    expect(windows).toMatch(/not the PowerShell tool/);
    expect(windows).toContain('Git for Windows');
    expect(windows).toContain('tools\\cmd\\halugraph-client.cmd');
    expect(fs.existsSync(path.join(ROOT, 'tools', 'cmd', 'halugraph-client.cmd'))).toBe(true);
    expect(windows).toContain('`127`');
    expect(windows).toContain('HALUGRAPH_PYTHON');
    expect(between(agents, '## 8. Tools', '## 9.')).toMatch(/`127` no python found \(§11\)/);
    // the everyday commands stay POSIX-shell commands: no Windows-only spelling outside §11
    expect(agents.slice(0, agents.indexOf('## 11. Windows'))).not.toMatch(/tools\\cmd|\.cmd\b|python3? tools/);
  });

  it('AGENTS.md waits for a stopped halugraph with ping --wait, never with sleep', () => {
    const section9 = between(agents, '## 9.', '## 10.');
    expect(section9).toContain('tools/cmd/halugraph-client ping --wait 540');
    expect(section9).toContain('600000');
    expect(agents).not.toMatch(/\bsleep\b \d|`sleep \d/);
    const settings = JSON.parse(read('_claude/settings.json')) as { permissions: { allow: string[] } };
    expect(settings.permissions.allow).not.toContain('Bash(sleep *)');
  });

  it('AGENTS.md keeps the loop alive through wait failures and agrees with tools/README.md about tools/', () => {
    expect(agents).toMatch(/killed it/);
    expect(agents).toMatch(/exits with code `2`/);
    expect(agents).toContain('tools/README.md');
    expect(agents).not.toMatch(/`tools\/`\s*\|\s*halugraph\s*\|\s*use; do not modify/);
  });

  it('output.yaml maps style objects onto the theme variables of style.css', () => {
    const output = parseYaml(read('nodes/output.yaml')) as Record<string, string>;
    expect(output.approach).toContain('--hlg-accent');
    const css = read('process/templates/vite-app/src/style.css');
    expect(css).toContain('--hlg-accent:');
    expect(css).toContain('--hlg-bg:');
  });

  it('process/review.md explains severities with exact error commands', () => {
    const review = read('process/review.md');
    for (const sev of ['error', 'warning', 'info']) expect(review).toContain(`--severity ${sev}`);
    expect(review).toContain('--compile');
    expect(review).toContain('--node');
  });

  it('process/node-authoring.md explains the node type format', () => {
    const text = read('process/node-authoring.md');
    for (const needle of ['function', 'approach', 'deliverables', 'preconditions', 'inputs', 'outputs', 'category', 'color', 'notify']) {
      expect(text, needle).toContain(needle);
    }
  });

  /** The text of a markdown section from `start` up to (not including) `end` (or the end of the file). */
  const between = (text: string, start: string, end?: string) => {
    const from = text.indexOf(start);
    expect(from, `missing section ${start}`).toBeGreaterThanOrEqual(0);
    const to = end ? text.indexOf(end, from + start.length) : -1;
    return to < 0 ? text.slice(from) : text.slice(from, to);
  };

  it('process/compile.md Step 1 catches a compile that was cancelled while it was queued', () => {
    const step1 = between(read('process/compile.md'), '### Step 1', '### Step 2');
    expect(step1).toContain('tools/cmd/halugraph-client events');
    expect(step1).toMatch(/`cancel`[\s\S]{0,80}`<id>`/);
    expect(step1).toContain('§5');
  });

  it('process/compile.md takes fan-in order from the resolved graph and knows unresolved nodes', () => {
    const step2 = between(read('process/compile.md'), '### Step 2', '### Step 3');
    expect(step2).toMatch(/order of that input port's `connection` list/);
    expect(step2).toContain('definition: null');
  });

  it('process/compile.md skips reuse when the previous compile folder was deleted', () => {
    const step6 = between(read('process/compile.md'), '### Step 6', '### Step 7');
    expect(step6).toMatch(/agents\/compiles\/<prev>\/[^\n]*(no longer exists|was deleted)/);
  });

  it('process/compile.md Step 12 relies on the notifications halugraph sends for compile done (no duplicate toasts)', () => {
    const done = between(read('process/compile.md'), '### Step 12', '### Step 13');
    expect(done).toMatch(/— Done/);
    expect(done).not.toMatch(/halugraph-client notify [^\n]*--level error/);
    expect(done).toMatch(/error\s+notification/);
    expect(done).toMatch(/"Build <id> ready"/);
  });

  it('process/compile.md type-checks before it builds and fixes type errors before building (spec §8)', () => {
    const compile = read('process/compile.md');
    const steps = [...compile.matchAll(/^### Step (\d+) — (.+)$/gm)].map((m) => [Number(m[1]), m[2]] as const);
    expect(steps.map(([n]) => n)).toEqual(steps.map((_, i) => i + 1)); // numbered 1..n without gaps
    const titled = (word: string) => steps.find(([, title]) => title.toLowerCase().includes(word))?.[0] ?? -1;
    expect(titled('type-check')).toBeGreaterThan(titled('generate'));
    expect(titled('build')).toBeGreaterThan(titled('type-check'));
    expect(titled('fix')).toBeGreaterThan(titled('build'));
    const step8 = between(compile, '### Step 8', '### Step 9');
    expect(step8).toContain('node agents/compiles/node_modules/typescript/bin/tsc --noEmit -p agents/compiles/<id>/app');
    expect(step8).toMatch(/fix all of them before building/i);
    // Every "Step N" cross-reference points at a step with a matching purpose.
    for (const m of compile.matchAll(/\(Step (\d+)\)|go back to Step (\d+)/g)) {
      const n = Number(m[1] ?? m[2]);
      expect(steps.some(([k]) => k === n), m[0]).toBe(true);
    }
  });

  it('process/review.md says what to do with the validator findings already in the compile event', () => {
    const review = read('process/review.md');
    for (const needle of ['definition: null', 'unknown-type', 'dangling-link', 'no-output', 'subgraph-port-mismatch']) {
      expect(review, needle).toContain(needle);
    }
  });

  it('AGENTS.md: every ask outcome is handled and failures leave no stale error status', () => {
    expect(agents).toContain('"cancelled"');
    expect(agents).not.toMatch(/--state error`?,? tell the user[^\n]*\n?[^\n]*then go idle/);
    expect(between(agents, '**Status discipline**', '**Questions')).toMatch(/error\s+notification/);
  });

  it('process/node-authoring.md tells the agent to write graphs in the canonical format (no reformat on save)', () => {
    const text = read('process/node-authoring.md');
    expect(text).toContain('`id`, `type`, `label`, `graph`, `action`');
    expect(text).toContain('connection: ""');
    expect(text).toMatch(/freeform/);
  });

  it('every documented client invocation uses a real command with valid flags', () => {
    const problems: string[] = [];
    for (const f of docs) {
      const text = read(f);
      for (const m of text.matchAll(/tools\/cmd\/halugraph-client\s+([a-z][a-z-]*)([^\n`]*)/g)) {
        const cmd = m[1];
        if (!(cmd in CLIENT_COMMANDS)) {
          problems.push(`${f}: unknown command "${cmd}"`);
          continue;
        }
        const rest = m[2].split(/\s+\|\s+|\s+&&\s+|\s{2,}#/)[0];
        const unquoted = rest.replace(/"[^"]*"|'[^']*'/g, '""');
        for (const flag of unquoted.match(/(?<=\s|^)--[a-z][a-z-]*/g) ?? []) {
          if (![...CLIENT_COMMANDS[cmd], ...GLOBAL_FLAGS].includes(flag)) problems.push(`${f}: "${cmd}" has no flag ${flag}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('relative markdown links point at files that exist in the project', () => {
    const problems: string[] = [];
    for (const f of docs) {
      for (const m of read(f).matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = m[1].split('#')[0];
        if (!target || /^[a-z]+:/i.test(target)) continue;
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(f), target));
        // tools/ belongs to another engineer; only its documented paths are allowed.
        if (resolved.startsWith('tools/')) {
          expect(['tools/README.md', 'tools/doc/halugraph-client.md', 'tools/cmd/halugraph-client']).toContain(resolved);
          continue;
        }
        const mapped = resolved.replace(/(^|\/)\.(?=[a-z])/g, '$1_');
        if (!exists(mapped) && !exists(resolved)) problems.push(`${f}: broken link ${m[1]}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('README.md (for the artist) names the project and explains how to start halugraph and the agent', () => {
    const text = read('README.md');
    expect(text).toContain('{{PROJECT_NAME}}');
    expect(text).toContain('Read AGENTS.md and strictly follow it');
    expect(text).toMatch(/halugraph /);
    for (const dir of ['graphs/', 'nodes/', 'agents/', 'process/', 'tools/']) expect(text).toContain(dir);
  });
});

describe('vite app template', () => {
  it('package.json is private ESM with dev/typecheck/build scripts and the TypeScript toolchain', () => {
    const pkg = JSON.parse(read('process/templates/vite-app/package.json'));
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe('module');
    expect(pkg.scripts.dev).toMatch(/^vite\b/);
    expect(pkg.scripts.typecheck).toBe('tsc --noEmit -p .');
    expect(pkg.scripts.build).toMatch(/^tsc --noEmit -p \. && vite build\b/);
    expect(Object.keys(pkg.devDependencies).sort()).toEqual(['typescript', 'vite']);
  });

  it('tsconfig.json: strict, noEmit, Bundler resolution, ES2022 + DOM, isolated modules, only src/', () => {
    const tsconfig = JSON.parse(read('process/templates/vite-app/tsconfig.json')) as { compilerOptions: Record<string, unknown>; include: string[] };
    expect(tsconfig.include).toEqual(['src']);
    expect(tsconfig.compilerOptions).toMatchObject({
      strict: true,
      noEmit: true,
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      isolatedModules: true,
      verbatimModuleSyntax: true,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
      types: [],
    });
    expect(tsconfig.compilerOptions.lib).toEqual(expect.arrayContaining(['ES2022', 'DOM', 'DOM.Iterable']));
    // Nothing that would let generated code slip past the checker.
    for (const loose of ['noImplicitAny', 'strictNullChecks', 'allowJs', 'checkJs']) expect(tsconfig.compilerOptions[loose], loose).toBeUndefined();
  });

  it('vite.config.ts uses a relative base and needs no dependencies', () => {
    const text = read('process/templates/vite-app/vite.config.ts');
    expect(text).toMatch(/base:\s*['"]\.\/['"]/);
    expect(text).not.toMatch(/\bimport\b/);
  });

  it('vite-env.d.ts references the Vite client types', () => {
    expect(read('process/templates/vite-app/src/vite-env.d.ts')).toMatch(/^\/\/\/ <reference types="vite\/client" \/>$/m);
  });

  it('index.html mounts #app and loads src/main.ts as a module without external URLs', () => {
    const text = read('process/templates/vite-app/index.html');
    expect(text).toContain('id="app"');
    expect(text).toMatch(/<script type="module" src="\.?\/src\/main\.ts"><\/script>/);
    expect(text).not.toMatch(/https?:\/\//);
  });

  it('the reference compile mirrors graphs/examples/hello-button.yml (one module per node, header, every wire)', () => {
    const base = 'process/templates/vite-app/src';
    const graph = loadGraphs()['examples/hello-button'];
    const wiring = read(`${base}/graphs/examples/hello-button.ts`);
    const main = read(`${base}/main.ts`);
    expect(main).toContain("from './graphs/examples/hello-button.ts'");
    for (const n of graph.nodes!) {
      const rel = `${base}/nodes/examples/hello-button/${n.id}.ts`;
      if (n.type === 'comment') {
        expect(exists(rel), `${n.id} is a comment and must not get a module`).toBe(false);
        continue;
      }
      const source = read(rel);
      expect(source).toMatch(new RegExp(`halugraph node\\s+${n.id}\\n`));
      expect(source).toMatch(new RegExp(`type\\s+${String(n.type).replace('/', '\\/')}\\n`));
      expect(source).toContain(`action          ${n.action}`);
      const ident = `node_${String(n.id).replace(/[^A-Za-z0-9_]/g, '_')}`;
      expect(source, 'compile.md §4.3: node factories are node_<id>').toMatch(new RegExp(`export default function ${ident}\\(ctx: NodeContext(<Outputs>)?\\): NodeInstance(<Inputs>)? \\{`));
      expect(source, 'compile.md §4.4: runtime imports keep the .ts extension, types use `type`').toMatch(/from '(\.\.\/)+hlg-runtime\.ts';/);
      expect(source).toMatch(/type NodeContext/);
      expect(source).not.toMatch(/\bany\b/);
      // every input port of the graph node has a handler type — build-time ones (the App's url, description) too
      const inputs = /type Inputs = \{([^}]*)\}/.exec(source);
      expect(inputs, `${n.id}: type Inputs`).not.toBeNull();
      expect([...inputs![1].matchAll(/(\w+)\??:/g)].map((m) => m[1]), String(n.id)).toEqual(portNames(n.inputs));
      expect(wiring).toContain(`g.add('${n.id}', ${ident}`);
      expect(wiring).toContain(`import ${ident} from '../../nodes/examples/hello-button/${n.id}.ts';`);
    }
    const edges: string[] = [];
    for (const n of graph.nodes!) {
      for (const p of n.outputs ?? []) for (const link of connections(p)) {
        const target = parseLink(link)!;
        edges.push(`${n.id}.${p.name}->${target.node}.${target.port}`);
      }
    }
    expect(wiring, 'compile.md §4.3: graph factories are graph_<name>').toContain('export default function graph_examples_hello_button({ app }: GraphDeps): Graph');
    const wired = [...wiring.matchAll(/g\.connect\('([^']+)', '([^']+)', '([^']+)', '([^']+)'\)/g)].map((m) => `${m[1]}.${m[2]}->${m[3]}.${m[4]}`);
    expect(wired.sort()).toEqual(edges.sort());
  });

  it('the source files never reference a CDN', () => {
    for (const f of listTemplateFiles().filter((x) => x.startsWith('process/templates/vite-app/') && /\.(ts|css|html|json)$/.test(x))) {
      expect(read(f), f).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    }
  });
});

describe('developer docs of templates/ (not copied into projects)', () => {
  const devDoc = (name: string) => fs.readFileSync(path.join(HERE, name), 'utf8');

  it('README.md, AGENTS.md and PROCESS.md exist next to project/, not inside it', () => {
    for (const name of ['README.md', 'AGENTS.md', 'PROCESS.md']) expect(devDoc(name).length, name).toBeGreaterThan(500);
  });

  it('README.md lists every test file of this folder', () => {
    const readme = devDoc('README.md');
    for (const f of fs.readdirSync(HERE).filter((x) => x.endsWith('.test.ts'))) expect(readme, f).toContain(`\`${f}\``);
  });

  it('the palette in README.md and process/node-authoring.md matches the node files', () => {
    const readme = devDoc('README.md');
    const authoring = read('process/node-authoring.md');
    for (const [name, def] of Object.entries(loadNodeTypes())) {
      const color = String(def.color);
      expect(readme, `${name} ${color}`).toContain(color);
      expect(authoring, `${name} ${color}`).toContain(color);
    }
  });
});

describe('custom ports in the agent docs (spec §7.3)', () => {
  const read = (rel: string) => fs.readFileSync(path.join(HERE, 'project', rel), 'utf8');

  it('process/compile.md says to implement custom ports from name, description and action; (manual split) AGENTS.md §6 points at its Step 2', () => {
    const md = read('process/compile.md');
    expect(md).toContain('"custom": true');
    expect(md).toMatch(/name[^.]*description[^.]*action/);
    expect(md).toMatch(/Custom ports[\s\S]{0,400}`Inputs` \/ `Outputs`/);
    const agents = read('AGENTS.md');
    const s6 = agents.slice(agents.indexOf('## 6. '), agents.indexOf('## 7. '));
    expect(s6).toMatch(/custom ports[^\n]*`process\/compile\.md` Step 2/);
  });

  it('process/node-authoring.md says when a recurring custom port becomes a node type default', () => {
    const md = read('process/node-authoring.md');
    expect(md).toContain('Custom ports → defaults');
    expect(md).toMatch(/keeps coming back/);
    expect(md).toContain('Add to node type defaults');
  });
});

describe('attachments in the agent docs (spec §12)', () => {
  const read = (rel: string) => fs.readFileSync(path.join(HERE, 'project', rel), 'utf8');

  it('(manual split) compile.md Step 2: references are looked at with the Read tool, embeds ship via ctx.attachment; AGENTS.md points there, and assets/ is not the agent\'s', () => {
    const compile = read('process/compile.md');
    const step2 = compile.slice(compile.indexOf('### Step 2'), compile.indexOf('### Step 3'));
    expect(step2).toMatch(/\*\*Attachments\*\*/);
    expect(step2).toMatch(/\*\*`reference`\*\*[^\n]*\n[^\n]*Read tool/);
    expect(step2).toMatch(/\*\*`embed`\*\*[\s\S]{0,300}ctx\.attachment\(/);
    const md = read('AGENTS.md');
    expect(md).toMatch(/attachments: `process\/compile\.md` Step 2/);
    expect(md).toMatch(/^\| `assets\/` \| the user \(the UI adds files\) \| read; never edit, rename or delete/m);
  });

  it('process/review.md explains every attachment validator code and what to check about attachments', () => {
    const md = read('process/review.md');
    const table = md.slice(md.indexOf('## 2. Findings the validator already reported'), md.indexOf('\n## ', md.indexOf('## 2. Findings the validator already reported') + 1));
    for (const code of ['missing-attachment', 'attachment-role-mismatch', 'unused-asset']) expect(table, code).toContain(`\`${code}\``);
    // what the resolver really does (src/shared/resolve.ts): an attachment whose file is no asset path is left
    // out of the resolved graph — the row must not tell the agent to "ignore" something it never sees
    const invalidRow = table.split('\n').find((l) => l.startsWith('| `invalid-attachment-path`'));
    expect(invalidRow, 'a row of its own for invalid-attachment-path').toBeDefined();
    expect(invalidRow).toMatch(/not in the resolved graph/);
    const duplicateRow = table.split('\n').find((l) => l.startsWith('| `duplicate-attachment-name`'));
    expect(duplicateRow).toMatch(/ctx\.attachment/);
    expect(duplicateRow).toMatch(/trimmed/);
    expect(duplicateRow).toMatch(/Unicode/);
    expect(md).toMatch(/### Attachments/);
    expect(md).toMatch(/no description/);
    expect(md).toMatch(/tools\/cmd\/halugraph-client error "[^"]*sketch[^"]*" --severity (warning|info) --code [a-z-]+ --graph \S+ --node \S+ --compile \d{8}-\d{6}/);
    expect(md).toContain('agents/compiles/<id>/input/<file>');
  });

  it('process/node-authoring.md: the node type hint and the graph attachment format, and that the agent never creates asset files', () => {
    const md = read('process/node-authoring.md');
    expect(md).toMatch(/^attachments:[^\n]*\n {2}accepts:/m);
    expect(md).toMatch(/file: assets\/[0-9a-f]{16}-/);
    expect(md).toMatch(/file → name → role → mime → description|`file`, `name`, `role`, `mime`, `description`/);
    expect(md).toMatch(/never (create|write)[^.]*assets\//i);
    expect(md).toMatch(/Inspector/);
  });

  it('the client reference shows attachments (with file facts) and custom ports in a resolved graph', () => {
    const doc = fs.readFileSync(path.join(HERE, 'project', 'tools/doc/halugraph-client.md'), 'utf8');
    const section = doc.slice(doc.indexOf('### `graph` — read a graph'), doc.indexOf('### `node` — read a node type'));
    const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(section)![1]) as { nodes: Array<Record<string, unknown>> };
    const withAttachments = example.nodes.filter((n) => Array.isArray(n.attachments));
    expect(withAttachments.length).toBeGreaterThan(0);
    const keys = new Set(withAttachments.flatMap((n) => (n.attachments as Array<Record<string, unknown>>).flatMap((a) => Object.keys(a))));
    for (const k of ['file', 'name', 'role', 'mime', 'description', 'size']) expect(keys.has(k), k).toBe(true);
    expect([...keys].filter((k) => !['file', 'name', 'role', 'mime', 'description', 'size', 'width', 'height', 'duration'].includes(k))).toEqual([]);
    expect(section).toContain('"custom": true');
    expect(section).toMatch(/agents\/compiles\/<ID>\/input\/<file>|agents\/compiles\/<id>\/input\/<file>/);
    expect(section).toMatch(/`reference`/);
    expect(section).toMatch(/`embed`/);
  });
});

// ---------------------------------------------------------------------------
// *(compile updates, spec §6.4)* the agent keeps the artist posted in the Agent panel during a compile
// ---------------------------------------------------------------------------

describe('compile updates in the agent docs (spec §6.4)', () => {
  const compile = read('process/compile.md');
  const flat = (text: string) => text.replace(/\s+/g, ' ');
  const section = (start: string, end: string) => {
    const from = compile.indexOf(start);
    expect(from, start).toBeGreaterThanOrEqual(0);
    const to = compile.indexOf(end, from + start.length);
    expect(to, end).toBeGreaterThan(from);
    return compile.slice(from, to);
  };
  /** The bash lines of a markdown text's ```bash blocks. */
  const bashLines = (text: string) => [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((m) => m[1].split('\n')).filter((l) => l.trim());
  /** Every example update: the chained `log "…"` texts and the italic `*…*` after a **Update** line. */
  const examples = (): string[] => [
    ...[...compile.matchAll(/&& (?:tools\/cmd\/halugraph-client|…) log "([^"]*)"/g)].map((m) => m[1]),
    ...[...compile.matchAll(/\*\*Update\*\*[^*]*?e\.g\. \*([^*]+)\*/g)].map((m) => flat(m[1])), // prose: wrapped like its paragraph
  ];

  it('§2 says to tell the artist what happened after each step, and "Updates for the artist" comes before Step 1', () => {
    const intro = flat(section('## 2. Step by step', '### Step 1'));
    expect(intro).toContain('Report progress after each step with `compile progress` (the fractions are a guide), and tell the artist what happened with one update (below).');
    expect(intro).toContain('### Updates for the artist');
  });

  it('"Updates for the artist": the command, when, what, who — counted cadence, short plain words, no shell traps', () => {
    const updates = flat(section('### Updates for the artist', '### Step 1'));
    for (const needle of [
      'tools/cmd/halugraph-client log "<what you did>; <what comes next>"',
      'every **5 modules** you write',
      'whenever about **10 tool calls** have passed since your last update',
      'before a command that may take a minute or more',
      'after each fix attempt',
      '~200 characters',
      'Never one per file',
      '--level warning',
      'No backticks or `$`',
      'only you post updates',
      '"compileId"',
    ]) {
      expect(updates, needle).toContain(needle);
    }
  });

  it('Steps 3, 4, 8 and 9 open with one update chained after their compile progress call (posted before the work it announces); Step 2 has none; Step 7’s Progress line does', () => {
    const chained = /^tools\/cmd\/halugraph-client compile progress <id> "[^"]+" --progress [0-9.]+ && tools\/cmd\/halugraph-client log "[^"]+"$/;
    for (const [from, to, work] of [
      ['### Step 3', '### Step 4', 'Sanity-check the graph'],
      ['### Step 4', '### Step 5', 'Write `agents/compiles/<id>/plan.md`'],
      ['### Step 8', '### Step 9', 'node agents/compiles/node_modules/typescript/bin/tsc --noEmit'],
      ['### Step 9', '### Step 10', 'node agents/compiles/node_modules/vite/bin/vite.js build agents/compiles/<id>/app'],
    ]) {
      const text = section(from, to);
      const lines = bashLines(text);
      const progress = lines.filter((l) => l.includes('compile progress'));
      expect(progress, from).toHaveLength(1);
      expect(progress[0], from).toMatch(chained);
      // the step's first command: "<what you finished>; <what you start now>" comes before that work, not after it
      expect(lines[0], from).toBe(progress[0]);
      expect(text.indexOf(progress[0]), from).toBeLessThan(text.indexOf(work));
    }
    const step2 = section('### Step 2', '### Step 3');
    expect(bashLines(step2).filter((l) => l.includes('compile progress'))).toHaveLength(1);
    expect(step2).not.toMatch(/halugraph-client log /);
    const step7 = flat(section('### Step 7', '### Step 8'));
    expect(step7).toMatch(/Progress: `compile progress <id> "Generating node modules \(5\/9\)" --progress 0\.5 && … log "Wrote 5 of 9 modules[^"]*"` — update every 5 modules you write, and after about 10 tool calls without one \(a long module\)\./);
  });

  it('the fix loop (Step 10) and the picture rebuild (Step 11) re-run only the check / build — never the update lines of Steps 8 and 9 (no line twice)', () => {
    const step10 = flat(section('### Step 10', '### Step 11'));
    expect(step10).toContain('fix the module, and run the type check of Step 8 (and then the build of Step 9) again — the commands alone, without their progress and update line: this step\'s update covers the attempt.');
    expect(step10).not.toMatch(/run Step 8 \(and then Step 9\) again/);
    const step11 = flat(section('### Step 11', '### Step 12'));
    expect(step11).toContain('then run the build of Step 9 again (the build command alone, no update) and judge `build.log` again.');
    expect(step11).not.toMatch(/run Step 9 again/);
  });

  it('Steps 5, 6 and 10 carry an **Update** line (installs, the plan in numbers, each fix attempt)', () => {
    expect(section('### Step 5', '### Step 6')).toContain('**Update**');
    expect(flat(section('### Step 6', '### Step 7'))).toContain('**Update**, also when you skipped this step');
    expect(flat(section('### Step 10', '### Step 11'))).toContain('**Update** after each attempt, with `--level warning`');
  });

  it('every example update is one line under 200 characters without a backtick or $ (the shell would run them)', () => {
    const all = examples();
    expect(all.length).toBeGreaterThanOrEqual(8);
    for (const e of all) {
      expect(e.length, e).toBeLessThanOrEqual(200);
      expect(e, e).not.toMatch(/[`$\n]/);
    }
    expect(new Set(all).size).toBe(all.length); // never the same line twice
    // the examples are this procedure's own (the synth), never a fixed drum machine; Step 4's fan-out part names drum
    // machines as a kind of heavy node (compile-guidelines.test.ts), so the rule is checked without that part
    for (const e of all) expect(e, e).not.toMatch(/drum machine/i);
    expect(compile.replace(section('#### Big or heavy work: offer subagents', '### Step 5'), '')).not.toMatch(/drum machine/i);
  });

  it('the MCP note maps log onto its tool and says a chained line is two calls', () => {
    const note = flat(compile.slice(compile.indexOf("**With halugraph's MCP tools**"), compile.indexOf('## 1. Folder conventions')));
    expect(note).toContain('`log "…"` → `log {"text": "…"}`');
    expect(note).toContain('a line that chains `compile progress … && … log …` is two calls, in either order');
  });

  it('AGENTS.md §4 names the update next to compile progress, within its size budget', () => {
    const agents = read('AGENTS.md');
    const status = flat(agents.slice(agents.indexOf('**Status discipline**'), agents.indexOf('**Questions')));
    expect(status).toContain('During a compile, after every step: `compile progress` (status bar) and one `log` update for the artist — what you did, what comes next (process/compile.md §2). Never per file.');
    expect(Buffer.byteLength(agents, 'utf8')).toBeLessThan(AGENTS_MD_BUDGET);
  });

  it('the tool references: the client’s log section (its heading kept for the anchor) and the MCP log row', () => {
    const doc = read('tools/doc/halugraph-client.md');
    const log = doc.slice(doc.indexOf('### `log` — agent log line'), doc.indexOf('### `error`'));
    expect(log).toContain('process/compile.md §2');
    expect(log).toContain('"compileId"');
    expect(flat(log)).toMatch(/`compileId` is there only during a compile/);
    expect(doc).not.toContain('The exact acknowledgement object depends on the server version');
    const mcp = read('tools/doc/halugraph-mcp.md');
    expect(mcp).toContain('| `log` | `{text, level?}` | `log` | a line in the Agent timeline; during a compile an update under it (process/compile.md §2) |');
    expect(mcp).toContain('| `log "Checked the types: 2 errors in the sequencer; fixing them next"` | `log {"text": "Checked the types: 2 errors in the sequencer; fixing them next"}` |');
  });
});
