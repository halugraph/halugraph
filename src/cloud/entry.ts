/**
 * How cloud mode starts its own child processes (spec §13.1): the supervisor (process backend), the project
 * servers inside a workspace, and jobs (process backend). Always `node bin/halugraph-cloud.js <sub…>` — a script
 * file, never `node -e` (node-pty's Windows worker inherits execArgv; AGENTS.md) — so the child runs the same
 * build as its parent: the bundle when the parent is the bundle, the sources (through tsx) when the parent runs
 * from the sources (tests, `npm run dev`).
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The halugraph folder: `<root>/src/cloud/entry.ts` and `<root>/dist/server/cloud.mjs` are both two levels below
 * it (in the workspace image `<root>` is /opt/halugraph).
 */
export function appRoot(moduleUrl: string = import.meta.url): string {
  return join(dirname(fileURLToPath(moduleUrl)), '..', '..');
}

/** Whether this code runs from the TypeScript sources (not the bundle). */
export function runningFromSource(moduleUrl: string = import.meta.url): boolean {
  return /\.tsx?$/.test(fileURLToPath(moduleUrl));
}

export interface CloudCommand {
  command: string;
  args: string[];
  /** Environment additions for the child (HALUGRAPH_FROM_SOURCE=1 when running from the sources). */
  env: Record<string, string>;
}

/** `halugraph-cloud <sub…>` as a child process of this Node. */
export function cloudCommand(sub: readonly string[], moduleUrl: string = import.meta.url): CloudCommand {
  return {
    command: process.execPath,
    args: [join(appRoot(moduleUrl), 'bin', 'halugraph-cloud.js'), ...sub],
    env: runningFromSource(moduleUrl) ? { HALUGRAPH_FROM_SOURCE: '1' } : {},
  };
}
