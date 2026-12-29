/**
 * ConversationStore — the files of the stored conversation, `agents/conversation/*.md` (tracked prompts, spec §6.7;
 * the format is src/shared/conversation.ts).
 *
 * Nothing is stored unless the user's choice for this clone is `on` (git config, `Git.conversationChoice`). `add` only
 * queues, so no request waits for the disk; one mutex task at a time appends what is queued, and deletes run in the
 * same mutex.
 *
 * halugraph appends to a file only while git does not track it. Before each batch the current file must still be a
 * regular file of the size halugraph left, below the size limit and not in the index; else a new file starts. That one
 * check covers a save, a commit in a terminal, a checkout, a stash and an edit by hand, so an unsaved conversation
 * never blocks Pull or a branch switch, and two branches never append to the same file.
 *
 * `agents/` and `agents/conversation/` must be real folders: nothing is read or written through a link. Files whose name
 * does not match `CONVERSATION_FILE_RE` are never touched. While the disk refuses, entries wait in memory (`problem`)
 * and are tried again with the next entry and every `retryMs`. No message text reaches a log or an error.
 *
 * git writes its index only at the end of a `git add`, so the check above cannot see a commit that runs. halugraph's own
 * commit therefore holds the writer (`duringCommit`): entries wait in memory, deletes wait too, at most `holdMs`; a stop,
 * turning storing off and a long queue end the hold early, and then a new file starts.
 *
 * What git knows of the folder (`committed`, `ignored`) is asked in the background and kept (`look`): `load`, `state` and
 * a request never wait for it.
 *
 * `state` counts the files in the background too; `fresh` (hello) reads them first, for a short time at most.
 */
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CONVERSATION_DIR, CONVERSATION_FILE_RE, CONVERSATION_INTRO, CONVERSATION_LIMITS, formatEntry, parseConversation, removeEntries, type ConversationEntry } from '../shared/conversation';
import type { ConversationState } from '../shared/types';
import { Mutex, atomicWrite, rmrf } from './fsutil';
import type { Git } from './git';
import { AGENTS_DIR, StoreError, isDiskFullError } from './paths';
import { say } from './siteWords';

const RETRY_MS = 30_000;
const FLUSH_MS = 2000;
/** `state()` looks for files that came or went outside halugraph (a pull, a checkout) at most this often. */
const RECOUNT_MS = 2000;
/** `state()` asks git again about the folder at most this often (halugraph's own changes: at once). */
const LOOK_MS = 10_000;
/** The longest `fresh` waits for the files. */
const FRESH_MS = 500;
/** The longest a commit of halugraph's holds the writer. */
const HOLD_MS = 30_000;
const NAME_TRIES = 5;
/** Never open a link; Windows has no such flag (there the check before the open decides). */
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** Appends `data` to `file`; `create`: the file must not exist yet. A partial write is cut back by the store. */
export type AppendFn = (file: string, data: string, create: boolean) => Promise<void>;

export interface ConversationStoreOptions {
  now?(): Date;
  /** The write itself (tests: a disk that refuses or hangs). */
  append?: AppendFn;
  /** Wait before halugraph tries a refused write again (default 30 s). */
  retryMs?: number;
  /** The longest a commit holds the writer (default 30 s). */
  holdMs?: number;
}

interface Pending {
  /** As the file will hold it. */
  entry: ConversationEntry;
  text: string;
  bytes: number;
}

/** The user turned storing off while a batch was on its way. */
class StoppedError extends Error {}

/** `agents/conversation` is reached through a link, or is no folder. */
class LinkError extends Error {}

export class ConversationStore extends EventEmitter {
  private readonly root: string;
  private readonly git: Git;
  private readonly now: () => Date;
  private readonly append: AppendFn;
  private readonly retryMs: number;
  private readonly holdMs: number;

  private readonly mutex = new Mutex();
  private readonly choosing = new Mutex();
  private choice: ConversationState['choice'] = 'off';
  private problem: ConversationState['problem'];
  private loaded = false;
  private closed = false;
  /** Turning off: nothing new is taken while the queue is written. */
  private pausing = false;

  private queue: Pending[] = [];
  private scheduled = false;
  private timer: NodeJS.Timeout | null = null;
  /** The file this run appends to; null: the next batch starts a new one. */
  private current: { name: string; size: number } | null = null;

  /** Ends the holds of the commits that run. */
  private readonly holds = new Set<() => void>();

  /** The conversation files and their sizes, as last counted or written. */
  private sizes = new Map<string, number>();
  private totalBytes = 0;
  private countedAt = 0;
  private recounting = false;
  /** Names git ignores and does not track; whether a commit holds the folder, as of `historyMark`. */
  private ignored: ReadonlySet<string> = new Set();
  private committed = false;
  private historyMark: string | null = null;
  private lookedAt = 0;
  private looking: Promise<void> | null = null;
  private lookAgain = false;
  private lookTimer: NodeJS.Timeout | null = null;
  private latest: ConversationEntry[] = [];
  /** Ids deleted in this run: a late answer to a deleted question is not stored. */
  private readonly deleted = new Set<string>();
  /** Counts deletions and choices, so a read that overlaps one starts again. */
  private generation = 0;
  private lastState = '';

  constructor(root: string, git: Git, opts: ConversationStoreOptions = {}) {
    super();
    this.root = path.resolve(root);
    this.git = git;
    this.now = opts.now ?? (() => new Date());
    this.append = opts.append ?? appendToFile;
    this.retryMs = opts.retryMs ?? RETRY_MS;
    this.holdMs = opts.holdMs ?? HOLD_MS;
  }

  // ---- state ----------------------------------------------------------------

  /** Reads the choice, counts the files and reads the newest entries. Never rejects; git that cannot answer is `off`. */
  async load(): Promise<void> {
    try {
      this.choice = (await this.git.conversationChoice()) ?? ((await this.git.conversationKey()) === null ? 'off' : 'unset');
    } catch {
      this.choice = 'off';
    }
    await this.count().catch(() => undefined);
    await this.refreshLatest();
    this.lastState = JSON.stringify(this.snapshot());
    this.loaded = true;
    this.look();
  }

  state(): ConversationState {
    this.recountSoon();
    this.lookSoon();
    return this.snapshot();
  }

  /** The newest entries in memory, oldest first, as the files hold them; empty unless `on`. */
  recent(): ConversationEntry[] {
    return this.choice === 'on' ? structuredClone(this.latest) : [];
  }

  /** `recent`, after a look at the files; what is in memory when that takes longer than `timeoutMs` or fails. */
  async fresh(timeoutMs = FRESH_MS): Promise<ConversationEntry[]> {
    if (this.loaded && !this.closed && this.choice === 'on') {
      const look = this.mutex.run(async () => {
        await this.recount(true);
        this.changed();
      });
      await within(look.catch(() => undefined), timeoutMs);
    }
    return this.recent();
  }

  /**
   * The user's choice, written to the git config. Turning off first writes what is queued; what the disk still refuses
   * is dropped, never written later. StoreError 409 when there is no repository to turn it on in.
   */
  setStore(on: boolean): Promise<void> {
    return this.choosing.run(async () => {
      if (on) {
        await this.git.setConversationChoice('on');
        if (this.choice !== 'on') {
          this.problem = undefined;
          await this.count().catch(() => undefined);
          this.choice = 'on';
          this.generation++;
          await this.refreshLatest();
        } else if (this.queue.length) this.schedule();
      } else {
        this.pausing = true;
        try {
          await this.flush();
          this.stopTimer();
          if ((await this.git.conversationKey()) !== null) await this.git.setConversationChoice('off');
          this.choice = 'off';
          this.generation++;
          this.queue = [];
          this.latest = [];
          this.problem = undefined;
        } finally {
          this.pausing = false;
        }
      }
      this.changed();
    });
  }

  private snapshot(): ConversationState {
    const ignored = [...this.sizes.keys()].filter((name) => this.ignored.has(name)).length;
    return {
      choice: this.choice,
      files: this.sizes.size - ignored,
      ...(ignored ? { ignored } : {}),
      ...(this.committed ? { committed: true as const } : {}),
      ...(this.choice === 'on' && this.problem ? { problem: this.problem } : {}),
    };
  }

  private changed(): void {
    const state = JSON.stringify(this.snapshot());
    if (state === this.lastState) return;
    this.lastState = state;
    this.emit('change');
  }

  /** `full` stays until something is deleted (or the next start). */
  private setProblem(problem: ConversationState['problem']): void {
    if (this.problem !== 'full') this.problem = problem;
  }

  /** Nothing waits for the disk any more (written, or deleted): it refuses nothing. */
  private settle(): void {
    if (!this.queue.length && (this.problem === 'disk-full' || this.problem === 'failed')) this.problem = undefined;
  }

  private recountSoon(): void {
    if (!this.loaded || this.closed || this.recounting) return;
    if (Math.abs(this.now().getTime() - this.countedAt) < RECOUNT_MS) return;
    this.recounting = true;
    void this.mutex
      .run(() => this.recount())
      .catch(() => undefined)
      .finally(() => {
        this.recounting = false;
        this.changed();
      });
  }

  /** After a pull, a checkout, an edit by hand: hello must not serve what is gone. `read`: also with the same sizes. */
  private async recount(read = false): Promise<void> {
    const linked = this.problem === 'link';
    const changed = await this.count();
    if (changed || read) await this.refreshLatest();
    if (changed) this.look();
    if (linked && this.problem !== 'link') await this.drain(); // a real folder again
  }

  /** Counts the files and their bytes. true: they are not as the store left them. */
  private async count(): Promise<boolean> {
    this.countedAt = this.now().getTime();
    let names: string[] = [];
    try {
      names = await this.names();
      if (this.problem === 'link') this.problem = undefined;
    } catch (err) {
      if (!(err instanceof LinkError)) throw err;
      this.setProblem('link');
    }
    const all = await Promise.all(names.map(async (name) => [name, (await this.sizeOf(name)) ?? 0] as const));
    const before = this.sizes;
    this.sizes = new Map(all);
    this.totalBytes = all.reduce((sum, [, size]) => sum + size, 0);
    if (this.totalBytes >= CONVERSATION_LIMITS.totalBytes) this.setProblem('full');
    return all.length !== before.size || all.some(([name, size]) => before.get(name) !== size);
  }

  // ---- what git knows ---------------------------------------------------------

  /** `look`, but at most every `LOOK_MS`: a call in between is made up for later. */
  private lookSoon(): void {
    if (!this.loaded || this.closed || this.lookTimer) return;
    const since = Math.abs(this.now().getTime() - this.lookedAt);
    if (since >= LOOK_MS) {
      this.look();
      return;
    }
    this.lookTimer = setTimeout(() => this.look(), LOOK_MS - since);
    this.lookTimer.unref();
  }

  /** Asks git in the background; one question at a time, a call during one asks once more. */
  private look(): void {
    if (this.lookTimer) clearTimeout(this.lookTimer);
    this.lookTimer = null;
    if (!this.loaded || this.closed) return;
    if (this.looking) {
      this.lookAgain = true;
      return;
    }
    this.lookedAt = this.now().getTime();
    this.looking = this.askGit()
      .catch(() => undefined) // git cannot say: what was known stays
      .finally(() => {
        this.looking = null;
        if (!this.lookAgain) return;
        this.lookAgain = false;
        this.look();
      });
  }

  private async askGit(): Promise<void> {
    const names = [...this.sizes.keys()];
    const [ignored, mark] = await Promise.all([this.git.ignored(names.map(relOf)), this.git.historyMark()]);
    if (ignored) this.ignored = new Set(names.filter((name) => ignored.has(relOf(name))));
    this.changed();
    // the mark is read first: a commit that lands meanwhile changes it, and the next look asks again
    if (mark === null || mark === this.historyMark) return;
    const committed = await this.git.committedIn([CONVERSATION_DIR]);
    if (committed === null) return;
    this.committed = committed;
    this.historyMark = mark;
    this.changed();
  }

  // ---- writing --------------------------------------------------------------

  /** Takes an entry; true: it is or will be stored. Never waits, never throws. */
  add(e: ConversationEntry): boolean {
    try {
      if (!this.loaded || this.closed || this.pausing || this.choice !== 'on' || this.problem === 'full' || this.deleted.has(e.id)) return false;
      const text = formatEntry(e);
      const entry = parseConversation(text)[0];
      if (!entry || entry.id !== e.id) return false;
      const bytes = Buffer.byteLength(text);
      const waiting = this.queue.reduce((sum, p) => sum + p.bytes, 0);
      if (this.totalBytes + waiting + bytes + CONVERSATION_INTRO.length > CONVERSATION_LIMITS.totalBytes) {
        this.problem = 'full';
        this.changed();
        return false;
      }
      this.queue.push({ entry, text, bytes });
      if (this.queue.length > CONVERSATION_LIMITS.queue) this.queue.shift();
      this.latest = newest([...this.latest, entry], CONVERSATION_LIMITS.helloEntries);
      if (this.queue.length >= CONVERSATION_LIMITS.queue / 2) this.endHolds();
      this.schedule();
      return true;
    } catch {
      return false;
    }
  }

  /** Waits until what is queued is written or refused, at most `timeoutMs`; ends a hold. Never rejects. */
  async flush(timeoutMs = FLUSH_MS): Promise<void> {
    this.endHolds();
    if (!this.queue.length && !this.mutex.busy) return;
    await within(this.mutex.run(() => this.drain()), timeoutMs);
  }

  /**
   * Runs halugraph's own `git add` and commit. First it writes what is queued (at most 2 s, never an error), so that goes
   * into the commit; then nothing is written or deleted here until the commit ended, at most `holdMs`: git may have read a
   * file already while its index does not say so. Entries wait in memory meanwhile. The result is the commit's.
   */
  async duringCommit<T>(commit: () => Promise<T>): Promise<T> {
    const held = gate();
    const over = gate();
    let running = true;
    void this.mutex.run(async () => {
      await this.drain();
      held.open();
      if (!running) return; // the disk hung, and the commit went on without it
      this.holds.add(over.open);
      await within(over.opened, this.holdMs);
      this.holds.delete(over.open);
      if (running) this.current = null; // the commit may have read that file
      await this.drain();
    });
    await within(held.opened, FLUSH_MS);
    try {
      return await commit();
    } finally {
      running = false;
      over.open();
      this.look();
    }
  }

  private endHolds(): void {
    for (const end of this.holds) end();
  }

  /** Server shutdown: takes nothing more, writes what is queued (as `flush`), stops trying again. */
  async close(): Promise<void> {
    this.closed = true;
    this.stopTimer();
    if (this.lookTimer) clearTimeout(this.lookTimer);
    this.lookTimer = null;
    await this.flush();
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    void this.mutex.run(() => {
      this.scheduled = false;
      return this.drain();
    });
  }

  private stopTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Writes the queue in batches; the first refusal ends it. Never rejects. */
  private async drain(): Promise<void> {
    while (this.queue.length && this.choice === 'on') {
      const batch = nextBatch(this.queue);
      try {
        await this.write(batch);
      } catch (err) {
        if (this.choice !== 'on') break;
        this.setProblem(err instanceof LinkError ? 'link' : isDiskFullError(err) ? 'disk-full' : 'failed');
        if (!this.closed && !this.timer) {
          this.timer = setTimeout(() => {
            this.timer = null;
            this.schedule();
          }, this.retryMs);
          this.timer.unref();
        }
        break;
      }
      const written = new Set(batch);
      this.queue = this.queue.filter((p) => !written.has(p));
      this.setProblem(undefined);
    }
    this.settle();
    this.changed();
  }

  private async write(batch: readonly Pending[]): Promise<void> {
    if ((await this.folder()) === 'missing') await this.makeFolder();
    const data = batch.map((p) => p.text).join('');
    const bytes = batch.reduce((sum, p) => sum + p.bytes, 0);
    const current = this.current;
    if (current && (await this.mayAppend(current, bytes))) {
      try {
        await this.appendIfOn(current.name, data, false);
      } catch (err) {
        if (!(await cutBack(this.abs(current.name), current.size))) this.current = null;
        throw err;
      }
      current.size += bytes;
      this.totalBytes += bytes;
      this.sizes.set(current.name, current.size);
      return;
    }
    this.current = null;
    const text = CONVERSATION_INTRO + data;
    for (let attempt = 1; ; attempt++) {
      const name = fileName(batch[0].entry.at);
      try {
        await this.appendIfOn(name, text, true);
      } catch (err) {
        const taken = (err as NodeJS.ErrnoException).code === 'EEXIST';
        if (taken && attempt < NAME_TRIES) continue;
        if (!taken) await fsp.rm(this.abs(name), { force: true }).catch(() => undefined);
        throw err;
      }
      this.current = { name, size: Buffer.byteLength(text) };
      this.sizes.set(name, this.current.size);
      break;
    }
    if (await this.count().catch(() => false)) await this.refreshLatest();
    this.look(); // does git ignore the new file?
  }

  private appendIfOn(name: string, data: string, create: boolean): Promise<void> {
    if (this.choice !== 'on') throw new StoppedError();
    return this.append(this.abs(name), data, create);
  }

  /** The size is read last, right before the append. */
  private async mayAppend(current: { name: string; size: number }, bytes: number): Promise<boolean> {
    if (current.size + bytes > CONVERSATION_LIMITS.fileBytes) return false;
    const rel = relOf(current.name);
    if ((await this.git.tracked([rel])).has(rel)) return false;
    return (await this.sizeOf(current.name)) === current.size;
  }

  // ---- reading --------------------------------------------------------------

  /** The newest entries, oldest first, the waiting ones included; empty unless `on`. */
  page(): Promise<{ entries: ConversationEntry[]; more: boolean }> {
    return this.read(CONVERSATION_LIMITS.pageEntries);
  }

  private async read(limit: number): Promise<{ entries: ConversationEntry[]; more: boolean }> {
    for (;;) {
      if (this.choice !== 'on') return { entries: [], more: false };
      const generation = this.generation;
      const result = await this.readOnce(limit);
      if (generation === this.generation) return result;
    }
  }

  private async readOnce(limit: number): Promise<{ entries: ConversationEntry[]; more: boolean }> {
    const found = new Map<string, ConversationEntry>();
    let bytes = 0;
    let more = false;
    /** Takes entries from the newest on; false: the page is full. */
    const take = (entries: readonly ConversationEntry[]): boolean => {
      for (let i = entries.length - 1; i >= 0; i--) {
        const key = keyOf(entries[i]);
        if (found.has(key)) continue;
        const size = Buffer.byteLength(JSON.stringify(entries[i])) + 1;
        const tooBig = size > CONVERSATION_LIMITS.pageBytes;
        if (tooBig || found.size >= limit || bytes + size > CONVERSATION_LIMITS.pageBytes) more = true;
        if (tooBig) continue;
        if (more && (found.size >= limit || bytes + size > CONVERSATION_LIMITS.pageBytes)) return false;
        found.set(key, entries[i]);
        bytes += size;
      }
      return true;
    };
    // the queue first: what it holds may reach a file while the files are read
    let room = take(this.queue.map((p) => p.entry));
    const names = await this.names().catch((err: unknown) => {
      if (err instanceof LinkError) return [];
      throw err;
    });
    for (const name of names.reverse()) {
      if (!room || found.size >= limit) {
        more = true;
        break;
      }
      const content = await this.readBytes(name);
      if (content === 'too-big') more = true;
      else if (content) room = take(parseConversation(content.toString('utf8')));
    }
    return { entries: sorted([...found.values()].reverse()), more };
  }

  private async refreshLatest(): Promise<void> {
    const before = new Set(this.latest);
    const { entries } = await this.read(CONVERSATION_LIMITS.helloEntries).catch(() => ({ entries: [] as ConversationEntry[] }));
    const added = this.latest.filter((e) => !before.has(e)); // while the files were read
    this.latest = this.choice === 'on' ? newest([...entries, ...added], CONVERSATION_LIMITS.helloEntries) : [];
  }

  // ---- deleting -------------------------------------------------------------

  /**
   * Deletes every entry with this id (a question with its answers) from the queue and the files, whatever the choice is.
   * A file left without entries goes. `files`: the changed ones, project-relative. Nothing found: both are empty.
   * StoreError 409 when it cannot tell: the folder is a link, or the id was not found and a file is too large to read.
   * What still waited is gone from the queue also then: it is never written. `before` gets what was found, before a file
   * changes; when it rejects, the files stay as they are and the delete can be tried again.
   */
  remove(id: string, before?: (found: ConversationEntry[]) => Promise<void>): Promise<{ removed: ConversationEntry[]; files: string[] }> {
    const known = this.deleted.has(id);
    this.deleted.add(id); // from now on: an answer that arrives during the delete is not stored
    return this.mutex.run(async () => {
      const removed = new Map<string, ConversationEntry>();
      const files: string[] = [];
      let done = false;
      try {
        for (const p of this.queue) if (p.entry.id === id) removed.set(keyOf(p.entry), p.entry);
        this.queue = this.queue.filter((p) => p.entry.id !== id);
        const tooBig: string[] = [];
        const names = await this.names().catch(refuseLink);
        for (const name of names) {
          const content = await this.readBytes(name);
          if (content === 'too-big') tooBig.push(relOf(name));
          else if (content) for (const e of parseConversation(content.toString('utf8'))) if (e.id === id) removed.set(keyOf(e), e);
        }
        if (!removed.size && tooBig.length) {
          throw new StoreError(409, say`the message was not found, and halugraph does not read ${tooBig.join(', ')}: over ${CONVERSATION_LIMITS.readFileBytes / 1024 / 1024} MB`, 'It may hold the message. Look into the file yourself, or delete all stored messages.');
        }
        await before?.([...removed.values()]);
        for (const name of names) {
          const content = await this.readBytes(name);
          if (content && content !== 'too-big' && (await this.cut(name, content, id))) files.push(relOf(name));
        }
        done = true;
      } finally {
        if (!known && !(done && (removed.size || files.length))) this.deleted.delete(id);
        await this.afterDelete();
      }
      return { removed: [...removed.values()], files };
    });
  }

  /** Deletes every conversation file and what is queued; the folder too when it is then empty. The choice stays. `before` as in `remove`. */
  removeAll(before?: () => Promise<void>): Promise<{ files: string[] }> {
    return this.mutex.run(async () => {
      const files: string[] = [];
      this.queue = [];
      try {
        const names = await this.names(true).catch(refuseLink);
        await before?.();
        for (const name of names) {
          await rmrf(this.abs(name)); // a link: only the link
          files.push(relOf(name));
        }
        await fsp.rmdir(this.dir()).catch(() => undefined); // only when empty
      } finally {
        await this.afterDelete();
      }
      return { files };
    });
  }

  /** Cuts the entries with this id out of one file; false: it has none. Every other byte stays, UTF-8 or not. */
  private async cut(name: string, content: Buffer, id: string): Promise<boolean> {
    const utf8 = content.toString('utf8');
    const encoding = Buffer.from(utf8, 'utf8').equals(content) ? 'utf8' : 'latin1';
    const cut = removeEntries(encoding === 'utf8' ? utf8 : content.toString('latin1'), encoding === 'utf8' ? id : Buffer.from(id, 'utf8').toString('latin1'));
    if (!cut.removed) return false;
    const rest = cut.text.trim();
    if (cut.left === 0 && (rest === '' || rest === CONVERSATION_INTRO.trim())) await rmrf(this.abs(name));
    else await atomicWrite(this.abs(name), Buffer.from(cut.text, encoding));
    if (this.current?.name === name) this.current = null;
    return true;
  }

  private async afterDelete(): Promise<void> {
    this.generation++;
    if (this.problem === 'full') this.problem = undefined;
    this.settle();
    await this.count().catch(() => undefined);
    await this.refreshLatest();
    this.changed();
    this.look();
  }

  // ---- the folder -----------------------------------------------------------

  private dir(): string {
    return path.join(this.root, ...CONVERSATION_DIR.split('/'));
  }

  private abs(name: string): string {
    return path.join(this.dir(), name);
  }

  /** LinkError unless `agents` and `agents/conversation` are real folders or missing. */
  private async folder(): Promise<'ok' | 'missing'> {
    for (const dir of [path.join(this.root, AGENTS_DIR), this.dir()]) {
      const st = await lstat(dir);
      if (!st) return 'missing';
      if (!st.isDirectory()) throw new LinkError();
    }
    return 'ok';
  }

  /** Never creates the project's own folder. */
  private async makeFolder(): Promise<void> {
    for (const dir of [path.join(this.root, AGENTS_DIR), this.dir()]) {
      await fsp.mkdir(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      });
    }
    await this.folder();
  }

  /** The conversation files, oldest first; `links`: also links that have such a name. */
  private async names(links = false): Promise<string[]> {
    if ((await this.folder()) === 'missing') return [];
    const entries = await fsp.readdir(this.dir(), { withFileTypes: true });
    return entries
      .filter((e) => CONVERSATION_FILE_RE.test(e.name) && (e.isFile() || (links && e.isSymbolicLink())))
      .map((e) => e.name)
      .sort();
  }

  /** The size of a regular file, else null. */
  private async sizeOf(name: string): Promise<number | null> {
    const st = await lstat(this.abs(name));
    return st?.isFile() ? st.size : null;
  }

  private async readBytes(name: string): Promise<Buffer | 'too-big' | null> {
    const size = await this.sizeOf(name);
    if (size === null) return null;
    if (size > CONVERSATION_LIMITS.readFileBytes) return 'too-big';
    try {
      return await fsp.readFile(this.abs(name), { flag: fs.constants.O_RDONLY | NO_FOLLOW });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ELOOP') return null; // gone, or a link by now
      throw err;
    }
  }
}

function refuseLink(err: unknown): never {
  if (err instanceof LinkError) throw new StoreError(409, `${CONVERSATION_DIR} is not a normal folder`, say('halugraph does not delete through a link. Look at the folder yourself.'));
  throw err;
}

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Waits for `p`, at most `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

async function lstat(p: string): Promise<fs.Stats | null> {
  try {
    return await fsp.lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

const appendToFile: AppendFn = (file, data, create) =>
  fsp.writeFile(file, data, { flag: create ? 'wx' : fs.constants.O_WRONLY | fs.constants.O_APPEND | NO_FOLLOW });

/** After a refused append: the file as it was. false: it is not (then a new file starts). */
async function cutBack(file: string, size: number): Promise<boolean> {
  try {
    const fh = await fsp.open(file, fs.constants.O_RDWR | NO_FOLLOW);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size < size) return false;
      if (st.size > size) await fh.truncate(size);
      return true;
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

function relOf(name: string): string {
  return `${CONVERSATION_DIR}/${name}`;
}

/** `2026-12-29T10:11:12.345Z` → `20261229-101112-<8 hex>.md`. */
function fileName(at: string): string {
  return `${at.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${randomBytes(4).toString('hex')}.md`;
}

/** The first entries that fit one file; at least one. */
function nextBatch(queue: readonly Pending[]): Pending[] {
  let bytes = CONVERSATION_INTRO.length;
  let n = 0;
  while (n < queue.length && (n === 0 || bytes + queue[n].bytes <= CONVERSATION_LIMITS.fileBytes)) bytes += queue[n++].bytes;
  return queue.slice(0, n);
}

function keyOf(e: ConversationEntry): string {
  return `${e.from} ${e.id}`;
}

function sorted(entries: ConversationEntry[]): ConversationEntry[] {
  return entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** The last `n` by time; for the same kind and id the later one counts. */
function newest(entries: readonly ConversationEntry[], n: number): ConversationEntry[] {
  const byKey = new Map<string, ConversationEntry>();
  for (const e of entries) {
    byKey.delete(keyOf(e));
    byKey.set(keyOf(e), e);
  }
  return sorted([...byKey.values()]).slice(-n);
}
