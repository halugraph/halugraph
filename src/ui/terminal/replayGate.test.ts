import { ReplayGate } from './replayGate';

describe('ReplayGate', () => {
  it('lets input through when no replay runs', () => {
    expect(new ReplayGate().allows()).toBe(true);
  });

  it('drops input from start until the renderer drained the replay (not merely until the end frame)', () => {
    const g = new ReplayGate();
    g.start();
    expect(g.allows()).toBe(false);
    let done: (() => void) | null = null;
    g.end((cb) => (done = cb));
    expect(g.replaying).toBe(true); // xterm may still be parsing the replay and answering its queries
    done!();
    expect(g.allows()).toBe(true);
  });

  it('a synchronous drain opens the gate at once', () => {
    const g = new ReplayGate();
    g.start();
    g.end((cb) => cb());
    expect(g.allows()).toBe(true);
  });

  it('a new replay before the previous drain finished keeps the gate shut (stale drain ignored)', () => {
    const g = new ReplayGate();
    g.start();
    let first: (() => void) | null = null;
    g.end((cb) => (first = cb));
    g.start(); // reconnect: the server replays again
    first!();
    expect(g.allows()).toBe(false);
    let second: (() => void) | null = null;
    g.end((cb) => (second = cb));
    second!();
    expect(g.allows()).toBe(true);
  });

  it('end without start is a no-op (never calls drain)', () => {
    const g = new ReplayGate();
    const drain = vi.fn();
    g.end(drain);
    expect(drain).not.toHaveBeenCalled();
    expect(g.allows()).toBe(true);
  });

  it('reset opens the gate and makes pending drains stale', () => {
    const g = new ReplayGate();
    g.start();
    let done: (() => void) | null = null;
    g.end((cb) => (done = cb));
    g.reset();
    expect(g.allows()).toBe(true);
    g.start();
    done!();
    expect(g.allows()).toBe(false);
  });
});
