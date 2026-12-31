/**
 * Names of atto tabs (docs/spec.md §15.4): a program `audio/env`, or one function of it `audio/env#average`. `#` and `:` cannot stand in the
 * name of a file, so `example:same` is one of the examples that come with halugraph: read by the page, in no project.
 */
export const EXAMPLE_PREFIX = 'example:';

export interface AttoTab {
  /** The program. */
  file: string;
  /** Name of the function that the tab shows; null: the whole program. */
  fn: string | null;
}

export function parseAttoTab(name: string): AttoTab {
  const i = name.indexOf('#');
  return i < 0 || i === name.length - 1 ? { file: name.replace(/#$/, ''), fn: null } : { file: name.slice(0, i), fn: name.slice(i + 1) };
}

export const attoTab = ({ file, fn }: AttoTab): string => (fn ? `${file}#${fn}` : file);

export const isExample = (file: string): boolean => file.startsWith(EXAMPLE_PREFIX);

/** `audio/env` → `env`, `example:same` → `same`. */
export function attoTitle(name: string): string {
  const { file, fn } = parseAttoTab(name);
  return fn ?? (file.slice(isExample(file) ? EXAMPLE_PREFIX.length : 0).split('/').pop() || file);
}
