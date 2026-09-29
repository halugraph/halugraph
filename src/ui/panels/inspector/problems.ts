/**
 * The problems of one graph (or one node of it) as a stable value: the list only changes identity when
 * what it shows changes, so status / presence pushes from the server and validation runs that find the
 * same problems do not re-render the Inspector.
 */
import { useRef } from 'react';
import type { Diagnostic, ServerState } from '../../../shared';
import { allProblems } from '../../state/selectors';
import { useStore } from '../../state/store';
import { problemsFor, sameProblems } from './model';

interface Cache {
  validation: Diagnostic[] | null;
  server: ServerState | null | undefined;
  scope: string;
  out: Diagnostic[];
}

const NO_PROBLEMS: Diagnostic[] = [];

/**
 * Problems of `graph` (of node `nodeId` when given), errors first; `skip` filters out codes another
 * part of the view already shows. The selector is memoized on its inputs, so it returns the same
 * array for the same store state (a requirement of useSyncExternalStore).
 */
export function useScopedProblems(graph: string, nodeId?: string, skip?: readonly string[]): Diagnostic[] {
  const cache = useRef<Cache>({ validation: null, server: undefined, scope: '', out: NO_PROBLEMS });
  const scope = `${graph}\u0000${nodeId ?? ''}\u0000${(skip ?? []).join(',')}`;
  return useStore((s) => {
    const c = cache.current;
    if (c.validation === s.validation && c.server === s.server && c.scope === scope) return c.out;
    let next = problemsFor(allProblems(s.validation, s.server), graph, nodeId);
    if (skip?.length) next = next.filter((p) => !skip.includes(p.code));
    const out = c.scope === scope && sameProblems(c.out, next) ? c.out : next.length === 0 ? NO_PROBLEMS : next;
    cache.current = { validation: s.validation, server: s.server, scope, out };
    return out;
  });
}
