/**
 * The questions before a save (spec §7.2): Overwrite / Cancel when it would replace what changed on disk, and what to do
 * with text of a Source view that does not fit its graph any more. `store.save()` refuses to save anything in conflict and
 * knows nothing of such text, so everything that saves asks here first, also when nothing is unsaved: Save, Compile, a
 * message to the agent (`builtin.ts`, which exports these too), Save and compile again, Stop halugraph and Restart workspace.
 */
import { clashingDrafts, takeDraft } from '../editors/graph/sourceDrafts';
import { editorId } from '../layout/panelIds';
import { conflictsOf, useStore, type Conflict } from '../state/store';
import { showDialog } from '../state/ui';
import { getDockApi } from '../state/workbench';

function label(c: Conflict): string {
  if (c.kind === 'hlg') return 'project settings';
  return `${c.kind === 'graph' ? 'graph' : 'node type'} \`${c.name}\`${c.deletedHere ? ' (you deleted or renamed it)' : ''}`;
}

/** What changed on disk while it had unsaved edits ("graph `main`", …). */
export function conflictedDocs(): string[] {
  return conflictsOf(useStore.getState()).map(label);
}

/** The editor on screen has a banner with the same choice. */
const hasBanner = (c: Conflict): boolean => c.kind !== 'hlg' && !c.deletedHere && getDockApi()?.getPanel(editorId(c.kind, c.name))?.api.isVisible === true;

/** Text of a Source view that does not fit: what the user typed is neither dropped nor left out of a save without a word. */
async function confirmDrafts(): Promise<boolean> {
  const leftOut = new Set<string>();
  for (;;) {
    const name = clashingDrafts().find((n) => !leftOut.has(n));
    if (name === undefined) return true;
    const asked = useStore.getState().graphs[name].doc;
    const { action } = await showDialog({
      title: 'Use the text of the Source view?',
      markdown:
        `Graph \`${name}\` changed in the same places as the text you typed in its Source view, so your text is not in the graph.\n\n` +
        '- **Leave it out** goes on without your text. It stays in the Source view.\n' +
        '- **Use my text** replaces the graph with your text.',
      actions: ['Cancel', 'Leave it out', 'Use my text'],
    });
    if (action === 'Leave it out') leftOut.add(name);
    else if (action !== 'Use my text') return false;
    else if (useStore.getState().graphs[name]?.doc === asked) takeDraft(name); // (changed again meanwhile: asked again)
  }
}

/**
 * Saving writes every unsaved doc, so one in conflict would replace what the agent (or another editor) wrote. Ask first;
 * true = go ahead. *Overwrite* counts for the versions the question named: when a file changes once more while it is
 * open, it is asked again. Cancel shows the notifications again whose editor, with its banner, is not on screen.
 */
export async function confirmOverwrite(): Promise<boolean> {
  if (!(await confirmDrafts())) return false;
  for (;;) {
    const shown = conflictsOf(useStore.getState());
    if (shown.length === 0) return true;
    const res = await showDialog({
      title: 'Overwrite changes on disk?',
      markdown:
        `These changed on disk while you had unsaved edits:\n\n${shown.map((c) => `- ${label(c)}`).join('\n')}\n\n` +
        'Saving replaces the version on disk with yours. To keep theirs instead, cancel and use ' +
        `**Reload**${shown.some((c) => c.deletedHere) ? ' or **Keep it**' : ''} on the notification.`,
      actions: ['Cancel', 'Overwrite'],
    });
    if (res.action !== 'Overwrite') {
      useStore.getState().remindConflicts(hasBanner);
      return false;
    }
    useStore.getState().overwrite(shown);
  }
}
