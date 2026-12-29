/**
 * A finished build comes to the front (spec §7.1): Preview shares the right column's lower group with Explorer and
 * Library, so without this the result of a compile would stay behind the Library the user last dragged from. When a
 * compile this page saw queued or running succeeds and Preview is a hidden tab behind Explorer or Library, its tab is
 * shown. Not while the keyboard focus is in that group (typing a search; a press on a row, so also a drag, focuses the
 * list), never over another panel the user put there, never for a closed Preview — and the focus stays where it is.
 *
 * *(chat first)* In the simple view the project's first build turns the Preview on; later ones never do, so a Preview
 * the user hid stays hidden. Where only one part fits and the graph is shown, the user may be working in it: the build
 * marks the Preview button instead (`newBuild`). In the phone form no build takes the screen: each marks the button.
 */
import type { DockviewApi } from 'dockview-react';
import type { CompileRecord } from '../../shared/types';
import { useStore } from '../state/store';
import { arrangementOf, useView } from '../state/view';

/** The panels a finished build may replace on screen. */
const BROWSING: ReadonlySet<string> = new Set(['explorer', 'library']);

/** Show the Preview tab when it is hidden behind Explorer or Library and nobody is working there. */
export function revealPreview(api: DockviewApi): boolean {
  const preview = api.getPanel('preview');
  if (!preview || preview.api.isVisible) return false;
  const { group } = preview;
  if (!group.activePanel || !BROWSING.has(group.activePanel.id)) return false;
  if (group.element.contains(document.activeElement)) return false;
  group.model.openPanel(preview, { skipSetGroupActive: true });
  return true;
}

/** Watch the compiles for `api`'s lifetime; returns the unsubscribe function. */
export function installBuildReveal(api: DockviewApi): () => void {
  let active = new Set<string>();
  const check = (compiles: readonly CompileRecord[]) => {
    const built = compiles.some((c) => c.state === 'succeeded' && active.has(c.id));
    active = new Set(compiles.filter((c) => c.state === 'queued' || c.state === 'running').map((c) => c.id));
    if (!built) return;
    const view = useView.getState();
    if (view.form === 'phone') {
      if (!api.getPanel('preview')?.api.isActive) useView.setState({ newBuild: true });
    } else if (arrangementOf(view) !== 'simple') revealPreview(api);
    else if (compiles.filter((c) => c.state === 'succeeded').length !== 1) return;
    else if (view.narrow && view.shown.includes('graph')) useView.setState({ newBuild: true });
    else view.setPart('preview', true);
  };
  check(useStore.getState().server?.compiles ?? []);
  return useStore.subscribe((s, prev) => {
    if (s.server?.compiles !== prev.server?.compiles) check(s.server?.compiles ?? []);
  });
}
