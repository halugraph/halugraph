import { makeStatus, makeTask } from '../../test/fixtures';
import { agentLine, QUIET_AFTER_MS, type AgentLineInput } from './lineState';

const T0 = Date.parse('2026-12-29T12:00:00Z');
const line = (patch: Partial<AgentLineInput> = {}) =>
  agentLine({ lost: false, agent: { connected: false, waiting: false }, launch: { phase: 'idle', name: '' }, terminalName: null, place: 'none', openQuestion: false, openTasks: [], statuses: [], now: T0, ...patch });
const seen = (ago: number) => new Date(T0 - ago).toISOString();

describe('agentLine', () => {
  it('nobody: the way to choose one', () => {
    expect(line()).toEqual({ state: 'none', text: 'No AI connected yet', action: 'choose' });
    expect(line({ agent: undefined })).toMatchObject({ state: 'none' });
  });

  it('a launch, before and after its terminal opened, and one that failed', () => {
    expect(line({ launch: { phase: 'opening', name: 'Codex' } })).toEqual({ state: 'launching', text: 'Starting Codex…' });
    expect(line({ launch: { phase: 'starting', name: 'Codex' } })).toEqual({ state: 'launching', text: 'Starting Codex…', action: 'terminal' });
    expect(line({ launch: { phase: 'failed', name: 'Codex' } })).toEqual({ state: 'failed', text: 'Codex did not start' });
    expect(line({ launch: { phase: 'exited', name: 'Codex' } })).toMatchObject({ state: 'failed', action: 'terminal' });
  });

  it('ready, also while tasks run; working with the newest busy status', () => {
    const ready = { connected: true, waiting: true, name: 'Claude Code' };
    expect(line({ agent: ready })).toEqual({ state: 'waiting', text: 'Claude Code is ready' });
    expect(line({ agent: ready, openTasks: [makeTask('a')] }).text).toBe('Ready to talk — 1 task running in the background.');
    expect(line({ agent: ready, openTasks: [makeTask('a', { state: 'blocked' })] }).text).toBe('Ready to talk — 1 task in the background, 1 needs an answer.');
    const statuses = [
      makeStatus('a', { state: 'busy', text: 'old', updatedAt: seen(9000) }),
      makeStatus('b', { state: 'busy', text: 'new', updatedAt: seen(1000) }),
      makeStatus('c', { state: 'done', text: 'done', updatedAt: seen(0) }),
    ];
    expect(line({ agent: { ...ready, waiting: false }, statuses })).toEqual({ state: 'working', text: 'Claude Code is working', detail: 'new' });
  });

  it.each([
    ['connected', true, QUIET_AFTER_MS],
    ['counted as gone', false, 200_000],
  ])('quiet while %s: its terminal, not "No AI connected"', (_n, connected, ago) => {
    const agent = { connected, waiting: false, name: 'Claude Code', lastSeen: seen(ago) };
    expect(line({ agent, terminalName: 'Claude Code', place: 'terminal' })).toEqual({
      state: 'quiet',
      text: 'Claude Code has been quiet for a while. It may be asking something in its terminal.',
      action: 'terminal',
    });
  });

  it('not quiet: a recent request, a question of its own in the chat, waiting for work, no terminal', () => {
    const agent = { connected: true, waiting: false, lastSeen: seen(QUIET_AFTER_MS) };
    const t = { agent, terminalName: 'Codex', place: 'terminal' as const };
    expect(line(t).state).toBe('quiet');
    expect(line({ ...t, agent: { ...agent, lastSeen: seen(QUIET_AFTER_MS - 1) } }).state).toBe('working');
    expect(line({ ...t, openQuestion: true }).state).toBe('working');
    expect(line({ ...t, agent: { ...agent, waiting: true } }).state).toBe('waiting');
    expect(line({ ...t, terminalName: null, place: 'own' }).state).toBe('working');
  });

  it('its terminal runs and it has not said hello, also after a reload: the way to that terminal', () => {
    const starting = { terminalName: 'Claude Code', place: 'starting' as const };
    const expected = { state: 'launching', text: 'Claude Code is starting. It may be asking something in its terminal.', action: 'terminal' };
    expect(line(starting)).toEqual(expected);
    // another agent was heard before that terminal was opened
    expect(line({ ...starting, agent: { connected: false, waiting: false, name: 'Codex', lastSeen: seen(500_000) } })).toEqual(expected);
    expect(line({ ...starting, agent: { connected: true, waiting: true, name: 'Codex', lastSeen: seen(0) } }).text).toBe('Codex is ready');
  });

  it('*(auto start)* halugraph AI on its way: a moment, not a question in a terminal', () => {
    const auto = { autoStarting: 'halugraph AI' };
    expect(line(auto)).toEqual({ state: 'launching', text: 'Starting halugraph AI…' });
    expect(line({ ...auto, terminalName: 'OpenCode', place: 'starting' })).toEqual({ state: 'launching', text: 'Starting halugraph AI…', action: 'terminal' });
    expect(line({ ...auto, terminalName: 'OpenCode', place: 'terminal', agent: { connected: true, waiting: true, name: 'OpenCode', lastSeen: seen(0) } }).text).toBe('OpenCode is ready');
  });

  it('an agent without a terminal of halugraph is not called gone', () => {
    const agent = { connected: false, waiting: false, name: 'Codex', lastSeen: seen(QUIET_AFTER_MS) };
    expect(line({ agent, place: 'own' })).toEqual({
      state: 'quiet',
      text: 'Nothing heard from Codex for a while. If it still runs in your own terminal, look there; otherwise start it again.',
      action: 'again',
    });
    expect(line({ agent: { ...agent, lastSeen: seen(QUIET_AFTER_MS - 1) }, place: 'own' }).state).toBe('none');
    expect(line({ agent, place: 'ended' }).state).toBe('none');
  });

  it('without a connection it claims nothing about the agent', () => {
    expect(line({ lost: true, agent: { connected: true, waiting: true } })).toEqual({ state: 'lost', text: 'Not connected to halugraph' });
  });
});
