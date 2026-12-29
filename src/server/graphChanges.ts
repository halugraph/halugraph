/**
 * *(graphs by default, spec §5.5 "Graph changes")* What the agent changed in the graphs, one record per batch, and what an
 * undo of it makes of the files.
 *
 * {@link GraphChanges} is the memory: the newest changes for the user's cards, and for the last ones the files as they were
 * before and after. An undo is a change itself, so undoing it brings the undone changes back. Nothing is on disk: a restart
 * forgets the changes, git still has the files.
 *
 * {@link undoFiles} decides for one graph, and never at the cost of later work: a file that is as the change left it gets
 * its former text, any other is merged (`mergeGraph`: what was done since stays), and what cannot be merged is a conflict.
 * `ProjectStore.undoGraphChanges` does it for all graphs of a change, under the save lock, or for none.
 */
import { randomBytes } from 'node:crypto';
import { mergeGraph } from '../shared/graphMerge';
import type { GraphChange, GraphEditChange } from '../shared/types';
import { hasYamlComments, parseGraphYaml, serializeGraphYaml } from '../shared/yaml';
import { DEFAULT_EDIT_SUMMARY } from './graphEditLog';
import { StoreError } from './paths';
import { say } from './siteWords';

/** Changes listed. */
export const MAX_GRAPH_CHANGES = 100;
/** The newest changes whose files are kept: these can be undone. */
export const MAX_UNDOABLE = 50;
/** Size of all kept files together. */
export const MAX_FORMER_BYTES = 20 * 1024 * 1024;
/** Characters of a change's summary in a commit message. */
const MAX_COMMIT_SUMMARY = 100;

/** `ApiError.code` of an undo that would cost later work. */
export const UNDO_CONFLICT_CODE = 'undo-conflict';
/** `ApiError.code` of an undo after which every file would be as it is. */
export const UNDO_NOTHING_CODE = 'undo-nothing';

/** The files of one graph, the one that counts first (a second: an ignored `.yaml` beside the `.yml`). Empty: no such graph. */
export type GraphFiles = readonly { file: string; text: string }[];

/** `.hlg`, when the change renamed the main graph. */
export interface MainFile {
  text: string;
  main: string;
}

/** What an undo needs of a change. */
export interface FormerFiles {
  graphs: ReadonlyMap<string, { before: GraphFiles; after: GraphFiles }>;
  hlg?: { before: MainFile; after: MainFile };
  /** The errors the project had before it (`errorKeys`). */
  errors: readonly string[];
}

export interface NewGraphChange {
  summary: string;
  changes: GraphEditChange[];
  former: FormerFiles;
  messageId?: string;
  /** Made while the agent knew something the user left out of the stored conversation. */
  leftOut?: boolean;
  undoes?: string[];
}

export interface ChangeRecord {
  change: GraphChange;
  former: FormerFiles | null;
  bytes: number;
  leftOut: boolean;
}

/** An undone change, as the agent is told. */
export interface UndoneChange {
  change: GraphChange;
  leftOut: boolean;
}

const sizeOf = (files: GraphFiles) => files.reduce((n, f) => n + Buffer.byteLength(f.text), 0);

function formerBytes({ graphs, hlg }: FormerFiles): number {
  const texts = [...graphs.values()].reduce((n, { before, after }) => n + sizeOf(before) + sizeOf(after), 0);
  return texts + (hlg ? Buffer.byteLength(hlg.before.text) + Buffer.byteLength(hlg.after.text) : 0);
}

export class GraphChanges {
  /** Oldest first. */
  private records: ChangeRecord[] = [];
  /** Changes the agent knows to be undone: by a message, by the answer to an edit. */
  private readonly told = { message: new Set<string>(), edit: new Set<string>() };

  /** By the id of an undone change, the change that undid it: the newest one that is not undone itself. */
  private undone(): Map<string, string> {
    const by = new Map<string, string>();
    for (const { change } of [...this.records].reverse()) {
      if (by.has(change.id)) continue;
      for (const id of change.undoes ?? []) if (!by.has(id)) by.set(id, change.id);
    }
    return by;
  }

  private byId(id: string): ChangeRecord | undefined {
    return this.records.find((r) => r.change.id === id);
  }

  /** For the UI, oldest first. */
  list(): GraphChange[] {
    const undone = this.undone();
    return this.records.map(({ change, former }) => ({
      ...structuredClone(change),
      ...(undone.has(change.id) ? { undoneBy: undone.get(change.id) } : {}),
      ...(former ? {} : { final: true as const }),
    }));
  }

  add({ summary, changes, former, messageId, leftOut = false, undoes }: NewGraphChange): GraphChange {
    const change: GraphChange = {
      id: `gc-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
      at: new Date().toISOString(),
      summary: summary || DEFAULT_EDIT_SUMMARY,
      changes,
      ...(messageId !== undefined ? { messageId } : {}),
      ...(undoes ? { undoes } : {}),
    };
    this.records.push({ change, former, bytes: formerBytes(former), leftOut });
    this.records = this.records.slice(-MAX_GRAPH_CHANGES);
    let bytes = 0;
    [...this.records].reverse().forEach((r, i) => {
      bytes += r.bytes;
      if (i >= MAX_UNDOABLE || bytes > MAX_FORMER_BYTES) r.former = null;
    });
    return structuredClone(change);
  }

  /** The changes an undo of `ids` takes back, newest first; StoreError when one of them cannot be undone. */
  toUndo(ids: unknown): (ChangeRecord & { former: FormerFiles })[] {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_GRAPH_CHANGES || ids.some((id) => typeof id !== 'string')) {
      throw new StoreError(400, `"ids" must be a list of 1 to ${MAX_GRAPH_CHANGES} change ids`, 'They are in "graphChanges" of GET /api/state.');
    }
    const wanted = new Set(ids as string[]);
    for (const id of wanted) if (!this.byId(id)) throw new StoreError(404, 'this change is not known any more', say('halugraph remembers the newest changes until it restarts. Older versions are in the history.'));
    const undone = this.undone();
    return [...this.records].reverse().flatMap((r) => {
      if (!wanted.has(r.change.id)) return [];
      if (undone.has(r.change.id)) throw new StoreError(409, 'this change is already undone');
      if (!r.former) throw new StoreError(409, 'this change is too old to undo', 'Its former graphs are no longer kept. Older versions are in the history.');
      return [{ ...r, former: r.former }];
    });
  }

  /** What an undo of these changes is called. */
  undoSummary(records: readonly ChangeRecord[]): string {
    // an undo of an undo is about the changes that come back
    const about = (change: GraphChange, back: boolean): { change: GraphChange; back: boolean }[] =>
      change.undoes ? change.undoes.flatMap((id) => { const r = this.byId(id); return r ? about(r.change, !back) : []; }) : [{ change, back }];
    const all = records.flatMap((r) => about(r.change, false));
    const back = all.length > 0 && all.every((a) => a.back);
    if (all.length === 1) return `${back ? 'Brought back' : 'Undid'}: ${all[0].change.summary}`;
    return `${back ? 'Brought back' : 'Undid'} ${all.length || records.length} changes`;
  }

  /** The changes since the last save that still count, oldest first: not one that is undone, nor the undo of one that was never saved. */
  unsaved(): ChangeRecord[] {
    const undone = this.undone();
    return this.records.filter(({ change }) => !undone.has(change.id) && change.commit === undefined && (!change.undoes || change.undoes.some((id) => this.byId(id)?.change.commit)));
  }

  /** After a save: `inIt` are the changes its commit holds (`commit`: the short sha, null: there was nothing to commit). */
  saved(commit: string | null, inIt: readonly ChangeRecord[]): void {
    const ids = new Set(inIt.map((r) => r.change.id));
    const undone = this.undone();
    for (const { change } of this.records) if (!undone.has(change.id) && change.commit === undefined) change.commit = ids.has(change.id) ? commit : null;
  }

  /**
   * The agent's changes that are undone and that it was not told about yet: by a message, or by the answer to an edit. Both
   * tell it, for the one who edits can be a background worker, which gets no messages.
   */
  takeUndone(by: 'message' | 'edit'): UndoneChange[] {
    const undone = this.undone();
    const told = this.told[by];
    for (const id of told) if (!undone.has(id)) told.delete(id);
    const news = this.records.filter(({ change }) => !change.undoes && undone.has(change.id) && !told.has(change.id));
    for (const { change } of news) told.add(change.id);
    return news.map(({ change, leftOut }) => ({ change: structuredClone(change), leftOut }));
  }
}

/** What a save's commit message says about these changes: the first one by name. */
export function commitSummary(records: readonly ChangeRecord[]): string {
  if (records.length === 0) return '';
  const [{ change, leftOut }] = records;
  const chars = [...change.summary];
  const text = leftOut ? change.changes.map((c) => c.graph).join(', ') : chars.length > MAX_COMMIT_SUMMARY ? `${chars.slice(0, MAX_COMMIT_SUMMARY - 1).join('')}…` : change.summary;
  return records.length > 1 ? `${text} (+${records.length - 1} more)` : text;
}

const sameFiles = (a: GraphFiles, b: GraphFiles) => a.length === b.length && a.every((f, i) => f.file === b[i].file && f.text === b[i].text);

/** The files of one graph after an undo of the change that turned `before` into `after`; null: later work is in the way. */
export function undoFiles(graph: string, now: GraphFiles, { before, after }: { before: GraphFiles; after: GraphFiles }): GraphFiles | null {
  if (sameFiles(now, after)) return before;
  if (sameFiles(now, before)) return now;
  if (now.length === 0 && before.length === 0) return now; // the user deleted what the change had made
  if (now.length === 0 || before.length === 0 || after.length === 0) return null;
  const withText = (text: string): GraphFiles => [{ file: now[0].file, text }, ...now.slice(1)];
  if (now[0].text === after[0].text) return withText(before[0].text);
  if (now[0].text === before[0].text) return now;
  if (hasYamlComments(now[0].text)) return null; // a merge writes the file again, without them
  const read = [after, now, before].map((files) => parseGraphYaml(files[0].text, graph));
  if (read.some((r) => r.diagnostics.some((d) => d.severity === 'error'))) return null;
  const merged = mergeGraph(read[0].value, read[1].value, read[2].value);
  return merged && withText(serializeGraphYaml(merged));
}
