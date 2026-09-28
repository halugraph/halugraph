#!/usr/bin/env node
// Production build (npm run build):
//
//   dist/ui/              the web UI (vite build of src/ui)
//   dist/server/cli.mjs   the server + CLI as ONE self-contained ESM file (esbuild bundle of
//                         src/server/cli.ts with every dependency inlined — no node_modules needed)
//
// The bundle finds `templates/project` and `dist/ui` by searching upward from its own location
// (src/server/paths.ts), so `<app>/bin`, `<app>/dist`, `<app>/templates` is a complete installation.
//
// Usage: node scripts/build.mjs [--server-only | --ui-only] [--outdir <dist folder>]
import { statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Defines `require` for bundled CommonJS dependencies (express & co.) inside the ESM bundle. */
const REQUIRE_BANNER = "import { createRequire as __vgCreateRequire } from 'node:module';\nconst require = __vgCreateRequire(import.meta.url);";

/** esbuild options for the server bundle (exported for tests). */
export function serverBuildOptions(outdir) {
  return {
    entryPoints: [join(REPO, 'src', 'server', 'cli.ts')],
    outfile: join(outdir, 'server', 'cli.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // optional native speed-ups of `ws`; it falls back to JS when they are missing
    external: ['bufferutil', 'utf-8-validate'],
    banner: { js: REQUIRE_BANNER },
    legalComments: 'none',
    logLevel: 'warning',
  };
}

/** Bundle the server into `<outdir>/server/cli.mjs`. */
export async function buildServer(outdir = join(REPO, 'dist')) {
  const { build } = await import('esbuild');
  const options = serverBuildOptions(outdir);
  await build(options);
  return options.outfile;
}

/** Build the UI into `<outdir>/ui` with the repo's vite.config.ts. */
export async function buildUi(outdir = join(REPO, 'dist')) {
  const { build } = await import('vite');
  const outDir = join(outdir, 'ui');
  await build({ configFile: join(REPO, 'vite.config.ts'), logLevel: 'warn', build: { outDir, emptyOutDir: true } });
  return outDir;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'server-only': { type: 'boolean', default: false },
      'ui-only': { type: 'boolean', default: false },
      outdir: { type: 'string' },
    },
  });
  const outdir = resolve(values.outdir ?? join(REPO, 'dist'));
  const started = Date.now();
  if (!values['server-only']) {
    const ui = await buildUi(outdir);
    console.log(`build: UI      → ${relative(process.cwd(), ui) || ui}`);
  }
  if (!values['ui-only']) {
    const file = await buildServer(outdir);
    console.log(`build: server  → ${relative(process.cwd(), file) || file} (${Math.round(statSync(file).size / 1024)} KB)`);
  }
  console.log(`build: done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`build: failed: ${err?.stack ?? err}`);
    process.exit(1);
  });
}
