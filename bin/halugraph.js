#!/usr/bin/env node
// halugraph launcher (spec §5.1).
//
// Runs the bundled server `dist/server/cli.mjs` when it exists (an installed / built copy — it needs no
// node_modules), otherwise the TypeScript sources `src/server/cli.ts` through tsx (a dev checkout that
// has not been built). Set HALUGRAPH_FROM_SOURCE=1 to force the sources even when a build exists.
//
// (installers) Before anything else it checks the Node version: below 22 it prints nodeTooOldCli of
// src/shared/desktop.ts and exits 1. So that this check can speak on an old Node, this file uses no syntax newer than
// Node 12.17 understands — no top-level await, no ?. / ?? / class fields, no `node:` specifiers — imports nothing of
// its own (it is copied alone into test folders) and loads the rest with import() (scripts/bin-entry.test.ts).
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

var NODE_MIN_MAJOR = 22;
var nodeVersion = process.versions.node;
if (!(parseInt(String(nodeVersion).split('.')[0], 10) >= NODE_MIN_MAJOR)) {
  console.error('halugraph: Node.js 22 or newer is needed (this is ' + nodeVersion + ') — https://nodejs.org/en/download');
  process.exitCode = 1;
} else {
  start().catch(function (err) {
    console.error('halugraph: error: ' + (err && err.stack ? err.stack : String(err)));
    process.exit(1);
  });
}

function start() {
  var app = join(dirname(fileURLToPath(import.meta.url)), '..');
  var bundled = join(app, 'dist', 'server', 'cli.mjs');
  var source = join(app, 'src', 'server', 'cli.ts');
  var args = process.argv.slice(2);
  if (existsSync(bundled) && !process.env.HALUGRAPH_FROM_SOURCE) {
    return import(pathToFileURL(bundled).href).then(function (cli) {
      return cli.run(args);
    });
  }
  if (existsSync(source)) {
    return import('tsx/esm/api').then(
      function (tsx) {
        tsx.register();
        return import(pathToFileURL(source).href).then(function (cli) {
          return cli.run(args);
        });
      },
      function () {
        console.error('halugraph: this checkout is not built and tsx is not installed.');
        console.error('halugraph: hint: run "npm install" and "npm run build" in the halugraph folder.');
        process.exit(1);
      }
    );
  }
  console.error('halugraph: the installation is incomplete (neither ' + bundled + ' nor ' + source + ' exists).');
  process.exit(1);
  return Promise.resolve();
}
