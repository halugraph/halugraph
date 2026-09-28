/**
 * Builds the vite-app template (process/templates/vite-app) with the real Vite toolchain, the
 * way process/compile.md tells the agent to: `--base ./`, outDir outside the app, emptyOutDir.
 * Runs in a fresh temp dir (paths with spaces and unicode) so it is parallel-safe.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.join(HERE, 'project', 'process', 'templates', 'vite-app');

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vg vite ✨ '));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function copyTemplate(dest: string) {
  fs.cpSync(TEMPLATE, dest, { recursive: true });
}

async function buildApp(appDir: string, outDir: string) {
  await build({
    root: appDir,
    configFile: path.join(appDir, 'vite.config.js'),
    base: './',
    logLevel: 'silent',
    build: { outDir, emptyOutDir: true },
  });
}

describe('vite-app template build', () => {
  it('builds to index.html with relative asset URLs (works under /preview/<id>/)', async () => {
    const app = path.join(tmp, 'compiles', '20260928-180000', 'app');
    const out = path.join(tmp, 'compiles', 'build', '20260928-180000');
    copyTemplate(app);
    await buildApp(app, out);
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    expect(html).toMatch(/<div id="app"><\/div>/);
    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref, ref).not.toMatch(/^\//);
      expect(ref, ref).not.toMatch(/^https?:/);
    }
    const assets = fs.readdirSync(path.join(out, 'assets'));
    expect(assets.some((f) => f.endsWith('.js'))).toBe(true);
    expect(assets.some((f) => f.endsWith('.css'))).toBe(true);
    const js = assets.filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(out, 'assets', f), 'utf8')).join('\n');
    // The runtime and the example node modules are bundled.
    expect(js).toMatch(/vg-start-overlay/);
  });

  it('emptyOutDir replaces a previous build in the same folder', async () => {
    const app = path.join(tmp, 'app');
    const out = path.join(tmp, 'build', 'x');
    copyTemplate(app);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'stale.txt'), 'old');
    await buildApp(app, out);
    expect(fs.existsSync(path.join(out, 'stale.txt'))).toBe(false);
    expect(fs.existsSync(path.join(out, 'index.html'))).toBe(true);
  });
});
