#!/usr/bin/env node
// halugraph-cloud launcher (spec §13.1): the cloud gateway, wsd, the workspace supervisor, jobs, doctor …
//
// Runs the bundled `dist/server/cloud.mjs` when it exists, otherwise the TypeScript sources
// `src/cloud/cli.ts` through tsx (a dev checkout that has not been built). Set HALUGRAPH_FROM_SOURCE=1 to force
// the sources even when a build exists. Cloud mode runs on Linux only (the process backend also on macOS).
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const bundled = join(app, 'dist', 'server', 'cloud.mjs');
const source = join(app, 'src', 'cloud', 'cli.ts');
const args = process.argv.slice(2);

if (existsSync(bundled) && !process.env.HALUGRAPH_FROM_SOURCE) {
  const cli = await import(pathToFileURL(bundled).href);
  process.exitCode = await cli.run(args);
} else if (existsSync(source)) {
  let register;
  try {
    ({ register } = await import('tsx/esm/api'));
  } catch {
    console.error('halugraph-cloud: this checkout is not built and tsx is not installed.');
    console.error('halugraph-cloud: hint: run "npm install" and "npm run build" in the halugraph folder.');
    process.exit(1);
  }
  register();
  const cli = await import(pathToFileURL(source).href);
  process.exitCode = await cli.run(args);
} else {
  console.error(`halugraph-cloud: the installation is incomplete (neither ${bundled} nor ${source} exists).`);
  process.exit(1);
}
