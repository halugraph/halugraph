/**
 * *(graphs by default, spec §6.4)* What the user reads in the log about a batch of graph operations:
 * `Added an echo after the filter: main (+echo), echo (new)`.
 */
import type { GraphEditChange } from '../shared/types';

/** Characters of a summary (longer: cut with `…`). */
export const MAX_EDIT_SUMMARY = 200;
/** Used when the agent gave no summary. */
export const DEFAULT_EDIT_SUMMARY = 'Graphs changed';
/** Added or removed nodes named per graph, and graphs per line; beyond them only numbers. */
const MAX_NODES = 3;
const MAX_GRAPHS = 6;

function nodes(sign: string, ids: readonly string[]): string[] {
  if (ids.length > MAX_NODES) return [`${sign}${ids.length} nodes`];
  return ids.map((id) => `${sign}${id}`);
}

function graphText({ graph, event, added, changed, removed }: GraphEditChange): string {
  if (event === 'add') return `${graph} (new)`;
  if (event === 'unlink') return `${graph} (deleted)`;
  const parts = [...nodes('+', added), ...nodes('-', removed)];
  if (parts.length === 0 && changed.length > 0) parts.push(changed.length > MAX_NODES ? `${changed.length} nodes changed` : `${changed.join(', ')} changed`);
  return `${graph} (${parts.join(', ') || 'description'})`;
}

/** The line for `changes` (not empty); `summary` is one short line already. */
export function graphEditLogText(summary: string | undefined, changes: readonly GraphEditChange[]): string {
  const shown = changes.slice(0, MAX_GRAPHS).map(graphText);
  if (changes.length > MAX_GRAPHS) shown.push(`${changes.length - MAX_GRAPHS} more`);
  return `${(summary || DEFAULT_EDIT_SUMMARY).replace(/[.:]$/, '')}: ${shown.join(', ')}`;
}
