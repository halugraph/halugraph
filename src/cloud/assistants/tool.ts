/**
 * What a tool of an assistant is (spec §13.19 Tools), and what it may use. The tools themselves: `tools.ts` (the list, `ws_projects`),
 * `reading.ts`, `working.ts`.
 */
import type { ObjectSchema } from '../../server/mcp/schema';
import { OFFERED_AI_NAMES, OFFERED_AIS } from '../../shared/offeredAgents';
import type { AssistantScope } from '../../shared/cloudApi';
import { siteAi, siteOffer } from '../brandAgents';
import type { CloudConfig, GatewayDeps, ProjectRecord, UserProfile } from '../contracts';
import { siteBrand } from '../siteBrand';
import type { Follower } from './follow';
import type { Notes } from './notes';
import type { Openings } from './openings';
import type { ProjectClient } from './project';
import { list } from './text';

export const SPEECH_MAX_CHARS = 500;
export const DATA_MAX_BYTES = 6 * 1024;
/** Projects an answer names when it is not clear which one is meant. */
export const NAMED_PROJECTS = 5;

export interface ToolResult {
  speech: string;
  data?: unknown;
  isError?: boolean;
  /** Instead of `DATA_MAX_BYTES`. */
  maxData?: number;
}

/** The connection, its user or its scope is gone, or the call is over: whatever was about to happen does not. */
export class AccessEnded extends Error {
  constructor() {
    super('the access ended');
    this.name = 'AccessEnded';
  }
}

/** A tool cannot do it; the message is said to the user as it is. */
export class Refusal extends Error {
  constructor(
    readonly speech: string,
    readonly data?: unknown,
  ) {
    super(speech);
    this.name = 'Refusal';
  }
}

/**
 * The user as they are now, if this connection may still act for them, else `AccessEnded`. Called right before every effect; the caller
 * awaits nothing between the answer and the effect.
 */
export type Guard = () => Promise<UserProfile>;

export interface ToolContext {
  user: UserProfile;
  deps: Pick<GatewayDeps, 'config' | 'workspaces' | 'clock' | 'rate' | 'audit' | 'log'>;
  /** Our name of the assistant. */
  via: string;
  /** `connection <id> <client>`, for the audit log. */
  connection: string;
  ip: string;
  requestId: string;
  /** Fires when the assistant hung up or the call has lasted too long. */
  signal: AbortSignal;
  guard: Guard;
  /** The same without `signal`, for what goes on after the call. */
  lastingGuard: Guard;
  projects: ProjectClient;
  notes: Notes;
  openings: Openings;
  told: Tellings;
  follow: Follower;
  /** Whether this connection may open projects and pass on wishes (`projects:work`). */
  mayWork: boolean;
}

export interface AssistantTool {
  name: string;
  title: string;
  description: string;
  inputSchema: ObjectSchema;
  scope: AssistantScope;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  run(args: Record<string, unknown>, c: ToolContext): ToolResult | Promise<ToolResult>;
}

/** What a name is compared by: letters and digits, lower case. "Space Jump" finds "space-jump". */
export const plain = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export type Picked = { project: ProjectRecord } | { refusal: ToolResult };

const newest = (a: ProjectRecord, b: ProjectRecord): number => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt > b.createdAt ? -1 : 1);

/** The project a name means (spec §13.19 Which project). `whole`: a beginning is not enough. */
export function pickProject(user: Pick<UserProfile, 'projects'>, name: string | undefined, whole: boolean): Picked {
  const all = Object.values(user.projects).sort(newest);
  const refuse = (say: string, of: readonly ProjectRecord[]): Picked => {
    const names = of.slice(0, NAMED_PROJECTS).map((p) => p.slug);
    return { refusal: { speech: names.length === 0 ? say : `${say} ${list(names, of.length - names.length, 'or')}?`, data: { choices: names, more: of.length - names.length }, isError: true } };
  };
  if (all.length === 0) return refuse('There are no projects yet.', []);
  if (name === undefined) return all.length === 1 ? { project: all[0] } : refuse('Which project do you mean:', all);
  const exact = all.filter((p) => p.slug === name.trim());
  if (exact.length === 1) return { project: exact[0] };
  const wanted = plain(name);
  const same = all.filter((p) => plain(p.slug) === wanted);
  if (same.length === 1) return { project: same[0] };
  if (same.length > 1) return refuse('More than one project is called that. Do you mean', same);
  const begins = wanted === '' ? [] : all.filter((p) => plain(p.slug).startsWith(wanted));
  if (begins.length === 1 && !whole) return { project: begins[0] };
  if (begins.length > 0) return refuse(whole ? 'I need the whole name. Do you mean' : 'More than one project begins like that. Do you mean', begins);
  const near = wanted === '' ? [] : all.filter((p) => plain(p.slug).includes(wanted));
  return refuse('There is no project with that name. Do you mean', near.length > 0 ? near : all);
}

/** The AIs a user may start here, in the site's order (spec §13.18); the site's own only while it pays for one. */
export function offeredAgents(config: CloudConfig): string[] {
  const { brand } = siteBrand(config);
  const paid = (siteAi(config)?.dailyBudgetMicroUsd ?? 0) > 0;
  return (siteOffer(config) ?? OFFERED_AIS).flatMap((a) => (a === 'site' ? (paid ? [brand.aiName] : []) : [OFFERED_AI_NAMES[a]]));
}

export type WorkspaceWord = 'running' | 'starting' | 'asleep' | 'failed';
export function workspaceWord(c: Pick<ToolContext, 'deps' | 'user'>): WorkspaceWord {
  const { status } = c.deps.workspaces.status(c.user.id);
  return status === 'running' || status === 'starting' || status === 'failed' ? status : 'asleep';
}

/** How long the same text to the same project, or the same answer, counts as said twice by mistake. */
export const REPEAT_MS = 2 * 60_000;

/** What became of something said. A change is a new object, so whoever asked a project meanwhile sees that its answer may be older. */
export type Told =
  /** On its way; `over` settles when it is known. */
  | { state: 'going'; over: Promise<void> }
  /** `run`: of the project server that took it. `what`: the choice of an answer, `text`: its words. */
  | { state: 'told'; id?: string; run?: string; what?: string; text?: string }
  /** It went out and no answer came. `known`: the messages the project had before. */
  | { state: 'unsure'; run: string; known: readonly string[] };

/** What was said to a project in the last two minutes, by a key the caller makes; keys of one project begin the same. */
export interface Tellings {
  get(key: string): Told | undefined;
  /** Reserve the key, whatever is there. The function returned says what became of it; undefined: it was not said after all. */
  begin(key: string): (now: Told | undefined) => void;
  set(key: string, now: Told): void;
  /** How many of these are on their way, or nobody can tell about. */
  underWay(prefix: string): number;
}
export function createTellings(now: () => number): Tellings {
  const all = new Map<string, { at: number; told: Told }>();
  const get = (key: string): Told | undefined => {
    const e = all.get(key);
    return e && now() - e.at < REPEAT_MS ? e.told : undefined;
  };
  return {
    get,
    begin(key) {
      for (const [k, e] of all) if (now() - e.at >= REPEAT_MS) all.delete(k);
      let over!: () => void;
      const going: Told = { state: 'going', over: new Promise<void>((r) => (over = r)) };
      all.set(key, { at: now(), told: going });
      return (told) => {
        // a later one with the same key has the word
        if (all.get(key)?.told === going) {
          if (told) all.set(key, { at: all.get(key)!.at, told });
          else all.delete(key);
        }
        over();
      };
    },
    set: (key, told) => void all.set(key, { at: now(), told }),
    underWay: (prefix) => [...all.keys()].filter((k) => k.startsWith(prefix) && (get(k)?.state ?? 'told') !== 'told').length,
  };
}
