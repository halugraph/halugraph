/**
 * Executes the shell commands process/compile.md tells the compiler agent to run, in a simulated
 * project (path with spaces and unicode): copy the vite-app template, diff snapshots, write TypeScript
 * modules at the documented paths with the documented import depths and identifier rules, type-check
 * and build with the documented commands from the project root, and check the result the way
 * Steps 8–11 say.
 *
 * Every command is asserted to appear VERBATIM in compile.md (with its <id>/<prev>/<graph>
 * placeholders) before it is run, so the procedure and this test cannot drift apart. The error codes
 * of the Step 10 tables are produced for real and compared with what tsc / Vite print.
 * The shared toolchain (agents/compiles/node_modules) is a symlink to this repo's node_modules;
 * `npm install` itself needs the network and is not exercised.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveProjectGraph } from '../src/shared/resolve';
import type { GraphDoc, ProjectContext } from '../src/shared/types';
import { copySeed } from '../src/server/seedCopy';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_ROOT = path.join(HERE, 'project');
const REPO_NODE_MODULES = path.join(HERE, '..', 'node_modules');
const COMPILE_MD = fs.readFileSync(path.join(TEMPLATE_ROOT, 'process', 'compile.md'), 'utf8');

const ID = '20260928-181500';
const PREV = '20260928-170000';

// The exact command lines of process/compile.md (placeholders as written there).
const CMD = {
  cpMkdir: 'mkdir -p agents/compiles/<id>/app/src',
  cpTop: 'cp process/templates/vite-app/index.html process/templates/vite-app/package.json process/templates/vite-app/tsconfig.json process/templates/vite-app/vite.config.ts agents/compiles/<id>/app/',
  cpSrc: 'cp process/templates/vite-app/src/main.ts process/templates/vite-app/src/style.css process/templates/vite-app/src/vg-runtime.ts process/templates/vite-app/src/vite-env.d.ts agents/compiles/<id>/app/src/',
  diffQuick: 'diff -rq agents/compiles/<prev>/input agents/compiles/<id>/input',
  diffGraphs: 'diff -r  agents/compiles/<prev>/input/graphs agents/compiles/<id>/input/graphs',
  reuseMkdir: 'mkdir -p agents/compiles/<id>/app/src/nodes/<graph>',
  reuseCp: 'cp agents/compiles/<prev>/app/src/nodes/<graph>/<nodeId>.ts agents/compiles/<id>/app/src/nodes/<graph>/',
  typecheckFromApp: 'node ../../node_modules/typescript/bin/tsc --noEmit -p .',
  typecheck: 'node agents/compiles/node_modules/typescript/bin/tsc --noEmit -p agents/compiles/<id>/app',
  buildFromApp: 'node ../../node_modules/vite/bin/vite.js build --outDir ../../build/<id> --emptyOutDir --base ./ 2>&1 | tee ../build.log',
  build: 'node agents/compiles/node_modules/vite/bin/vite.js build agents/compiles/<id>/app --outDir ../../build/<id> --emptyOutDir --base ./ 2>&1 | tee agents/compiles/<id>/build.log',
  tail: 'tail -n 5 agents/compiles/<id>/build.log',
  buildError: "grep -v '^    at ' agents/compiles/<id>/build.log",
  verifyLs: 'ls agents/compiles/build/<id>/index.html',
  verifyRefs: `grep -oE '(src|href)="[^"]*"' agents/compiles/build/<id>/index.html`,
  verifyConnects: 'grep -c "g.connect(" agents/compiles/<id>/app/src/graphs/<graph>.ts',
  // seeded compiles (Step 7, "Seeded")
  stale: `tools/cmd/vibegraph-client graph <graph> --resolved --compile <id> | node -e 'const fs=require("fs"),app=process.argv[1],g=JSON.parse(fs.readFileSync(0,"utf8")),keep=new Set();let n=0;for(const x of [g,...Object.values(g.subgraphs||{})]){keep.add("src/graphs/"+x.name+".ts");for(const v of x.nodes)if(!["comment","graph-input","graph-output","subgraph"].includes(v.type))keep.add("src/nodes/"+x.name+"/"+v.id+".ts")}const sweep=d=>{if(!fs.existsSync(app+"/"+d))return;for(const e of fs.readdirSync(app+"/"+d,{withFileTypes:true})){const f=d+"/"+e.name;if(e.isDirectory())sweep(f);else if(!keep.has(f)){fs.rmSync(app+"/"+f);n++;console.log("deleted "+app+"/"+f)}}if(d.split("/").length>2&&fs.readdirSync(app+"/"+d).length===0)fs.rmdirSync(app+"/"+d)};sweep("src/nodes");sweep("src/graphs");console.log(n+" stale file(s) deleted")' agents/compiles/<id>/app`,
  versionGrep: 'grep -h "VG_RUNTIME_VERSION =" process/templates/vite-app/src/vg-runtime.ts agents/compiles/<id>/app/src/vg-runtime.ts',
  refreshTop: 'cp process/templates/vite-app/tsconfig.json agents/compiles/<id>/app/',
  refreshSrc: 'cp process/templates/vite-app/src/main.ts process/templates/vite-app/src/vg-runtime.ts process/templates/vite-app/src/vite-env.d.ts agents/compiles/<id>/app/src/',
};

/** Returns the documented command with placeholders filled in (and fails when it is not documented). */
function documented(cmd: string, values: Record<string, string> = {}): string {
  expect(COMPILE_MD, `compile.md no longer documents: ${cmd}`).toContain(cmd);
  const all: Record<string, string> = { '<id>': ID, '<prev>': PREV, '<graph>': 'main', ...values };
  let out = cmd;
  for (const [k, v] of Object.entries(all)) out = out.split(k).join(v);
  return out;
}

function sh(cwd: string, command: string) {
  const r = spawnSync('bash', ['-c', command], { cwd, encoding: 'utf8', timeout: 120000, env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

let tmp: string;
let project: string;

function write(rel: string, text: string) {
  const abs = path.join(project, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}
function read(rel: string) {
  return fs.readFileSync(path.join(project, rel), 'utf8');
}
function exists(rel: string) {
  return fs.existsSync(path.join(project, rel));
}

/** Copies the template with the documented commands, used by tests that are not about copying. */
function copyTemplate() {
  for (const c of [CMD.cpMkdir, CMD.cpTop, CMD.cpSrc]) expect(sh(project, documented(c)).status).toBe(0);
}

/** tsc errors as `file:line TScode` (file relative to the directory tsc ran in). */
function tscErrors(out: string): string[] {
  return stripAnsi(out)
    .split('\n')
    .map((l) => /^(.+)\((\d+),(\d+)\): error (TS\d+): /.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => `${m[1]}:${m[2]} ${m[4]}`);
}

/**
 * Writes a compile of a graph `examples/poly` that calls subgraph `examples/lib/voice`, following
 * compile.md §4: nested folders, relative import depths with the .ts extension, typed ports,
 * node_<id>/graph_<name> identifiers (including a hyphenated id and a reserved word),
 * graphInput/graphOutput and subgraph().
 */
function writeGeneratedModules(app: string) {
  write(`${app}/src/nodes/examples/lib/voice/osc-1.ts`, `/**
 * vibegraph node  osc-1
 * type            audio/oscillator
 */
import { toNumber, type NodeContext, type NodeInstance } from '../../../../vg-runtime.ts';

type Inputs = { frequency: unknown };
type Outputs = { signal: number };

export default function node_osc_1(ctx: NodeContext<Outputs>): NodeInstance<Inputs> {
  return { inputs: { frequency(v) { ctx.emit('signal', toNumber(v, 440) * 2); } } };
}
`);
  write(`${app}/src/graphs/examples/lib/voice.ts`, `import { createGraph, graphInput, graphOutput, type Graph, type GraphDeps } from '../../../vg-runtime.ts';
import node_osc_1 from '../../../nodes/examples/lib/voice/osc-1.ts';

export default function graph_examples_lib_voice({ app }: GraphDeps): Graph {
  const g = createGraph({ app, name: 'examples/lib/voice' });
  g.add('frequency_in', graphInput('frequency'), { type: 'graph-input' });
  g.add('osc-1', node_osc_1, { type: 'audio/oscillator' });
  g.add('signal_out', graphOutput('signal'), { type: 'graph-output' });
  g.connect('frequency_in', 'frequency', 'osc-1', 'frequency');
  g.connect('osc-1', 'signal', 'signal_out', 'signal');
  return g;
}
`);
  write(`${app}/src/nodes/examples/poly/switch.ts`, `import { h, type NodeContext, type NodeInstance } from '../../../vg-runtime.ts';

type Inputs = { value: unknown };
type Outputs = { element: HTMLParagraphElement };

export default function node_switch(ctx: NodeContext<Outputs>): NodeInstance<Inputs> {
  const el = h('p', { class: 'vg-label' }, 'ready');
  ctx.emit('element', el);
  return { inputs: { value(v) { el.textContent = String(v); } } };
}
`);
  write(`${app}/src/nodes/examples/poly/app.ts`, `import { h, type NodeContext, type NodeInstance } from '../../../vg-runtime.ts';

type Inputs = { content: unknown };

export default function node_app(ctx: NodeContext): NodeInstance<Inputs> {
  const root = h('main', { class: 'vg-output' });
  const slots: Array<Node | null> = [];
  let unmount: (() => void) | null = null;
  return {
    inputs: {
      content(v, info) {
        slots[info.slot] = v instanceof Node ? v : null;
        root.replaceChildren(...slots.filter((n): n is Node => n !== null));
      },
    },
    start() { unmount = ctx.app.mount(root); },
    dispose() { if (unmount) unmount(); },
  };
}
`);
  write(`${app}/src/graphs/examples/poly.ts`, `import { createGraph, subgraph, type Graph, type GraphDeps } from '../../vg-runtime.ts';
import node_switch from '../../nodes/examples/poly/switch.ts';
import node_app from '../../nodes/examples/poly/app.ts';
import graph_examples_lib_voice from './lib/voice.ts';

export default function graph_examples_poly({ app }: GraphDeps): Graph {
  const g = createGraph({ app, name: 'examples/poly' });
  g.add('voice1', subgraph(graph_examples_lib_voice), { type: 'subgraph', graph: 'examples/lib/voice' });
  g.add('switch', node_switch, { type: 'ui/label' });
  g.add('app', node_app, { type: 'output' });
  g.connect('voice1', 'signal', 'switch', 'value');
  g.connect('switch', 'element', 'app', 'content');
  return g;
}
`);
  pointMainAtPoly(app);
}

/** Step 7.3: main.ts imports the entry graph and names the app. */
function pointMainAtPoly(app: string) {
  const mainRel = `${app}/src/main.ts`;
  const main = read(mainRel)
    .replace("import entry from './graphs/examples/hello-button.ts';", "import entry from './graphs/examples/poly.ts';")
    .replace("createApp({ name: 'examples/hello-button'", "createApp({ name: 'examples/poly'");
  expect(main).toContain("from './graphs/examples/poly.ts'");
  expect(main).toContain("name: 'examples/poly'");
  write(mainRel, main);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vg compile ✨ '));
  project = path.join(tmp, 'my project — 音');
  fs.mkdirSync(path.join(project, 'agents', 'compiles', ID), { recursive: true });
  fs.cpSync(path.join(TEMPLATE_ROOT, 'process'), path.join(project, 'process'), { recursive: true });
  fs.symlinkSync(REPO_NODE_MODULES, path.join(project, 'agents', 'compiles', 'node_modules'), 'dir');
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('Step 5 — toolchain', () => {
  it('names the executables it checks for and the TypeScript version of agents/compiles/package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(TEMPLATE_ROOT, 'agents', 'compiles', 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
    expect(COMPILE_MD).toContain('agents/compiles/node_modules/vite/bin/vite.js');
    expect(COMPILE_MD).toContain('agents/compiles/node_modules/typescript/bin/tsc');
    expect(COMPILE_MD).toContain(`typescript@${pkg.devDependencies.typescript}`);
    // Both executables exist where compile.md says (in the real toolchain the tests link to).
    expect(fs.existsSync(path.join(project, 'agents/compiles/node_modules/vite/bin/vite.js'))).toBe(true);
    expect(fs.existsSync(path.join(project, 'agents/compiles/node_modules/typescript/bin/tsc'))).toBe(true);
  });
});

describe('Step 7 — copying the template', () => {
  const expected = ['index.html', 'package.json', 'tsconfig.json', 'vite.config.ts', 'src/main.ts', 'src/style.css', 'src/vg-runtime.ts', 'src/vite-env.d.ts'];
  const app = `agents/compiles/${ID}/app`;

  it('the documented cp commands copy every file the template has outside the reference compile, verbatim', () => {
    copyTemplate();
    for (const f of expected) expect(read(`${app}/${f}`), f).toBe(fs.readFileSync(path.join(TEMPLATE_ROOT, 'process/templates/vite-app', f), 'utf8'));
    expect(exists(`${app}/src/graphs`)).toBe(false);
    expect(exists(`${app}/src/nodes`)).toBe(false);
    // If the template gains a file, the cp lines in compile.md must name it too.
    const templateFiles: string[] = [];
    const walk = (dir: string, rel = '') => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (r === 'src/graphs' || r === 'src/nodes' || r === 'README.md') continue;
        if (e.isDirectory()) walk(path.join(dir, e.name), r);
        else templateFiles.push(r);
      }
    };
    walk(path.join(TEMPLATE_ROOT, 'process/templates/vite-app'));
    expect(templateFiles.sort()).toEqual([...expected].sort());
  });

  it('the copied template alone type-checks (main.ts imports the entry graph the agent writes next)', () => {
    copyTemplate();
    const r = sh(project, documented(CMD.typecheck));
    // Only the missing entry graph is reported — everything else in the template is clean.
    expect(tscErrors(r.out)).toEqual([`agents/compiles/${ID}/app/src/main.ts:11 TS2307`]);
  });
});

describe('Step 6 — incremental reuse commands', () => {
  it('diff lists changed graphs and node types; reusable modules are copied by the documented cp', () => {
    for (const id of [PREV, ID]) {
      write(`agents/compiles/${id}/input/.vg`, 'vibegraph: 0.1.0\nname: x\ndescription: ""\nmain: main\n');
      write(`agents/compiles/${id}/input/nodes/ui/slider.yaml`, 'function: f\n');
    }
    write(`agents/compiles/${PREV}/input/graphs/main.yml`, 'description: a\nnodes: []\n');
    write(`agents/compiles/${ID}/input/graphs/main.yml`, 'description: b\nnodes: []\n');
    write(`agents/compiles/${ID}/input/nodes/ui/slider.yaml`, 'function: changed\n');
    const quick = sh(project, documented(CMD.diffQuick));
    expect(quick.status).toBe(1);
    expect(quick.out).toContain('graphs/main.yml');
    expect(quick.out).toContain('nodes/ui/slider.yaml');
    const detail = sh(project, documented(CMD.diffGraphs));
    expect(detail.out).toContain('description: b');

    write(`agents/compiles/${PREV}/app/src/nodes/main/osc-1.ts`, 'export default function node_osc_1(): void {}\n');
    expect(sh(project, documented(CMD.reuseMkdir)).status).toBe(0);
    expect(sh(project, documented(CMD.reuseCp, { '<nodeId>': 'osc-1' })).status).toBe(0);
    expect(read(`agents/compiles/${ID}/app/src/nodes/main/osc-1.ts`)).toContain('node_osc_1');
  });

  it('a previous compile from before TypeScript (.js modules) has nothing to reuse: the documented cp fails loudly', () => {
    write(`agents/compiles/${PREV}/app/src/nodes/main/osc-1.js`, 'export default function node_osc_1() {}\n');
    expect(COMPILE_MD).toMatch(/`\.js` modules[^.]*has nothing reusable/);
    expect(sh(project, documented(CMD.reuseMkdir)).status).toBe(0);
    expect(sh(project, documented(CMD.reuseCp, { '<nodeId>': 'osc-1' })).status).not.toBe(0);
  });
});

describe('Step 8 — type-checking from the project root', () => {
  const app = `agents/compiles/${ID}/app`;

  it('a well-typed compile (nested graph names, a subgraph, awkward ids) passes silently', () => {
    copyTemplate();
    writeGeneratedModules(app);
    const r = sh(project, documented(CMD.typecheck));
    expect(r.out.trim(), r.out).toBe('');
    expect(r.status).toBe(0);
  });

  it('the canonical in-app form of the command is the same check', () => {
    copyTemplate();
    writeGeneratedModules(app);
    const r = sh(path.join(project, app), documented(CMD.typecheckFromApp));
    expect(r.out.trim(), r.out).toBe('');
    expect(r.status).toBe(0);
  });

  it('errors name the project-relative file and line (ready for `error --file … --line …`) and fail the check', () => {
    copyTemplate();
    writeGeneratedModules(app);
    write(
      `${app}/src/nodes/examples/poly/switch.ts`,
      `import { h, type NodeContext, type NodeInstance } from '../../../vg-runtime.ts';

type Outputs = { element: HTMLParagraphElement };

export default function node_switch(ctx: NodeContext<Outputs>): NodeInstance {
  ctx.emit('element', h('p'));
  ctx.emit('element', 'Clicked 3 times');
  return {};
}
`,
    );
    const r = sh(project, documented(CMD.typecheck));
    expect(r.status).not.toBe(0);
    expect(tscErrors(r.out)).toEqual([`${app}/src/nodes/examples/poly/switch.ts:7 TS2345`]);
    expect(COMPILE_MD).toContain('`<file>(<line>,<column>): error TS<code>: <message>`');
  });

  it('the example node module of §4.1 type-checks verbatim', () => {
    copyTemplate();
    writeGeneratedModules(app);
    const example = /### 4\.1[\s\S]*?```ts\n([\s\S]*?)```/.exec(COMPILE_MD);
    expect(example).not.toBeNull();
    expect(example![1]).toContain('export default function node_osc(ctx: NodeContext<Outputs>): NodeInstance<Inputs>');
    write(`${app}/src/nodes/examples/synth/osc.ts`, example![1]);
    const r = sh(project, documented(CMD.typecheck));
    expect(r.out.trim(), r.out).toBe('');
  });

  it('the TypeScript error codes of the Step 10 table are the ones tsc prints', () => {
    copyTemplate();
    writeGeneratedModules(app);
    // A package without type declarations, visible to the app (like an npm install without @types).
    write(`${app}/node_modules/untyped-lib/package.json`, '{ "name": "untyped-lib", "version": "1.0.0", "main": "index.js" }\n');
    write(`${app}/node_modules/untyped-lib/index.js`, 'module.exports = 1;\n');
    const node = `${app}/src/nodes/examples/poly/switch.ts`;
    const cases: Array<[string, string]> = [
      ['export default function switch(ctx: unknown): void {}\n', 'TS1005'],
      ["import helper from './missing.ts';\nexport default function node_switch(): unknown { return helper; }\n", 'TS2307'],
      ["import * as THREE from 'three';\nexport default function node_switch(): unknown { return THREE; }\n", 'TS2307'],
      ["import lib from 'untyped-lib';\nexport default function node_switch(): unknown { return lib; }\n", 'TS7016'],
      ["import { h, NodeContext } from '../../../vg-runtime.ts';\nexport default function node_switch(ctx: NodeContext): unknown { return [h, ctx]; }\n", 'TS1484'],
      ["import { toNumbr } from '../../../vg-runtime.ts';\nexport default function node_switch(): unknown { return toNumbr; }\n", 'TS2724'],
      ['export default function node_switch(ctx) { return ctx; }\n', 'TS7006'],
      ["export default function node_switch(): void { const c = document.querySelector('canvas'); c.width = 2; }\n", 'TS18047'],
      ["import type { NodeContext } from '../../../vg-runtime.ts';\nexport default function node_switch(ctx: NodeContext<{ n: number }>): void { ctx.emit('n', 'x'); }\n", 'TS2345'],
      ['export default function node_switch(): void { const n: number = "x"; void n; }\n', 'TS2322'],
      [
        "import type { NodeContext, NodeInstance } from '../../../vg-runtime.ts';\nexport default function node_switch(_ctx: NodeContext): NodeInstance<{ value: unknown }> { return { inputs: { bogus() {} } }; }\n",
        'TS2353',
      ],
      [
        "import type { NodeContext, NodeInstance } from '../../../vg-runtime.ts';\nexport default function node_switch(_ctx: NodeContext): NodeInstance<{ value: unknown }> { return { inputs: { valeu() {} } }; }\n",
        'TS2561',
      ],
      ['export default function node_switch(): unknown { return window.webkitSpeechRecognition; }\n', 'TS2339'],
    ];
    for (const [source, code] of cases) {
      write(node, source);
      const r = sh(project, documented(CMD.typecheck));
      const codes = tscErrors(r.out).map((e) => e.split(' ')[1]);
      expect(codes, `${code}: ${r.out}`).toContain(code);
      expect(COMPILE_MD, `compile.md Step 10 does not explain ${code}`).toContain(`\`${code}`);
    }
  });
});

describe('§4.4 / Step 10 — TypeScript pitfalls of Web APIs', () => {
  const app = `agents/compiles/${ID}/app`;
  const section44 = COMPILE_MD.slice(COMPILE_MD.indexOf('### 4.4'), COMPILE_MD.indexOf('### 4.5'));

  /** A node using Web Speech recognition the way text/speech-recognition.yaml describes it. */
  const LISTENER = `import { type NodeContext, type NodeInstance } from '../../../vg-runtime.ts';

type Outputs = { text: string };

export default function node_switch(ctx: NodeContext<Outputs>): NodeInstance {
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  if (!Recognition) {
    ctx.error('Speech recognition is not supported in this browser');
    return {};
  }
  const recognition = new Recognition();
  recognition.continuous = true;
  recognition.lang = navigator.language;
  ctx.listen(recognition, 'result', (e) => {
    const result = e.results[e.resultIndex];
    if (result && result.isFinal) ctx.emit('text', result[0].transcript.trim());
  });
  ctx.listen(recognition, 'error', (e) => ctx.error(e.error));
  return { start: () => recognition.start(), dispose: () => recognition.stop() };
}
`;

  it('an API missing from the DOM types fails with the documented TS2339; the §4.4 declaration file fixes it (verbatim)', () => {
    copyTemplate();
    writeGeneratedModules(app);
    write(`${app}/src/nodes/examples/poly/switch.ts`, LISTENER);
    const before = sh(project, documented(CMD.typecheck));
    expect(tscErrors(before.out).map((e) => e.split(' ')[1])).toContain('TS2339');
    expect(before.out).toContain("Property 'SpeechRecognition' does not exist on type 'Window & typeof globalThis'");
    const block = /```ts\n(\/\/ (src\/lib\/[^\s]+\.d\.ts)[\s\S]*?)```/.exec(section44);
    expect(block, 'compile.md §4.4 shows a src/lib/<api>.d.ts declaration').not.toBeNull();
    write(`${app}/${block![2]}`, block![1]);
    const after = sh(project, documented(CMD.typecheck));
    expect(after.out.trim(), after.out).toBe('');
    expect(after.status).toBe(0);
    expect(section44).toContain('window.SpeechRecognition ?? window.webkitSpeechRecognition');
  });

  it('a received typed array passed to a Web Audio call: the Step 10 row quotes what tsc prints', () => {
    copyTemplate();
    writeGeneratedModules(app);
    write(
      `${app}/src/nodes/examples/poly/switch.ts`,
      'export default function node_switch(v: unknown): void { const an = new AnalyserNode(new AudioContext()); if (v instanceof Float32Array) an.getFloatTimeDomainData(v); }\n',
    );
    const r = sh(project, documented(CMD.typecheck));
    expect(tscErrors(r.out)).toEqual([`${app}/src/nodes/examples/poly/switch.ts:1 TS2345`]);
    expect(r.out).toContain("'Float32Array<ArrayBufferLike>' is not assignable to parameter of type 'Float32Array<ArrayBuffer>'");
    expect(COMPILE_MD).toContain('`Float32Array<ArrayBufferLike>`');
    // the documented fix: copy it into a plain array of your own
    write(
      `${app}/src/nodes/examples/poly/switch.ts`,
      'export default function node_switch(v: unknown): void { const an = new AnalyserNode(new AudioContext()); if (v instanceof Float32Array) an.getFloatTimeDomainData(new Float32Array(v)); }\n',
    );
    expect(COMPILE_MD).toContain('new Float32Array(v)');
    expect(sh(project, documented(CMD.typecheck)).out.trim()).toBe('');
  });

  it('§4.4 warns that JSON and message payloads are `any` in the DOM types', () => {
    expect(section44).toMatch(/response\.json\(\)/);
    expect(section44).toMatch(/JSON\.parse/);
    expect(section44).toMatch(/: unknown = await [^\n`]*\.json\(\)/);
  });
});

describe('Steps 9–11 — building from the project root', () => {
  const app = `agents/compiles/${ID}/app`;
  const buildDir = `agents/compiles/build/${ID}`;

  it('a compile with nested graph names, a subgraph and awkward ids builds with the documented command', () => {
    copyTemplate();
    writeGeneratedModules(app);
    const r = sh(project, documented(CMD.build));
    expect(r.status).toBe(0);
    const log = stripAnsi(read(`agents/compiles/${ID}/build.log`));
    expect(log, log).toContain('✓ built in');
    expect(sh(project, documented(CMD.tail)).out).toContain('✓ built in');
    expect(sh(project, documented(CMD.verifyLs)).status).toBe(0);
    const refs = sh(project, documented(CMD.verifyRefs)).out.trim().split('\n');
    // the entry script AND the stylesheet link: both must be relative
    expect(refs.filter((r) => r.startsWith('src=')).length).toBeGreaterThan(0);
    expect(refs.filter((r) => r.startsWith('href=')).length).toBeGreaterThan(0);
    for (const ref of refs) expect(ref).toMatch(/^(src|href)="\.\/assets\//);
    const html = read(`${buildDir}/index.html`);
    for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) expect(m[1]).toMatch(/^\.\//);
    const js = fs.readdirSync(path.join(project, buildDir, 'assets')).filter((f) => f.endsWith('.js')).map((f) => read(`${buildDir}/assets/${f}`)).join('\n');
    expect(js).toContain('examples/lib/voice');
    expect(js).not.toContain('Click me'); // the reference compile was not copied or bundled
    // Step 11's wire count
    expect(sh(project, documented(CMD.verifyConnects, { '<graph>': 'examples/poly' })).out.trim()).toBe('2');
  });

  it('the canonical in-app form of the command produces the same build', () => {
    copyTemplate();
    writeGeneratedModules(app);
    const r = sh(path.join(project, app), documented(CMD.buildFromApp));
    expect(r.status).toBe(0);
    expect(stripAnsi(read(`agents/compiles/${ID}/build.log`))).toContain('✓ built in');
    expect(exists(`${buildDir}/index.html`)).toBe(true);
  });

  it('a failed rebuild shows the documented markers, exits 0 through the pipe and leaves the old index.html behind', () => {
    copyTemplate();
    writeGeneratedModules(app);
    expect(sh(project, documented(CMD.build)).status).toBe(0);
    write(`${app}/src/nodes/examples/poly/switch.ts`, "import nothing from './does-not-exist.ts';\nexport default function node_switch(): unknown { return nothing; }\n");
    const r = sh(project, documented(CMD.build));
    expect(r.status).toBe(0); // the pipe hides Vite's failure — why compile.md says to read the log
    const log = stripAnsi(read(`agents/compiles/${ID}/build.log`));
    expect(log).toContain('error during build');
    expect(log).toContain('✗ Build failed in');
    expect(log).toContain('[UNRESOLVED_IMPORT]');
    expect(log).not.toContain('✓ built in');
    expect(exists(`${buildDir}/index.html`)).toBe(true);
    // The error sits above a long stack trace: the last lines of the log do not show it…
    expect(stripAnsi(sh(project, documented(CMD.tail)).out)).not.toContain('UNRESOLVED_IMPORT');
    // …the documented read-out does, without the stack frames.
    const shown = stripAnsi(sh(project, documented(CMD.buildError)).out);
    expect(shown).toContain('✗ Build failed in');
    expect(shown).toContain("[UNRESOLVED_IMPORT] Could not resolve './does-not-exist.ts'");
    expect(shown).toContain(`${app}/src/nodes/examples/poly/switch.ts`);
    expect(shown).not.toMatch(/^\s+at /m);
  });

  it('Vite builds without type-checking — why Step 8 comes first', () => {
    copyTemplate();
    writeGeneratedModules(app);
    write(`${app}/src/nodes/examples/poly/switch.ts`, "export default function node_switch(): void { const n: number = 'not a number'; void n; }\n");
    sh(project, documented(CMD.build));
    expect(stripAnsi(read(`agents/compiles/${ID}/build.log`))).toContain('✓ built in');
    expect(sh(project, documented(CMD.typecheck)).status).not.toBe(0);
  });

  it('the Vite error markers in the Step 10 table are the ones Vite prints', () => {
    copyTemplate();
    writeGeneratedModules(app);
    const cases: Array<[string, string]> = [
      ["import { nope } from '../../../vg-runtime.ts';\nexport default function node_switch(): unknown { return nope; }\n", '[MISSING_EXPORT]'],
      ['export default function switch(ctx: unknown): void {}\n', '[builtin:vite-transform] Expected'],
      ["import * as THREE from 'three-not-installed';\nexport default function node_switch(): unknown { return THREE; }\n", 'failed to resolve import "three-not-installed"'],
    ];
    const cleanSwitch = read(`${app}/src/nodes/examples/poly/switch.ts`);
    for (const [source, marker] of cases) {
      write(`${app}/src/nodes/examples/poly/switch.ts`, source);
      sh(project, documented(CMD.build));
      expect(stripAnsi(read(`agents/compiles/${ID}/build.log`)), marker).toContain(marker);
      expect(stripAnsi(sh(project, documented(CMD.buildError)).out), marker).toContain(marker);
      expect(COMPILE_MD).toContain(marker.replace('three-not-installed', 'three'));
    }
    // Invalid CSS in style.css: Vite reports it from the CSS minifier, or from postcss when the file
    // has an @import — both markers are in the table.
    write(`${app}/src/nodes/examples/poly/switch.ts`, cleanSwitch);
    const css = read(`${app}/src/style.css`);
    const cssCases: Array<[string, string[]]> = [
      ['.x { width: calc(1px + ; }\n', ['[plugin vite:css-post]', '[lightningcss minify]', '.x { width: calc(1px + ; }']],
      ['@import "./fonts.css";\n.b {{{\n', ['[plugin vite:css]', 'CssSyntaxError', 'style.css:']],
    ];
    write(`${app}/src/fonts.css`, 'body { font-family: system-ui; }\n');
    for (const [broken, markers] of cssCases) {
      write(`${app}/src/style.css`, `${css}\n${broken}`);
      sh(project, documented(CMD.build));
      const shown = stripAnsi(sh(project, documented(CMD.buildError)).out);
      expect(shown, broken).toContain('✗ Build failed in');
      for (const marker of markers) expect(shown, broken).toContain(marker);
    }
    expect(COMPILE_MD).toContain('`[plugin vite:css-post]`');
    expect(COMPILE_MD).toContain('`[lightningcss minify]');
    expect(COMPILE_MD).toContain('`[plugin vite:css]`');
    expect(COMPILE_MD).toContain('`CssSyntaxError`');
  });
});

describe('Steps 6–7 — a seeded compile (seededFrom), end to end', () => {
  const prevApp = `agents/compiles/${PREV}/app`;
  const app = `agents/compiles/${ID}/app`;
  const port = (name: string) => ({ name, connection: [] as string[] });
  const node = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ id, type, action: `${id} action`, inputs: [port('in')], outputs: [port('out')], ...extra });
  /** The snapshot of THIS compile: examples/poly (calls examples/lib/voice) — the previous one also had `old-node` and called `examples/gone`. */
  const CTX: ProjectContext = {
    graphs: {
      'examples/poly': { description: 'poly', nodes: [node('voice1', 'subgraph', { graph: 'examples/lib/voice' }), node('switch', 'ui/label'), node('app', 'output'), node('note', 'comment')] } as GraphDoc,
      'examples/lib/voice': { description: 'voice', nodes: [node('frequency_in', 'graph-input'), node('osc-1', 'audio/oscillator'), node('signal_out', 'graph-output')] } as GraphDoc,
    },
    nodeTypes: {},
    main: 'examples/poly',
  };

  /** The previous compile's app: a complete compile of examples/poly plus files of things that are gone now. */
  async function previousApp() {
    for (const c of [CMD.cpMkdir, CMD.cpTop, CMD.cpSrc]) expect(sh(project, documented(c, { '<id>': PREV })).status).toBe(0);
    writeGeneratedModules(prevApp);
    write(`${prevApp}/src/nodes/examples/poly/old-node.ts`, 'export default function node_old_node(): void {}\n');
    write(`${prevApp}/src/nodes/examples/poly/legacy.js`, 'export default function node_legacy() {}\n');
    write(`${prevApp}/src/graphs/examples/gone.ts`, 'export default function graph_examples_gone(): void {}\n');
    write(`${prevApp}/src/nodes/examples/gone/x.ts`, 'export default function node_x(): void {}\n');
    write(`${prevApp}/src/lib/helper.ts`, 'export const helper = 1;\n');
    write(`${prevApp}/node_modules/local-lib/index.js`, 'module.exports = 42;\n');
    write(`${prevApp}/dist/index.html`, 'a stale vite build output');
    write(`${prevApp}/npm-debug.log`, 'log');
    // what vibegraph does before the event reaches the agent (src/server/seedCopy.ts, spec §5.6)
    await copySeed(path.join(project, prevApp), path.join(project, app));
  }

  /** `tools/cmd/vibegraph-client` of the simulated project: answers exactly the documented call with the resolved snapshot. */
  function stubClient() {
    const json = path.join(tmp, 'resolved.json');
    fs.writeFileSync(json, JSON.stringify(resolveProjectGraph('examples/poly', CTX), null, 2));
    write(
      'tools/cmd/vibegraph-client',
      `#!/bin/sh\nif [ "$*" != "graph examples/poly --resolved --compile ${ID}" ]; then echo "unexpected call: $*" >&2; exit 2; fi\ncat '${json.replace(/'/g, `'\\''`)}'\n`,
    );
    fs.chmodSync(path.join(project, 'tools/cmd/vibegraph-client'), 0o755);
  }

  const files = (rel: string): string[] =>
    (fs.readdirSync(path.join(project, rel), { recursive: true, withFileTypes: true }) as fs.Dirent[])
      .filter((e) => e.isFile())
      .map((e) => path.relative(path.join(project, rel), path.join(e.parentPath, e.name)).split(path.sep).join('/'))
      .sort();

  it('compile.md explains the seeded flow: keep reused modules in place, rewrite, delete stale ones, plan.md fresh, template only on a version change', () => {
    expect(COMPILE_MD).toContain('| `seededFrom` |');
    const step6 = COMPILE_MD.slice(COMPILE_MD.indexOf('### Step 6'), COMPILE_MD.indexOf('### Step 7'));
    expect(step6).toMatch(/already in place: keep them/);
    expect(step6).toMatch(/write `plan\.md` fresh/);
    const step7 = COMPILE_MD.slice(COMPILE_MD.indexOf('### Step 7'), COMPILE_MD.indexOf('### Step 8'));
    expect(step7).toMatch(/\*\*Not seeded\*\*/);
    expect(step7).toMatch(/\*\*Seeded\*\*/);
    expect(step7).toMatch(/Do not copy the template\s+over it/);
    expect(step7).toContain('VG_RUNTIME_VERSION');
    expect(step7).toContain('seed-copy-failed');
    for (const f of ['tsconfig.json', 'main.ts', 'vg-runtime.ts', 'vite-env.d.ts']) expect(CMD.refreshTop + CMD.refreshSrc).toContain(f);
  });

  it('the seed holds the previous app without dist/ or logs; the stale-file command deletes exactly what this compile no longer has', async () => {
    await previousApp();
    stubClient();
    const seeded = files(app);
    expect(seeded).toContain('node_modules/local-lib/index.js');
    expect(seeded).toContain('src/nodes/examples/poly/old-node.ts');
    expect(seeded.some((f) => f.startsWith('dist/'))).toBe(false);
    expect(seeded).not.toContain('npm-debug.log');

    const r = sh(project, documented(CMD.stale, { '<graph>': 'examples/poly' }));
    expect(r.status, r.out).toBe(0);
    expect(r.out.trim().split('\n').sort()).toEqual(
      [
        `deleted ${app}/src/graphs/examples/gone.ts`,
        `deleted ${app}/src/nodes/examples/gone/x.ts`,
        `deleted ${app}/src/nodes/examples/poly/legacy.js`,
        `deleted ${app}/src/nodes/examples/poly/old-node.ts`,
        '4 stale file(s) deleted',
      ].sort(),
    );
    expect(exists(`${app}/src/nodes/examples/gone`)).toBe(false); // emptied folder removed
    expect(files(`${app}/src`)).toEqual(
      [
        'graphs/examples/lib/voice.ts',
        'graphs/examples/poly.ts',
        'lib/helper.ts',
        'main.ts',
        'nodes/examples/lib/voice/osc-1.ts',
        'nodes/examples/poly/app.ts',
        'nodes/examples/poly/switch.ts',
        'style.css',
        'vg-runtime.ts',
        'vite-env.d.ts',
      ].sort(),
    );
    // the previous compile is untouched (a copy, never a link)
    expect(exists(`${prevApp}/src/nodes/examples/poly/old-node.ts`)).toBe(true);
    // running it again deletes nothing
    expect(sh(project, documented(CMD.stale, { '<graph>': 'examples/poly' })).out.trim()).toBe('0 stale file(s) deleted');
  });

  it('a failing client deletes nothing', async () => {
    await previousApp();
    write('tools/cmd/vibegraph-client', '#!/bin/sh\necho \'{"error": "vibegraph is not running"}\' >&2\nexit 3\n');
    fs.chmodSync(path.join(project, 'tools/cmd/vibegraph-client'), 0o755);
    const r = sh(project, documented(CMD.stale, { '<graph>': 'examples/poly' }));
    expect(r.status).not.toBe(0);
    expect(exists(`${app}/src/nodes/examples/poly/old-node.ts`)).toBe(true);
  });

  it('the version check: same template → identical lines (keep everything); an older app → refreshed by the documented cp lines', async () => {
    await previousApp();
    const same = sh(project, documented(CMD.versionGrep)).out.trim().split('\n');
    expect(same).toHaveLength(2);
    expect(same[0]).toMatch(/VG_RUNTIME_VERSION = '\d+\.\d+\.\d+'/);
    expect(same[1]).toBe(same[0]);

    const runtime = `${app}/src/vg-runtime.ts`;
    write(runtime, read(runtime).replace(/VG_RUNTIME_VERSION = '[^']+'/, "VG_RUNTIME_VERSION = '1.9.0'"));
    write(`${app}/tsconfig.json`, '{ "compilerOptions": { "strict": false } }\n');
    const older = sh(project, documented(CMD.versionGrep)).out.trim().split('\n');
    expect(older[0]).not.toBe(older[1]);
    expect(sh(project, documented(CMD.refreshTop)).status).toBe(0);
    expect(sh(project, documented(CMD.refreshSrc)).status).toBe(0);
    for (const f of ['tsconfig.json', 'src/vg-runtime.ts', 'src/vite-env.d.ts', 'src/main.ts']) {
      expect(read(`${app}/${f}`), f).toBe(fs.readFileSync(path.join(TEMPLATE_ROOT, 'process/templates/vite-app', f), 'utf8'));
    }
    const after = sh(project, documented(CMD.versionGrep)).out.trim().split('\n');
    expect(after[1]).toBe(after[0]);
  });

  it('an app from before TypeScript has no src/vg-runtime.ts: the check prints one line (→ refresh)', async () => {
    await previousApp();
    fs.rmSync(path.join(project, app, 'src/vg-runtime.ts'));
    
    const r = sh(project, documented(CMD.versionGrep));
    expect(r.out).toContain('VG_RUNTIME_VERSION =');
    expect(r.out.split('\n').filter((l) => l.includes('VG_RUNTIME_VERSION =')).length).toBe(1);
  });

  it('seed → delete stale → keep the template → type-check and build with the documented commands', async () => {
    await previousApp();
    stubClient();
    expect(sh(project, documented(CMD.stale, { '<graph>': 'examples/poly' })).status).toBe(0);
    const [a, b] = sh(project, documented(CMD.versionGrep)).out.trim().split('\n');
    expect(a).toBe(b); // nothing to refresh
    // Step 7.3: a changed node is rewritten in place, the others stay as they were
    const reused = read(`${app}/src/nodes/examples/lib/voice/osc-1.ts`);
    write(
      `${app}/src/nodes/examples/poly/switch.ts`,
      `import { h, type NodeContext, type NodeInstance } from '../../../vg-runtime.ts';

type Inputs = { value: unknown };
type Outputs = { element: HTMLParagraphElement };

export default function node_switch(ctx: NodeContext<Outputs>): NodeInstance<Inputs> {
  const el = h('p', { class: 'vg-label' }, 'rewritten');
  ctx.emit('element', el);
  return { inputs: { value(v) { el.textContent = String(v); } } };
}
`,
    );
    pointMainAtPoly(app); // (already pointing at the same entry: a no-op for a seeded compile of the same graph)
    const tc = sh(project, documented(CMD.typecheck));
    expect(tc.out.trim(), tc.out).toBe('');
    expect(tc.status).toBe(0);
    expect(sh(project, documented(CMD.build)).status).toBe(0);
    expect(stripAnsi(read(`agents/compiles/${ID}/build.log`))).toContain('✓ built in');
    expect(exists(`agents/compiles/build/${ID}/index.html`)).toBe(true);
    const js = fs
      .readdirSync(path.join(project, `agents/compiles/build/${ID}/assets`))
      .filter((f) => f.endsWith('.js'))
      .map((f) => read(`agents/compiles/build/${ID}/assets/${f}`))
      .join('\n');
    expect(js).toContain('rewritten');
    expect(read(`${app}/src/nodes/examples/lib/voice/osc-1.ts`)).toBe(reused);
  });
});
