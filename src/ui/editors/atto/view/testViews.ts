/** Programs, models and layouts for the tests of the drawing. Tests only. */
import { findTypes, readShape } from '../../../../shared/atto/analyse';
import type { AttoFileState, AttoShape } from '../../../../shared/atto/contract';
import type { AttoViewState } from '../../../../shared/atto/viewContract';
import type { Rng } from '../../../../shared/testHelpers';
import { layoutModel, type Layout } from './layout';
import { buildModel, type Model } from './model';
import { indexProgram } from './programIndex';
import { openPath, rowsOf } from './rows';
import { NO_NAMES, errorText } from './words';

const texts = import.meta.glob<string>('../../../../shared/atto/programs/*.atto', { eager: true, query: '?raw', import: 'default' });
const examples = import.meta.glob<{ text: string }>('../../../../shared/atto/examples/*.json', { eager: true, import: 'default' });
const base = (path: string) => path.replace(/^.*\/|\.\w+$/g, '');

/** Every program and example there is, by name. */
export const PROGRAMS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(examples).map(([k, v]) => [base(k), v.text])),
  ...Object.fromEntries(Object.entries(texts).map(([k, v]) => [base(k), v])),
};

/** What the tab would hand over for a text; `last` gives the keys of the version before it. */
export function fileOf(text: string, last?: AttoFileState, seen?: AttoFileState): AttoFileState {
  runs += 1;
  const req = { run: last ? runs : 1, version: `v${runs}`, text, last: last && { shape: last.shape }, seen: seen && { shape: seen.shape, report: seen.report } } as Parameters<typeof readShape>[0] & { version: string };
  const shape: AttoShape = readShape(req);
  const { report, changes, moreChanges } = findTypes(req, shape);
  return { info: { name: 'env', file: 'atto/env.atto', bytes: text.length, version: `v${runs}` }, text, shape, report, changes, moreChanges };
}
let runs = 1;

export const EMPTY: AttoViewState = { camera: null, open: [], folded: [], trees: [], uses: {}, selected: null, side: 'drawing', text: null };

export const modelOf = (file: AttoFileState, view: Partial<AttoViewState> = {}, only: string | null = null): Model =>
  buildModel(indexProgram(file.shape, file.report, file.changes), { ...EMPTY, ...view }, only);

export const layoutOf = (model: Model, narrow: number | null = null): Layout =>
  layoutModel(model, { narrow, errorText: (row, i) => errorText(row.marks[i].error, model.index.names.get(row.node) ?? NO_NAMES) });

/** All functions open, then `more` calls and lambdas, and some trees and folded blocks, as the dice fall. */
export function openedAtRandom(file: AttoFileState, r: Rng, more = 6): Pick<AttoViewState, 'open' | 'folded' | 'trees' | 'uses'> {
  const view: AttoViewState = { ...EMPTY, open: file.shape.functions.map((f) => ({ path: [f.key], by: 'click' })) };
  for (let i = 0; i < more; i++) {
    const rows = rowsOf(modelOf(file, view)).flatMap((row) => row.row ?? []);
    const openers = rows.flatMap((row) => row.openers.filter((o) => !o.open));
    if (openers.length) view.open = openPath(view.open, r.pick(openers).path);
    if (!rows.length) continue;
    const row = r.pick(rows);
    if (r.chance(0.3) && row.kind !== 'frame') view.trees = [...view.trees, row.path];
    if (r.chance(0.2) && row.kind === 'frame') view.folded = [...view.folded, row.path];
  }
  return view;
}
