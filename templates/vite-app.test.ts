/**
 * Really builds the TypeScript vite-app template (process/templates/vite-app) the way
 * process/compile.md tells the agent to: the template is copied into a simulated
 * `agents/compiles/<id>/app` (temp path with spaces and unicode) whose shared toolchain
 * `agents/compiles/node_modules` is a link to this repo's node_modules (a junction on Windows), then
 *   1. type-checked with the documented command (`tsc --noEmit -p .` from the app folder),
 *   2. built with the documented Vite command (`--base ./`, outDir outside the app, emptyOutDir),
 *   3. and the built bundle is run in jsdom: the reference compile of graphs/examples/hello-button.yml
 *      must render and count clicks.
 * The type-safety test writes typical mistakes of generated code and checks that tsc rejects them.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyDir, linkDir } from './testPlatform';

// These tests run the real toolchain (Git Bash / bash, node, tsc, vite, python) many times per test: 1–3 s a
// run on a loaded Windows machine, which the default 30 s budget does not cover (seen on real Windows with
// the whole suite running in parallel). They check behaviour, not speed.
vi.setConfig({ testTimeout: 180000, hookTimeout: 60000 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.join(HERE, 'project', 'process', 'templates', 'vite-app');
const REPO_NODE_MODULES = path.join(HERE, '..', 'node_modules');
const ID = '20260928-180000';

/** jsdom has no bundled type declarations; this is the part of its API the test uses. */
interface DomWindow {
  document: Document;
  eval(code: string): unknown;
  close(): void;
  __hlg?: { graph: { nodeIds(): string[]; lastValue(id: string, port: string): unknown }; app: { name: string } };
}
type JsdomCtor = new (html: string, options: Record<string, unknown>) => { window: DomWindow };
const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: JsdomCtor };

interface Compile {
  project: string;
  app: string;
  out: string;
}

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

/** A simulated project with the template copied to agents/compiles/<id>/app and the shared toolchain linked. */
function newCompile(): Compile {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg vite ✨ '));
  temps.push(tmp);
  const project = path.join(tmp, 'my project — 音');
  const compiles = path.join(project, 'agents', 'compiles');
  fs.mkdirSync(compiles, { recursive: true });
  linkDir(REPO_NODE_MODULES, path.join(compiles, 'node_modules'));
  const app = path.join(compiles, ID, 'app');
  copyDir(TEMPLATE, app);
  return { project, app, out: path.join(compiles, 'build', ID) };
}

function run(cwd: string, args: string[]) {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 120000, env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** process/compile.md Step 8a, canonical form (run from the app folder). */
const typecheck = (c: Compile) => run(c.app, ['../../node_modules/typescript/bin/tsc', '--noEmit', '-p', '.']);
/** process/compile.md Step 8b, canonical form (run from the app folder). */
const build = (c: Compile) => run(c.app, ['../../node_modules/vite/bin/vite.js', 'build', '--outDir', `../../build/${ID}`, '--emptyOutDir', '--base', './']);

function builtScripts(out: string): string {
  const assets = path.join(out, 'assets');
  return fs
    .readdirSync(assets)
    .filter((f) => f.endsWith('.js'))
    .map((f) => fs.readFileSync(path.join(assets, f), 'utf8'))
    .join('\n');
}

describe('vite-app template: type-check and build (TypeScript)', () => {
  let c: Compile;
  let tsc: { status: number | null; out: string };
  let vite: { status: number | null; out: string };

  beforeAll(() => {
    c = newCompile();
    tsc = typecheck(c);
    vite = build(c);
  });

  it('has no JavaScript sources left: every module under src/ is TypeScript', () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const files = walk(TEMPLATE).map((f) => path.relative(TEMPLATE, f).split(path.sep).join('/'));
    expect(files.filter((f) => /\.(m?js|cjs|jsx)$/.test(f))).toEqual([]);
    expect(files.filter((f) => f.startsWith('src/') && f.endsWith('.ts')).length).toBeGreaterThanOrEqual(7);
  });

  it('type-checks cleanly with its own strict tsconfig (the documented tsc command prints nothing)', () => {
    expect(tsc.out.trim(), tsc.out).toBe('');
    expect(tsc.status).toBe(0);
  });

  it('builds to index.html with relative asset URLs (works under /preview/<id>/)', () => {
    expect(vite.status, vite.out).toBe(0);
    expect(vite.out).toContain('✓ built in');
    const html = fs.readFileSync(path.join(c.out, 'index.html'), 'utf8');
    expect(html).toMatch(/<div id="app"><\/div>/);
    expect(html).not.toContain('/src/main.ts'); // the entry was bundled
    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThanOrEqual(2);
    for (const ref of refs) {
      expect(ref, ref).toMatch(/^\.\/(assets\/.+|icon\.svg|manifest\.webmanifest)$/);
    }
    const assets = fs.readdirSync(path.join(c.out, 'assets'));
    expect(assets.some((f) => f.endsWith('.js'))).toBe(true);
    expect(assets.some((f) => f.endsWith('.css'))).toBe(true);
    const js = builtScripts(c.out);
    // The runtime and the reference node modules are bundled; TypeScript syntax is gone.
    expect(js).toMatch(/hlg-start-overlay/);
    expect(js).toContain('Click me');
    expect(js).not.toMatch(/\bimport\s+type\b|:\s*NodeContext\b/);
  });

  it('the built app runs in a browser DOM: the hello-button reference compile renders and counts clicks', () => {
    const html = fs.readFileSync(path.join(c.out, 'index.html'), 'utf8');
    const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: `http://127.0.0.1:4747/preview/${ID}/` });
    try {
      const errors: unknown[] = [];
      const { window } = dom;
      const origError = console.error;
      console.error = (...args: unknown[]) => errors.push(args);
      try {
        window.eval(builtScripts(c.out));
      } finally {
        console.error = origError;
      }
      const doc = window.document;
      const button = doc.querySelector('#app main.hlg-output .hlg-button') as HTMLButtonElement;
      const label = doc.querySelector('#app main.hlg-output .hlg-label') as HTMLElement;
      expect(button, doc.body.innerHTML).not.toBeNull();
      expect(button.textContent).toBe('Click me');
      expect(label.textContent).toBe('Clicked 0 times');
      button.click();
      expect(label.textContent).toBe('Clicked 1 time');
      button.click();
      button.click();
      expect(label.textContent).toBe('Clicked 3 times');
      // content order follows the wire order: button before label
      expect(button.compareDocumentPosition(label) & 4 /* DOCUMENT_POSITION_FOLLOWING */).toBeTruthy();
      expect(doc.title).toBe('Hello button');
      expect(window.__hlg?.graph.nodeIds()).toEqual(['button1', 'label1', 'app']);
      expect(window.__hlg?.app.name).toBe('examples/hello-button');
      expect(doc.querySelector('.hlg-error')).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      dom.window.close();
    }
  });

  it('the package.json scripts use the shared toolchain (typecheck before build)', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(c.app, 'package.json'), 'utf8')) as { scripts: Record<string, string>; devDependencies: Record<string, string> };
    expect(pkg.scripts.typecheck).toBe('tsc --noEmit -p .');
    expect(pkg.scripts.build).toBe('tsc --noEmit -p . && vite build');
    const toolchain = JSON.parse(fs.readFileSync(path.join(HERE, 'project', 'agents', 'compiles', 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
    // The app documents the same toolchain versions the agent installs into agents/compiles.
    expect(pkg.devDependencies).toEqual(toolchain.devDependencies);
  });
});

describe('vite-app template: the README examples (what the agent imitates) type-check', () => {
  it('every ```ts block of the README compiles at the path its first comment names', () => {
    const readme = fs.readFileSync(path.join(TEMPLATE, 'README.md'), 'utf8');
    const blocks = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]);
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    const c = newCompile();
    for (const block of blocks) {
      const where = /^\/\/ (?:in )?(src\/[^\s]+\.ts)/.exec(block);
      expect(where, `README block without a "// src/…ts" first line:\n${block}`).not.toBeNull();
      const rel = where![1];
      expect(fs.existsSync(path.join(c.app, rel)), `${rel} would overwrite a template file`).toBe(false);
      fs.mkdirSync(path.dirname(path.join(c.app, rel)), { recursive: true });
      fs.writeFileSync(path.join(c.app, rel), block);
    }
    const r = typecheck(c);
    expect(r.out.trim(), r.out).toBe('');
    expect(r.status).toBe(0);
  });

  it('the README examples would also run: wires only name nodes added in the same example, every import is used', () => {
    const readme = fs.readFileSync(path.join(TEMPLATE, 'README.md'), 'utf8');
    for (const block of [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1])) {
      const added = new Set([...block.matchAll(/g\.add\('([^']+)'/g)].map((m) => m[1]));
      for (const m of block.matchAll(/g\.connect\('([^']+)', '[^']+', '([^']+)', '[^']+'\)/g)) {
        // createGraph().connect() throws `unknown node` for an id that was never added
        expect(added.has(m[1]) && added.has(m[2]), `${m[0]} wires a node the example never adds`).toBe(true);
      }
      const body = block.replace(/^import[^\n]*\n/gm, '');
      if (body.replace(/\/\/[^\n]*/g, '').trim() === '') continue; // an import-only illustration
      for (const m of block.matchAll(/^import \{([^}]*)\}/gm)) {
        for (const name of m[1].split(',').map((n) => n.trim().replace(/^type /, '')).filter(Boolean)) {
          expect(body, `the example imports ${name} but never uses it`).toMatch(new RegExp(`\\b${name}\\b`));
        }
      }
    }
  });
});

describe('vite-app template: rebuilds', () => {
  it('emptyOutDir replaces a previous build in the same folder', () => {
    const c = newCompile();
    fs.mkdirSync(c.out, { recursive: true });
    fs.writeFileSync(path.join(c.out, 'stale.txt'), 'old');
    const r = build(c);
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(path.join(c.out, 'stale.txt'))).toBe(false);
    expect(fs.existsSync(path.join(c.out, 'index.html'))).toBe(true);
  });
});

describe('vite-app template: the type check catches typical mistakes of generated code', () => {
  const MISTAKES = `import { createApp, createGraph, h, type Bang, type NodeContext, type NodeInstance } from '../../hlg-runtime.ts';

type Outputs = { element: HTMLDivElement; clicked: Bang; value: number };
type Inputs = { amount: unknown };

export default function node_bad(ctx: NodeContext<Outputs>): NodeInstance<Inputs> {
  const el = h('div', { class: 'x' });
  ctx.emit('value', 'loud');
  ctx.emit('valeu', 1);
  ctx.bang('value');
  ctx.emit('element', el);
  return {
    inputs: {
      amount(v) { const n: number = v; void n; },
      bogus() {},
    },
  };
}

async function node_async(_ctx: NodeContext): Promise<NodeInstance> {
  return {};
}
createGraph({ app: createApp() }).add('a', node_async);
`;

  it('reports each mistake as file(line,col): error TSxxxx — the format compile.md Step 9 documents', () => {
    const c = newCompile();
    const rel = 'src/nodes/mistakes/bad.ts';
    fs.mkdirSync(path.join(c.app, 'src', 'nodes', 'mistakes'), { recursive: true });
    fs.writeFileSync(path.join(c.app, rel), MISTAKES);
    const r = typecheck(c);
    expect(r.status).not.toBe(0);
    const errors = r.out
      .split('\n')
      .map((l) => /^(.+)\((\d+),(\d+)\): error (TS\d+): /.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => `${m[1]}:${m[2]} ${m[4]}`);
    expect(errors).toEqual([
      `${rel}:8 TS2345`, // emit('value', 'loud'): wrong value type for the port
      `${rel}:9 TS2345`, // emit('valeu', …): no such output port
      `${rel}:10 TS2345`, // bang('value'): not a bang port
      `${rel}:14 TS2322`, // an unknown input value used as a number without coercion
      `${rel}:15 TS2353`, // a handler for a port the node does not declare
      `${rel}:23 TS2345`, // an async factory
    ]);
  });

  it('accepts inline factories, subgraphs, typed state/storage and typed DOM events', () => {
    const c = newCompile();
    fs.mkdirSync(path.join(c.app, 'src', 'nodes', 'ok'), { recursive: true });
    fs.writeFileSync(
      path.join(c.app, 'src', 'nodes', 'ok', 'fine.ts'),
      `import { createApp, createGraph, graphInput, graphOutput, h, subgraph, svg, toNumber, type Graph, type GraphDeps } from '../../hlg-runtime.ts';

function graph_inner({ app }: GraphDeps): Graph {
  const g = createGraph({ app, name: 'inner' });
  g.add('in', graphInput('in')).add('out', graphOutput('out')).connect('in', 'in', 'out', 'out');
  return g;
}
const g = createGraph({ app: createApp() });
g.add('inline', (ctx) => {
  ctx.emit('anything', 1);
  ctx.bang('tick');
  const input = h('input', { type: 'range', oninput: (e) => ctx.emit('value', (e.target as HTMLInputElement).valueAsNumber) });
  ctx.listen(window, 'keydown', (e) => ctx.emit('key', e.key));
  ctx.listen(input, 'pointerdown', (e) => ctx.emit('pointer', e.pointerType));
  const dot = svg('circle', { r: 4 });
  dot.r.baseVal.value = 5;
  return { inputs: { x: (v, info) => ctx.emit('sum', toNumber(v) + info.slot) }, start: async () => {} };
});
g.add('s1', subgraph(graph_inner), { type: 'subgraph', graph: 'inner' });
g.add('s2', graph_inner);
const n: number | undefined = g.app.state.get<number>('n');
const m: number = g.app.state.get('m', 3);
const s: string = g.app.storage.get('s', 'x');
void n; void m; void s;
`,
    );
    const r = typecheck(c);
    expect(r.out.trim(), r.out).toBe('');
    expect(r.status).toBe(0);
  });
});

describe('vite-app template: ctx.listen types the events of every Web API target', () => {
  // midi/midi-in, text/speech, media queries, WebSockets, audio sources, file readers: none of them is an
  // HTML element, and each has its own event types. Generated code must get them without casts.
  it('infers the event from the target (MIDIInput → MIDIMessageEvent, WebSocket → MessageEvent, …)', () => {
    const c = newCompile();
    fs.mkdirSync(path.join(c.app, 'src', 'nodes', 'ok'), { recursive: true });
    fs.writeFileSync(
      path.join(c.app, 'src', 'nodes', 'ok', 'events.ts'),
      `import { createApp, createGraph, type EventFor } from '../../hlg-runtime.ts';

const take = <T,>(value: T): T => value;
createGraph({ app: createApp() }).add('events', (ctx) => {
  void navigator.requestMIDIAccess().then((access) => {
    for (const input of access.inputs.values()) ctx.listen(input, 'midimessage', (e) => take<Uint8Array | null>(e.data));
    ctx.listen(access, 'statechange', (e) => take<MIDIPort | null>(e.port));
  });
  const ws = new WebSocket('ws://127.0.0.1:1/');
  ctx.listen(ws, 'message', (e) => take<MessageEvent>(e));
  ctx.listen(ws, 'close', (e) => take<number>(e.code));
  ctx.listen(ws, 'message', (e: MessageEvent) => take<unknown>(e.data)); // an explicit, correct annotation
  ctx.listen(window.matchMedia('(prefers-color-scheme: dark)'), 'change', (e) => take<boolean>(e.matches));
  const audio = ctx.app.audioContext();
  const osc = audio.createOscillator();
  ctx.listen(osc, 'ended', (e) => take<Event>(e));
  ctx.listen(audio, 'statechange', () => take<AudioContextState>(audio.state));
  const utterance = new SpeechSynthesisUtterance('hello');
  ctx.listen(utterance, 'boundary', (e) => take<number>(e.charIndex));
  const reader = new FileReader();
  ctx.listen(reader, 'progress', (e) => take<number>(e.loaded));
  // DOM targets as before, custom event names and listener objects on any target
  ctx.listen(window, 'keydown', (e) => take<string>(e.key));
  ctx.listen(document.body, 'pointermove', (e) => take<number>(e.pressure));
  ctx.listen(window, 'my-event', (e) => take<Event>(e));
  ctx.listen(ws, 'my-event', { handleEvent: (e) => take<Event>(e) });
  const midiEvent: EventFor<MIDIInput, 'midimessage'> = new MIDIMessageEvent('midimessage');
  const plain: EventFor<WebSocket, 'no-such-event'> = new Event('x');
  void midiEvent; void plain;
  return {};
});
`,
    );
    const r = typecheck(c);
    expect(r.out.trim(), r.out).toBe('');
    expect(r.status).toBe(0);
  });

  it('still rejects a handler for the wrong event type and properties the event does not have', () => {
    const c = newCompile();
    const rel = 'src/nodes/mistakes/events.ts';
    fs.mkdirSync(path.join(c.app, 'src', 'nodes', 'mistakes'), { recursive: true });
    fs.writeFileSync(
      path.join(c.app, rel),
      `import { createApp, createGraph } from '../../hlg-runtime.ts';

createGraph({ app: createApp() }).add('events', (ctx) => {
  const ws = new WebSocket('ws://127.0.0.1:1/');
  ctx.listen(ws, 'message', (e: KeyboardEvent) => e.key);
  ctx.listen(ws, 'message', (e) => e.key);
  ctx.listen(document.body, 'click', (e: KeyboardEvent) => e.key);
  return {};
});
`,
    );
    const r = typecheck(c);
    expect(r.status).not.toBe(0);
    const errors = r.out
      .split('\n')
      .map((l) => /^(.+)\((\d+),(\d+)\): error (TS\d+): /.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => `${m[1]}:${m[2]} ${m[4]}`);
    expect(errors).toEqual([`${rel}:5 TS2769`, `${rel}:6 TS2339`, `${rel}:7 TS2769`]);
  });
});
