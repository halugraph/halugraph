import type { CompileRecord, ProjectInfo } from '../shared/types';
import { AgentBridge } from './bridge';
import { HeadTracker, buildServerState } from './state';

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
