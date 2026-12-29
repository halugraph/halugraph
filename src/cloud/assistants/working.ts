/**
 * `ws_open`, `ws_send` and `ws_answer` (spec §13.19 Tools): what an assistant may set in motion. The order of a message or an answer is
 * always the same: is the project server new enough, may the user send that much, the audit line, the guard, and with nothing awaited in
 * between the request itself. A request that went out is never taken back, also when the assistant hangs up.
 */
import { createHash } from 'node:crypto';
import type { AuditEntry } from '../../shared/cloudApi';
import type { ProjectRecord, ProjectTarget, UserProfile } from '../contracts';
import { choiceWord, isItemId, ProjectProblem, type Brief } from './project';
import { problemWords } from './reading';
import { count, list, speak, spoken, type Said } from './text';
import { offeredAgents, pickProject, Refusal, SPEECH_MAX_CHARS, workspaceWord, type AssistantTool, type Told, type ToolContext, type ToolResult } from './tool';

export const TEXT_MAX_CHARS = 4000;
export const ANSWER_TEXT_MAX_CHARS = 2000;
export const OPEN_WAIT_MS = 15_000;

const offered = (c: ToolContext): string => list(offeredAgents(c.deps.config), 0, 'or');

/** Say a refusal or a project's problem; anything else goes on up. */
async function said(p: ProjectRecord | null, run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof Refusal) return { speech: e.speech, isError: true, ...(e.data === undefined ? {} : { data: e.data }) };
    if (e instanceof ProjectProblem && e.kind !== 'unsure' && p) return { speech: problemWords(e, p.slug), isError: true };
    throw e;
  }
}

/** The target of a project that runs; nothing is started for a message. */
function openTarget(c: ToolContext, p: ProjectRecord): ProjectTarget {
  const target = c.deps.workspaces.peekProject(c.user.id, p.slug);
  if (target) {
    c.openings.forget(c.user.id, p.id);
    return target;
  }
  if (c.openings.state(c.user.id, p.id) === 'opening') throw new Refusal(`${p.slug} is still starting. Nothing was sent. Try again in a moment.`, { project: p.slug, open: false, starting: true });
  if (workspaceWord(c) === 'starting') throw new Refusal(`Your workspace is starting, but ${p.slug} is not open yet, so nothing was sent. Shall I open it?`, { project: p.slug, open: false });
  throw new Refusal(`${p.slug} is not open, so nothing was sent. Shall I open it?`, { project: p.slug, open: false });
}

function takeQuota(c: ToolContext): void {
  if (!c.deps.rate.take('assistant-send', String(c.user.id)).ok) throw new Refusal('That was a lot in one minute. Nothing was sent. Wait a moment.');
  if (!c.deps.rate.take('assistant-send-day', String(c.user.id)).ok) throw new Refusal('That is enough messages for one day. Nothing was sent. You can still write on the project page.');
}

type Line = Pick<AuditEntry, 'event'> & { target: string };
/**
 * The audit line, the last look at the access, the deed. `deed` must begin its request before it awaits anything. A deed that failed gets
 * a second line.
 */
async function audited<T>(c: ToolContext, p: ProjectRecord, l: Line, deed: (user: UserProfile, target: ProjectTarget) => Promise<{ done: boolean; value: T }>): Promise<T> {
  const entry = { ...l, actor: { id: c.user.id, login: c.user.login }, ip: c.ip, requestId: c.requestId, reason: c.connection };
  try {
    await c.deps.audit.write({ ...entry, result: 'ok' });
  } catch (e) {
    c.deps.log(`assistants: the audit log could not be written (${l.event}); nothing was sent: ${(e as Error).message}`);
    throw new Refusal('It cannot be sent right now. Try again later.');
  }
  let done = false;
  let reason = c.connection;
  try {
    const user = await c.guard();
    // the project may have been renamed, deleted or stopped since
    const now = user.projects[p.id];
    const target = now && c.deps.workspaces.peekProject(user.id, now.slug);
    if (!target) throw new Refusal(`${p.slug} was closed just now, so nothing was sent.`);
    const r = await deed(user, target);
    done = r.done;
    return r.value;
  } catch (e) {
    if (e instanceof ProjectProblem && e.kind === 'unsure') reason += ': no answer, it may have arrived';
    throw e;
  } finally {
    if (!done) await c.deps.audit.write({ ...entry, reason, result: 'failed' }).catch(() => undefined);
  }
}

export const wsOpen: AssistantTool = {
  name: 'ws_open',
  title: 'Open a project',
  description:
    "Starts the user's workspace, if it is asleep, and opens the project, any of their projects. Takes a few seconds, the first time up to a minute: if the answer says it is starting, tell the user and ask ws_status later. Never stops another project.",
  inputSchema: {
    type: 'object',
    properties: { project: { type: 'string', minLength: 1, description: 'The whole name of the project.' } },
    required: ['project'],
    additionalProperties: false,
  },
  scope: 'projects:work',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(args, c) {
    const picked = pickProject(c.user, String(args.project), true);
    if ('refusal' in picked) return picked.refusal;
    const { project: p } = picked;
    const was = c.deps.workspaces.peekProject(c.user.id, p.slug) !== null;
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<'later'>((resolve) => {
      timer = setTimeout(() => resolve('later'), OPEN_WAIT_MS);
      c.signal.addEventListener('abort', () => resolve('later'), { once: true });
    });
    const r = await Promise.race([c.openings.open({ userId: c.user.id, projectId: p.id, guard: c.lastingGuard, connection: c.connection, ip: c.ip, requestId: c.requestId }), enough]);
    clearTimeout(timer);
    if (r === 'later') return { speech: `${p.slug} is starting. That can take up to a minute the first time. Ask me again in a moment.`, data: { project: p.slug, state: 'starting' } };
    if (!r.ok) return { speech: r.speech, isError: true, data: { project: p.slug, state: 'not-open', ...((r.data as object | undefined) ?? {}) } };
    const target = c.deps.workspaces.peekProject(c.user.id, p.slug);
    let old: ProjectProblem | undefined;
    const brief =
      target &&
      (await c.projects.brief(target, { signal: c.signal }).catch((e: unknown) => {
        if (e instanceof ProjectProblem && e.kind === 'old') old = e;
        return null;
      }));
    const agent = brief?.agent.state ?? null;
    return {
      speech: speak(
        [
          `${p.slug} is ${was ? 'open already' : 'open'}.`,
          agent === 'none' ? `No agent is working there yet. Start ${offered(c)} on the project page.` : undefined,
          brief && brief.questions.length > 0 && 'It has a question for you.',
          old && problemWords(old, p.slug),
        ],
        SPEECH_MAX_CHARS,
      ),
      data: { project: p.slug, state: 'open', ...(agent === null ? {} : { agent }), ...(agent === 'none' ? { offered_agents: offeredAgents(c.deps.config) } : {}) },
    };
  },
};

/** What was passed on and nobody takes now. `it`: "Your message", "It". */
const waitsWords = (c: ToolContext, p: ProjectRecord, it: string, terminal: boolean): string =>
  terminal ? `${it} waits in ${p.slug}. An agent is open there, but it may be waiting for you in its terminal.` : `${it} waits in ${p.slug}, but nobody is working there yet. Start ${offered(c)} on the project page.`;
const quietWords = (b: Brief): string => `It has shown no sign for ${count(b.agent.quietMinutes, 'minute')}, so it may be waiting for you in its terminal.`;

function sentWords(c: ToolContext, p: ProjectRecord, b: Brief, terminal: boolean): Said[] {
  const { state, name = 'the agent' } = b.agent;
  return [
    state === 'none' ? waitsWords(c, p, 'Your message', terminal) : `Sent to ${name} in ${p.slug}. ${state === 'quiet' ? quietWords(b) : b.questions.length > 0 ? 'It has a question for you first.' : 'Ask me in a moment how it goes.'}`,
    b.pageOpen && 'What you have not saved in the open window yet is not part of it.',
  ];
}

/** Which run of the project server a brief is from (spec §13.19 Cursor). */
const runOf = (b: Brief): string => b.cursor.split('.')[0];
const projectKey = (c: ToolContext, p: ProjectRecord): string => `${c.user.id}/${p.id}/`;

/** The answer to a text that was sent, or tried, a moment ago; null: the project does not have it, so it may go out. */
function repeated(c: ToolContext, p: ProjectRecord, key: string, was: Told, b: Brief, sent: readonly string[]): ToolResult | null {
  const already = (speech: string, message?: string): ToolResult => ({ speech, data: { project: p.slug, state: 'duplicate', ...(message === undefined ? {} : { message }), agent: b.agent.state } });
  if (was.state === 'told') {
    const listed = b.messages.find((m) => m.id === was.id);
    const lost = listed ? listed.state === 'lost' : was.run !== runOf(b);
    return lost ? null : already(`I sent that to ${p.slug} just now, so I did not send it again.`, was.id);
  }
  if (was.state !== 'unsure' || was.run !== runOf(b)) return null;
  const news = b.messages.filter((m) => !was.known.includes(m.id) && !sent.includes(m.id));
  if (news.length === 0) return null;
  const [{ id, state }] = news;
  if (news.length > 1 || c.told.underWay(projectKey(c, p)) > 1) return { speech: 'I tried that just now, and I cannot tell whether it arrived. Shall I send it once more?', data: { project: p.slug, state: 'unknown' }, isError: true };
  if (state === 'lost') return null;
  c.told.set(key, { state: 'told', id, run: was.run });
  c.follow.follow(c.user.id, p.id, id);
  return already(`That did arrive in ${p.slug}, so I did not send it again.`, id);
}

const UNSURE = 'I cannot tell whether it arrived. Ask how the project is doing before you send it again.';

export const wsSend: AssistantTool = {
  name: 'ws_send',
  title: 'Send a message to the agent',
  description:
    "Sends the user's wish to the coding agent of an open project, which then changes files, runs commands and builds the app. Send only what the user asked for, in their words, once it is complete. Do not wait for the result: say it was sent. The same text within two minutes is not sent twice.",
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', minLength: 1, description: 'The whole name of the project. Can be left out when the user has only one.' },
      text: { type: 'string', minLength: 1, description: `What the user wants, at most ${TEXT_MAX_CHARS} characters. Never passwords or keys.` },
      again: { type: 'boolean', description: 'true only when the user really wants the same text sent once more.' },
    },
    required: ['text'],
    additionalProperties: false,
  },
  scope: 'projects:work',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  run(args, c) {
    const picked = pickProject(c.user, typeof args.project === 'string' ? args.project : undefined, true);
    if ('refusal' in picked) return picked.refusal;
    const { project: p } = picked;
    const text = String(args.text).trim();
    if (Array.from(text).length > TEXT_MAX_CHARS) return { speech: 'That message is too long. Make it shorter.', isError: true };
    const again = args.again === true;
    const key = `${projectKey(c, p)}message/${createHash('sha256').update(text.replace(/\s+/gu, ' ').toLowerCase()).digest('hex')}`;
    return said(p, async () => {
      let brief: Brief;
      for (;;) {
        const was = again ? undefined : c.told.get(key);
        if (was?.state === 'going') {
          await was.over;
          continue;
        }
        const sent = c.follow.sent(c.user.id, p.id);
        brief = await c.projects.brief(openTarget(c, p), { signal: c.signal });
        // another call said it while this one asked: the brief may be from before that
        if (!again && c.told.get(key) !== was) continue;
        const r = was && repeated(c, p, key, was, brief, sent);
        if (r) return r;
        break;
      }
      const over = c.told.begin(key);
      let told: Told | undefined;
      try {
        takeQuota(c);
        const sent = await audited(c, p, { event: 'assistant-sent', target: p.slug }, async (_user, target) => {
          const value = await c.projects.send(target, c.via, text);
          return { done: value !== null, value };
        });
        if (!sent) return { speech: `${p.slug} did not take the message.`, isError: true };
        if (!sent.marked) c.deps.log('assistants: a project server took a message without the mark of the assistant');
        c.deps.workspaces.noteUserActivity(c.user.id);
        const now = c.deps.workspaces.peekProject(c.user.id, p.slug);
        if (!now) return { speech: `I sent that to ${p.slug}, but the project was closed right after, so your message is lost. Shall I open it and send it again?`, data: { project: p.slug, message: sent.id, state: 'lost' } };
        told = { state: 'told', id: sent.id, run: runOf(brief) };
        if (sent.marked) c.follow.follow(c.user.id, p.id, sent.id);
        const terminal = brief.agent.state === 'none' && (await c.projects.agentTerminal(now, c.signal));
        return {
          speech: speak([...sentWords(c, p, brief, terminal), !sent.marked && 'The project shows it as if you had typed it yourself.'], SPEECH_MAX_CHARS),
          data: { project: p.slug, message: sent.id, state: brief.agent.state === 'waiting' ? 'working' : 'queued', agent: brief.agent.state, ...(brief.agent.state === 'none' ? { offered_agents: offeredAgents(c.deps.config) } : {}) },
        };
      } catch (e) {
        if (!(e instanceof ProjectProblem && e.kind === 'unsure')) throw e;
        told = { state: 'unsure', run: runOf(brief), known: brief.messages.map((m) => m.id) };
        return { speech: UNSURE, data: { project: p.slug, state: 'unknown' }, isError: true };
      } finally {
        over(told);
      }
    });
  },
};

export const wsAnswer: AssistantTool = {
  name: 'ws_answer',
  title: 'Answer a question of the agent',
  description:
    "Answers one open question of a project's agent with the user's own choice. Ask ws_status for the question and its choices first, read them to the user and pass on what they say; never choose for them.",
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', minLength: 1, description: 'The whole name of the project.' },
      question: { type: 'string', minLength: 1, description: 'The id of the question from ws_status.' },
      choice: { type: 'string', minLength: 1, description: 'One of its choices, exactly as ws_status gives it.' },
      text: { type: 'string', description: `The user's own words, at most ${ANSWER_TEXT_MAX_CHARS} characters, when the question takes text.` },
    },
    required: ['project', 'question', 'choice'],
    additionalProperties: false,
  },
  scope: 'projects:work',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  run(args, c) {
    const picked = pickProject(c.user, String(args.project), true);
    if ('refusal' in picked) return picked.refusal;
    const { project: p } = picked;
    const id = String(args.question);
    const text = typeof args.text === 'string' && args.text.trim() !== '' ? args.text.trim() : undefined;
    const no = (speech: string, state: string, data: object = {}): ToolResult => ({ speech, data: { project: p.slug, state, ...data }, isError: true });
    const key = `${projectKey(c, p)}answer/${id}`;
    const wanted = choiceWord(String(args.choice));
    const closed = (): ToolResult => {
      const was = c.told.get(key);
      if (was?.state !== 'told' || was.what === undefined) return no('That question was answered or closed already.', 'closed');
      const said = spoken(was.what, 160);
      return was.what === wanted && was.text === text ? { speech: `I passed on your answer already: ${said}.`, data: { project: p.slug, state: 'duplicate', choice: was.what } } : no(`I passed on another answer already: ${said}. It cannot be changed any more.`, 'closed', { choice: was.what });
    };
    const windowOnly = () => no('Please answer this one in the project window.', 'page-only');
    if (text !== undefined && Array.from(text).length > ANSWER_TEXT_MAX_CHARS) return no('That answer is too long. Make it shorter.', 'refused');
    return said(p, async () => {
      const target = openTarget(c, p);
      const brief = await c.projects.brief(target, { signal: c.signal }); // an older server would take the answer without the mark
      let q: Awaited<ReturnType<typeof c.projects.item>>;
      for (;;) {
        const was = c.told.get(key);
        if (was?.state === 'going') {
          await was.over;
          continue;
        }
        q = isItemId(id) ? await c.projects.item(target, id, c.signal) : null;
        if (c.told.get(key) === was) break;
      }
      if (!q || q.kind !== 'question') return no('I do not know that question. Ask for the status again.', 'unknown');
      if (!q.open) return closed();
      if (q.pageOnly) return windowOnly();
      const meant = q.raw.filter((raw) => choiceWord(raw) === wanted);
      if (meant.length > 1) return windowOnly();
      if (meant.length === 0) return no(q.choices.length === 0 ? 'Please answer this one in the project window.' : `That is not one of the choices. They are ${list(q.choices.map((x) => spoken(x, 160)), q.moreChoices, 'or')}.`, 'refused', { choices: q.choices });
      if (text !== undefined && !q.takesText) return no('That question takes only one of its choices, no words of your own.', 'refused', { choices: q.choices });
      const over = c.told.begin(key);
      let told: Told | undefined;
      try {
        takeQuota(c);
        const done = await audited(c, p, { event: 'assistant-answered', target: p.slug }, async (_user, now) => {
          const value = await c.projects.answer(now, c.via, id, meant[0], text);
          return { done: typeof value === 'object', value };
        });
        if (done === 'closed') return no('That question was answered or closed already.', 'closed');
        if (done === 'page-only') return windowOnly();
        if (done === 'refused') return no('The project did not take the answer.', 'refused');
        told = { state: 'told', what: wanted, ...(text === undefined ? {} : { text }) };
        c.deps.workspaces.noteUserActivity(c.user.id);
        if (!done.marked) c.deps.log('assistants: a project server took an answer without the mark of the assistant');
        const { state } = brief.agent;
        const now = c.deps.workspaces.peekProject(c.user.id, p.slug);
        const terminal = state === 'none' && now !== null && (await c.projects.agentTerminal(now, c.signal));
        return {
          speech: speak(
            [
              `I passed on your answer: ${spoken(wanted, 160)}.`,
              !now ? `But ${p.slug} was closed right after, so the agent may not have it.` : state === 'none' ? waitsWords(c, p, 'It', terminal) : state === 'quiet' && `The agent may not see it yet. ${quietWords(brief)}`,
              !done.marked && 'The project shows it as if you had answered yourself.',
            ],
            SPEECH_MAX_CHARS,
          ),
          data: { project: p.slug, state: 'answered', choice: wanted, agent: state, ...(state === 'none' ? { offered_agents: offeredAgents(c.deps.config) } : {}) },
        };
      } catch (e) {
        if (e instanceof ProjectProblem && e.kind === 'unsure') return no(UNSURE, 'unknown');
        throw e;
      } finally {
        over(told);
      }
    });
  },
};
