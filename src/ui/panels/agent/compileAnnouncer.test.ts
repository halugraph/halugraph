import type { CompileRecord, LogEntry } from '../../../shared/types';
import { makeCompile } from '../../test/fixtures';
import { ANNOUNCE_INTERVAL_MS, announceCandidates, announcementText, createCompileAnnouncer, type AnnouncerClock } from './compileAnnouncer';
import { buildTimeline } from './timeline';

/** A hand-driven clock: `advance(ms)` runs the timers that fall due, in order. */
function fakeClock() {
  let t = 1_000_000;
  let seq = 0;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const clock: AnnouncerClock = {
    now: () => t,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { due: t + ms, fn });
      return id;
    },
    clearTimeout: (h) => {
      timers.delete(h as number);
    },
  };
  const advance = (ms: number) => {
    const end = t + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, x]) => x.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      timers.delete(next[0]);
      t = next[1].due;
      next[1].fn();
    }
    t = end;
  };
  return { clock, advance, pending: () => timers.size };
}

const c = (id: string, text = `update ${id}`) => ({ id, graph: 'synth', text });

describe('createCompileAnnouncer', () => {
  it('speaks the first new update at once, as "<graph> compile: <update>"', () => {
    const { clock } = fakeClock();
    const spoken: string[] = [];
    const a = createCompileAnnouncer((t) => spoken.push(t), clock);
    a.update([c('u1', 'Planned 9 nodes: 7 reused, 2 new')]);
    expect(spoken).toEqual(['synth compile: Planned 9 nodes: 7 reused, 2 new']);
    expect(announcementText('main', 'x')).toBe('main compile: x');
  });

  it('coalesces updates within 30 s: the newest is spoken when the window ends, the others are dropped', () => {
    const { clock, advance } = fakeClock();
    const spoken: string[] = [];
    const a = createCompileAnnouncer((t) => spoken.push(t), clock);
    a.update([c('u1')]);
    advance(5_000);
    a.update([c('u1'), c('u2')]);
    advance(5_000);
    a.update([c('u1'), c('u2'), c('u3')]);
    expect(spoken).toEqual(['synth compile: update u1']);
    advance(ANNOUNCE_INTERVAL_MS - 10_000 - 1);
    expect(spoken).toHaveLength(1);
    advance(1);
    expect(spoken).toEqual(['synth compile: update u1', 'synth compile: update u3']);
    expect(ANNOUNCE_INTERVAL_MS).toBe(30_000);
  });

  it('a 10-update burst makes at most 2 announcements', () => {
    const { clock, advance } = fakeClock();
    const spoken: string[] = [];
    const a = createCompileAnnouncer((t) => spoken.push(t), clock);
    const all: ReturnType<typeof c>[] = [];
    for (let i = 1; i <= 10; i++) {
      all.push(c(`u${i}`));
      a.update([...all]);
      advance(1_000);
    }
    advance(60_000);
    expect(spoken).toEqual(['synth compile: update u1', 'synth compile: update u10']);
  });

  it('after a quiet window the next update is spoken at once again', () => {
    const { clock, advance } = fakeClock();
    const spoken: string[] = [];
    const a = createCompileAnnouncer((t) => spoken.push(t), clock);
    a.update([c('u1')]);
    advance(31_000);
    a.update([c('u1'), c('u2')]);
    expect(spoken).toHaveLength(2);
  });

  it('never speaks entries present at start (primed), nor the same entry twice', () => {
    const { clock, advance } = fakeClock();
    const spoken: string[] = [];
    const a = createCompileAnnouncer((t) => spoken.push(t), clock);
    a.prime([c('old1'), c('old2')]);
    a.update([c('old1'), c('old2')]);
    advance(60_000);
    expect(spoken).toEqual([]);
    a.update([c('old2'), c('u3')]);
    a.update([c('old2'), c('u3')]);
    advance(60_000);
    expect(spoken).toEqual(['synth compile: update u3']);
  });

  it('drops a held update once it is no longer a candidate (its card ended): nothing stale is spoken after the outcome', () => {
    const { clock, advance, pending } = fakeClock();
    const spoken: string[] = [];
    const a = createCompileAnnouncer((t) => spoken.push(t), clock);
    a.update([c('u1', 'Wrote all 9 modules; checking the types now')]);
    advance(10_000);
    a.update([c('u1'), c('u2', 'The types check out; building the app now')]); // held until the window ends
    expect(pending()).toBe(1);
    advance(5_000);
    a.update([]); // compile done: the card is no longer live
    expect(pending()).toBe(0);
    advance(60_000);
    expect(spoken).toEqual(['synth compile: Wrote all 9 modules; checking the types now']);
  });

  it('a held update of one card is dropped when that card ends, though another card is still live; a newer update of the other card is held instead', () => {
    const { clock, advance } = fakeClock();
    const spoken: string[] = [];
    const a = createCompileAnnouncer((t) => spoken.push(t), clock);
    const other = (id: string) => ({ id, graph: 'main', text: `other ${id}` });
    a.update([c('u1')]);
    advance(1_000);
    a.update([c('u1'), c('u2'), other('o1')]); // o1 is the newest: held
    advance(1_000);
    a.update([c('u1'), c('u2')]); // main's card ended: o1 goes
    advance(60_000);
    expect(spoken).toEqual(['synth compile: update u1']);
    a.update([c('u1'), c('u2'), c('u3')]);
    expect(spoken).toEqual(['synth compile: update u1', 'synth compile: update u3']);
  });

  it('a held update stays held while its card is live (only the window decides)', () => {
    const { clock, advance } = fakeClock();
    const spoken: string[] = [];
    const a = createCompileAnnouncer((t) => spoken.push(t), clock);
    a.update([c('u1')]);
    advance(1_000);
    a.update([c('u1'), c('u2')]);
    a.update([c('u1'), c('u2')]); // a re-render with the same candidates
    advance(30_000);
    expect(spoken).toEqual(['synth compile: update u1', 'synth compile: update u2']);
  });

  it('dispose cancels a pending announcement', () => {
    const { clock, advance, pending } = fakeClock();
    const spoken: string[] = [];
    const a = createCompileAnnouncer((t) => spoken.push(t), clock);
    a.update([c('u1')]);
    a.update([c('u1'), c('u2')]);
    expect(pending()).toBe(1);
    a.dispose();
    advance(60_000);
    expect(spoken).toEqual(['synth compile: update u1']);
  });
});

describe('announceCandidates', () => {
  const ID = '20260928-120000';
  const at = (s: number) => new Date(Date.UTC(2026, 8, 28, 12, 0, s)).toISOString();
  const line = (id: string, s: number, patch: Partial<LogEntry> = {}): LogEntry => ({ id, level: 'info', text: `t ${id}`, source: 'agent', createdAt: at(s), ...patch });
  const rec = (state: CompileRecord['state']) => makeCompile(ID, { graph: 'synth', state, startedAt: at(1), finishedAt: state === 'running' ? undefined : at(9) });

  it('agent lines of live cards only: never untagged lines, server lines or settled cards', () => {
    const lines = [
      line('plain', 1),
      line('req', 1, { source: 'server', compileId: ID, text: `Compile ${ID} of synth requested` }),
      line('u1', 2, { compileId: ID }),
      line('u2', 3, { compileId: ID, level: 'warning' }),
    ];
    expect(announceCandidates(buildTimeline(lines, [], [], [rec('running')]))).toEqual([
      { id: 'u1', graph: 'synth', text: 't u1' },
      { id: 'u2', graph: 'synth', text: 't u2' },
    ]);
    expect(announceCandidates(buildTimeline(lines, [], [], [rec('succeeded')]))).toEqual([]);
  });
});
