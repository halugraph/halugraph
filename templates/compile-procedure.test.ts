/**
 * Executes the shell commands process/compile.md tells the compiler agent to run, in a simulated
 * project (path with spaces and unicode): copy the vite-app template, diff snapshots, write modules at
 * the documented paths with the documented import depths and identifier rules, build with the
 * documented command from the project root, and check the result the way Step 8–10 say.
 *
 * Every command is asserted to appear VERBATIM in compile.md (with its <id>/<prev>/<graph>
 * placeholders) before it is run, so the procedure and this test cannot drift apart.
 * The shared toolchain (agents/compiles/node_modules) is a symlink to this repo's node_modules;
 * `npm install` itself needs the network and is not exercised.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_ROOT = path.join(HERE, 'project');
const REPO_NODE_MODULES = path.join(HERE, '..', 'node_modules');
const COMPILE_MD = fs.readFileSync(path.join(TEMPLATE_ROOT, 'process', 'compile.md'), 'utf8');

const ID = '20260928-181500';
const PREV = '20260928-170000';

// The exact command lines of process/compile.md (placeholders as written there).
const CMD = {
  rsyncMkdir: 'mkdir -p agents/compiles/<id>/app',
  rsync: 'rsync -a --exclude /src/graphs/ --exclude /src/nodes/ process/templates/vite-app/ agents/compiles/<id>/app/',
  cpMkdir: 'mkdir -p agents/compiles/<id>/app/src',
  cpTop: 'cp process/templates/vite-app/index.html process/templates/vite-app/package.json process/templates/vite-app/vite.config.js agents/compiles/<id>/app/',
  cpSrc: 'cp process/templates/vite-app/src/main.js process/templates/vite-app/src/style.css process/templates/vite-app/src/vg-runtime.js agents/compiles/<id>/app/src/',
  diffQuick: 'diff -rq agents/compiles/<prev>/input agents/compiles/<id>/input',
  diffGraphs: 'diff -r  agents/compiles/<prev>/input/graphs agents/compiles/<id>/input/graphs',
  reuseMkdir: 'mkdir -p agents/compiles/<id>/app/src/nodes/<graph>',
  reuseCp: 'cp agents/compiles/<prev>/app/src/nodes/<graph>/<nodeId>.js agents/compiles/<id>/app/src/nodes/<graph>/',
  buildFromApp: 'node ../../node_modules/vite/bin/vite.js build --outDir ../../build/<id> --emptyOutDir --base ./ 2>&1 | tee ../build.log',
  build: 'node agents/compiles/node_modules/vite/bin/vite.js build agents/compiles/<id>/app --outDir ../../build/<id> --emptyOutDir --base ./ 2>&1 | tee agents/compiles/<id>/build.log',
  tail: 'tail -n 5 agents/compiles/<id>/build.log',
  verifyLs: 'ls agents/compiles/build/<id>/index.html',
  verifyRefs: `grep -o 'src="[^"]*"' agents/compiles/build/<id>/index.html`,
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
  const r = spawnSync('bash', ['-c', command], { cwd, encoding: 'utf8', timeout: 120000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const hasRsync = spawnSync('bash', ['-c', 'command -v rsync']).status === 0;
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

/** Copies the template the portable way (the cp fallback), used by tests that are not about copying. */
function copyTemplate() {
  for (const c of [CMD.cpMkdir, CMD.cpTop, CMD.cpSrc]) expect(sh(project, documented(c)).status).toBe(0);
}

/**
 * Writes a compile of a graph `examples/poly` that calls subgraph `examples/lib/voice`, following
 * compile.md §4: nested folders, relative import depths, node_<id>/graph_<name> identifiers
 * (including a hyphenated id and a reserved word), graphInput/graphOutput and subgraph().
 */
function writeGeneratedModules(app: string) {
  write(`${app}/src/nodes/examples/lib/voice/osc-1.js`, `/**
 * vibegraph node  osc-1
 * type            audio/oscillator
 */
import { toNumber } from '../../../../vg-runtime.js';

export default function node_osc_1(ctx) {
  return { inputs: { frequency(v) { ctx.emit('signal', toNumber(v, 440) * 2); } } };
}
`);
  write(`${app}/src/graphs/examples/lib/voice.js`, `import { createGraph, graphInput, graphOutput } from '../../../vg-runtime.js';
import node_osc_1 from '../../../nodes/examples/lib/voice/osc-1.js';

export default function graph_examples_lib_voice({ app }) {
  const g = createGraph({ app, name: 'examples/lib/voice' });
  g.add('frequency_in', graphInput('frequency'), { type: 'graph-input' });
  g.add('osc-1', node_osc_1, { type: 'audio/oscillator' });
  g.add('signal_out', graphOutput('signal'), { type: 'graph-output' });
  g.connect('frequency_in', 'frequency', 'osc-1', 'frequency');
  g.connect('osc-1', 'signal', 'signal_out', 'signal');
  return g;
}
`);
  write(`${app}/src/nodes/examples/poly/switch.js`, `import { h } from '../../../vg-runtime.js';

export default function node_switch(ctx) {
  const el = h('p', { class: 'vg-label' }, 'ready');
  ctx.emit('element', el);
  return { inputs: { value(v) { el.textContent = String(v); } } };
}
`);
  write(`${app}/src/nodes/examples/poly/app.js`, `import { h } from '../../../vg-runtime.js';

export default function node_app(ctx) {
  const root = h('main', { class: 'vg-output' });
  const slots = [];
  let unmount = null;
  return {
    inputs: { content(v, info) { slots[info.slot] = v; root.replaceChildren(...slots.filter(Boolean)); } },
    start() { unmount = ctx.app.mount(root); },
    dispose() { if (unmount) unmount(); },
  };
}
`);
  write(`${app}/src/graphs/examples/poly.js`, `import { createGraph, subgraph } from '../../vg-runtime.js';
import node_switch from '../../nodes/examples/poly/switch.js';
import node_app from '../../nodes/examples/poly/app.js';
import graph_examples_lib_voice from './lib/voice.js';

export default function graph_examples_poly({ app }) {
  const g = createGraph({ app, name: 'examples/poly' });
  g.add('voice1', subgraph(graph_examples_lib_voice), { type: 'subgraph', graph: 'examples/lib/voice' });
  g.add('switch', node_switch, { type: 'ui/label' });
  g.add('app', node_app, { type: 'output' });
  g.connect('voice1', 'signal', 'switch', 'value');
  g.connect('switch', 'element', 'app', 'content');
  return g;
}
`);
  const mainRel = `${app}/src/main.js`;
  const main = read(mainRel)
    .replace("import entry from './graphs/examples/hello-button.js';", "import entry from './graphs/examples/poly.js';")
    .replace("createApp({ name: 'examples/hello-button'", "createApp({ name: 'examples/poly'");
  expect(main).toContain("./graphs/examples/poly.js");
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

describe('Step 7 — copying the template', () => {
  const expected = ['index.html', 'package.json', 'vite.config.js', 'src/main.js', 'src/style.css', 'src/vg-runtime.js'];
  const app = `agents/compiles/${ID}/app`;

  it.skipIf(!hasRsync)('rsync copies everything except the reference compile', () => {
    for (const c of [CMD.rsyncMkdir, CMD.rsync]) expect(sh(project, documented(c)).status).toBe(0);
    for (const f of expected) expect(exists(`${app}/${f}`), f).toBe(true);
    expect(exists(`${app}/src/graphs`)).toBe(false);
    expect(exists(`${app}/src/nodes`)).toBe(false);
  });

  it('the cp fallback copies the same app files (every file the template has outside the reference compile)', () => {
    copyTemplate();
    for (const f of expected) expect(read(`${app}/${f}`), f).toBe(fs.readFileSync(path.join(TEMPLATE_ROOT, 'process/templates/vite-app', f), 'utf8'));
    expect(exists(`${app}/src/graphs`)).toBe(false);
    expect(exists(`${app}/src/nodes`)).toBe(false);
    // If the template gains a file, the fallback list in compile.md must name it too.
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

    write(`agents/compiles/${PREV}/app/src/nodes/main/osc-1.js`, 'export default function node_osc_1() {}\n');
    expect(sh(project, documented(CMD.reuseMkdir)).status).toBe(0);
    expect(sh(project, documented(CMD.reuseCp, { '<nodeId>': 'osc-1' })).status).toBe(0);
    expect(read(`agents/compiles/${ID}/app/src/nodes/main/osc-1.js`)).toContain('node_osc_1');
  });
});

describe('Step 8–10 — building from the project root', () => {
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
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(ref).toMatch(/^src="\.\/assets\//);
    const html = read(`${buildDir}/index.html`);
    for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) expect(m[1]).toMatch(/^\.\//);
    const js = fs.readdirSync(path.join(project, buildDir, 'assets')).filter((f) => f.endsWith('.js')).map((f) => read(`${buildDir}/assets/${f}`)).join('\n');
    expect(js).toContain('examples/lib/voice');
    expect(js).not.toContain('Click me'); // the reference compile was not copied or bundled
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
    write(`${app}/src/nodes/examples/poly/switch.js`, "import nothing from './does-not-exist.js';\nexport default function node_switch() { return nothing; }\n");
    const r = sh(project, documented(CMD.build));
    expect(r.status).toBe(0); // the pipe hides Vite's failure — why compile.md says to read the log
    const log = stripAnsi(read(`agents/compiles/${ID}/build.log`));
    expect(log).toContain('error during build');
    expect(log).toContain('✗ Build failed in');
    expect(log).toContain('[UNRESOLVED_IMPORT]');
    expect(log).not.toContain('✓ built in');
    expect(exists(`${buildDir}/index.html`)).toBe(true);
  });

  it('the error codes in the Step 9 table are the ones Vite prints', () => {
    copyTemplate();
    writeGeneratedModules(app);
    const cases: Array<[string, string]> = [
      ["import { nope } from '../../../vg-runtime.js';\nexport default function node_switch() { return nope; }\n", '[MISSING_EXPORT]'],
      ['export default function switch(ctx) {}\n', '[PARSE_ERROR]'],
      ["import * as THREE from 'three-not-installed';\nexport default function node_switch() { return THREE; }\n", 'failed to resolve import "three-not-installed"'],
    ];
    for (const [source, marker] of cases) {
      write(`${app}/src/nodes/examples/poly/switch.js`, source);
      sh(project, documented(CMD.build));
      expect(stripAnsi(read(`agents/compiles/${ID}/build.log`)), marker).toContain(marker);
      expect(COMPILE_MD).toContain(marker.replace('three-not-installed', 'three'));
    }
  });
});
