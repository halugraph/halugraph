/**
 * TaskBoard: the background tasks of one server run (spec §6.6), owned by the AgentBridge. Pure state: the validation,
 * the transition table, the limits and the errors. It queues no events and does no I/O; the bridge does, from what
 * `update` / `end` return.
 *
 *  - *Open* = `running` or `blocked`; *ended* = `done`, `failed`, `cancelled`. At most `MAX_OPEN_TASKS` are open; the
 *    `MAX_ENDED_TASKS` that ended last are kept, an older one is unknown (404).
 *  - A task with a compile ends only through `end` (its compile ended): `update` and `cancel` answer 409 while it is open.
 *  - Repeating what is already so changes nothing (`changed: false`): the same state of an ended task, the same question
 *    of a blocked one, the same running text and progress.
 *  - Titles are one line of at most `MAX_TASK_TITLE` characters, texts at most `MAX_TASK_TEXT`; longer ones are cut with
 *    `…`, never refused.
 *  - *(tracked prompts, spec §6.7)* A record can be `leftOut` of the stored conversation (the bridge decides), or `forgotten`:
 *    the user deleted its stored result, so `list` no longer has it; its agent still finds it by id.
 */
import { randomBytes } from 'node:crypto';
import type { AgentTask, TaskState } from '../shared/types';
import { oneOf, shortLine } from './bridge';
import { StoreError } from './paths';

export const MAX_OPEN_TASKS = 8;
export const MAX_ENDED_TASKS = 20;
export const MAX_TASK_TEXT = 2000;
export const MAX_TASK_TITLE = 120;

export const TASK_KINDS: readonly AgentTask['kind'][] = ['worker', 'workflow'];
export const TASK_STATES: readonly TaskState[] = ['running', 'blocked', 'done', 'failed', 'cancelled'];

/** The states a task ends in. */
export type EndState = Extract<TaskState, 'done' | 'failed' | 'cancelled'>;

export interface TaskRecord {
  task: AgentTask;
  /** The turn (message id) it was started in; never for a task with a compile. */
  turnId?: string;
  /** Its newest `task` event, set by the bridge. */
  eventId?: string;
  /** The user cancelled it (or its compile): every later change is refused as "was cancelled". */
  byUser?: boolean;
  /** Order of ending (1, 2, …): which ended tasks are the newest. */
  ended?: number;
  /** *(tracked prompts)* It follows from something the user left out of the stored conversation. */
  leftOut?: boolean;
  /** … which its agent read in this halugraph terminal. */
  leftOutIn?: string;
  /** *(tracked prompts)* The user deleted its stored result. */
  forgotten?: boolean;
}

/** A checked update. */
export interface TaskChange {
  text: string;
  state: TaskState;
  progress?: number;
}

/** 409: the user cancelled the task or its compile. */
export function taskCancelledError(id: string): StoreError {
  return new StoreError(409, `task ${id} was cancelled`, 'Stop working on it now. A background worker ends its turn; the lead goes on with its loop.');
}

/** 409: the task ended otherwise. */
export function taskEndedError(id: string, state: string): StoreError {
  return new StoreError(409, `task ${id} has already ended (${state})`, 'Nothing more to do. A background worker ends its turn; the lead goes on with its loop.');
}

export function isOpenTask(task: Pick<AgentTask, 'state'>): boolean {
  return task.state === 'running' || task.state === 'blocked';
}

function cutText(text: string): string {
  const chars = [...text.trim()];
  return chars.length > MAX_TASK_TEXT ? `${chars.slice(0, MAX_TASK_TEXT - 1).join('')}…` : chars.join('');
}

export class TaskBoard {
  /** By id; insertion order = the order they started in. */
  private readonly records = new Map<string, TaskRecord>();
  private endings = 0;

  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly random: () => string = () => randomBytes(4).toString('hex'),
  ) {}

  /** Add a running task (checks in the order of the spec's table). */
  start(input: { title?: unknown; kind?: unknown; compileId?: unknown }, turnId?: string): AgentTask {
    const title = typeof input.title === 'string' ? shortLine(input.title, MAX_TASK_TITLE) : '';
    if (!title) throw new StoreError(400, '"title" must be a non-empty string', 'Say in a few words what the task does, e.g. "Compile main".');
    const kind = oneOf(input.kind, TASK_KINDS, 'kind', 'worker');
    const compileId = input.compileId ?? undefined;
    if (compileId !== undefined && (typeof compileId !== 'string' || !compileId.trim())) {
      throw new StoreError(400, '"compileId" must be a non-empty string', 'Pass the compile id from the compile event, or leave it out for a task without a compile.');
    }
    if ([...this.records.values()].filter((r) => isOpenTask(r.task)).length >= MAX_OPEN_TASKS) {
      throw new StoreError(409, `${MAX_OPEN_TASKS} tasks are already open`, 'Wait until one ends, or do this work yourself.');
    }
    const building = compileId === undefined ? undefined : this.openCompileTask();
    if (building) {
      throw new StoreError(409, `task ${building.id} already builds compile ${building.compileId}`, 'Compiles run one at a time. If its agent no longer runs, start another one for the same task.');
    }
    let id: string;
    do id = `task-${this.random()}`;
    while (this.records.has(id));
    const at = this.now().toISOString();
    const task: AgentTask = { id, kind, title, state: 'running', startedAt: at, updatedAt: at };
    if (compileId !== undefined) task.compileId = compileId;
    const record: TaskRecord = { task };
    if (turnId !== undefined && compileId === undefined) record.turnId = turnId;
    this.records.set(id, record);
    return structuredClone(task);
  }

  /** Forget a task (its start failed). */
  drop(id: string): void {
    this.records.delete(id);
  }

  /** The record itself (the bridge keeps the event id on it), or undefined. */
  record(id: string): TaskRecord | undefined {
    return this.records.get(id);
  }

  /** The record, or 404. */
  require(id: string): TaskRecord {
    const record = this.records.get(id);
    if (!record) {
      throw new StoreError(
        404,
        `unknown task ${JSON.stringify(id)}`,
        'halugraph forgets its tasks when it restarts. For a compile: go on and finish it with compile done. Otherwise a background worker ends its turn with its result; the lead goes on with its loop.',
      );
    }
    return record;
  }

  /** Every open task and the ones that ended last, oldest first (copies). */
  list(): AgentTask[] {
    return [...this.records.values()].filter((r) => !r.forgotten).map((r) => structuredClone(r.task));
  }

  /** *(tracked prompts)* Leave open tasks out of the stored conversation: this one, or every one of a turn. */
  leaveOut(which: { id: string; terminal?: string } | { turnId: string }): void {
    for (const record of this.records.values()) {
      const match = 'id' in which ? record.task.id === which.id : record.turnId === which.turnId;
      if (!match || !isOpenTask(record.task)) continue;
      record.leftOut = true;
      if ('id' in which && which.terminal !== undefined) record.leftOutIn = which.terminal;
      if (record.task.compileId === undefined) record.task.stored = false; // a compile task is never stored
    }
  }

  /** *(tracked prompts)* Is a left-out task open? One whose agent's terminal is `gone` does not count. */
  hasOpenLeftOut(gone: (terminal: string) => boolean): boolean {
    return [...this.records.values()].some((r) => r.leftOut === true && isOpenTask(r.task) && !(r.leftOutIn !== undefined && gone(r.leftOutIn)));
  }

  /** The open task that builds a compile (there is at most one), or undefined (a copy). */
  openCompileTask(): AgentTask | undefined {
    for (const { task } of this.records.values()) if (task.compileId !== undefined && isOpenTask(task)) return structuredClone(task);
    return undefined;
  }

  /** Check an agent's update against the task as it is now; throws the refusal, changes nothing. */
  check(id: string, input: { text?: unknown; state?: unknown; progress?: unknown }): TaskChange {
    const { task, byUser } = this.require(id);
    if (typeof input.text !== 'string' || !input.text.trim()) {
      throw new StoreError(400, '"text" must be a non-empty string', 'One plain line: what you did and what comes next; for blocked: the question.');
    }
    const state = oneOf(input.state, TASK_STATES, 'state', 'running');
    const progress = input.progress ?? undefined;
    if (progress !== undefined && !(typeof progress === 'number' && progress >= 0 && progress <= 1)) {
      throw new StoreError(400, '"progress" must be a number between 0 and 1', 'Pass progress as a fraction, e.g. 0.5.');
    }
    if (!isOpenTask(task)) {
      if (state !== task.state) throw byUser ? taskCancelledError(id) : taskEndedError(id, task.state);
    } else if (task.compileId !== undefined && state !== 'running' && state !== 'blocked') {
      throw new StoreError(409, `task ${id} builds compile ${task.compileId}`, `Finish it with compile done for ${task.compileId} (failed when it cannot be built); the task ends with it.`);
    }
    const change: TaskChange = { text: cutText(input.text), state };
    if (progress !== undefined) change.progress = progress;
    return change;
  }

  /** An agent's update. `changed: false`: it was already so. */
  update(id: string, input: { text?: unknown; state?: unknown; progress?: unknown }): { task: AgentTask; changed: boolean } {
    const change = this.check(id, input);
    const record = this.require(id);
    const { task } = record;
    const same =
      !isOpenTask(task) ||
      (task.state === change.state && task.text === change.text && (change.state === 'blocked' || change.progress === undefined || change.progress === task.progress));
    if (same) return { task: structuredClone(task), changed: false };
    if (change.progress !== undefined) task.progress = change.progress;
    if (change.state === 'running' || change.state === 'blocked') {
      task.state = change.state;
      task.text = change.text;
      task.updatedAt = this.now().toISOString();
    } else {
      this.finish(record, change.state, change.text);
    }
    return { task: structuredClone(task), changed: true };
  }

  /** End an open task: its compile ended, or the user cancelled it (`cancelled`). False when it had ended already. */
  end(id: string, state: EndState, text?: string): boolean {
    const record = this.require(id);
    if (!isOpenTask(record.task)) return false;
    if (state === 'cancelled') record.byUser = true;
    this.finish(record, state, text === undefined ? undefined : cutText(text));
    return true;
  }

  /** 409 when the user must cancel the compile instead. */
  assertCancellable(id: string): void {
    const { task } = this.require(id);
    if (isOpenTask(task) && task.compileId !== undefined) {
      throw new StoreError(409, `task ${id} builds compile ${task.compileId}`, `Cancel compile ${task.compileId} instead.`);
    }
  }

  private finish(record: TaskRecord, state: EndState, text: string | undefined): void {
    const { task } = record;
    const at = this.now().toISOString();
    task.state = state;
    if (text) task.text = text;
    else delete task.text; // an ended task's text is its result, not its last update
    task.updatedAt = at;
    task.finishedAt = at;
    record.ended = ++this.endings;
    const ended = [...this.records.values()].filter((r) => r.ended !== undefined).sort((a, b) => a.ended! - b.ended!);
    for (const old of ended.slice(0, Math.max(0, ended.length - MAX_ENDED_TASKS))) this.records.delete(old.task.id);
  }
}
