/** The atto programs that come with halugraph, to look at without writing one (docs/spec.md §15.4). Loaded when one is opened. */
import type { AttoFileResponse } from '../../shared/atto/contract';
import { EXAMPLE_PREFIX } from './attoNames';

const TEXTS = import.meta.glob('../../shared/atto/programs/*.atto', { query: '?raw', import: 'default' }) as Record<string, () => Promise<string>>;

const nameOf = (path: string) => EXAMPLE_PREFIX + path.slice(path.lastIndexOf('/') + 1, -'.atto'.length);

export const EXAMPLES: ReadonlyMap<string, () => Promise<string>> = new Map(Object.entries(TEXTS).map(([path, load]) => [nameOf(path), load]));

/** Null: there is no example of this name. */
export async function readExample(file: string): Promise<AttoFileResponse | null> {
  const text = await EXAMPLES.get(file)?.();
  if (text === undefined) return null;
  return { name: file, file: `${file.slice(EXAMPLE_PREFIX.length)}.atto`, bytes: new TextEncoder().encode(text).length, version: file, text };
}
