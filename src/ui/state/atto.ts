/**
 * The open atto programs (docs/spec.md §15.1, §15.3, §15.4): the newest text of each with what the check worker says about it, and what a person did
 * to each tab. All of it lives until the page goes, also while a tab is closed.
 *
 * The listing is in the project store (`useStore` `atto`) and is the only news there is: a program whose `version` changed there is read
 * again, one that is gone is looked for under another name, and else is *not found* until it comes back.
 *
 * What is on screen stays until something better is there: the old drawing until the new types are found, at most
 * {@link OLD_DRAWING_MS}, then the new one without types.
 */
import { create } from 'zustand';
import { ATTO_LIMITS, type AttoFileInfo, type AttoFileResponse, type AttoFileState, type AttoShape, type AttoStop, type AttoVersion } from '../../shared/atto/contract';
import { carrySeen, type Typed } from '../../shared/atto/changes';
import type { AttoStep, AttoUseChoice, AttoViewState } from '../../shared/atto/viewContract';
import { getOwn } from '../../shared/util';
import { api, ApiRequestError } from '../api/client';
import { createCheckClient, type CheckClient } from '../editors/atto/checkClient';
import { readExample } from './attoExamples';
import { attoTab, attoTitle, isExample, parseAttoTab } from './attoNames';
import { emitUiEvent } from './events';
import { UNLINK_GRACE_MS, useStore } from './store';

/** An edit is checked this long after the last one. */
export const EDIT_MS = 150;
/** The former drawing stays this long while the types of a new version are being found. */
export const OLD_DRAWING_MS = 300;

/** What is known of a program that is or was open. */
export interface AttoDoc {
  /** `failed`: the server did not answer. `file` can still be there from before. */
  state: 'loading' | 'ready' | 'refused' | 'missing' | 'failed';
  /** On screen now. */
  file: AttoFileState | null;
  /** Why a `refused` file is not read. */
  refused?: AttoFileInfo['refused'];
}

export interface AttoTabState {
  view: AttoViewState;
  /** The way in, see `AttoViewProps.path`. */
  path: AttoStep[];
  /** Key of the function that the tab shows: it stays when the function gets another name. */
  fnKey?: string;
}

interface AttoState {
  docs: Record<string, AttoDoc>;
  /** By tab name (`attoNames.ts`). */
  tabs: Record<string, AttoTabState>;
}

export const useAtto = create<AttoState>()(() => ({ docs: {}, tabs: {} }));

const NEW_VIEW: AttoViewState = { camera: null, open: [], folded: [], trees: [], uses: {}, selected: null, side: 'drawing', text: null };
const NEW_TAB: AttoTabState = { view: NEW_VIEW, path: [] };
const NO_SHAPE: AttoShape = { unit: '', functions: [], wires: [], cut: 0 };

/** What no component shows. */
interface Work {
  /** Open tabs, and whether each is on screen. */
  shown: Map<string, boolean>;
  /** Compared with. Null until the types were found once. */
  seen: (Typed & { version: string }) | null;
  /** The newest text, while it is not on screen with its types. */
  next: { info: AttoFileInfo; text: string } | null;
  /** The version that is being read or was read last. */
  asked: string | null;
  read: number;
  editTimer?: ReturnType<typeof setTimeout>;
  oldTimer?: ReturnType<typeof setTimeout>;
  goneTimer?: ReturnType<typeof setTimeout>;
}

const work = new Map<string, Work>();
/** Name → when it first stood in a listing of this page. The names of the first listing are old. */
let since = new Map<string, number>();
let checks: CheckClient | null = null;

/** Read by the check client to choose what comes first. */
const rank = (file: string): number => ([...(work.get(file)?.shown.values() ?? [])].includes(true) ? 0 : 1);
const client = (): CheckClient => (checks ??= createCheckClient(rank));

function workOf(file: string): Work {
  let w = work.get(file);
  if (!w) work.set(file, (w = { shown: new Map(), seen: null, next: null, asked: null, read: 0 }));
  return w;
}

const LOADING: AttoDoc = { state: 'loading', file: null };
/** Names of files and functions are anybody's: `constructor` is one. */
export const attoDoc = (s: AttoState, file: string): AttoDoc => getOwn(s.docs, file) ?? LOADING;
const docOf = (file: string): AttoDoc => attoDoc(useAtto.getState(), file);
const setDoc = (file: string, patch: Partial<AttoDoc>) => useAtto.setState((s) => ({ docs: { ...s.docs, [file]: { ...docOf(file), ...patch } } }));

const infoOf = ({ name, file, bytes, version, refused }: AttoFileInfo): AttoFileInfo => ({ name, file, bytes, version, ...(refused ? { refused } : {}) });

// ---- checking ---------------------------------------------------------------------------------------------------------------

function show(file: string, shape: AttoShape, rest: Partial<Pick<AttoFileState, 'report' | 'stopped' | 'changes' | 'moreChanges'>> = {}): void {
  const { next } = workOf(file);
  if (!next) return;
  setDoc(file, { state: 'ready', refused: undefined, file: { info: next.info, text: next.text, shape, report: null, changes: [], moreChanges: 0, ...rest } });
}

function startCheck(file: string, budgetMs: number): void {
  const w = workOf(file);
  let shape: AttoShape | null = null;
  clearTimeout(w.oldTimer);
  client().check(file, {
    budgetMs,
    request: () => {
      const now = docOf(file).file;
      const { info, text } = w.next!;
      const last: AttoVersion | null = now && now.shape !== NO_SHAPE ? { version: now.info.version, shape: now.shape } : null;
      return { version: info.version, text, last, seen: w.seen };
    },
    onAnswer(a) {
      if (a.kind === 'shape') {
        shape = a.shape;
        const now = docOf(file).file;
        clearTimeout(w.oldTimer);
        // the same text again (Try again, a check that made room for another file): what is on screen has no types to lose
        if (!now?.report) show(file, a.shape);
        else w.oldTimer = setTimeout(() => show(file, a.shape), OLD_DRAWING_MS);
        return;
      }
      clearTimeout(w.oldTimer);
      const found = { version: w.next!.info.version, shape: shape!, report: a.report };
      w.seen = w.seen ? { ...carrySeen(w.seen, found), ...(a.later && { later: a.later }) } : found;
      show(file, found.shape, { report: a.report, changes: a.changes, moreChanges: a.moreChanges });
      w.next = null;
    },
    onStop(stopped: AttoStop) {
      clearTimeout(w.oldTimer);
      show(file, shape ?? NO_SHAPE, { stopped });
      w.next = null;
    },
  });
}

/** Forget what is under way: the text on screen is the newest one, or nobody looks. */
function stopWork(file: string): void {
  const w = workOf(file);
  clearTimeout(w.editTimer);
  w.editTimer = undefined;
  clearTimeout(w.oldTimer);
  w.next = null;
  checks?.cancel(file);
}

function take(file: string, res: AttoFileResponse): void {
  const w = workOf(file);
  const info = infoOf(res);
  const now = docOf(file).file;
  if (res.text === undefined) {
    stopWork(file);
    setDoc(file, { state: 'refused', refused: res.refused ?? 'unreadable', file: null });
    return;
  }
  if (now?.info.version === info.version && (now.report || now.stopped)) {
    stopWork(file);
    setDoc(file, { state: 'ready', refused: undefined, file: { ...now, info } });
    return;
  }
  const first = now === null;
  setDoc(file, { state: first ? 'loading' : 'ready', refused: undefined });
  stopWork(file);
  w.next = { info, text: res.text };
  if (first) startCheck(file, ATTO_LIMITS.budgetMs);
  else
    w.editTimer = setTimeout(() => {
      w.editTimer = undefined;
      startCheck(file, ATTO_LIMITS.budgetMs);
    }, EDIT_MS);
}

// ---- files ------------------------------------------------------------------------------------------------------------------

async function read(file: string, version: string): Promise<void> {
  const w = workOf(file);
  const mine = ++w.read;
  w.asked = version;
  let res: AttoFileResponse | null;
  try {
    res = isExample(file) ? await readExample(file) : await api.getAttoFile(file);
  } catch (e) {
    if (mine !== w.read) return;
    w.asked = null;
    if (e instanceof ApiRequestError && e.status === 404) return gone(file);
    if (docOf(file).file === null) setDoc(file, { state: 'failed' });
    return;
  }
  if (mine !== w.read || w.shown.size === 0) return;
  if (res === null) return setDoc(file, { state: 'missing', file: null });
  w.asked = res.version;
  take(file, res);
}

/** The program with these bytes that came about when `file` went: its new name. */
function newNameOf(file: string, version: string | undefined, now: number): string | null {
  if (!version) return null;
  const same = (useStore.getState().atto?.files ?? []).filter((f) => f.version === version && now - (since.get(f.name) ?? 0) <= 2 * UNLINK_GRACE_MS);
  return (same.find((f) => attoTitle(f.name) === attoTitle(file)) ?? same.at(0))?.name ?? null;
}

/** A shown program is not in the listing. */
function gone(file: string): void {
  const w = workOf(file);
  if (docOf(file).state === 'missing') return;
  const version = w.next?.info.version ?? docOf(file).file?.info.version;
  const to = newNameOf(file, version, Date.now());
  if (to !== null) return rename(file, to);
  w.goneTimer ??= setTimeout(() => {
    w.goneTimer = undefined;
    if (w.shown.size === 0 || inListing(file)) return;
    w.read++;
    w.asked = null;
    stopWork(file);
    // `file` stays: when the program comes back, its drawing and what was seen of it go on
    setDoc(file, { state: 'missing' });
  }, UNLINK_GRACE_MS);
}

const inListing = (file: string): AttoFileInfo | undefined => useStore.getState().atto?.files.find((f) => f.name === file);

/** Everything of `from` goes on under `to`; the tabs follow (`installDocSync`). */
function rename(from: string, to: string): void {
  const w = workOf(from);
  stopWork(from);
  clearTimeout(w.goneTimer);
  const tabs = [...w.shown.keys()];
  if (!work.get(to)?.shown.size) {
    w.read++;
    work.set(to, { ...w, shown: new Map(), goneTimer: undefined, asked: null });
    useAtto.setState((s) => {
      const { file } = attoDoc(s, from);
      const info = inListing(to);
      const moved = Object.entries(s.tabs).flatMap(([name, tab]) => {
        const t = parseAttoTab(name);
        return t.file === from ? [[attoTab({ file: to, fn: t.fn }), tab] as const] : [];
      });
      return { docs: { ...s.docs, [to]: { state: file ? 'ready' : 'loading', file: file && info ? { ...file, info: infoOf(info) } : file } }, tabs: { ...s.tabs, ...Object.fromEntries(moved) } };
    });
  }
  work.delete(from);
  useAtto.setState((s) => ({
    docs: Object.fromEntries(Object.entries(s.docs).filter(([name]) => name !== from)),
    tabs: Object.fromEntries(Object.entries(s.tabs).filter(([name]) => parseAttoTab(name).file !== from)),
  }));
  emitUiEvent('attoRenamed', { tabs: tabs.map((name) => [name, attoTab({ file: to, fn: parseAttoTab(name).fn })]) });
}

/** Bring one shown program in line with the listing. */
function sync(file: string): void {
  const w = workOf(file);
  if (w.shown.size === 0) return;
  if (isExample(file)) {
    if (w.asked === null) void read(file, file);
    return;
  }
  const list = useStore.getState().atto;
  if (!list) {
    // not known yet, or the files are over the listing's limit: the file itself says it
    if (w.asked === null) void read(file, '?');
    return;
  }
  const info = inListing(file);
  if (!info) {
    if (list.left > 0) void read(file, '?');
    else gone(file);
    return;
  }
  clearTimeout(w.goneTimer);
  w.goneTimer = undefined;
  if (info.refused) {
    w.read++;
    w.asked = info.version;
    take(file, info);
  } else if (w.asked !== info.version) void read(file, info.version);
}

let listening: (() => void) | null = null;

/** Follow the listing. Started by the first tab. */
function listen(): void {
  if (listening) return;
  const note = (first: boolean) => {
    const now = Date.now();
    const files = useStore.getState().atto?.files ?? [];
    since = new Map(files.map((f) => [f.name, since.get(f.name) ?? (first ? 0 : now)]));
  };
  note(true);
  const offStore = useStore.subscribe((s, before) => {
    if (s.atto !== before.atto) {
      note(before.atto === null);
      for (const file of [...work.keys()]) sync(file);
    } else if (s.wsConnected && !before.wsConnected) {
      // a read that failed while there was no connection
      for (const [file, w] of work) if (w.asked === null) sync(file);
    }
  });
  listening = offStore;
}

// ---- tabs -------------------------------------------------------------------------------------------------------------------

/** A tab is there. Returns what to call when it goes. */
export function openAttoTab(name: string): () => void {
  listen();
  const { file } = parseAttoTab(name);
  const w = workOf(file);
  w.shown.set(name, w.shown.get(name) ?? false);
  if (docOf(file) === LOADING) setDoc(file, {});
  sync(file);
  return () => {
    const now = work.get(file);
    if (!now?.shown.delete(name) || now.shown.size > 0) return;
    stopWork(file);
    clearTimeout(now.goneTimer);
    now.goneTimer = undefined;
    // read again when it is opened again: nobody follows the file until then
    now.read++;
    now.asked = null;
  };
}

/** Whether the tab is on screen: what is on screen is checked first. */
export function setAttoVisible(name: string, visible: boolean): void {
  const w = work.get(parseAttoTab(name).file);
  if (!w?.shown.has(name) || w.shown.get(name) === visible) return;
  w.shown.set(name, visible);
  checks?.reorder();
}

export const attoTabState = (s: AttoState, name: string): AttoTabState => getOwn(s.tabs, name) ?? NEW_TAB;

const patchTab = (name: string, patch: (t: AttoTabState) => Partial<AttoTabState>) =>
  useAtto.setState((s) => {
    const tab = attoTabState(s, name);
    return { tabs: { ...s.tabs, [name]: { ...tab, ...patch(tab) } } };
  });

export const setAttoView = (name: string, view: Partial<AttoViewState>): void => patchTab(name, (t) => ({ view: { ...t.view, ...view } }));

export const rememberAttoFn = (name: string, fnKey: string): void => {
  if (attoTabState(useAtto.getState(), name).fnKey !== fnKey) patchTab(name, () => ({ fnKey }));
};

/** What a function's tab shows when it is opened from somewhere: the use made there, and the way in. */
export function enterAttoFunction(name: string, fnKey: string, use: AttoUseChoice, path: AttoStep[]): void {
  patchTab(name, (t) => ({ fnKey, path, view: { ...t.view, uses: { ...t.view.uses, [fnKey]: use } } }));
}

// ---- actions ----------------------------------------------------------------------------------------------------------------

/** The version on screen is the one to compare with from now on. */
export function markAttoSeen(file: string): void {
  const now = docOf(file).file;
  if (!now?.report) return;
  const w = workOf(file);
  w.seen = { version: now.info.version, shape: now.shape, report: now.report };
  setDoc(file, { file: { ...now, changes: [], moreChanges: 0 } });
  // a check that is under way compares with the older one
  if (w.next && !w.editTimer) startCheck(file, ATTO_LIMITS.budgetMs);
}

/** Once more, and longer; or read a file again that could not be read. */
export function tryAttoAgain(file: string): void {
  const w = workOf(file);
  const now = docOf(file).file;
  if (now?.stopped) {
    setDoc(file, { file: { ...now, stopped: undefined } });
    w.next ??= { info: now.info, text: now.text }; // or a newer one that waits, which needs no second check then
    clearTimeout(w.editTimer);
    w.editTimer = undefined;
    startCheck(file, ATTO_LIMITS.retryMs);
    return;
  }
  w.asked = null;
  if (!now) setDoc(file, { state: 'loading' });
  sync(file);
}

/** Test helper. `client`: stands for the check worker. */
export function resetAttoForTests(client: CheckClient | null = null): void {
  listening?.();
  listening = null;
  for (const [file, w] of work) {
    checks?.cancel(file);
    for (const t of [w.editTimer, w.oldTimer, w.goneTimer]) clearTimeout(t);
  }
  work.clear();
  since = new Map();
  checks = client;
  useAtto.setState({ docs: {}, tabs: {} });
}
