import type { CompileRecord, ProjectInfo } from '../shared/types';
import { AgentBridge } from './bridge';
import { HeadTracker, UncommittedTracker, buildServerState } from './state';

const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);

describe('HeadTracker', () => {
  it('starts unknown, refreshes to the short sha and emits change only on a difference', async () => {
    let sha: string | null = SHA1;
    const t = new HeadTracker({ head: async () => sha });
    const onChange = vi.fn();
    t.on('change', onChange);
    expect(t.get()).toBeNull();
    expect(await t.refresh()).toBe('aaaaaaa');
    expect(t.get()).toBe('aaaaaaa');
    expect(onChange).toHaveBeenCalledTimes(1);
    await t.refresh();
    expect(onChange).toHaveBeenCalledTimes(1);
    sha = SHA2;
    await t.refresh();
    expect(t.get()).toBe('bbbbbbb');
    expect(onChange).toHaveBeenCalledTimes(2);
    sha = null;
    await t.refresh();
    expect(t.get()).toBeNull();
  });

  it('treats git failures as "no head" and never rejects', async () => {
    const t = new HeadTracker({ head: async () => Promise.reject(new Error('git broke')) });
    await expect(t.refresh()).resolves.toBeNull();
  });

  it('coalesces concurrent refreshes but never misses a later change', async () => {
    let calls = 0;
    let sha = SHA1;
    const t = new HeadTracker({
      head: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 10));
        return sha;
      },
    });
    const a = t.refresh();
    const b = t.refresh();
    sha = SHA2; // changed while the first git call runs
    const c = t.refresh();
    await Promise.all([a, b, c]);
    expect(calls).toBeLessThanOrEqual(2);
    expect(t.get()).toBe('bbbbbbb');
  });
});

describe('UncommittedTracker', () => {
  it('follows git; what git cannot say counts as nothing uncommitted', async () => {
    let read = async (): Promise<Set<string>> => new Set(['graphs/main.yml']);
    const t = new UncommittedTracker({ uncommitted: () => read() });
    const onChange = vi.fn();
    t.on('change', onChange);
    expect(t.get()).toBe(false);
    expect(await t.refresh()).toBe(true);
    read = () => Promise.reject(new Error('git broke'));
    expect(await t.refresh()).toBe(false);
    expect(onChange.mock.calls).toEqual([[true], [false]]);
  });
});

describe('buildServerState', () => {
  it('assembles project, bridge state, compiles and head', () => {
    const bridge = new AgentBridge();
    try {
      bridge.setStatus({ key: 'k', text: 't' });
      const info = { root: '/p', pid: 1 } as ProjectInfo;
      const compiles: CompileRecord[] = [{ id: '20260101-000000', graph: 'main', state: 'queued', requestedAt: 'x' }];
      const state = buildServerState({ info, bridge, compiles: { list: () => compiles }, head: 'abc1234' });
      expect(state.project).toBe(info);
      expect(state.statuses).toHaveLength(1);
      expect(state.compiles).toEqual(compiles);
      expect(state.head).toBe('abc1234');
      expect(state.pendingEvents).toBe(0);
      expect(state.agent.connected).toBe(false);
    } finally {
      bridge.dispose();
    }
  });
});

describe('buildServerState: assets (M3)', () => {
  it('includes the asset listing when given, and omits the key otherwise', () => {
    const bridge = new AgentBridge();
    try {
      const info = { root: '/p', pid: 1 } as ProjectInfo;
      const assets = [{ file: 'assets/0123456789abcdef-a.png', size: 1, mime: 'image/png', sha256: '0'.repeat(64), width: 1, height: 1 }];
      expect(buildServerState({ info, bridge, compiles: { list: () => [] }, head: null, assets }).assets).toEqual(assets);
      expect('assets' in buildServerState({ info, bridge, compiles: { list: () => [] }, head: null })).toBe(false);
    } finally {
      bridge.dispose();
    }
  });
});

describe('buildServerState: the stored conversation (tracked prompts)', () => {
  it('includes it when given, and omits the key otherwise', () => {
    const bridge = new AgentBridge();
    try {
      const parts = { info: { root: '/p', pid: 1 } as ProjectInfo, bridge, compiles: { list: () => [] }, head: null };
      expect(buildServerState({ ...parts, conversation: { choice: 'on', files: 2, problem: 'full' } }).conversation).toEqual({ choice: 'on', files: 2, problem: 'full' });
      expect('conversation' in buildServerState(parts)).toBe(false);
    } finally {
      bridge.dispose();
    }
  });
});
