/**
 * `newNameProblem(kind, name)`: why a NEW graph / node type cannot be called `name` in the app store
 * (a name Windows cannot store — portableNameProblem; an exact or case-insensitive clash with the docs
 * of that kind or their pending deletes — see state/names.ts), or null. Shared by every UI entry point that creates one (commands, Welcome,
 * Inspector "New graph…", Ctrl+G, Explorer via its own checkName).
 */
import { nameTakenProblem, portableNameProblem } from './names';
import { useStore } from './store';

export function newNameProblem(kind: 'graph' | 'node', name: string): string | null {
  const portable = portableNameProblem(name);
  if (portable) return portable;
  const s = useStore.getState();
  return kind === 'graph'
    ? nameTakenProblem(name, Object.keys(s.graphs), 'graph', { pending: s.pendingDeletes.graphs })
    : nameTakenProblem(name, Object.keys(s.nodeTypes), 'node type', { pending: s.pendingDeletes.nodes });
}
