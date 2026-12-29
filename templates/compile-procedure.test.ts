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
 * The shared toolchain (agents/compiles/node_modules) is a link to this repo's node_modules;
 * `npm install` itself needs the network and is not exercised.
 *
 * The commands run in the agent's shell: /bin/bash, or Git Bash on Windows (spec §10 — never the WSL
 * `bash` on the Windows PATH), with the platform's own node (templates/testPlatform.ts).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assetFileName } from '../src/shared/attachments';
import { resolveProjectGraph } from '../src/shared/resolve';
import { parseGraphYaml, parseNodeTypeYaml } from '../src/shared/yaml';
import type { GraphDoc, ProjectContext } from '../src/shared/types';
import { copySeed } from '../src/server/seedCopy';
import { exampleAssets } from './example-assets';
import { copyDir, linkDir, sh } from './testPlatform';

// These tests run the real toolchain (Git Bash / bash, node, tsc, vite, python) many times per test: 1–3 s a
// run on a loaded Windows machine, which the default 30 s budget does not cover (seen on real Windows with
// the whole suite running in parallel). They check behaviour, not speed.
vi.setConfig({ testTimeout: 180000, hookTimeout: 60000 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_ROOT = path.join(HERE, 'project');
const REPO_NODE_MODULES = path.join(HERE, '..', 'node_modules');
const COMPILE_MD = fs.readFileSync(path.join(TEMPLATE_ROOT, 'process', 'compile.md'), 'utf8');

const ID = '20260928-181500';
const PREV = '20260928-170000';

// The exact command lines of process/compile.md (placeholders as written there).
const CMD = {
  cpMkdir: 'mkdir -p agents/compiles/<id>/app/src agents/compiles/<id>/app/public',
  cpTop: 'cp process/templates/vite-app/index.html process/templates/vite-app/package.json process/templates/vite-app/tsconfig.json process/templates/vite-app/vite.config.ts agents/compiles/<id>/app/',
  cpSrc: 'cp process/templates/vite-app/src/main.ts process/templates/vite-app/src/style.css process/templates/vite-app/src/hlg-runtime.ts process/templates/vite-app/src/vite-env.d.ts agents/compiles/<id>/app/src/',
  cpPublic: 'cp process/templates/vite-app/public/manifest.webmanifest process/templates/vite-app/public/icon.svg agents/compiles/<id>/app/public/',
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
  stale: `tools/cmd/halugraph-client graph <graph> --resolved --compile <id> | node -e 'const fs=require("fs"),app=process.argv[1],g=JSON.parse(fs.readFileSync(0,"utf8")),keep=new Set();let n=0;for(const x of [g,...Object.values(g.subgraphs||{})]){keep.add("src/graphs/"+x.name+".ts");for(const v of x.nodes)if(!["comment","graph-input","graph-output","subgraph"].includes(v.type)){keep.add("src/nodes/"+x.name+"/"+v.id+".ts");for(const a of v.attachments||[])if(a.role==="embed")keep.add("public/assets/"+v.id+"/"+a.file.split("/").pop())}}const sweep=d=>{if(!fs.existsSync(app+"/"+d))return;for(const e of fs.readdirSync(app+"/"+d,{withFileTypes:true})){const f=d+"/"+e.name;if(e.isDirectory())sweep(f);else if(!keep.has(f)){fs.rmSync(app+"/"+f);n++;console.log("deleted "+app+"/"+f)}}if(d.split("/").length>2&&fs.readdirSync(app+"/"+d).length===0)fs.rmdirSync(app+"/"+d)};sweep("src/nodes");sweep("src/graphs");sweep("public/assets");console.log(n+" stale file(s) deleted")' agents/compiles/<id>/app`,
  versionGrep: 'grep -h "HLG_RUNTIME_VERSION =" process/templates/vite-app/src/hlg-runtime.ts agents/compiles/<id>/app/src/hlg-runtime.ts',
  refreshTop: 'cp process/templates/vite-app/tsconfig.json agents/compiles/<id>/app/',
  refreshSrc: 'cp process/templates/vite-app/src/main.ts process/templates/vite-app/src/hlg-runtime.ts process/templates/vite-app/src/vite-env.d.ts agents/compiles/<id>/app/src/',
  // embedded attachments (Step 7 item 3, Step 11)
  embedMkdir: 'mkdir -p agents/compiles/<id>/app/public/assets/<nodeId>',
  embedCp: 'cp agents/compiles/<id>/input/<file> agents/compiles/<id>/app/public/assets/<nodeId>/',
  verifyEmbeds: 'ls agents/compiles/build/<id>/assets/<nodeId>/',
};

/** Returns the documented command with placeholders filled in (and fails when it is not documented). */
function documented(cmd: string, values: Record<string, string> = {}): string {
  expect(COMPILE_MD, `compile.md no longer documents: ${cmd}`).toContain(cmd);
  const all: Record<string, string> = { '<id>': ID, '<prev>': PREV, '<graph>': 'main', ...values };
  let out = cmd;
  for (const [k, v] of Object.entries(all)) out = out.split(k).join(v);
  return out;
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
  for (const c of [CMD.cpMkdir, CMD.cpTop, CMD.cpSrc, CMD.cpPublic]) expect(sh(project, documented(c)).status).toBe(0);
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
 * halugraph node  osc-1
 * type            audio/oscillator
 */
import { toNumber, type NodeContext, type NodeInstance } from '../../../../hlg-runtime.ts';

type Inputs = { frequency: unknown };
type Outputs = { signal: number };

export default function node_osc_1(ctx: NodeContext<Outputs>): NodeInstance<Inputs> {
  return { inputs: { frequency(v) { ctx.emit('signal', toNumber(v, 440) * 2); } } };
}
`);
  write(`${app}/src/graphs/examples/lib/voice.ts`, `import { createGraph, graphInput, graphOutput, type Graph, type GraphDeps } from '../../../hlg-runtime.ts';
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
  write(`${app}/src/nodes/examples/poly/switch.ts`, `import { h, type NodeContext, type NodeInstance } from '../../../hlg-runtime.ts';

type Inputs = { value: unknown };
type Outputs = { element: HTMLParagraphElement };

export default function node_switch(ctx: NodeContext<Outputs>): NodeInstance<Inputs> {
  const el = h('p', { class: 'hlg-label' }, 'ready');
  ctx.emit('element', el);
  return { inputs: { value(v) { el.textContent = String(v); } } };
}
`);
  write(`${app}/src/nodes/examples/poly/app.ts`, `import { h, type NodeContext, type NodeInstance } from '../../../hlg-runtime.ts';

type Inputs = { content: unknown };

export default function node_app(ctx: NodeContext): NodeInstance<Inputs> {
  const root = h('main', { class: 'hlg-output' });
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
  write(`${app}/src/graphs/examples/poly.ts`, `import { createGraph, subgraph, type Graph, type GraphDeps } from '../../hlg-runtime.ts';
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
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg compile ✨ '));
  project = path.join(tmp, 'my project — 音');
  fs.mkdirSync(path.join(project, 'agents', 'compiles', ID), { recursive: true });
  copyDir(path.join(TEMPLATE_ROOT, 'process'), path.join(project, 'process'));
  linkDir(REPO_NODE_MODULES, path.join(project, 'agents', 'compiles', 'node_modules'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The words of a shell command line after quote removal (enough for the documented commands). */
function shellWords(line: string): string[] {
  const words: string[] = [];
  const re = /\s*(?:(\d?>&\d|\d?>>?|<|\|\||&&|[|&;()])|'([^']*)'|"((?:[^"\\]|\\.)*)"|([^\s'"|&;<>()]+))/gy;
  let word: string | null = null;
  let m: RegExpExecArray | null;
  let last = 0;
  while ((m = re.exec(line)) && m[0] !== '') {
    const glued = m.index === last && word !== null && !/^\s/.test(m[0]);
    last = re.lastIndex;
    if (m[1] !== undefined) {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    const part = m[2] ?? m[3] ?? m[4] ?? '';
    if (glued) word += part;
    else {
      if (word !== null) words.push(word);
      word = part;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

describe('the procedure runs in Git Bash on Windows (spec §10)', () => {
  it('shellWords splits like a shell (quotes, pipes, redirections)', () => {
    expect(shellWords(`grep -v '^    at ' a/b.log`)).toEqual(['grep', '-v', '^    at ', 'a/b.log']);
    expect(shellWords(`node x.js build 2>&1 | tee "a b/c.log"`)).toEqual(['node', 'x.js', 'build', 'tee', 'a b/c.log']);
    expect(shellWords(`node -e 'a'"b" /abs`)).toEqual(['node', '-e', 'ab', '/abs']);
  });

  it('says to run the commands with the Bash tool (Git Bash) — in PowerShell `cp a b dir/`, `diff -rq` and `grep` fail', () => {
    const preamble = COMPILE_MD.slice(0, COMPILE_MD.indexOf('\n## 1.'));
    expect(preamble).toContain('Git Bash');
    expect(preamble).toMatch(/Bash\s+tool/);
    expect(preamble).toMatch(/not\s+(in\s+|with\s+)?(its\s+|the\s+)?PowerShell/);
  });

  it.each(Object.entries(CMD))('%s passes no argument that starts with "/" (Git Bash would turn it into a Windows path for node)', (_name, cmd) => {
    const words = shellWords(documented(cmd, { '<nodeId>': 'chime', '<file>': 'assets/4c6c216fde7979a9-chime.wav' }));
    expect(words.filter((w) => /<[A-Za-z]+>/.test(w)), 'an unfilled placeholder').toEqual([]);
    expect(words.length).toBeGreaterThan(1);
    expect(words.filter((w) => w.startsWith('/'))).toEqual([]);
  });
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
  const expected = ['index.html', 'package.json', 'tsconfig.json', 'vite.config.ts', 'src/main.ts', 'src/style.css', 'src/hlg-runtime.ts', 'src/vite-env.d.ts', 'public/manifest.webmanifest', 'public/icon.svg'];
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
      write(`agents/compiles/${id}/input/.hlg`, 'halugraph: 0.1.0\nname: x\ndescription: ""\nmain: main\n');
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
      `import { h, type NodeContext, type NodeInstance } from '../../../hlg-runtime.ts';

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
      ["import { h, NodeContext } from '../../../hlg-runtime.ts';\nexport default function node_switch(ctx: NodeContext): unknown { return [h, ctx]; }\n", 'TS1484'],
      ["import { toNumbr } from '../../../hlg-runtime.ts';\nexport default function node_switch(): unknown { return toNumbr; }\n", 'TS2724'],
      ['export default function node_switch(ctx) { return ctx; }\n', 'TS7006'],
      ["export default function node_switch(): void { const c = document.querySelector('canvas'); c.width = 2; }\n", 'TS18047'],
      ["import type { NodeContext } from '../../../hlg-runtime.ts';\nexport default function node_switch(ctx: NodeContext<{ n: number }>): void { ctx.emit('n', 'x'); }\n", 'TS2345'],
      ['export default function node_switch(): void { const n: number = "x"; void n; }\n', 'TS2322'],
      [
        "import type { NodeContext, NodeInstance } from '../../../hlg-runtime.ts';\nexport default function node_switch(_ctx: NodeContext): NodeInstance<{ value: unknown }> { return { inputs: { bogus() {} } }; }\n",
        'TS2353',
      ],
      [
        "import type { NodeContext, NodeInstance } from '../../../hlg-runtime.ts';\nexport default function node_switch(_ctx: NodeContext): NodeInstance<{ value: unknown }> { return { inputs: { valeu() {} } }; }\n",
        'TS2561',
      ],
      ['export default function node_switch(): unknown { return window.webkitSpeechRecognition; }\n', 'TS2339'],
    ];
    for (const [source, code] of cases) {
      write(node, source);
      const r = sh(project, documented(CMD.typecheck));
      const codes = tscErrors(r.out).map((e) => e.split(' ')[1]);
      expect(codes, `${code} (exit ${r.status}): ${r.out}`).toContain(code);
      expect(COMPILE_MD, `compile.md Step 10 does not explain ${code}`).toContain(`\`${code}`);
    }
  });
});

describe('Step 10 — the documented fixes for TS7016 (a library without types)', () => {
  const app = `agents/compiles/${ID}/app`;

  it('both work where the agent applies them: @types next to the library in the shared toolchain, or src/lib/<lib>.d.ts', () => {
    const row = COMPILE_MD.split('\n').find((l) => l.startsWith('| `TS7016'));
    expect(row, 'compile.md Step 10 has a TS7016 row').toBeDefined();
    expect(row).toContain('`@types/…`');
    const shim = /add `src\/lib\/<lib>\.d\.ts` with `(declare module '<lib>';)`/.exec(row!);
    expect(shim, row).not.toBeNull();
    copyTemplate();
    writeGeneratedModules(app);
    // agents/compiles/node_modules as `npm install --prefix agents/compiles untyped-lib` leaves it: the toolchain
    // (linked from this repo) plus the library itself. (Unlinking the link never touches this repo's files.)
    const shared = path.join(project, 'agents', 'compiles', 'node_modules');
    fs.unlinkSync(shared);
    fs.mkdirSync(shared);
    for (const pkg of ['typescript', '@typescript', 'vite']) linkDir(path.join(REPO_NODE_MODULES, pkg), path.join(shared, pkg));
    expect(fs.existsSync(path.join(REPO_NODE_MODULES, 'typescript', 'package.json'))).toBe(true);
    write('agents/compiles/node_modules/untyped-lib/package.json', '{ "name": "untyped-lib", "version": "1.0.0", "main": "lib/index.js" }\n');
    write('agents/compiles/node_modules/untyped-lib/lib/index.js', 'module.exports = 1;\n');
    const node = `${app}/src/nodes/examples/poly/switch.ts`;
    write(node, `import lib from 'untyped-lib';\n${read(node)}export const fromLib: number = lib;\n`);
    const check = () => {
      const r = sh(project, documented(CMD.typecheck));
      return { codes: tscErrors(r.out).map((e) => e.split(' ')[1]), status: r.status, out: r.out };
    };
    let r = check();
    expect(r.codes, r.out).toEqual(['TS7016']);
    // fix 1: `npm install --prefix agents/compiles @types/untyped-lib`
    write('agents/compiles/node_modules/@types/untyped-lib/package.json', '{ "name": "@types/untyped-lib", "version": "1.0.0", "types": "index.d.ts" }\n');
    write('agents/compiles/node_modules/@types/untyped-lib/index.d.ts', 'declare const lib: number;\nexport default lib;\n');
    r = check();
    expect(r.out.trim(), r.out).toBe('');
    expect(r.status).toBe(0);
    // fix 2 (no @types package exists): the declaration file of the table, verbatim
    fs.rmSync(path.join(shared, '@types'), { recursive: true });
    expect(check().codes).toEqual(['TS7016']);
    write(`${app}/src/lib/untyped-lib.d.ts`, `${shim![1].split('<lib>').join('untyped-lib')}\n`);
    r = check();
    expect(r.out.trim(), r.out).toBe('');
    expect(r.status).toBe(0);
  });
});

describe('§4.4 / Step 10 — TypeScript pitfalls of Web APIs', () => {
  const app = `agents/compiles/${ID}/app`;
  const section44 = COMPILE_MD.slice(COMPILE_MD.indexOf('### 4.4'), COMPILE_MD.indexOf('### 4.5'));

  /** A node using Web Speech recognition the way text/speech-recognition.yaml describes it. */
  const LISTENER = `import { type NodeContext, type NodeInstance } from '../../../hlg-runtime.ts';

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
    for (const ref of refs) expect(ref).toMatch(/^(src|href)="\.\/(assets\/|icon\.svg"|manifest\.webmanifest")/);
    // public/ ships as it is
    for (const f of ['manifest.webmanifest', 'icon.svg']) expect(read(`${buildDir}/${f}`), f).toBe(read(`${app}/public/${f}`));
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
      ["import { nope } from '../../../hlg-runtime.ts';\nexport default function node_switch(): unknown { return nope; }\n", '[MISSING_EXPORT]'],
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
      'examples/poly': {
        description: 'poly',
        nodes: [
          node('voice1', 'subgraph', { graph: 'examples/lib/voice' }),
          node('switch', 'ui/label', {
            attachments: [
              { file: 'assets/aaaaaaaaaaaaaaaa-logo.png', name: 'logo', role: 'embed', mime: 'image/png' },
              { file: 'assets/bbbbbbbbbbbbbbbb-mock-up.png', name: 'mock-up', role: 'reference', mime: 'image/png' },
            ],
          }),
          node('app', 'output'),
          node('note', 'comment', { attachments: [{ file: 'assets/dddddddddddddddd-idea.png', name: 'idea', role: 'embed', mime: 'image/png' }] }),
        ],
      } as GraphDoc,
      'examples/lib/voice': { description: 'voice', nodes: [node('frequency_in', 'graph-input'), node('osc-1', 'audio/oscillator'), node('signal_out', 'graph-output')] } as GraphDoc,
    },
    nodeTypes: {},
    main: 'examples/poly',
  };

  /** The previous compile's app: a complete compile of examples/poly plus files of things that are gone now. */
  async function previousApp() {
    for (const c of [CMD.cpMkdir, CMD.cpTop, CMD.cpSrc, CMD.cpPublic]) expect(sh(project, documented(c, { '<id>': PREV })).status).toBe(0);
    writeGeneratedModules(prevApp);
    write(`${prevApp}/src/nodes/examples/poly/old-node.ts`, 'export default function node_old_node(): void {}\n');
    write(`${prevApp}/src/nodes/examples/poly/legacy.js`, 'export default function node_legacy() {}\n');
    write(`${prevApp}/src/graphs/examples/gone.ts`, 'export default function graph_examples_gone(): void {}\n');
    write(`${prevApp}/src/nodes/examples/gone/x.ts`, 'export default function node_x(): void {}\n');
    write(`${prevApp}/src/lib/helper.ts`, 'export const helper = 1;\n');
    write(`${prevApp}/node_modules/local-lib/index.js`, 'module.exports = 42;\n');
    write(`${prevApp}/dist/index.html`, 'a stale vite build output');
    // embedded attachments of the previous compile: one still embedded, one replaced by a new file, one of a removed node,
    // a reference copied by mistake, one of a comment (no module) — and a public/ file outside assets/ (not ours to sweep)
    write(`${prevApp}/public/assets/switch/aaaaaaaaaaaaaaaa-logo.png`, 'logo');
    write(`${prevApp}/public/assets/switch/cccccccccccccccc-logo.png`, 'the previous logo');
    write(`${prevApp}/public/assets/old-node/eeeeeeeeeeeeeeee-beep.wav`, 'beep');
    write(`${prevApp}/public/assets/switch/bbbbbbbbbbbbbbbb-mock-up.png`, 'reference');
    write(`${prevApp}/public/assets/note/dddddddddddddddd-idea.png`, 'idea');
    write(`${prevApp}/public/favicon.svg`, '<svg/>');
    write(`${prevApp}/npm-debug.log`, 'log');
    // what halugraph does before the event reaches the agent (src/server/seedCopy.ts, spec §5.6)
    await copySeed(path.join(project, prevApp), path.join(project, app));
  }

  /** `tools/cmd/halugraph-client` of the simulated project: answers exactly the documented call with the resolved snapshot. */
  function stubClient() {
    const json = path.join(tmp, 'resolved.json');
    fs.writeFileSync(json, JSON.stringify(resolveProjectGraph('examples/poly', CTX), null, 2));
    write(
      'tools/cmd/halugraph-client',
      `#!/bin/sh\nif [ "$*" != "graph examples/poly --resolved --compile ${ID}" ]; then echo "unexpected call: $*" >&2; exit 2; fi\ncat '${json.replace(/'/g, `'\\''`)}'\n`,
    );
    fs.chmodSync(path.join(project, 'tools/cmd/halugraph-client'), 0o755);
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
    expect(step7).toContain('HLG_RUNTIME_VERSION');
    expect(step7).toContain('seed-copy-failed');
    for (const f of ['tsconfig.json', 'main.ts', 'hlg-runtime.ts', 'vite-env.d.ts']) expect(CMD.refreshTop + CMD.refreshSrc).toContain(f);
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
        `deleted ${app}/public/assets/switch/cccccccccccccccc-logo.png`,
        `deleted ${app}/public/assets/old-node/eeeeeeeeeeeeeeee-beep.wav`,
        `deleted ${app}/public/assets/switch/bbbbbbbbbbbbbbbb-mock-up.png`,
        `deleted ${app}/public/assets/note/dddddddddddddddd-idea.png`,
        '8 stale file(s) deleted',
      ].sort(),
    );
    // embedded files: exactly the current embeds stay; emptied node folders go; public/ outside assets/ is untouched
    expect(files(`${app}/public`)).toEqual(['assets/switch/aaaaaaaaaaaaaaaa-logo.png', 'favicon.svg', 'icon.svg', 'manifest.webmanifest']);
    expect(exists(`${app}/public/assets/old-node`)).toBe(false);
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
        'hlg-runtime.ts',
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
    write('tools/cmd/halugraph-client', '#!/bin/sh\necho \'{"error": "halugraph is not running"}\' >&2\nexit 3\n');
    fs.chmodSync(path.join(project, 'tools/cmd/halugraph-client'), 0o755);
    const r = sh(project, documented(CMD.stale, { '<graph>': 'examples/poly' }));
    expect(r.status).not.toBe(0);
    expect(exists(`${app}/src/nodes/examples/poly/old-node.ts`)).toBe(true);
  });

  it('the version check: same template → identical lines (keep everything); an older app → refreshed by the documented cp lines', async () => {
    await previousApp();
    const same = sh(project, documented(CMD.versionGrep)).out.trim().split('\n');
    expect(same).toHaveLength(2);
    expect(same[0]).toMatch(/HLG_RUNTIME_VERSION = '\d+\.\d+\.\d+'/);
    expect(same[1]).toBe(same[0]);

    const runtime = `${app}/src/hlg-runtime.ts`;
    write(runtime, read(runtime).replace(/HLG_RUNTIME_VERSION = '[^']+'/, "HLG_RUNTIME_VERSION = '1.9.0'"));
    write(`${app}/tsconfig.json`, '{ "compilerOptions": { "strict": false } }\n');
    const older = sh(project, documented(CMD.versionGrep)).out.trim().split('\n');
    expect(older[0]).not.toBe(older[1]);
    expect(sh(project, documented(CMD.refreshTop)).status).toBe(0);
    expect(sh(project, documented(CMD.refreshSrc)).status).toBe(0);
    for (const f of ['tsconfig.json', 'src/hlg-runtime.ts', 'src/vite-env.d.ts', 'src/main.ts']) {
      expect(read(`${app}/${f}`), f).toBe(fs.readFileSync(path.join(TEMPLATE_ROOT, 'process/templates/vite-app', f), 'utf8'));
    }
    const after = sh(project, documented(CMD.versionGrep)).out.trim().split('\n');
    expect(after[1]).toBe(after[0]);
  });

  it('an app from before TypeScript has no src/hlg-runtime.ts: the check prints one line (→ refresh)', async () => {
    await previousApp();
    fs.rmSync(path.join(project, app, 'src/hlg-runtime.ts'));
    
    const r = sh(project, documented(CMD.versionGrep));
    expect(r.out).toContain('HLG_RUNTIME_VERSION =');
    expect(r.out.split('\n').filter((l) => l.includes('HLG_RUNTIME_VERSION =')).length).toBe(1);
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
      `import { h, type NodeContext, type NodeInstance } from '../../../hlg-runtime.ts';

type Inputs = { value: unknown };
type Outputs = { element: HTMLParagraphElement };

export default function node_switch(ctx: NodeContext<Outputs>): NodeInstance<Inputs> {
  const el = h('p', { class: 'hlg-label' }, 'rewritten');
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

describe('attachments (spec §12) — a compile with a reference sketch and an embedded sound, end to end', () => {
  const app = `agents/compiles/${ID}/app`;
  const buildDir = `agents/compiles/build/${ID}`;
  const GRAPH = 'examples/sketch-to-app';
  const { sketch, chime } = exampleAssets();

  /** The snapshot halugraph makes (spec §5.6): the seeded example graph, its node types, its attached files. */
  function snapshot(): ProjectContext {
    const input = `agents/compiles/${ID}/input`;
    const graphText = fs.readFileSync(path.join(TEMPLATE_ROOT, 'graphs', `${GRAPH}.yml`), 'utf8');
    write(`${input}/graphs/${GRAPH}.yml`, graphText);
    const graph = parseGraphYaml(graphText).value;
    const nodeTypes: ProjectContext['nodeTypes'] = {};
    for (const type of new Set(graph.nodes.map((n) => n.type))) {
      const text = fs.readFileSync(path.join(TEMPLATE_ROOT, 'nodes', `${type}.yaml`), 'utf8');
      write(`${input}/nodes/${type}.yaml`, text);
      nodeTypes[type] = parseNodeTypeYaml(text).value;
    }
    for (const a of [sketch, chime]) {
      fs.mkdirSync(path.join(project, input, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(project, input, a.file), a.bytes);
    }
    return { graphs: { [GRAPH]: graph }, nodeTypes, main: GRAPH };
  }

  /** Step 7.4: the modules and the wiring an agent writes for the example (following compile.md §4). */
  function writeModules(chimeUrl: string) {
    write(
      `${app}/src/nodes/${GRAPH}/bell.ts`,
      `/**
 * halugraph node  bell
 * type            ui/button
 * graph           ${GRAPH}
 */
import { BANG, h, type Bang, type NodeContext, type NodeInstance } from '../../../hlg-runtime.ts';

type Outputs = { element: HTMLButtonElement; clicked: Bang; pressed: boolean };

export default function node_bell(ctx: NodeContext<Outputs>): NodeInstance {
  const button = h('button', { class: 'hlg-button hlg-button--big', 'aria-label': 'Ring the bell' }, '🔔');
  ctx.listen(button, 'click', () => ctx.emit('clicked', BANG, { replay: false }));
  ctx.emit('element', button);
  ctx.emit('pressed', false);
  return {};
}
`,
    );
    write(
      `${app}/src/nodes/${GRAPH}/chime.ts`,
      `/**
 * halugraph node  chime
 * type            media/audio
 * graph           ${GRAPH}
 * Attachments: chime (embed, audio/wav)
 */
import { type NodeContext, type NodeInstance } from '../../../hlg-runtime.ts';

type Inputs = { source: unknown; play: unknown; loop: unknown; rate: unknown };
type Outputs = { signal: AudioNode; playing: boolean };

export default function node_chime(ctx: NodeContext<Outputs>): NodeInstance<Inputs> {
  const audio = new Audio(ctx.attachment('chime'));
  audio.preload = 'auto';
  ctx.listen(audio, 'play', () => ctx.emit('playing', true));
  ctx.listen(audio, 'ended', () => ctx.emit('playing', false));
  ctx.emit('playing', false);
  return {
    inputs: {
      source(v) {
        if (typeof v === 'string') audio.src = v;
      },
      async play() {
        await ctx.app.requireUserGesture({ text: 'Click to start the sound' });
        audio.currentTime = 0;
        await audio.play();
      },
      loop(v) {
        audio.loop = v === true;
      },
      rate() {},
    },
    dispose: () => audio.pause(),
  };
}
`,
    );
    write(
      `${app}/src/nodes/${GRAPH}/status.ts`,
      `import { h, type NodeContext, type NodeInstance } from '../../../hlg-runtime.ts';

type Inputs = { text: unknown };
type Outputs = { element: HTMLParagraphElement };

export default function node_status(ctx: NodeContext<Outputs>): NodeInstance<Inputs> {
  const el = h('p', { class: 'hlg-label' }, 'Tap the bell');
  ctx.emit('element', el);
  return { inputs: { text: (v) => (el.textContent = v === true ? 'Ringing…' : 'Tap the bell') } };
}
`,
    );
    write(
      `${app}/src/nodes/${GRAPH}/dac.ts`,
      `import { type NodeInstance } from '../../../hlg-runtime.ts';

type Inputs = { left: unknown; right: unknown; volume: unknown };

export default function node_dac(): NodeInstance<Inputs> {
  return { inputs: { left() {}, right() {}, volume() {} } };
}
`,
    );
    write(
      `${app}/src/nodes/${GRAPH}/app.ts`,
      `import { h, type NodeContext, type NodeInstance } from '../../../hlg-runtime.ts';

type Inputs = { content: unknown; title: unknown; style: unknown };

export default function node_app(ctx: NodeContext): NodeInstance<Inputs> {
  const root = h('main', { class: 'hlg-output hlg-output--centered' }, h('h1', { class: 'hlg-title' }, 'Tap the bell'));
  const slots: Array<Node | null> = [];
  let unmount: (() => void) | null = null;
  return {
    inputs: {
      content(v, info) {
        slots[info.slot] = v instanceof Node ? v : null;
        root.replaceChildren(root.children[0], ...slots.filter((n): n is Node => n !== null));
      },
      title() {},
      style() {},
    },
    start() { unmount = ctx.app.mount(root); },
    dispose() { if (unmount) unmount(); },
  };
}
`,
    );
    write(
      `${app}/src/graphs/${GRAPH}.ts`,
      `import { createGraph, type Graph, type GraphDeps } from '../../hlg-runtime.ts';
import node_bell from '../../nodes/${GRAPH}/bell.ts';
import node_chime from '../../nodes/${GRAPH}/chime.ts';
import node_status from '../../nodes/${GRAPH}/status.ts';
import node_dac from '../../nodes/${GRAPH}/dac.ts';
import node_app from '../../nodes/${GRAPH}/app.ts';

export default function graph_examples_sketch_to_app({ app }: GraphDeps): Graph {
  const g = createGraph({ app, name: '${GRAPH}' });
  g.add('bell', node_bell, { type: 'ui/button' });
  g.add('chime', node_chime, {
    type: 'media/audio',
    attachments: [{ name: 'chime', url: '${chimeUrl}', mime: 'audio/wav', role: 'embed' }],
  });
  g.add('status', node_status, { type: 'ui/label' });
  g.add('dac', node_dac, { type: 'audio/dac' });
  g.add('app', node_app, { type: 'output' });
  g.connect('bell', 'element', 'app', 'content');
  g.connect('bell', 'clicked', 'chime', 'play');
  g.connect('chime', 'signal', 'dac', 'left');
  g.connect('chime', 'signal', 'dac', 'right');
  g.connect('chime', 'playing', 'status', 'text');
  g.connect('status', 'element', 'app', 'content');
  return g;
}
`,
    );
    const main = read(`${app}/src/main.ts`)
      .replace("import entry from './graphs/examples/hello-button.ts';", `import entry from './graphs/${GRAPH}.ts';`)
      .replace("createApp({ name: 'examples/hello-button'", `createApp({ name: '${GRAPH}'`);
    expect(main).toContain(`./graphs/${GRAPH}.ts`);
    write(`${app}/src/main.ts`, main);
  }

  it('compile.md tells the agent to Read reference pictures from the snapshot, never ship them, and to embed with ctx.attachment', () => {
    const step2 = COMPILE_MD.slice(COMPILE_MD.indexOf('### Step 2'), COMPILE_MD.indexOf('### Step 3'));
    expect(step2).toMatch(/Open every image, sketch\s+\(`\*\.sketch\.png`\) and PDF with your Read tool/);
    expect(step2).toContain('agents/compiles/<id>/input/<file>');
    expect(step2).toMatch(/SVG reaches you as XML text/);
    expect(step2).toMatch(/cannot hear audio/);
    expect(step2).toMatch(/`ask`/);
    expect(step2).toContain("ctx.attachment('<name>')");
    const step6 = COMPILE_MD.slice(COMPILE_MD.indexOf('### Step 6'), COMPILE_MD.indexOf('### Step 7'));
    expect(step6).toMatch(/`attachments`[^.]*content-addressed[^.]*counts as changed/);
    const step7 = COMPILE_MD.slice(COMPILE_MD.indexOf('### Step 7'), COMPILE_MD.indexOf('### Step 8'));
    expect(step7).toMatch(/Never copy `reference` attachments into the app/);
    // a replaced embed changes only its URL in the wiring meta: seeded compiles must rewrite the wiring too
    expect(step7).toMatch(/one wiring file per graph \(entry \+ every subgraph; seeded too, always\s+rewritten[^)]*replaced embed\)/);
    expect(step7).toMatch(/not in the snapshot[^.]*`missing-attachment`[^.]*left out of the meta/);
    expect(COMPILE_MD).toMatch(/## Attachments\n\| node \| attachment \| role \| how I read \/ used it \|/);
  });

  it('the embed is copied with the documented commands, the app type-checks and builds, the build ships the sound and never the sketch', () => {
    const ctx = snapshot();
    const resolved = resolveProjectGraph(GRAPH, ctx);
    copyTemplate();
    // Step 7.3 — for every embed attachment of a node with a module, from the resolved snapshot
    const embeds = resolved.nodes.flatMap((n) => (n.attachments ?? []).filter((a) => a.role === 'embed').map((a) => ({ node: n.id, a })));
    expect(embeds.map((e) => [e.node, e.a.name])).toEqual([['chime', 'chime']]);
    for (const { node, a } of embeds) {
      expect(sh(project, documented(CMD.embedMkdir, { '<nodeId>': node })).status).toBe(0);
      const cp = sh(project, documented(CMD.embedCp, { '<nodeId>': node, '<file>': a.file }));
      expect(cp.status, cp.out).toBe(0);
    }
    const fileName = chime.file.slice('assets/'.length);
    expect(fs.readFileSync(path.join(project, app, 'public/assets/chime', fileName)).equals(Buffer.from(chime.bytes))).toBe(true);
    // the same commands again (a seeded app already has the file): harmless
    expect(sh(project, documented(CMD.embedCp, { '<nodeId>': 'chime', '<file>': chime.file })).status).toBe(0);

    writeModules(`assets/chime/${fileName}`);
    const tc = sh(project, documented(CMD.typecheck));
    expect(tc.out.trim(), tc.out).toBe('');
    expect(tc.status).toBe(0);
    expect(sh(project, documented(CMD.build)).status).toBe(0);
    expect(stripAnsi(read(`agents/compiles/${ID}/build.log`))).toContain('✓ built in');

    // Step 11: the embedded file is in the build under assets/<nodeId>/, byte for byte; no reference is shipped
    const listed = sh(project, documented(CMD.verifyEmbeds, { '<nodeId>': 'chime' }));
    expect(listed.status).toBe(0);
    expect(listed.out.trim()).toBe(fileName);
    expect(fs.readFileSync(path.join(project, buildDir, 'assets/chime', fileName)).equals(Buffer.from(chime.bytes))).toBe(true);
    const shipped = (fs.readdirSync(path.join(project, buildDir), { recursive: true }) as string[]).map((f) => f.split(path.sep).join('/'));
    expect(shipped.some((f) => f.includes('sketch'))).toBe(false);
    for (const f of fs.readdirSync(path.join(project, buildDir, 'assets')).filter((x) => x.endsWith('.js'))) {
      expect(read(`${buildDir}/assets/${f}`)).not.toContain('tap-the-bell');
    }
  });

  it('the artist replaces the sound: Step 6 sees the chime changed, the seeded sweep drops the old embed, the build ships only the new one', async () => {
    const oldName = chime.file.slice('assets/'.length);
    // the previous compile: the example as seeded, built completely
    const graphText = fs.readFileSync(path.join(TEMPLATE_ROOT, 'graphs', `${GRAPH}.yml`), 'utf8');
    const prevInput = `agents/compiles/${PREV}/input`;
    write(`${prevInput}/graphs/${GRAPH}.yml`, graphText);
    for (const a of [sketch, chime]) {
      fs.mkdirSync(path.join(project, prevInput, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(project, prevInput, a.file), a.bytes);
    }
    const prevApp = `agents/compiles/${PREV}/app`;
    for (const c of [CMD.cpMkdir, CMD.cpTop, CMD.cpSrc, CMD.cpPublic]) expect(sh(project, documented(c, { '<id>': PREV })).status).toBe(0);
    expect(sh(project, documented(CMD.embedMkdir, { '<id>': PREV, '<nodeId>': 'chime' })).status).toBe(0);
    expect(sh(project, documented(CMD.embedCp, { '<id>': PREV, '<nodeId>': 'chime', '<file>': chime.file })).status).toBe(0);
    expect(exists(`${prevApp}/public/assets/chime/${oldName}`)).toBe(true);

    // this compile: the artist dropped a new sound on the chime — new bytes, so a new content address
    const bytes = Buffer.from(chime.bytes);
    bytes[bytes.length - 1] ^= 1;
    const newFile = assetFileName(createHash('sha256').update(bytes).digest('hex'), chime.original);
    expect(newFile).not.toBe(chime.file);
    const newName = newFile.slice('assets/'.length);
    const input = `agents/compiles/${ID}/input`;
    const changedText = graphText.split(chime.file).join(newFile);
    write(`${input}/graphs/${GRAPH}.yml`, changedText);
    fs.mkdirSync(path.join(project, input, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(project, input, sketch.file), sketch.bytes);
    fs.writeFileSync(path.join(project, input, newFile), bytes);
    const graph = parseGraphYaml(changedText).value;
    const nodeTypes: ProjectContext['nodeTypes'] = {};
    for (const type of new Set(graph.nodes.map((n) => n.type))) {
      nodeTypes[type] = parseNodeTypeYaml(fs.readFileSync(path.join(TEMPLATE_ROOT, 'nodes', `${type}.yaml`), 'utf8')).value;
    }

    // Step 6: the documented diffs name the replaced file, and the graph diff shows the chime's attachment changed
    const quick = sh(project, documented(CMD.diffQuick));
    expect(quick.out).toContain(`Only in agents/compiles/${PREV}/input/assets: ${oldName}`);
    expect(quick.out).toContain(`Only in agents/compiles/${ID}/input/assets: ${newName}`);
    expect(quick.out).not.toContain(path.basename(sketch.file)); // the unchanged sketch is not listed
    const detail = sh(project, documented(CMD.diffGraphs, { '<graph>': GRAPH }));
    expect(detail.out).toMatch(new RegExp(`^< +- file: ${chime.file}$`, 'm'));
    expect(detail.out).toMatch(new RegExp(`^> +- file: ${newFile}$`, 'm'));

    // Step 7, seeded: halugraph copied the previous app; the documented sweep removes the old embed
    await copySeed(path.join(project, prevApp), path.join(project, app));
    const json = path.join(tmp, 'resolved-replaced.json');
    fs.writeFileSync(json, JSON.stringify(resolveProjectGraph(GRAPH, { graphs: { [GRAPH]: graph }, nodeTypes, main: GRAPH })));
    write('tools/cmd/halugraph-client', `#!/bin/sh\n[ "$*" = "graph ${GRAPH} --resolved --compile ${ID}" ] || { echo "unexpected call: $*" >&2; exit 2; }\ncat '${json.replace(/'/g, `'\\''`)}'\n`);
    fs.chmodSync(path.join(project, 'tools/cmd/halugraph-client'), 0o755);
    const swept = sh(project, documented(CMD.stale, { '<graph>': GRAPH }));
    expect(swept.status, swept.out).toBe(0);
    expect(swept.out).toContain(`deleted ${app}/public/assets/chime/${oldName}`);
    expect(exists(`${app}/public/assets/chime`)).toBe(false); // emptied → removed; Step 7.3 recreates it

    // Step 7.3 copies the new file; the wiring lists the new URL; the build ships only the new sound
    expect(sh(project, documented(CMD.embedMkdir, { '<nodeId>': 'chime' })).status).toBe(0);
    expect(sh(project, documented(CMD.embedCp, { '<nodeId>': 'chime', '<file>': newFile })).status).toBe(0);
    writeModules(`assets/chime/${newName}`);
    expect(sh(project, documented(CMD.build)).status).toBe(0);
    expect(sh(project, documented(CMD.verifyEmbeds, { '<nodeId>': 'chime' })).out.trim()).toBe(newName);
    expect(fs.readFileSync(path.join(project, buildDir, 'assets/chime', newName)).equals(bytes)).toBe(true);
  });

  it('in the built app, ctx.attachment resolves to the shipped file under /preview/<id>/ and the bell plays it', async () => {
    const ctx = snapshot();
    const resolved = resolveProjectGraph(GRAPH, ctx);
    copyTemplate();
    for (const n of resolved.nodes) {
      for (const a of (n.attachments ?? []).filter((x) => x.role === 'embed')) {
        sh(project, documented(CMD.embedMkdir, { '<nodeId>': n.id }));
        sh(project, documented(CMD.embedCp, { '<nodeId>': n.id, '<file>': a.file }));
      }
    }
    const fileName = chime.file.slice('assets/'.length);
    writeModules(`assets/chime/${fileName}`);
    expect(sh(project, documented(CMD.build)).status).toBe(0);

    const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
      JSDOM: new (html: string, o: Record<string, unknown>) => { window: Window & typeof globalThis & { eval(code: string): unknown; close(): void } };
    };
    const base = `http://127.0.0.1:4748/preview/${ID}/`;
    const dom = new JSDOM(read(`${buildDir}/index.html`), { runScripts: 'outside-only', pretendToBeVisual: true, url: base });
    const { window } = dom;
    try {
      const created: HTMLAudioElement[] = [];
      const played: string[] = [];
      const NativeAudio = window.Audio;
      window.Audio = function (this: unknown, src?: string) {
        const el = new NativeAudio(src);
        created.push(el);
        return el;
      } as unknown as typeof window.Audio;
      window.HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
        played.push(this.src);
        return Promise.resolve();
      };
      const errors: unknown[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => errors.push(args);
      try {
        const js = fs
          .readdirSync(path.join(project, buildDir, 'assets'))
          .filter((f) => f.endsWith('.js'))
          .map((f) => read(`${buildDir}/assets/${f}`))
          .join('\n');
        window.eval(js);
      } finally {
        console.error = origError;
      }
      expect(errors).toEqual([]);
      expect(created).toHaveLength(1);
      const url = new URL(created[0].src);
      expect(url.href).toBe(`${base}assets/chime/${fileName}`);
      // the URL path under /preview/<id>/ maps onto the build folder: the file is really there
      const onDisk = path.join(project, buildDir, decodeURIComponent(url.pathname.slice(`/preview/${ID}/`.length)));
      expect(fs.existsSync(onDisk), onDisk).toBe(true);
      // tapping the bell: the gesture overlay (first tap) unlocks, the chime plays from the attachment URL
      const button = window.document.querySelector('.hlg-button') as HTMLButtonElement;
      expect(button).not.toBeNull();
      button.click();
      // the play() runs after the gesture overlay's async unlock: wait for it (bounded by the test timeout)
      while (!played.length && !window.document.querySelector('.hlg-error')) await new Promise((r) => setTimeout(r, 5));
      expect(played).toEqual([`${base}assets/chime/${fileName}`]);
      expect(window.document.querySelector('.hlg-error')).toBeNull();
    } finally {
      window.close();
    }
  });
});
