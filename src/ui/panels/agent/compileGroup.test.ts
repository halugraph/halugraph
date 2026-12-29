import type { CompileRecord, LogEntry } from '../../../shared/types';
import { makeCompile, makeTask } from '../../test/fixtures';
import { preparingText } from '../compiles/model';
import { compileGroupView, problemsLabel, WAITING_TEXT } from './compileGroup';
import { buildTimeline, type CompileItem } from './timeline';

const ID = '20260928-120000';
const at = (s: number) => new Date(Date.UTC(2026, 8, 28, 12, 0, s)).toISOString();
const ms = (s: number) => Date.parse(at(s));
const line = (id: string, s: number, patch: Partial<LogEntry> = {}): LogEntry => ({ id, level: 'info', text: `update ${id}`, source: 'agent', createdAt: at(s), compileId: ID, ...patch });
const server = (id: string, s: number, text: string, patch: Partial<LogEntry> = {}) => line(id, s, { source: 'server', text, ...patch });
const requested = server('req', 0, `Compile ${ID} of synth requested`);
const rec = (state: CompileRecord['state'], patch: Partial<CompileRecord> = {}): CompileRecord =>
  makeCompile(ID, { graph: 'synth', state, requestedAt: at(0), ...(state !== 'queued' ? { startedAt: at(1) } : {}), ...patch });

/** The compile card item buildTimeline makes from these lines and this record (or none: deleted). */
function item(lines: LogEntry[], record?: CompileRecord): CompileItem {
  const items = buildTimeline(lines, [], [], record ? [record] : []);
  const it = items.find((i) => i.kind === 'compile');
  if (!it || it.kind !== 'compile') throw new Error('no compile card');
  return it;
}

describe('compileGroupView — live', () => {
  it('running: the latest 3 agent updates (the newest marked), the progress text and value', () => {
    const lines = [requested, line('u1', 2), line('u2', 3), server('prep', 3, `Compile ${ID} prepared: app copied from x`), line('u3', 4), line('u4', 5)];
    const v = compileGroupView(item(lines, rec('running', { progress: { text: 'Planning', value: 0.25 } })), { now: ms(65), problems: 0 });
    expect(v.live).toBe(true);
    expect(v.state).toBe('running');
    expect(v.latest.map((r) => r.id)).toEqual(['u2', 'u3', 'u4']);
    expect(v.latestId).toBe('u4');
    expect(v.progress).toEqual({ text: 'Planning', value: 25 });
    expect(v.waiting).toBe(false);
    expect(v.outcome).toBeUndefined();
  });

  it('running without a progress value: indeterminate (null); without a text: "Compiling…"', () => {
    const v = compileGroupView(item([line('u1', 2)], rec('running', { progress: { text: 'Reviewing the graph' } })), { now: ms(10), problems: 0 });
    expect(v.progress).toEqual({ text: 'Reviewing the graph', value: null });
    const bare = compileGroupView(item([line('u1', 2)], rec('running')), { now: ms(10), problems: 0 });
    expect(bare.progress).toEqual({ text: 'Compiling…', value: null });
  });

  it('queued without updates: "Waiting for the agent…" and no progress', () => {
    const v = compileGroupView(item([requested], rec('queued')), { now: ms(10), problems: 0 });
    expect(v.live).toBe(true);
    expect(v.waiting).toBe(true);
    expect(WAITING_TEXT).toBe('Waiting for the agent…');
    expect(v.progress).toBeUndefined();
    expect(v.latest).toEqual([]);
  });

  it('queued while halugraph prepares it (preparingFrom): the Compiles panel’s "Preparing — copying the app of <prev>…", never "waiting"', () => {
    const PREV = '20260928-110000';
    const prepReq = server('req', 0, `Compile ${ID} of synth requested (preparing it from ${PREV})`);
    const v = compileGroupView(item([prepReq], rec('queued', { preparingFrom: PREV })), { now: ms(10), problems: 0 });
    expect(v.live).toBe(true);
    expect(v.waiting).toBe(false);
    expect(v.preparing).toBe(`Preparing — copying the app of ${PREV}…`);
    expect(v.preparing).toBe(preparingText({ preparingFrom: PREV }));
    expect(v.progress).toBeUndefined();
    expect(v.durationMs).toBeNull();
    // prepared (preparingFrom gone, still queued): waiting for the agent again
    const ready = compileGroupView(item([prepReq], rec('queued')), { now: ms(10), problems: 0 });
    expect(ready.preparing).toBeUndefined();
    expect(ready.waiting).toBe(true);
    // an empty preparingFrom is no preparation (isPreparingCompile)
    expect(compileGroupView(item([prepReq], rec('queued', { preparingFrom: '' })), { now: ms(10), problems: 0 }).preparing).toBeUndefined();
  });

  it('queued with an update (the agent wrote before compile start): the update, no "waiting"', () => {
    const v = compileGroupView(item([requested, line('u1', 3)], rec('queued')), { now: ms(10), problems: 0 });
    expect(v.waiting).toBe(false);
    expect(v.latest.map((r) => r.id)).toEqual(['u1']);
    expect(v.latestId).toBe('u1');
  });

  it('the duration ticks with `now` while running (since start); queued shows none', () => {
    const running = item([line('u1', 2)], rec('running'));
    expect(compileGroupView(running, { now: ms(61), problems: 0 }).durationMs).toBe(60_000);
    expect(compileGroupView(running, { now: ms(121), problems: 0 }).durationMs).toBe(120_000);
    expect(compileGroupView(item([requested], rec('queued')), { now: ms(30), problems: 0 }).durationMs).toBeNull();
  });

  it('header: title, aria label, start time (startedAt, else requestedAt)', () => {
    const v = compileGroupView(item([line('u1', 2)], rec('running')), { now: ms(10), problems: 0 });
    expect(v.title).toBe('Compile of synth');
    expect(v.graph).toBe('synth');
    expect(v.stateLabel).toBe('Running');
    expect(v.ariaLabel).toBe(`Compile of synth (${ID}), Running`);
    expect(v.startedAt).toBe(ms(1));
    expect(compileGroupView(item([requested], rec('queued')), { now: ms(10), problems: 0 }).startedAt).toBe(ms(0));
  });
});

describe('compileGroupView — outcomes', () => {
  const done = (text: string, s = 253, patch: Partial<LogEntry> = {}) => server('done', s, text, patch);

  it('succeeded → "Built in …" with the summary; no rows while collapsed; no latest mark', () => {
    const lines = [requested, line('u1', 2), line('u2', 100), done(`Build ${ID} ready — a tiny app`)];
    const v = compileGroupView(item(lines, rec('succeeded', { finishedAt: at(253), summary: 'a tiny app' })), { now: ms(9999), problems: 3 });
    expect(v.live).toBe(false);
    expect(v.outcome).toEqual({ kind: 'succeeded', head: 'Built in 4 min 12 s', summary: 'a tiny app' });
    expect(v.latest).toEqual([]);
    expect(v.latestId).toBeUndefined();
    expect(v.lastUpdate).toBeUndefined();
    expect(v.problems).toBe(0); // only a failed card mentions problems
  });

  it('failed → "Failed after …" with the summary and the last agent update before it', () => {
    const lines = [requested, line('u1', 2), line('u2', 100, { level: 'warning', text: 'The build failed again; attempt 3 of 5' }), done(`Build ${ID} failed: npm exploded`, 181, { level: 'error' }), line('after', 190)];
    const v = compileGroupView(item(lines, rec('failed', { finishedAt: at(181), summary: 'npm exploded' })), { now: ms(9999), problems: 2 });
    expect(v.outcome).toEqual({ kind: 'failed', head: 'Failed after 3 min', summary: 'npm exploded' });
    expect(v.lastUpdate?.id).toBe('u2');
    expect(v.lastUpdate?.level).toBe('warning');
    expect(v.problems).toBe(2);
  });

  it('"N problems in the Problems panel" only while there are any', () => {
    const lines = [requested, line('u1', 2), done(`Build ${ID} failed`, 50, { level: 'error' })];
    const failed = rec('failed', { finishedAt: at(50) });
    expect(compileGroupView(item(lines, failed), { now: 0, problems: 0 }).problems).toBe(0);
    expect(problemsLabel(2)).toBe('2 problems in the Problems panel');
    expect(problemsLabel(1)).toBe('1 problem in the Problems panel');
    expect(problemsLabel(0)).toBeNull();
  });

  it('a failed record "interrupted (server restarted)" is an ordinary failure (no Interrupted case)', () => {
    const v = compileGroupView(item([line('u1', 2)], rec('failed', { finishedAt: at(62), summary: 'interrupted (server restarted)' })), { now: 0, problems: 0 });
    expect(v.outcome).toEqual({ kind: 'failed', head: 'Failed after 1 min 1 s', summary: 'interrupted (server restarted)' });
  });

  it('cancelled → "Cancelled after …" (a queued compile counts from its request)', () => {
    const v = compileGroupView(item([requested, server('c', 60, `Compile ${ID} cancelled by the user`)], rec('cancelled', { startedAt: undefined, finishedAt: at(60) })), { now: 0, problems: 0 });
    expect(v.outcome).toEqual({ kind: 'cancelled', head: 'Cancelled after 1 min' });
  });

  it('no record (deleted) → "Deleted", the id as title, no duration', () => {
    const v = compileGroupView(item([line('u1', 2), line('u2', 3)]), { now: 0, problems: 4 });
    expect(v.state).toBe('deleted');
    expect(v.title).toBe(`Compile ${ID}`);
    expect(v.graph).toBeUndefined();
    expect(v.stateLabel).toBe('Deleted');
    expect(v.ariaLabel).toBe(`Compile ${ID} (${ID}), Deleted`);
    expect(v.outcome).toEqual({ kind: 'deleted', head: 'Deleted' });
    expect(v.durationMs).toBeNull();
    expect(v.startedAt).toBe(ms(2));
    expect(v.problems).toBe(0);
  });

  it('an unknown duration says no "in …" / "after …"', () => {
    const v = compileGroupView(item([line('u1', 2)], rec('succeeded', { finishedAt: undefined, summary: 'ok' })), { now: 0, problems: 0 });
    expect(v.outcome).toEqual({ kind: 'succeeded', head: 'Built', summary: 'ok' });
  });
});

describe('compileGroupView — details', () => {
  const done = server('done', 90, `Build ${ID} ready`);

  it('rows: every line in time order except the done line; server lines are system rows', () => {
    const lines = [requested, line('u1', 2), server('prep', 3, `Compile ${ID} prepared: app copied from x`), line('u2', 4), done];
    const v = compileGroupView(item(lines, rec('succeeded', { finishedAt: at(90) })), { now: 0, problems: 0 });
    expect(v.rows.map((r) => [r.id, r.kind])).toEqual([
      ['req', 'system'],
      ['u1', 'update'],
      ['prep', 'system'],
      ['u2', 'update'],
    ]);
    expect(v.rows[1].at).toBe(ms(2));
    expect(v.detailsCount).toBe(4);
    expect(v.showToggle).toBe(true);
  });

  it('a card without agent updates (requested + done) → "Show details (1)"', () => {
    const v = compileGroupView(item([requested, done], rec('succeeded', { finishedAt: at(90) })), { now: 0, problems: 0 });
    expect(v.detailsCount).toBe(1);
    expect(v.showToggle).toBe(true);
  });

  it('a card with only its done line → no toggle', () => {
    const v = compileGroupView(item([done], rec('succeeded', { finishedAt: at(90) })), { now: 0, problems: 0 });
    expect(v.rows).toEqual([]);
    expect(v.showToggle).toBe(false);
  });

  it('a live card whose rows are all shown collapsed → no toggle; one more line (a server line) → a toggle', () => {
    const quiet = compileGroupView(item([line('u1', 2), line('u2', 3)], rec('running')), { now: 0, problems: 0 });
    expect(quiet.showToggle).toBe(false);
    const more = compileGroupView(item([requested, line('u1', 2), line('u2', 3)], rec('running')), { now: 0, problems: 0 });
    expect(more.showToggle).toBe(true);
    expect(more.detailsCount).toBe(3);
  });

  it('a failed card whose only row is the shown last update → no toggle', () => {
    const v = compileGroupView(item([line('u1', 2), server('done', 9, `Build ${ID} failed`, { level: 'error' })], rec('failed', { finishedAt: at(9) })), { now: 0, problems: 0 });
    expect(v.lastUpdate?.id).toBe('u1');
    expect(v.showToggle).toBe(false);
  });

  it('keeps the level of each line (warning / error updates stay coloured)', () => {
    const v = compileGroupView(item([line('u1', 2, { level: 'warning' }), line('u2', 3, { level: 'error' })], rec('running')), { now: 0, problems: 0 });
    expect(v.latest.map((r) => r.level)).toEqual(['warning', 'error']);
  });
});

describe('compileGroupView — a compile built in the background (spec §6.6)', () => {
  const progress = { text: 'Wrote the slider', value: 0.5 };
  const lines = [line('u1', 2, { text: 'Read main' }), line('u2', 3, { text: 'Wrote the slider' })];
  const view = (entries: LogEntry[], task?: ReturnType<typeof makeTask>) =>
    compileGroupView({ ...item(entries, rec('running', { progress })), ...(task ? { task } : {}) }, { now: ms(9), problems: 0 });
  const task = makeTask('t', { compileId: ID });

  it('leaves the progress text out when a shown update says the same; the bar stays', () => {
    expect(view(lines, task).progress).toEqual({ value: 50 });
    expect(view([...lines, line('q', 4, { text: 'Which colour?', level: 'warning' })], { ...task, state: 'blocked' }).progress).toEqual({ value: 50 });
  });

  it('keeps it when no shown update says it, and always without a task', () => {
    expect(view([lines[0]], task).progress).toEqual({ ...progress, value: 50 });
    expect(view(lines).progress).toEqual({ ...progress, value: 50 });
  });
});
