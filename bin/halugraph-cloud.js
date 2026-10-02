#!/usr/bin/env node
// halugraph-cloud launcher (spec §13.1): the cloud gateway, wsd, the workspace supervisor, jobs, doctor …
//
// Runs the bundled `dist/server/cloud.mjs` when it exists, otherwise the TypeScript sources
// `src/cloud/cli.ts` through tsx (a dev checkout that has not been built). Set HALUGRAPH_FROM_SOURCE=1 to force
// the sources even when a build exists. Cloud mode runs on Linux only (the process backend also on macOS).
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);

// libuv's thread pool (spec §13.3 Password sign-in): the gateway's password checks run scrypt on it, at most 2 at a
// time, and so does every asynchronous file operation (a session read on each request, the audit log, the UI's
// files). With libuv's default of 4 threads a burst of sign-ins would take half the pool and stall the gateway's file
// I/O behind it, so halugraph-cloud asks for 8 unless the environment says otherwise (halugraph-gateway.service sets
// the same) — for `gateway` and `dev` (which runs one) only. Never for anything else: `workspace`, `project-server` and
// `job` run in a user's workspace, whose terminals and agents would inherit it (every Node program there would make 8
// pool threads, counted against the workspace's pids limit); wsd and the host tools have no use for it. libuv reads
// the variable once, when the pool is first used, and never resizes it: this line must stay above anything that could
// use the pool — the import of the bundle or of the sources below included (the built-in modules imported above do
// not). An empty value would be libuv's 1 thread, so it counts as unset.
if ((args[0] === 'gateway' || args[0] === 'dev') && !process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '8';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const bundled = join(app, 'dist', 'server', 'cloud.mjs');
const source = join(app, 'src', 'cloud', 'cli.ts');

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
