/**
 * When the last note is written (spec §13.19): right before the gateway stops a project, and once a minute while a message an assistant
 * passed on is open. Looking at a project for it starts nothing and is no activity. After a restart of the gateway the notes themselves
 * say which messages were open.
 */
import type { GatewayDeps, UserProfile } from '../contracts';
import { isOpen, noteOf, type Notes } from './notes';
import type { Brief, Message, ProjectClient } from './project';

export const LOOK_EVERY_MS = 60_000;
/** Within the time a stop waits (`BEFORE_STOP_MS`), so that the note is written too. */
export const LAST_LOOK_MS = 1_600;
/** More messages than a brief lists need not be known. */
const FOLLOWED = 5;

/**
 * Those of `sent` that the project server does not know any more: it was started anew. `sent` was asked for before the brief, so that a
 * message sent in between is not taken for a lost one.
 */
export function lostOf(sent: readonly string[], brief: Brief): Message[] {
  const known = new Set(brief.messages.map((m) => m.id));
  // a full list leaves older ones out
  if (known.size >= FOLLOWED) return [];
  return sent.filter((id) => !known.has(id)).map((id) => ({ id, state: 'lost' }));
}

export type Follower = ReturnType<typeof createFollower>;

export function createFollower(o: { deps: Pick<GatewayDeps, 'workspaces' | 'users' | 'clock'>; projects: ProjectClient; notes: Notes; connected(userId: number): boolean; /** A project that ran is about to stop. */ ran(userId: number, projectId: string): void }) {
  const { workspaces, users, clock } = o.deps;
  const followed = new Map<string, { userId: number; projectId: string; ids: string[]; lookedAt: number }>();
  const keyOf = (userId: number, projectId: string) => `${userId}/${projectId}`;
  let tidied = Number.NEGATIVE_INFINITY;
  let resumed = false;
  let ticking = false;

  const profile = (userId: number): Promise<UserProfile | null> => users.get(userId).catch(() => null);
  async function look(userId: number, projectId: string, slug: string, timeoutMs: number): Promise<Brief | null> {
    const target = workspaces.peekProject(userId, slug);
    if (!target) return null;
    const brief = await o.projects.brief(target, { timeoutMs }).catch(() => null);
    if (brief) await o.notes.save(userId, projectId, noteOf(brief, clock.now()));
    return brief;
  }
  function follow(userId: number, projectId: string, ids: string[]): void {
    const key = keyOf(userId, projectId);
    const f = followed.get(key);
    followed.set(key, { userId, projectId, ids: [...(f?.ids ?? []), ...ids].slice(-FOLLOWED), lookedAt: f?.lookedAt ?? clock.now() });
  }

  async function round(): Promise<void> {
    const now = clock.now();
    if (now - tidied >= LOOK_EVERY_MS) {
      tidied = now;
      const withNote = await o.notes.tidy(async (userId) => {
        const user = await profile(userId);
        return user && new Set(Object.keys(user.projects));
      });
      if (!resumed) {
        resumed = true;
        for (const userId of withNote)
          for (const [projectId, n] of Object.entries(await o.notes.of(userId))) {
            const open = n.messages.filter(isOpen).map((m) => m.id);
            if (open.length > 0) follow(userId, projectId, open);
          }
      }
    }
    for (const [key, f] of [...followed]) {
      if (now - f.lookedAt < LOOK_EVERY_MS) continue;
      f.lookedAt = now;
      const user = o.connected(f.userId) ? await profile(f.userId) : null;
      const project = user?.projects[f.projectId];
      const { status } = workspaces.status(f.userId);
      if (!project || status === 'stopped' || status === 'failed') {
        followed.delete(key);
        continue;
      }
      const brief = await look(f.userId, f.projectId, project.slug, 3_000);
      if (brief && !brief.messages.some(isOpen)) followed.delete(key);
    }
  }

  return {
    /** An assistant's message went to a project. */
    follow: (userId: number, projectId: string, id: string) => follow(userId, projectId, [id]),
    /** The messages assistants sent to the project so far, the newest last. */
    sent: (userId: number, projectId: string): readonly string[] => followed.get(keyOf(userId, projectId))?.ids ?? [],
    async beforeStop(userId: number, slugs: string[]): Promise<void> {
      if (!o.connected(userId)) return;
      const user = await profile(userId);
      if (!user) return;
      await Promise.all(
        Object.values(user.projects)
          .filter((p) => slugs.includes(p.slug))
          .map(async (p) => {
            await look(userId, p.id, p.slug, LAST_LOOK_MS);
            followed.delete(keyOf(userId, p.id));
            o.ran(userId, p.id);
          }),
      );
    },
    /** What is due; called every few seconds, never rejects. */
    async tick(): Promise<void> {
      if (ticking) return;
      ticking = true;
      try {
        await round();
      } catch {
        // the next round
      } finally {
        ticking = false;
      }
    },
  };
}
