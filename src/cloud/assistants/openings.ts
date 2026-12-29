/**
 * Opening a project for an assistant (spec §13.19 Tools, `ws_open`). The start of a workspace takes longer than an assistant waits, so an
 * opening goes on by itself; calls for the same project share it, and `ws_status` can ask how it went.
 *
 * It never makes room (`evict: false`), counts and is audited once and only when something is really started, and asks its `Guard` again
 * right before each start. When only its access ended, a caller who joined and may still begins again. An opening that starts nothing is no
 * activity: it is neither counted nor audited, and could keep a workspace awake for ever. A workspace is started once per opening: one that is not running when its turn comes again failed, or somebody
 * stopped it.
 */
import type { AuditEntry } from '../../shared/cloudApi';
import { WorkspaceUnavailable, type GatewayDeps, type WorkspaceRefusal } from '../contracts';
import { list } from './text';
import { AccessEnded, NAMED_PROJECTS, Refusal, type Guard } from './tool';

/** An opening that is not done by then is given up. */
export const OPENING_MAX_MS = 4 * 60_000;
/** How long the failure of an opening is told. */
export const FAILURE_KEPT_MS = 10 * 60_000;
const POLL_MS = 500;
/** A site that is busy is asked again for this long: a workspace that was stopped just now may not start at once. */
const BUSY_MS = 20_000;

export type Opened = { ok: true } | Failed;
export interface Failed {
  ok: false;
  speech: string;
  data?: unknown;
  /** The same for later, when it may be different by now. */
  then?: string;
  /** Only the access of the one who began it was gone: no news for anybody else. */
  ended?: true;
}

export interface OpeningOptions {
  userId: number;
  projectId: string;
  guard: Guard;
  connection: string;
  ip: string;
  requestId: string;
}

/** Our own sentences: a refusal's message is for the page. */
const WORDS: Record<Exclude<WorkspaceRefusal, 'starting' | 'too-many-projects'>, string> = {
  busy: 'The site is busy, and your workspace cannot start right now. Try again in a few minutes.',
  full: 'The site is full, and your workspace cannot start right now. Try again later.',
  'store-full': 'The site has no room for your workspace right now. Try again later.',
  'volume-check-failed': 'Your workspace did not start: there is a problem with its disk. Look at the project page.',
  failed: 'It did not start. Look at the project page to see why.',
  'running-elsewhere': 'Your workspace is running in another place right now, so it cannot start here.',
};

export type Openings = ReturnType<typeof createOpenings>;
export function createOpenings(deps: Pick<GatewayDeps, 'workspaces' | 'rate' | 'audit' | 'clock' | 'log'>, o: { pollMs?: number } = {}) {
  const under = new Map<string, Promise<Opened>>();
  const failures = new Map<string, { at: number; failed: Failed }>();
  const keyOf = (userId: number, projectId: string) => `${userId}/${projectId}`;

  async function open(x: OpeningOptions): Promise<Opened> {
    const { workspaces, audit, clock } = deps;
    let line: Omit<AuditEntry, 'prev' | 'ts' | 'result'> | null = null;
    let workspaceStarted = false;
    let busySince: number | null = null;
    let then: string | undefined;
    const end = clock.now() + OPENING_MAX_MS;
    try {
      for (;;) {
        const user = await x.guard();
        const project = user.projects[x.projectId];
        if (!project) throw new Refusal('That project is not there any more.');
        try {
          await workspaces.ensureProject(user, project, {
            evict: false,
            async before(what) {
              if (what === 'workspace' && workspaceStarted) throw new Refusal('Your workspace did not start, or it was stopped again. Look at the project page.');
              if (!line) {
                if (!deps.rate.take('assistant-open', String(x.userId)).ok) throw new Refusal('That is enough projects opened for one day. You can still open it on the project page.');
                const entry = { event: 'assistant-opened', actor: { id: user.id, login: user.login }, ip: x.ip, requestId: x.requestId, target: project.slug, reason: x.connection };
                await audit.write({ ...entry, result: 'ok' }).catch((e: unknown) => {
                  deps.log(`assistants: the audit log could not be written (assistant-opened); nothing was started: ${(e as Error).message}`);
                  throw new Refusal('It cannot be opened right now. Try again later.');
                });
                line = entry;
              }
              await x.guard();
              if (what === 'workspace') workspaceStarted = true;
            },
          });
          if (line) workspaces.noteUserActivity(user.id);
          return { ok: true };
        } catch (e) {
          if (!(e instanceof WorkspaceUnavailable)) throw e;
          if (e.reason === 'too-many-projects') {
            const running = e.running ?? [];
            const n = running.length;
            const names = list(running.slice(0, NAMED_PROJECTS), Math.max(0, n - NAMED_PROJECTS));
            then = `${n === 1 ? 'One project was' : `${n} projects were`} running, and there was no room for another: ${names}.`;
            throw new Refusal(`${n === 1 ? 'One project is' : `${n} projects are`} running, and no more fit: ${names}. Stop one on your projects page first.`, { running });
          }
          if (e.reason === 'busy' && clock.now() - (busySince ??= clock.now()) < BUSY_MS) workspaceStarted = false; // nothing was started
          else if (e.reason !== 'starting') throw new Refusal(WORDS[e.reason]);
          if (clock.now() >= end) throw new Refusal('It takes too long to start. Look at the project page.');
          await new Promise((r) => setTimeout(r, o.pollMs ?? POLL_MS).unref());
        }
      }
    } catch (e) {
      if (line) await audit.write({ ...(line as Omit<AuditEntry, 'prev' | 'ts' | 'result'>), result: 'failed' }).catch(() => undefined);
      if (e instanceof Refusal) return { ok: false, speech: e.speech, ...(then === undefined ? {} : { then }), ...(e.data === undefined ? {} : { data: e.data }) };
      if (e instanceof AccessEnded) return { ok: false, speech: 'It was not opened: the assistant is not connected any more.', ended: true };
      deps.log(`assistants: opening a project of user ${x.userId} failed: ${(e as Error).message}`);
      return { ok: false, speech: WORDS.failed };
    }
  }

  /** Begin, or join the opening under way. Never rejects. */
  function begin(x: OpeningOptions): Promise<Opened> {
    const key = keyOf(x.userId, x.projectId);
    const now = under.get(key);
    // `under` is empty again by then; whoever comes first of those who joined begins, with their own access
    if (now) return now.then((r) => (!r.ok && r.ended ? begin(x) : r));
    failures.delete(key);
    const run = open(x).then((r) => {
      under.delete(key);
      for (const [k, f] of failures) if (deps.clock.now() - f.at >= FAILURE_KEPT_MS) failures.delete(k);
      if (!r.ok && !r.ended) failures.set(key, { at: deps.clock.now(), failed: r });
      return r;
    });
    under.set(key, run);
    return run;
  }

  return {
    open: begin,
    /** What became of the last opening of a project that does not run. */
    state(userId: number, projectId: string): 'opening' | { at: number; failed: Failed } | null {
      const key = keyOf(userId, projectId);
      if (under.has(key)) return 'opening';
      const f = failures.get(key);
      return f && deps.clock.now() - f.at < FAILURE_KEPT_MS ? f : null;
    },
    /** The project ran since: what failed before is over. */
    forget: (userId: number, projectId: string): void => void failures.delete(keyOf(userId, projectId)),
  };
}
