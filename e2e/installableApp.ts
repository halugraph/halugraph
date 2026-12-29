/**
 * A real built app for the installable-app specs (`installable-app.spec.ts`, `cloud/cloud-installable.spec.ts`; spec §8
 * Installable apps): the vite-app starter as it is seeded, its icons made by the seeded picture helper with the repo's
 * Playwright, built by the repo's Vite with the documented command — and the browser's own verdict on it.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from '@playwright/test';
import { withPath } from './project';

const REPO = resolve(fileURLToPath(import.meta.url), '..', '..');
const TEMPLATE = join(REPO, 'templates', 'project');
const ID = '20261229-120000';

/** Every file of the starter's build, by its path in the build folder. */
export type BuiltApp = Record<string, Buffer>;

/** Builds the starter; `edit` changes its sources first (paths relative to the app folder → the new text). `icons`: false as where Playwright is missing. */
export function buildStarter(o: { edit?: (read: (file: string) => string) => Record<string, string>; icons?: boolean } = {}): BuiltApp {
  const root = mkdtempSync(join(tmpdir(), 'hlg installable ✨ '));
  try {
    const compiles = join(root, 'agents', 'compiles');
    const app = join(compiles, ID, 'app');
    const out = join(compiles, 'build', ID);
    mkdirSync(join(root, 'tools', 'cmd'), { recursive: true });
    cpSync(join(TEMPLATE, 'tools', 'cmd', 'halugraph-picture.mjs'), join(root, 'tools', 'cmd', 'halugraph-picture.mjs'));
    cpSync(join(TEMPLATE, 'process', 'templates', 'vite-app'), app, { recursive: true });
    symlinkSync(join(REPO, 'node_modules'), join(compiles, 'node_modules'), 'junction');
    const edits = o.edit?.((file) => readFileSync(join(app, file), 'utf8')) ?? {};
    for (const [file, text] of Object.entries(edits)) writeFileSync(join(app, file), text);
    if (o.icons !== false) {
      const env = withPath(process.env, [join(REPO, 'node_modules', '.bin')]);
      execFileSync(process.execPath, ['tools/cmd/halugraph-picture.mjs', 'icon', ID], { cwd: root, env, stdio: 'pipe' });
    }
    execFileSync(process.execPath, [join(REPO, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', app, '--outDir', `../../build/${ID}`, '--emptyOutDir', '--base', './'], { cwd: root, stdio: 'pipe' });
    const files: BuiltApp = {};
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else files[relative(out, p).split(/[\\/]/).join('/')] = readFileSync(p);
      }
    };
    walk(out);
    return files;
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/**
 * Runs `use` with a page of a browser that judges installability: the full Chromium with a profile of its own. The
 * tests' usual browser cannot: the headless shell reports no error for any page, and a context is "incognito".
 */
export async function withInstallBrowser(args: readonly string[], use: (page: Page) => Promise<void>): Promise<void> {
  const profile = mkdtempSync(join(tmpdir(), 'hlg-install-profile-'));
  try {
    const context = await chromium.launchPersistentContext(profile, { channel: 'chromium', args: [...args] });
    try {
      await use(context.pages()[0] ?? (await context.newPage()));
    } finally {
      await context.close();
    }
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export interface InstallVerdict {
  /** The manifest's address ('' without one). */
  url: string;
  /** What is wrong with the manifest itself. */
  errors: unknown[];
  /** Why the page cannot be installed: the error ids. */
  installability: string[];
  /** The installed app's identity. */
  appId?: string;
  manifest: Record<string, unknown> | null;
}

/** What Chromium says about the page over the DevTools protocol (a page of `withInstallBrowser`). */
export async function installVerdict(page: Page): Promise<InstallVerdict> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Page.enable');
    const m = await cdp.send('Page.getAppManifest');
    const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
    const { appId } = await cdp.send('Page.getAppId');
    return { url: m.url, errors: m.errors, installability: installabilityErrors.map((e) => e.errorId), appId, manifest: m.data ? (JSON.parse(m.data) as Record<string, unknown>) : null };
  } finally {
    await cdp.detach();
  }
}
