/**
 * App-wide guard for OS file drops (M3, spec §12): a file dropped where no drop target takes it (the
 * Explorer, Problems, the toolbar, the status bar …) would make the browser open the file and leave
 * halugraph — unsaved edits at risk. Window-level `dragover` / `drop` listeners in the BUBBLE phase cancel
 * such drags when no target handled them (`defaultPrevented`), and a drop shows a gentle hint.
 *
 * Never in the way of real targets: the canvas, the Inspector's attachments and the sketch pad cancel the
 * events themselves (so they arrive here `defaultPrevented`) and `claimFileDrop` the drop (no hint then);
 * drags without files (text, node types, graphs, dock tabs) are ignored; a text drag into a field (an
 * in-page image carries text too) and a native `<input type=file>` keep the browser's behaviour.
 * dockview cancels drags over its panels for its own overlays without taking the files: those drops
 * still get the hint. No hint inside a dialog or a code editor (CodeMirror takes dropped files itself).
 * Mounted once by `AttachmentsHost`.
 */
import { notify } from '../state/ui';

/** The hint shown after a file drop outside every drop target. */
export const DROP_HINT = 'Drop files on a node or on the canvas';

/** Drops a file drop target took (see claimFileDrop). */
const claimed = new WeakSet<Event>();

/**
 * A file drop target (canvas, Inspector attachments, sketch stage) took this drop: no "drop files on a
 * node" hint for it. Pass the native event (`e.nativeEvent` in React handlers).
 */
export function claimFileDrop(e: Event): void {
  claimed.add(e);
}

interface DragLike extends Event {
  dataTransfer?: DataTransfer | null;
}

function carriesFiles(e: DragLike): boolean {
  const types = e.dataTransfer?.types;
  return !!types && Array.from(types).includes('Files');
}

/** Whether the browser's own drop behaviour is wanted at `target` for this drag. */
function browserDefaultWanted(e: DragLike): boolean {
  const el = e.target instanceof Element ? e.target : null;
  if (!el) return false;
  if (el.closest('input[type="file" i]')) return true;
  const field = el.closest('input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
  if (!field) return false;
  // text (a link, an in-page picture's URL) dropped into a field inserts it; bare OS files would open
  const types = Array.from(e.dataTransfer?.types ?? []);
  return types.some((t) => t !== 'Files');
}

/** Install the guard on `win`; returns the uninstaller. */
export function installFileDropGuard(win: Window): () => void {
  /** Cancel a file drag nobody cancelled; false when the browser's own behaviour is wanted. */
  const guard = (e: DragLike): boolean => {
    if (!carriesFiles(e) || browserDefaultWanted(e)) return false;
    if (!e.defaultPrevented) e.preventDefault();
    return true;
  };
  const onOver = (e: Event) => {
    guard(e);
  };
  const onDrop = (e: Event) => {
    if (!guard(e) || claimed.has(e)) return;
    // inside a dialog (e.g. the sketch pad's margin) the canvas hint would be wrong; a code editor
    // (CodeMirror) takes dropped files itself
    const el = e.target instanceof Element ? e.target : null;
    if (el?.closest('[role="dialog"], [role="alertdialog"], .cm-editor')) return;
    notify(DROP_HINT, 'info');
  };
  win.addEventListener('dragenter', onOver);
  win.addEventListener('dragover', onOver);
  win.addEventListener('drop', onDrop);
  return () => {
    win.removeEventListener('dragenter', onOver);
    win.removeEventListener('dragover', onOver);
    win.removeEventListener('drop', onDrop);
  };
}
