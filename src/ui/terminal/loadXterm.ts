/**
 * Lazy loading of xterm.js (spec §11): the first terminal tab loads the chunk; later tabs reuse it.
 * A failed load (a dropped connection) is not cached — the next tab tries again.
 */
export type XtermModule = typeof import('./xtermBundle');

let loading: Promise<XtermModule> | null = null;

/** Load (once) the xterm bundle. */
export function loadXterm(): Promise<XtermModule> {
  if (!loading) {
    const p = import('./xtermBundle');
    loading = p;
    p.catch(() => {
      if (loading === p) loading = null;
    });
  }
  return loading;
}

/** Test helper: forget the cached load. */
export function resetXtermLoaderForTests(): void {
  loading = null;
}
