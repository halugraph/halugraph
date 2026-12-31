/**
 * The seam between the tab of an atto program (DATA: `src/ui/editors/atto/`) and its drawing (CANVAS:
 * `src/ui/editors/atto/view/`), docs/spec.md §15.8. Types only, no React.
 *
 * The tab has the file, its states without a drawing (loading, not found, refused, not an atto file) and what must outlive the
 * drawing. `view/AttoView.tsx` exports one component, `AttoView(props: AttoViewProps)`, for everything below the tab strip:
 * toolbar, canvas, text, details. It reads no store and sends no request, so a test needs an `AttoExample` and nothing else.
 */
import type { AttoFileState } from './contract';

/** Which types a function shows: with everything open, or one of its uses (`AttoUse.key`). */
export type AttoUseChoice = { kind: 'any' } | { kind: 'use'; use: string };

/** One step of the path at the top: a function, and the use that led to the next one. */
export interface AttoStep {
  /** `AttoFunction.key`. */
  fn: string;
  use: AttoUseChoice;
}

/**
 * What a person did to the drawing. The tab keeps it for each panel id until the page goes, moves it when the file is renamed,
 * and drops nothing from it: a key that is not in the shape now may come back with the next version.
 */
export interface AttoViewState {
  /** Pan and zoom; null before the first drawing. */
  camera: { x: number; y: number; zoom: number } | null;
  /**
   * What is drawn open. A path is the keys from the outside in: `[fn]` a function at its place, `[fn, call]` what a call leads to
   * (`call` is the key of its part), `[fn, call, call]` a call in there, `[fn, lambda]` a lambda where it is written.
   * `by`: a click pins it; what zooming in opened closes when zoomed out again.
   */
  open: { path: string[]; by: 'click' | 'zoom' }[];
  /** Blocks (`if`, `while`, `for`) that a person folded to one line, by path. They start open. */
  folded: string[][];
  /** Lines whose expression is drawn as a tree, by path. */
  trees: string[][];
  /** The chosen use of a function at its own place, by function key. A call always shows the use it makes. */
  uses: Record<string, AttoUseChoice>;
  /** Path of the selected thing, the thing itself last: a function, line, parameter or part. */
  selected: string[] | null;
  /** What the narrow form shows: the drawing or the text. */
  side: 'drawing' | 'text';
  /** The text beside the drawing; null: as the width decides. */
  text: boolean | null;
}

export interface AttoViewActions {
  /** Open a function in its own tab (or bring it to the front), showing `use`. `path`: the steps that lead to it. */
  openFunction(fn: string, use: AttoUseChoice, path: AttoStep[]): void;
  /** Open the whole program with this in view: a function, or the path of a thing in it. */
  openProgram(to?: string[]): void;
  /** One step up the path. */
  goUp(): void;
  /** The person has seen the changed types: the version on screen is the one to compare with from now on. */
  markSeen(): void;
  /** Check again with `retryMs`. */
  tryAgain(): void;
}

export interface AttoViewProps {
  file: AttoFileState;
  /** `AttoFunction.key` of a tab that shows one function; null: the whole program. */
  fn: string | null;
  /** The way to `fn`, the outermost first, without `fn`. Empty for the whole program. */
  path: AttoStep[];
  view: AttoViewState;
  /** Merges into `view`. Called for every change, also of the camera (at its rest, not for each frame). */
  onView(patch: Partial<AttoViewState>): void;
  actions: AttoViewActions;
  /** The phone form (spec §7.1): one side at a time, details as a sheet, no toolbar of its own for name and way back. */
  phone: boolean;
  /** Counts up when the tab wants the keyboard in the drawing. */
  focusRequest: number;
}
