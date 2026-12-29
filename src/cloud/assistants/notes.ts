/**
 * The last note (spec §13.19): how a project was doing when the gateway last looked, so that an assistant can answer while the workspace
 * is asleep. One file per user, `data_dir/gateway/assistants/notes/<user id>.json` (0600), by the projects' ids. It holds project text,
 * so it exists only for users with a connected assistant, holds nothing the user keeps out of the project's files, and never gets
 * into a log.
 *
 * All work on one user's file runs one after the other, and whether the user still has an assistant is looked at inside that queue: the
 * last connection's end (`drop`) therefore also takes away what a note under way still writes.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensurePrivateDir, errCode, KeyedMutex, readIfExists, removeIfExists, writeFileAtomic } from '../auth/files';
import type { Clock } from '../contracts';
import type { Agent, Brief, Build, Message, Question, Reply } from './project';

export const NOTE_MAX_AGE_MS = 7 * 24 * 3_600_000;
export const NOTE_MAX_BYTES = 4 * 1024;
export const NOTES_MAX_PROJECTS = 20;
const FILE_RE = /^([1-9]\d{0,15})\.json$/;

export interface Note {
  at: number;
  agent: Pick<Agent, 'state' | 'name'>;
  messages: Message[];
  reply?: Omit<Reply, 'leftOut'>;
  question?: Omit<Question, 'leftOut'>;
  build: Build | null;
  problems: number;
  unsaved: boolean;
  /** A reply or a question is missing here on the user's wish. */
  leftOut?: true;
}

/** Whether the message still waits for something. */
export const isOpen = (m: Message): boolean => m.state !== 'done' && m.state !== 'lost';

/** Nobody said anything since the project was opened. */
const isSilent = (n: Note): boolean => n.messages.length === 0 && !n.reply && !n.question && !n.leftOut;

export function noteOf(b: Brief, now: number): Note {
  const [reply, question] = [b.replies.at(-1), b.questions[0]];
  const note: Note = {
    at: now,
    agent: { state: b.agent.state, ...(b.agent.name === undefined ? {} : { name: b.agent.name }) },
    messages: b.messages,
    ...(reply && !reply.leftOut ? { reply } : {}),
    ...(question && !question.leftOut ? { question } : {}),
    build: b.build,
    problems: b.problems,
    unsaved: b.unsaved,
    ...(reply?.leftOut || question?.leftOut ? { leftOut: true as const } : {}),
  };
  // texts of 600 characters fit, unless they are of a script with long characters
  for (const drop of ['reply', 'question'] as const) if (Buffer.byteLength(JSON.stringify(note)) > NOTE_MAX_BYTES) delete note[drop];
  return note;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): boolean => isObj(v) && typeof v.id === 'string' && typeof v.text === 'string';
/** We wrote it ourselves; this catches a damaged or a newer file. */
function isNote(v: unknown): v is Note {
  if (!isObj(v) || typeof v.at !== 'number' || !isObj(v.agent) || !Array.isArray(v.messages) || !v.messages.every((m) => isObj(m) && typeof m.id === 'string')) return false;
  return (v.reply === undefined || isText(v.reply)) && (v.question === undefined || (isText(v.question) && Array.isArray((v.question as { choices?: unknown }).choices))) && (v.build === null || isObj(v.build));
}

export interface NotesOptions {
  dataDir: string;
  clock: Clock;
  log: (line: string) => void;
  /** Whether the user has a connected assistant now. */
  connected(userId: number): boolean;
}
export type Notes = ReturnType<typeof createNotes>;

export function createNotes(o: NotesOptions) {
  const dir = path.join(o.dataDir, 'gateway', 'assistants', 'notes');
  const fileOf = (userId: number) => path.join(dir, `${userId}.json`);
  const locks = new KeyedMutex();
  type All = Record<string, Note>;

  async function load(userId: number): Promise<All> {
    let all: unknown;
    try {
      all = (JSON.parse(((await readIfExists(fileOf(userId))) ?? Buffer.from('{}')).toString('utf8')) as { projects?: unknown }).projects;
    } catch {
      // damaged: the next note replaces it
    }
    const now = o.clock.now();
    return Object.fromEntries(Object.entries(isObj(all) ? all : {}).filter((e): e is [string, Note] => isNote(e[1]) && now - e[1].at < NOTE_MAX_AGE_MS));
  }
  async function store(userId: number, all: All): Promise<void> {
    const newest = Object.entries(all)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, NOTES_MAX_PROJECTS);
    if (newest.length === 0) return void (await removeIfExists(fileOf(userId)));
    await ensurePrivateDir(dir);
    await writeFileAtomic(fileOf(userId), JSON.stringify({ schema: 1, projects: Object.fromEntries(newest) }) + '\n');
  }

  return {
    /** Remember; one that is silent keeps what was said before (the builds are on disk and always known). A failure is logged and costs only the note. */
    save(userId: number, projectId: string, note: Note): Promise<void> {
      return locks
        .run(userId.toString(), async () => {
          if (!o.connected(userId)) return;
          const all = await load(userId);
          const old = all[projectId];
          await store(userId, { ...all, [projectId]: old && isSilent(note) ? { ...old, build: note.build, problems: note.problems, unsaved: note.unsaved } : note });
          if (!o.connected(userId)) await removeIfExists(fileOf(userId));
        })
        .catch((e: unknown) => o.log(`assistants: a note for user ${userId} could not be written: ${errCode(e) ?? 'failed'}`));
    },

    /** The user's notes by project id; none when they cannot be read. */
    of(userId: number): Promise<All> {
      return locks.run(userId.toString(), async () => (o.connected(userId) ? load(userId) : {})).catch(() => ({}));
    },

    /** Delete all of a user's; `tidy` tries again when it fails. */
    drop(userId: number): Promise<void> {
      return locks
        .run(userId.toString(), async () => {
          if (!o.connected(userId)) await removeIfExists(fileOf(userId));
        })
        .catch((e: unknown) => o.log(`assistants: the notes of user ${userId} could not be removed, retrying: ${errCode(e) ?? 'failed'}`));
    },

    /**
     * Remove what is too old, belongs to nobody or to a project that is gone. `projectsOf`: the ids a user has; null: nobody can tell now.
     * → the users with a note.
     */
    async tidy(projectsOf: (userId: number) => Promise<ReadonlySet<string> | null>): Promise<number[]> {
      const names = await fsp.readdir(dir).catch(() => [] as string[]);
      const users = names.flatMap((n) => FILE_RE.exec(n)?.[1] ?? []).map(Number);
      for (const userId of users) {
        const known = await projectsOf(userId);
        await locks
          .run(userId.toString(), async () => {
            if (!o.connected(userId)) return void (await removeIfExists(fileOf(userId)));
            const text = await readIfExists(fileOf(userId));
            const all = await load(userId);
            const left = Object.fromEntries(Object.entries(all).filter(([id]) => known === null || known.has(id)));
            const had = Object.keys((JSON.parse(text?.toString('utf8') ?? '{}') as { projects?: object }).projects ?? {}).length;
            if (text !== null && Object.keys(left).length !== had) await store(userId, left);
          })
          .catch(async (e: unknown) => {
            o.log(`assistants: the notes of user ${userId} could not be tidied: ${errCode(e) ?? 'damaged'}`);
            if (e instanceof SyntaxError) await removeIfExists(fileOf(userId)).catch(() => undefined);
          });
      }
      return users.filter(o.connected);
    },
  };
}
