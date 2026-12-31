/** Ways between the tabs of one atto program (docs/spec.md §15.4): into a function, to the whole program, one step up. */
import type { AttoStep, AttoUseChoice } from '../../../shared/atto/viewContract';
import { attoDoc, attoTabState, enterAttoFunction, setAttoView, useAtto } from '../../state/atto';
import { attoTab, parseAttoTab } from '../../state/attoNames';
import { editorId } from '../../layout/panelIds';
import { getDockApi, workbench } from '../../state/workbench';
import { openPath } from './view/rows';

const nameOf = (file: string, fn: string): string | undefined => attoDoc(useAtto.getState(), file).file?.shape.functions.find((f) => f.key === fn)?.name;

export function openAttoFunction(file: string, fn: string, use: AttoUseChoice, path: AttoStep[]): void {
  const name = nameOf(file, fn);
  if (name === undefined) return;
  enterAttoFunction(attoTab({ file, fn: name }), fn, use, path);
  workbench.openAtto(file, name);
}

/** `to`: a function or a thing in it. It is selected there, opened if it stands in a closed function, and in sight. */
export function openAttoProgram(file: string, to?: string[]): void {
  if (to?.length) {
    const { open } = attoTabState(useAtto.getState(), file).view;
    // without a camera the drawing looks for its place anew, also when its tab has to be made first
    setAttoView(file, { selected: [...to], camera: null, side: 'drawing', ...(to.length > 1 && { open: openPath(open, to.slice(0, 1)) }) });
  }
  workbench.openAtto(file);
}

export const canAttoGoUp = (tab: string): boolean => parseAttoTab(tab).fn !== null;

/**
 * One step out: to the function that leads here if that has a tab, else to the program with it in sight. That is where one came from,
 * and no step makes a new tab for a function.
 */
export function attoGoUp(tab: string): void {
  const { file, fn } = parseAttoTab(tab);
  if (fn === null) return;
  const { path, fnKey } = attoTabState(useAtto.getState(), tab);
  const by = path.at(-1);
  const outer = by && nameOf(file, by.fn);
  if (by && outer !== undefined && getDockApi()?.getPanel(editorId('atto', attoTab({ file, fn: outer })))) openAttoFunction(file, by.fn, by.use, path.slice(0, -1));
  else if (by && outer !== undefined) openAttoProgram(file, [by.fn]);
  else openAttoProgram(file, fnKey === undefined ? undefined : [fnKey]);
}
