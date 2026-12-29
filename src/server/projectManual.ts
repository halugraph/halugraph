/**
 * *(agent compiles, spec §6.2 “The `message` text”)* What a project's own copy of the agent manual and client
 * support. Both are frozen per project (spec §2.1), so a project created by an older halugraph keeps a client without
 * `compile request` and an AGENTS.md that says the agent cannot start a compile. The `message` text's step 4 depends on
 * these facts (instructions.ts `messageInstructions`), and so do the hand-over lines of *(background tasks, spec §6.6)*:
 *
 *  - `clientCanRequest`: `tools/cmd/halugraph-client` declares `CLIENT_VERSION` ≥ 0.2.0 (the version that adds
 *    `compile request`) on a line of its own within its first 16 KiB (a BOM and CRLF are fine);
 *  - `clientHasTasks`: the same line says ≥ 0.3.0 (the version that adds `task`);
 *  - `clientCanEdit`: ≥ 0.4.0 (the version that adds `edit`);
 *  - `manualKnowsRequests`: `AGENTS.md` contains `compile request` — absent when there is no AGENTS.md halugraph can
 *    read (the text then claims nothing about an old one);
 *  - *(graphs by default)* `manualKnowsGraphs`: it names `process/graphs.md` — absent like the one above;
 *    `hasGraphGuide`: it does, and that file is there, so message step 2 can leave the rules to them.
 *
 * Each file is read only when it is a regular file inside the project (a symlink is followed only when its target is
 * inside the project too; the project root is compared by its real path); missing, unreadable or anything else → the
 * client can do nothing of this, the manual's facts are absent. The open never blocks (POSIX: `O_NONBLOCK`, so a file swapped
 * for a FIFO after the `stat` cannot hang the server) and the open handle's own `fstat` must say a regular file before
 * anything is read. The answers are cached per file by its real path, size and mtime, so a message reads nothing when
 * neither file changed. Synchronous on purpose: three `stat`s per message (`POST /api/agent/message`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { isInside } from './paths';

/** The project's client (relative to the root). */
export const CLIENT_FILE = 'tools/cmd/halugraph-client';
/** The project's agent manual (relative to the root). */
export const MANUAL_FILE = 'AGENTS.md';
/** `CLIENT_VERSION` is looked for in this many bytes from the client's start. */
export const CLIENT_HEAD_BYTES = 16 * 1024;
/** AGENTS.md is read up to this many bytes (its budget is 17 KB). */
export const MANUAL_MAX_BYTES = 1024 * 1024;
/** The first client version with `compile request`. */
export const REQUEST_CLIENT_VERSION: readonly [number, number, number] = [0, 2, 0];
/** *(background tasks)* The first client version with `task`. */
export const TASK_CLIENT_VERSION: readonly [number, number, number] = [0, 3, 0];
/** *(graphs by default)* The first client version with `edit`. */
export const EDIT_CLIENT_VERSION: readonly [number, number, number] = [0, 4, 0];
/** *(graphs by default)* The rules for drawing (relative to the root); an AGENTS.md that knows them names this file. */
export const GRAPH_GUIDE_FILE = 'process/graphs.md';
/** What AGENTS.md contains when it knows compile requests. */
export const MANUAL_NEEDLE = 'compile request';

export interface ProjectAgentFacts {
  /** The project's client has `compile request` (`CLIENT_VERSION` ≥ 0.2.0). */
  clientCanRequest: boolean;
  /** *(background tasks)* The project's client has `task` (`CLIENT_VERSION` ≥ 0.3.0). */
  clientHasTasks: boolean;
  /** The project's AGENTS.md names `compile request`; absent: no AGENTS.md halugraph can read (missing, not a file …). */
  manualKnowsRequests?: boolean;
  /** *(graphs by default)* The project's client has `edit` (`CLIENT_VERSION` ≥ 0.4.0). */
  clientCanEdit: boolean;
  /** *(graphs by default)* The project's AGENTS.md names `process/graphs.md`; absent like `manualKnowsRequests`. */
  manualKnowsGraphs?: boolean;
  /** *(graphs by default)* AGENTS.md names `process/graphs.md` and the file is there. */
  hasGraphGuide: boolean;
}

/** `CLIENT_VERSION = 'x.y.z'` (either quote) at the start of a line, or null. */
export function clientVersionOf(text: string): [number, number, number] | null {
  const m = /^CLIENT_VERSION\s*=\s*(['"])(\d{1,9})\.(\d{1,9})\.(\d{1,9})\1/m.exec(text.replace(/^﻿/, ''));
  return m ? [Number(m[2]), Number(m[3]), Number(m[4])] : null;
}

function atLeast(v: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}

const cache = new Map<string, { size: number; mtimeMs: number; value: unknown }>();

/** Read-only and never blocking where the platform has `O_NONBLOCK` (POSIX); Windows: plain `r` (no FIFOs in a folder). */
const OPEN_FLAGS: number | string = fs.constants.O_NONBLOCK === undefined ? 'r' : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;

/**
 * `decide(text)` of the project file `rel` (its first `maxBytes`), cached by real path, size and mtime — so there is one
 * `decide` per file (the client's gives its version, which several facts are read from); null when
 * unusable (missing, outside the project, not a regular file — checked before the open and again on the open handle).
 */
function fileFact<T>(root: string, rel: string, maxBytes: number, decide: (text: string) => T): T | null {
  try {
    const realRoot = fs.realpathSync.native(root);
    const real = fs.realpathSync.native(path.join(root, ...rel.split('/')));
    if (!isInside(real, realRoot)) return null;
    const st = fs.statSync(real);
    if (!st.isFile()) return null;
    const key = `${rel}\0${real}`;
    const hit = cache.get(key);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.value as T;
    const fd = fs.openSync(real, OPEN_FLAGS);
    let text: string;
    let opened: fs.Stats;
    try {
      // what is there now (swapped since the stat?) must still be a regular file
      opened = fs.fstatSync(fd);
      if (!opened.isFile()) return null;
      const buf = Buffer.alloc(Math.min(maxBytes, opened.size));
      let n = 0;
      while (n < buf.length) {
        const got = fs.readSync(fd, buf, n, buf.length - n, n);
        if (got === 0) break;
        n += got;
      }
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const value = decide(text);
    cache.set(key, { size: opened.size, mtimeMs: opened.mtimeMs, value });
    return value;
  } catch {
    return null;
  }
}

/** What the project's client and AGENTS.md support (see the module header). */
export function projectAgentFacts(root: string): ProjectAgentFacts {
  const version = fileFact(root, CLIENT_FILE, CLIENT_HEAD_BYTES, clientVersionOf);
  const manual = fileFact(root, MANUAL_FILE, MANUAL_MAX_BYTES, (text) => ({ requests: text.includes(MANUAL_NEEDLE), graphs: text.includes(GRAPH_GUIDE_FILE) }));
  return {
    clientCanRequest: version !== null && atLeast(version, REQUEST_CLIENT_VERSION),
    clientHasTasks: version !== null && atLeast(version, TASK_CLIENT_VERSION),
    clientCanEdit: version !== null && atLeast(version, EDIT_CLIENT_VERSION),
    hasGraphGuide: manual?.graphs === true && fileFact(root, GRAPH_GUIDE_FILE, 1, () => true) === true,
    ...(manual ? { manualKnowsRequests: manual.requests, manualKnowsGraphs: manual.graphs } : {}),
  };
}
