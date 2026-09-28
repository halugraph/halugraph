/**
 * Project layout constants, locating the templates / UI build, and safe path resolution.
 *
 * Everything that turns a user-supplied name into a filesystem path goes through here, so
 * traversal (`../x`, `/abs`) is rejected in one place. Also home of `StoreError`, the typed error
 * the server's HTTP layer maps to a status code (`{ error, hint }` body).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GRAPH_EXTENSIONS, NODE_EXTENSIONS, isValidEntityName } from '../shared/names';

// ---------------------------------------------------------------------------
// Layout (spec §2). All project-relative, posix separators.
// ---------------------------------------------------------------------------

export const VG_FILE = '.vg';
export const GRAPHS_DIR = 'graphs';
export const NODES_DIR = 'nodes';
export const AGENTS_DIR = 'agents';
export const COMPILES_DIR = 'agents/compiles';
export const BUILDS_DIR = 'agents/compiles/build';
/** Folder name under BUILDS_DIR holding a copy of the latest successful build. */
export const LATEST_BUILD = 'latest';
export const UTIL_DIR = 'util';
export const INSTANCE_FILE = 'util/instance.json';
export const SOCKET_FILE = 'util/vibegraph.sock';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * An expected, user-facing failure with an HTTP status (400 invalid input, 404 missing, 409 wrong
 * state, 500 environment problem) and an optional hint telling a human or agent how to fix it.
 */
export class StoreError extends Error {
  readonly status: number;
  readonly hint?: string;

  constructor(status: number, message: string, hint?: string) {
    super(message);
    this.name = 'StoreError';
    this.status = status;
    if (hint !== undefined) this.hint = hint;
  }
}

/** Type guard for StoreError (also works across duplicated module instances in bundles). */
export function isStoreError(value: unknown): value is StoreError {
  return value instanceof StoreError || (value instanceof Error && value.name === 'StoreError' && typeof (value as StoreError).status === 'number');
}

// ---------------------------------------------------------------------------
// Locating shipped folders
// ---------------------------------------------------------------------------

/** Directory of this module (src/server when run via tsx, dist/server when bundled). */
function moduleDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Walk from `start` up to the filesystem root, returning the first `<dir>/<rel>` accepted by `test`. */
function searchUpward(start: string, rel: string, test: (candidate: string) => boolean): string | null {
  let dir = path.resolve(start);
  for (;;) {
    const candidate = path.join(dir, rel);
    if (test(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Absolute path of the project template folder (`templates/project`), searched upward from `from`
 * (default: this module's directory). Works from `src/server` (tsx) and from a bundled
 * `<app>/dist/server/cli.mjs` next to `<app>/templates`. Throws when it cannot be found.
 */
export function findTemplatesDir(from: string = moduleDir()): string {
  const found = searchUpward(from, path.join('templates', 'project'), isDir);
  if (!found) {
    throw new Error(`vibegraph: cannot find templates/project above ${from} — the installation is incomplete`);
  }
  return found;
}

/**
 * Directory of the built web UI: `override` (e.g. `--ui-dir`), else `$VIBEGRAPH_UI_DIR`, else the first
 * `dist/ui` containing `index.html` found upward from `from` (default: this module's directory).
 * An override / env dir without `index.html` yields null (the server then serves a "UI not built" page).
 */
export function findUiDir(override?: string, from: string = moduleDir()): string | null {
  const explicit = override || process.env.VIBEGRAPH_UI_DIR;
  if (explicit) {
    const dir = path.resolve(explicit);
    return isFile(path.join(dir, 'index.html')) ? dir : null;
  }
  const found = searchUpward(from, path.join('dist', 'ui', 'index.html'), isFile);
  return found ? path.dirname(found) : null;
}

// ---------------------------------------------------------------------------
// Safe paths
// ---------------------------------------------------------------------------

/** Posix project-relative path of `abs` ("" for the root itself). */
export function relPath(root: string, abs: string): string {
  return path.relative(path.resolve(root), path.resolve(abs)).split(path.sep).join('/');
}

/**
 * Canonical absolute project root: symlinks resolved for the existing part of the path, so the same
 * folder always yields the same string (registry keys, instance.json `root`, socket hashes).
 */
export function canonicalRoot(root: string): string {
  const abs = path.resolve(root);
  const missing: string[] = [];
  let existing = abs;
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...missing.reverse());
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return abs;
      missing.push(path.basename(existing));
      existing = parent;
    }
  }
}

/**
 * Join a relative path onto `root`, rejecting anything that escapes it (`../x`, `a/../../b`),
 * absolute paths and NUL bytes with StoreError 400.
 */
export function safeJoin(root: string, rel: string): string {
  const base = path.resolve(root);
  if (typeof rel !== 'string' || rel.includes('\0') || path.isAbsolute(rel) || /^[A-Za-z]:[\\/]/.test(rel) || rel.startsWith('\\')) {
    throw new StoreError(400, `invalid path ${JSON.stringify(rel)}`, 'Use a path relative to the project folder.');
  }
  const abs = path.resolve(base, rel);
  const back = path.relative(base, abs);
  if (back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back)) {
    throw new StoreError(400, `path ${JSON.stringify(rel)} is outside the project`, 'Paths must stay inside the project folder.');
  }
  return abs;
}

// ---------------------------------------------------------------------------
// Graph / node type files
// ---------------------------------------------------------------------------

export type EntityKind = 'graph' | 'node';

/** Where an entity lives: absolute + project-relative path, and whether that file exists. */
export interface EntityFile {
  abs: string;
  rel: string;
  exists: boolean;
}

/** Folder (project-relative) holding entities of `kind`. */
export function entityDir(kind: EntityKind): string {
  return kind === 'graph' ? GRAPHS_DIR : NODES_DIR;
}

/** File extensions of `kind` in preference order (the first is used for new files). */
export function entityExtensions(kind: EntityKind): readonly string[] {
  return kind === 'graph' ? GRAPH_EXTENSIONS : NODE_EXTENSIONS;
}

/** Throws StoreError 400 unless `name` is a valid graph / node type name (spec §3.2, names.ts). */
export function assertEntityName(kind: EntityKind, name: string): void {
  if (!isValidEntityName(name)) {
    const what = kind === 'graph' ? 'graph' : 'node type';
    throw new StoreError(
      400,
      `invalid ${what} name ${JSON.stringify(name)}`,
      'Names are folder paths like "main" or "synth/voice": letters, digits, "_", "." and "-" per segment, separated by "/" (no spaces, no "..").',
    );
  }
}

/** Existing files for an entity (both extensions, preferred one first). Validates the name. */
export function existingEntityFiles(root: string, kind: EntityKind, name: string): string[] {
  assertEntityName(kind, name);
  const base = safeJoin(root, `${entityDir(kind)}/${name}`);
  return entityExtensions(kind)
    .map((ext) => base + ext)
    .filter(isFile);
}

/**
 * Resolve an entity's file: the existing one (preferred extension first when both exist), else the
 * path a new file gets (graphs `.yml`, node types `.yaml`). Invalid names → StoreError 400.
 */
export function entityFile(root: string, kind: EntityKind, name: string): EntityFile {
  const existing = existingEntityFiles(root, kind, name);
  const abs = existing[0] ?? safeJoin(root, `${entityDir(kind)}/${name}${entityExtensions(kind)[0]}`);
  return { abs, rel: relPath(root, abs), exists: existing.length > 0 };
}

/** Absolute path of graph `name` (existing `.yml`/`.yaml`, else the new `.yml` path). */
export function graphFile(root: string, name: string): string {
  return entityFile(root, 'graph', name).abs;
}

/** Absolute path of node type `name` (existing `.yaml`/`.yml`, else the new `.yaml` path). */
export function nodeFile(root: string, name: string): string {
  return entityFile(root, 'node', name).abs;
}
