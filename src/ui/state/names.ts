/**
 * Name collisions for graphs / node types created or renamed in the UI. Files must survive
 * case-insensitive file systems (macOS, Windows), so — like the server's save, which answers 409 —
 * a name that differs only in letter case from an existing one, or lives in a folder whose spelling
 * differs only in case (`synth/pad` next to `Synth/voice`), is refused. Used by the store actions and
 * every UI entry point (Explorer, Welcome, Inspector, commands, Ctrl+G, tutorial).
 */

import { nonPortableNameProblem } from '../../shared/names';

/**
 * Why a new graph / node type name cannot be stored on Windows (a device name like `con` / `Aux.v2`,
 * or a segment ending in a dot), as an artist-facing sentence, or null. The rule is the shared
 * `nonPortableNameProblem` the server's save applies (spec §10); the UI refuses such names at
 * create / rename time on every platform, so a project made on Linux or macOS still opens on Windows.
 */
export function portableNameProblem(name: string): string | null {
  const problem = nonPortableNameProblem(name);
  if (problem === null) return null;
  return `${problem.replace(/"([^"]*)"/, '“$1”')} — pick another name, so the project also opens there.`;
}

/** `a/b/c` → `['a', 'a/b']` (the folders a name lives in). */
function folderPrefixes(name: string): string[] {
  const parts = name.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

export interface CaseCollision {
  kind: 'name' | 'folder';
  /** The existing spelling (a name, or a folder of an existing name). */
  existing: string;
  /** The clashing spelling in `name`. */
  given: string;
}

/**
 * The existing name or folder that differs from `name` (or one of its folders) only in letter case,
 * or null. Exact matches are not collisions (the caller decides about those); names in `ignore` are
 * skipped entirely.
 */
export function caseCollision(name: string, existing: Iterable<string>, opts: { ignore?: readonly string[] } = {}): CaseCollision | null {
  const lower = name.toLowerCase();
  const folders = folderPrefixes(name);
  const ignore = opts.ignore ?? [];
  for (const other of existing) {
    if (other === name || ignore.includes(other)) continue;
    if (other.toLowerCase() === lower) return { kind: 'name', existing: other, given: name };
    const otherFolders = folderPrefixes(other);
    for (let i = 0; i < Math.min(folders.length, otherFolders.length); i++) {
      if (folders[i] !== otherFolders[i] && folders[i].toLowerCase() === otherFolders[i].toLowerCase()) {
        return { kind: 'folder', existing: otherFolders[i], given: folders[i] };
      }
    }
  }
  return null;
}

/**
 * Why `name` cannot be used next to `existing` (exact or case-insensitive clash), or null.
 * `renaming`: the doc's current name — it does not count, but a case-only rename is refused (the save
 * writes the new file, then deletes the old one — the same file on those systems).
 * `pending`: names deleted but not saved yet — re-creating one exactly is fine (it cancels the delete),
 * a case variant is not (the same save would delete it).
 */
export function nameTakenProblem(
  name: string,
  existing: readonly string[],
  what: string,
  opts: { renaming?: string; pending?: readonly string[] } = {},
): string | null {
  const from = opts.renaming;
  if (from !== undefined && from !== name && from.toLowerCase() === name.toLowerCase()) {
    return `Only the letter case differs from “${from}” — that can’t be saved reliably on every system. Pick a different name.`;
  }
  if (existing.includes(name) && name !== from) return `A ${what} named “${name}” already exists.`;
  const clash = caseCollision(name, [...existing, ...(opts.pending ?? [])], from !== undefined ? { ignore: [from] } : {});
  return clash ? collisionMessage(clash, name, what) : null;
}

/** The artist-facing message for a case collision of `name` (a `what`: "graph", "node type" …). */
export function collisionMessage(clash: CaseCollision, name: string, what: string): string {
  if (clash.kind === 'name') return `A ${what} named “${clash.existing}” already exists (names are not case-sensitive).`;
  const fixed = clash.existing + name.slice(clash.given.length);
  return `The folder “${clash.given}” differs only in letter case from “${clash.existing}” — use “${fixed}” or another name.`;
}
