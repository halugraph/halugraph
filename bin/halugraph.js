#!/usr/bin/env node
// halugraph launcher (spec §5.1).
//
// Runs the bundled server `dist/server/cli.mjs` when it exists (an installed / built copy — it needs no
// node_modules), otherwise the TypeScript sources `src/server/cli.ts` through tsx (a dev checkout that
// has not been built). Set HALUGRAPH_FROM_SOURCE=1 to force the sources even when a build exists.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const bundled = join(app, 'dist', 'server', 'cli.mjs');
const source = join(app, 'src', 'server', 'cli.ts');
const args = process.argv.slice(2);

if (existsSync(bundled) && !process.env.HALUGRAPH_FROM_SOURCE) {
  const cli = await import(pathToFileURL(bundled).href);
  await cli.run(args);
} else if (existsSync(source)) {
  let register;
  try {
    ({ register } = await import('tsx/esm/api'));
  } catch {
    console.error('halugraph: this checkout is not built and tsx is not installed.');
    console.error('halugraph: hint: run "npm install" and "npm run build" in the halugraph folder.');
    process.exit(1);
  }
  register();
  const cli = await import(pathToFileURL(source).href);
  await cli.run(args);
} else {
  console.error(`halugraph: the installation is incomplete (neither ${bundled} nor ${source} exists).`);
  process.exit(1);
}
