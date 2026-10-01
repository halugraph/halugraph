/**
 * The shared toolchain of the compiler agent really installs and builds — with `npm install` from the
 * registry, exactly as process/compile.md Step 5 tells the agent (and, on Windows, in Git Bash with
 * Windows Node: typescript 7 pulls its native `@typescript/typescript-<platform>-<arch>` package).
 *
 * Opt-in because it needs the network (every other test is offline):
 *   HALUGRAPH_TEST_NPM_INSTALL=1 npx vitest run templates/toolchain-install.test.ts
 *   node scripts/win-test.mjs --key tpl -- "set HALUGRAPH_TEST_NPM_INSTALL=1&& npx vitest run --project node templates/toolchain-install.test.ts"
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyDir, sh } from './testPlatform';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_ROOT = path.join(HERE, 'project');
const COMPILE_MD = fs.readFileSync(path.join(TEMPLATE_ROOT, 'process', 'compile.md'), 'utf8');
const ID = '20260930-120000';
const ENABLED = process.env.HALUGRAPH_TEST_NPM_INSTALL === '1';

const documented = (cmd: string) => {
  expect(COMPILE_MD, `compile.md no longer documents: ${cmd}`).toContain(cmd);
  return cmd.split('<id>').join(ID);
};

describe.skipIf(!ENABLED)('agents/compiles toolchain: a real npm install (opt-in: HALUGRAPH_TEST_NPM_INSTALL=1, needs the network)', () => {
  let tmp: string;
  let project: string;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg npm ✨ '));
    project = path.join(tmp, 'my project — 音');
    fs.mkdirSync(path.join(project, 'agents', 'compiles'), { recursive: true });
    fs.copyFileSync(path.join(TEMPLATE_ROOT, 'agents', 'compiles', 'package.json'), path.join(project, 'agents', 'compiles', 'package.json'));
    copyDir(path.join(TEMPLATE_ROOT, 'process'), path.join(project, 'process'));
  });
  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('the documented npm install (compile.md Step 5) installs vite and typescript with its native compiler', () => {
    const r = sh(project, `${documented('npm install --prefix agents/compiles')} --no-audit --no-fund`, 600000);
    expect(r.status, r.out).toBe(0);
    const modules = path.join(project, 'agents', 'compiles', 'node_modules');
    expect(fs.existsSync(path.join(modules, 'vite', 'bin', 'vite.js'))).toBe(true);
    expect(fs.existsSync(path.join(modules, 'typescript', 'bin', 'tsc'))).toBe(true);
    const native = fs.readdirSync(path.join(modules, '@typescript')).filter((d) => d.startsWith('typescript-'));
    expect(native).toEqual([`typescript-${process.platform}-${process.arch}`]);
  }, 600000);

  it('the documented commands copy, type-check and build the template app with the installed toolchain', () => {
    for (const cmd of [
      'mkdir -p agents/compiles/<id>/app/src',
      'cp process/templates/vite-app/index.html process/templates/vite-app/package.json process/templates/vite-app/tsconfig.json process/templates/vite-app/vite.config.ts agents/compiles/<id>/app/',
      'cp process/templates/vite-app/src/main.ts process/templates/vite-app/src/style.css process/templates/vite-app/src/hlg-runtime.ts process/templates/vite-app/src/vite-env.d.ts agents/compiles/<id>/app/src/',
    ]) {
      const r = sh(project, documented(cmd));
      expect(r.status, `${cmd}\n${r.out}`).toBe(0);
    }
    // the reference compile of hello-button stands in for the modules the agent writes
    copyDir(path.join(TEMPLATE_ROOT, 'process', 'templates', 'vite-app', 'src', 'graphs'), path.join(project, 'agents', 'compiles', ID, 'app', 'src', 'graphs'));
    copyDir(path.join(TEMPLATE_ROOT, 'process', 'templates', 'vite-app', 'src', 'nodes'), path.join(project, 'agents', 'compiles', ID, 'app', 'src', 'nodes'));

    const tsc = sh(project, documented('node agents/compiles/node_modules/typescript/bin/tsc --noEmit -p agents/compiles/<id>/app'));
    expect(tsc.out.trim(), tsc.out).toBe('');
    expect(tsc.status).toBe(0);

    const build = sh(project, documented('node agents/compiles/node_modules/vite/bin/vite.js build agents/compiles/<id>/app --outDir ../../build/<id> --emptyOutDir --base ./ 2>&1 | tee agents/compiles/<id>/build.log'));
    expect(build.status, build.out).toBe(0);
    expect(build.out).toContain('✓ built in');
    const html = fs.readFileSync(path.join(project, 'agents', 'compiles', 'build', ID, 'index.html'), 'utf8');
    expect(html).toMatch(/src="\.\/assets\/[^"]+\.js"/);
    expect(fs.readFileSync(path.join(project, 'agents', 'compiles', ID, 'build.log'), 'utf8')).toContain('✓ built in');
  }, 300000);
});
