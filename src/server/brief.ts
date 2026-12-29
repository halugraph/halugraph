/**
 * The brief (spec §13.19): what the user's own assistant needs to say how a project is doing, small and bounded. It reads the
 * bridge and the compiles, takes nothing from the agent's queue and is no sign of an agent.
 *
 *  - **News.** Each look compares what counts as news with the look before and gives what differs the next number; the cursor
 *    is the id of this run and the newest number. So any number of readers share one table, and nothing is kept per reader.
 *    News: a reply, a question that opened or closed, a message's state, a build's state, an agent that came or went. Not
 *    news: progress, an agent that only waits again.
 *  - **Waiting** looks again every `LOOK_MS`; there is no listener that a lost connection could leave behind.
 *  - **Size.** Every list and text has its limit (`BRIEF_LIMITS`); while the whole is still too large, texts are cut shorter.
 */
import { randomBytes } from 'node:crypto';
import { BRIEF_API, BRIEF_LIMITS, type BriefBuild, type BriefItemResponse, type BriefMessage, type BriefQuestion, type BriefReply, type BriefResponse } from '../shared/api';
import type { CompileRecord, DialogEntry, NotificationEntry } from '../shared/types';
import type { AgentBridge, BriefSource } from './bridge';
import { StoreError } from './paths';

/** An agent that neither waits nor asks and sent nothing for this long is `quiet`. */
export const QUIET_MS = 5 * 60_000;
export const LOOK_MS = 250;
/** Titles the client and the MCP tools give a dialog without one: they say nothing. */
const NO_TITLES: ReadonlySet<string> = new Set(['Question from the agent', 'Message from the agent']);

export interface BriefDeps {
  bridge: AgentBridge;
  compiles: { list(): CompileRecord[] };
  /** What is read once for each answer: the project's name, its errors, git, the open windows. */
  facts(): Promise<Pick<BriefResponse, 'project' | 'problems' | 'unsaved' | 'pageOpen'>>;
  now?: () => number;
}

export interface Brief {
  read(opts: { since?: string; waitMs?: number; alive?: () => boolean }): Promise<BriefResponse>;
  /** One reply or question with its longer text, or 404. */
  item(id: string): BriefItemResponse;
}

interface Look {
  source: BriefSource;
  build: CompileRecord | undefined;
}

const isActive = (r: CompileRecord): boolean => r.state === 'queued' || r.state === 'running';
const isReply = (d: DialogEntry): boolean => d.source === 'agent' && d.kind === 'say';
const isQuestion = (d: DialogEntry): boolean => d.source === 'agent' && d.kind !== 'say';

/** At most `max` characters without control characters other than tab and newline; a longer text ends in `…`. */
function cutText(text: string, max: number): { text: string; cut: boolean } {
  const chars = [
    ...text
      .slice(0, 4 * max + 4)
      .replace(/(?![\t\n])\p{Cc}/gu, '')
      .replace(/\p{Cs}/gu, '\ufffd')
      .trim(),
  ];
  if (chars.length <= max && text.length <= 4 * max + 4) return { text: chars.join(''), cut: false };
  return { text: `${chars.slice(0, max - 1).join('')}…`, cut: true };
}

/** Title and text of a reply or a question; a text that is missing is the title. `cut`: one of them is longer. An item (a `max` above the brief's) has as much of the title. */
function texts(title: string | undefined, body: string, max: number): { title?: string; text: string; cut: boolean } {
  const named = title !== undefined && title.trim() !== '' && !NO_TITLES.has(title.trim()) ? title : undefined;
  if (body.trim() === '') return cutText(title ?? '', max);
  const text = cutText(body, max);
  if (named === undefined) return text;
  const head = cutText(named, max > BRIEF_LIMITS.text ? max : BRIEF_LIMITS.title);
  return { title: head.text, text: text.text, cut: text.cut || head.cut };
}

function noticeReply(n: NotificationEntry, max: number): BriefReply {
  return {
    id: n.id,
    ...(n.messageId === undefined ? {} : { to: n.messageId }),
    at: n.createdAt,
    ...texts(n.title, n.message, max),
    ...(n.level === 'warning' || n.level === 'error' ? { level: n.level } : {}),
    ...(n.stored === false ? { leftOut: true as const } : {}),
  };
}

function dialogReply(d: DialogEntry, max: number): BriefReply {
  return { id: d.id, ...(d.messageId === undefined ? {} : { to: d.messageId }), at: d.createdAt, ...texts(d.title, d.markdown, max), ...(d.stored === false ? { leftOut: true as const } : {}) };
}

function question(d: DialogEntry, max: number): BriefQuestion {
  const choices = d.actions.filter((a) => [...a.slice(0, 2 * BRIEF_LIMITS.choice + 2)].length <= BRIEF_LIMITS.choice).slice(0, BRIEF_LIMITS.choices);
  return {
    ...dialogReply(d, max),
    choices,
    ...(choices.length < d.actions.length ? { moreChoices: d.actions.length - choices.length } : {}),
    takesText: Boolean(d.input),
    pageOnly: d.pageOnly === true,
  };
}

/** The newest `max`, those that came through an assistant before others; oldest first. */
function newestMessages(all: BriefSource['messages'], max: number): BriefMessage[] {
  const chosen = new Set([...all.filter((m) => m.via).reverse(), ...all.filter((m) => !m.via).reverse()].slice(0, max));
  return all.filter((m) => chosen.has(m)).map((m) => structuredClone(m));
}

export function createBrief(deps: BriefDeps): Brief {
  const { bridge, compiles } = deps;
  const now = deps.now ?? Date.now;
  const run = randomBytes(4).toString('hex');
  let newest = 0;
  /** What was news at the last look: its state then and the number it got. */
  let seen = new Map<string, { state: string; at: number }>();

  const look = (): Look => {
    const records = compiles.list();
    const active = new Set(records.filter(isActive).map((r) => r.id));
    const source = bridge.briefSource((id) => active.has(id));
    // newest first, and the oldest queued one is built next
    const build = records.find((r) => r.state === 'running') ?? records.findLast((r) => r.state === 'queued') ?? records[0];
    const states = new Map<string, string>([['agent', String(source.agent.connected || source.busy)]]);
    if (build) states.set('build', `${build.id} ${build.state}`);
    for (const m of source.messages) states.set(m.id, m.state);
    for (const n of source.notifications) if (n.source === 'agent') states.set(n.id, '');
    for (const d of source.dialogs) if (d.source === 'agent') states.set(d.id, isReply(d) ? '' : d.state);
    const next: typeof seen = new Map();
    let changed = false;
    for (const [key, state] of states) {
      const before = seen.get(key);
      if (before?.state !== state) changed = true;
      next.set(key, before?.state === state ? before : { state, at: newest + 1 });
    }
    if (changed) newest++;
    seen = next;
    return { source, build };
  };

  const agentOf = ({ agent, busy, asking }: BriefSource): BriefResponse['agent'] => {
    const name = agent.name === undefined ? {} : { name: cutText(agent.name, BRIEF_LIMITS.choice).text };
    if (agent.waiting) return { state: 'waiting', ...name, quietMinutes: 0 };
    if (!agent.connected && !busy) return { state: 'none', ...name, quietMinutes: 0 };
    const silent = asking || agent.lastSeen === undefined ? 0 : now() - Date.parse(agent.lastSeen);
    return silent >= QUIET_MS ? { state: 'quiet', ...name, quietMinutes: Math.floor(silent / 60_000) } : { state: 'working', ...name, quietMinutes: 0 };
  };

  const buildOf = (r: CompileRecord, max: number): BriefBuild => {
    const to = bridge.messageOfCompile(r.id);
    const note = cutText((isActive(r) ? r.progress?.text : r.summary) ?? '', max).text;
    return {
      id: r.id,
      state: r.state,
      graph: cutText(r.graph, BRIEF_LIMITS.title).text,
      ...(to === undefined ? {} : { to }),
      ...(isActive(r) && r.progress?.value !== undefined ? { progress: r.progress.value } : {}),
      ...(note ? { note } : {}),
      requestedAt: r.requestedAt,
      ...(r.finishedAt === undefined ? {} : { finishedAt: r.finishedAt }),
    };
  };

  return {
    async read({ since, waitMs = 0, alive = () => true }) {
      look();
      const m = since ? /^([0-9a-f]{8})\.(\d{1,15})$/.exec(since) : null;
      const known = m !== null && m[1] === run && Number(m[2]) <= newest;
      const reset = Boolean(since) && !known;
      const from = known ? Number(m[2]) : 0;
      if (!reset) {
        const start = known ? from : newest;
        const end = now() + Math.min(waitMs, BRIEF_LIMITS.wait * 1000);
        while (newest <= start && now() < end && alive() && !bridge.closed) {
          await new Promise((r) => setTimeout(r, Math.min(LOOK_MS, Math.max(1, end - now()))));
          look();
        }
      }
      const facts = await deps.facts();
      // again, and from here on without a pause: another reader's look must not move the cursor past what this answer shows
      const { source, build } = look();
      const isNew = (id: string): boolean => (seen.get(id)?.at ?? 0) > from;
      const notices = source.notifications.filter((n) => n.source === 'agent' && isNew(n.id));
      const said = source.dialogs.filter((d) => isReply(d) && isNew(d.id));
      const replies = [...notices.map((n) => ({ at: n.createdAt, make: (max: number) => noticeReply(n, max) })), ...said.map((d) => ({ at: d.createdAt, make: (max: number) => dialogReply(d, max) }))]
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      const open = source.dialogs.filter((d) => isQuestion(d) && d.state === 'open');
      const make = (max: number): BriefResponse => ({
        api: BRIEF_API,
        ...facts,
        project: cutText(facts.project, BRIEF_LIMITS.title).text,
        agent: agentOf(source),
        messages: newestMessages(source.messages, BRIEF_LIMITS.messages),
        replies: replies.slice(-BRIEF_LIMITS.replies).map((r) => r.make(max)),
        moreReplies: Math.max(0, replies.length - BRIEF_LIMITS.replies),
        questions: open.slice(0, BRIEF_LIMITS.questions).map((d) => question(d, max)),
        moreQuestions: Math.max(0, open.length - BRIEF_LIMITS.questions),
        build: build ? buildOf(build, max) : null,
        cursor: `${run}.${newest}`,
        changed: newest > from,
        ...(reset ? { reset: true as const } : {}),
      });
      let max: number = BRIEF_LIMITS.text;
      let answer = make(max);
      while (max > 20 && Buffer.byteLength(JSON.stringify(answer)) > BRIEF_LIMITS.bytes) answer = make((max = Math.floor(max / 2)));
      return answer;
    },

    item(id) {
      const { notifications, dialogs } = bridge.briefSource(() => false);
      const notice = notifications.find((n) => n.id === id && n.source === 'agent');
      if (notice) return { api: BRIEF_API, item: { kind: 'reply', ...noticeReply(notice, BRIEF_LIMITS.itemText) } };
      const dialog = dialogs.find((d) => d.id === id && d.source === 'agent');
      if (!dialog) throw new StoreError(404, `unknown reply or question ${JSON.stringify(id.slice(0, 80))}`, 'The ids come from GET /api/brief; halugraph forgets old ones.', 'unknown-item');
      if (isReply(dialog)) return { api: BRIEF_API, item: { kind: 'reply', ...dialogReply(dialog, BRIEF_LIMITS.itemText) } };
      return { api: BRIEF_API, item: { kind: 'question', state: dialog.state, ...question(dialog, BRIEF_LIMITS.itemText) } };
    },
  };
}
