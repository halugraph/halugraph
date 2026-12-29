/**
 * The tools an assistant gets (spec §13.19 Tools). Now one: `ws_projects`, every project of the user, running or not. No tool deletes,
 * renames or empties anything, in any later step either; tools.test.ts holds the complete list of names.
 *
 * A result is two text blocks and no `structuredContent` (not every assistant supports it): the first to be spoken — one or two
 * sentences, no ids, links or Markdown —, the second JSON for the assistant.
 *
 * **Paging.** Running projects come first, then the others, newest first. The cursor carries which ones were running when the list began
 * and the last project shown after them; the order of the rest never depends on what runs, so a project that starts or stops while the
 * assistant turns pages is neither skipped nor shown twice. Reading starts nothing and is no activity.
 */
import type { ObjectSchema } from '../../server/mcp/schema';
import { OFFERED_AI_NAMES, OFFERED_AIS } from '../../shared/offeredAgents';
import type { AssistantScope } from '../../shared/cloudApi';
import { siteAi, siteOffer } from '../brandAgents';
import type { CloudConfig, GatewayDeps, ProjectRecord, UserProfile } from '../contracts';
import { siteBrand } from '../siteBrand';

export const PAGE_SIZE = 20;
export const SPEECH_MAX_CHARS = 500;
export const DATA_MAX_BYTES = 6 * 1024;
export const SEARCH_MAX_CHARS = 100;
const CURSOR_MAX_CHARS = 4096;
/** Names a sentence lists before "and N more". */
const SPOKEN_NAMES = 5;

export interface ToolResult {
  speech: string;
  data?: unknown;
  isError?: boolean;
}

export interface ToolContext {
  user: UserProfile;
  deps: Pick<GatewayDeps, 'config' | 'workspaces'>;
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
const plain = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

interface Cursor {
  /** The search it belongs to. */
  s: string;
  /** Ids of the projects that ran when the list began (all of them were on the first page). */
  r: string[];
  /** The last project shown after those: [created, id]; null: none yet. */
  a: [string, string] | null;
}

const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify([c.s, c.r, c.a])).toString('base64url');
function decodeCursor(raw: string): Cursor | null {
  if (raw.length > CURSOR_MAX_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(v) || v.length !== 3) return null;
  const [s, r, a] = v as unknown[];
  const isStrings = (x: unknown): x is string[] => Array.isArray(x) && x.every((y) => typeof y === 'string');
  if (typeof s !== 'string' || !isStrings(r) || r.length > PAGE_SIZE || !(a === null || (isStrings(a) && a.length === 2))) return null;
  return { s, r, a: a as Cursor['a'] };
}

/** Newest first; the id decides between equals. */
const order = (a: [string, string], b: [string, string]): number => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] > b[0] ? -1 : 1);
const keyOf = (p: ProjectRecord): [string, string] => [p.createdAt, p.id];

export interface ProjectsPage {
  shown: { name: string; running: boolean }[];
  /** How many match in all. */
  total: number;
  /** How many follow. */
  more: number;
  cursor?: string;
}

/** One page of `projects`; null: the cursor is not one of ours, or belongs to another search. */
export function projectsPage(projects: readonly ProjectRecord[], isRunning: (p: ProjectRecord) => boolean, o: { search?: string; cursor?: string } = {}): ProjectsPage | null {
  const search = (o.search ?? '').trim().toLowerCase();
  const wanted = plain(search);
  const from = o.cursor === undefined ? null : decodeCursor(o.cursor);
  if (o.cursor !== undefined && (from === null || (o.search !== undefined && from.s !== search))) return null;
  const term = from ? from.s : search;
  const termPlain = from ? plain(from.s) : wanted;
  const matches = projects
    .filter((p) => term === '' || (termPlain === '' ? p.slug.toLowerCase().includes(term) : plain(p.slug).includes(termPlain)))
    .sort((a, b) => order(keyOf(a), keyOf(b)));
  const first = from ? new Set(from.r) : new Set(matches.filter(isRunning).slice(0, PAGE_SIZE).map((p) => p.id));
  const rest = matches.filter((p) => !first.has(p.id) && (from?.a ? order(keyOf(p), from.a) > 0 : true));
  const queue = from ? rest : [...matches.filter((p) => first.has(p.id)), ...rest];
  const page = queue.slice(0, PAGE_SIZE);
  const more = queue.length - page.length;
  const last = page.filter((p) => !first.has(p.id)).at(-1);
  return {
    shown: page.map((p) => ({ name: p.slug, running: isRunning(p) })),
    total: matches.length,
    more,
    ...(more > 0 ? { cursor: encodeCursor({ s: term, r: [...first], a: last ? keyOf(last) : (from?.a ?? null) }) } : {}),
  };
}

/** The AIs a user may start here, in the site's order (spec §13.18); the site's own only while it pays for one. */
export function offeredAgents(config: CloudConfig): string[] {
  const { brand } = siteBrand(config);
  const paid = (siteAi(config)?.dailyBudgetMicroUsd ?? 0) > 0;
  return (siteOffer(config) ?? OFFERED_AIS).flatMap((a) => (a === 'site' ? (paid ? [brand.aiName] : []) : [OFFERED_AI_NAMES[a]]));
}

const WORKSPACE_WORDS = { running: 'running', starting: 'starting', asleep: 'asleep', failed: 'not working right now' } as const;

function list(names: string[], left: number): string {
  const parts = left > 0 ? [...names, `${left} more`] : names;
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

const wsProjects: AssistantTool = {
  name: 'ws_projects',
  title: 'List projects',
  description:
    "Lists the user's projects, running or not, and says whether their workspace is running. At most 20 at a time: pass the cursor of an answer to get the next ones, or a part of the name as search. Starts and changes nothing.",
  inputSchema: {
    type: 'object',
    properties: {
      search: { type: 'string', description: 'Only projects whose name contains this. Case, spaces and hyphens do not matter.' },
      cursor: { type: 'string', description: 'The cursor of the previous answer, for the next projects.' },
    },
    additionalProperties: false,
  },
  scope: 'projects:read',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run(args, { user, deps }) {
    const search = typeof args.search === 'string' ? args.search : undefined;
    const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
    if (search !== undefined && search.length > SEARCH_MAX_CHARS) return { speech: 'That search is too long. Use a part of the name.', isError: true };
    const status = deps.workspaces.status(user.id).status;
    const workspace = status === 'running' || status === 'starting' || status === 'failed' ? status : 'asleep';
    const page = projectsPage(Object.values(user.projects), (p) => deps.workspaces.peekProject(user.id, p.slug) !== null, { ...(search === undefined ? {} : { search }), ...(cursor === undefined ? {} : { cursor }) });
    if (!page) return { speech: 'That place in the list is not known any more. Ask for the projects again without a cursor.', isError: true };

    const spoken = page.shown.slice(0, SPOKEN_NAMES).map((p) => p.name);
    const left = page.shown.length - spoken.length + page.more;
    const searched = search !== undefined && search.trim() !== '';
    const count = (n: number) => `${n} project${n === 1 ? '' : 's'}`;
    const running = page.shown.filter((p) => p.running).map((p) => p.name);
    let speech: string;
    if (page.shown.length === 0) speech = cursor !== undefined ? 'There are no more projects.' : searched ? 'No project has that in its name.' : 'There are no projects yet.';
    else if (cursor !== undefined) speech = `The next projects are ${list(spoken, left)}.`;
    else speech = `${searched ? `${count(page.total)} found` : `You have ${count(page.total)}`}: ${list(spoken, left)}.`;
    if (cursor === undefined) speech += running.length > 0 ? ` Running now: ${list(running.slice(0, SPOKEN_NAMES), running.length - Math.min(running.length, SPOKEN_NAMES))}.` : ` Your workspace is ${WORKSPACE_WORDS[workspace]}.`;
    return {
      speech,
      data: { workspace, projects: page.shown, more: page.more, ...(page.cursor === undefined ? {} : { cursor: page.cursor }), offered_agents: offeredAgents(deps.config) },
    };
  },
};

export const ASSISTANT_TOOLS: readonly AssistantTool[] = [wsProjects];
