import { createBackStack } from './backStack';

/** A history of its own: `go` arrives a task later, as in a browser. */
function fakeWindow(initial: unknown[] = [{ page: 1 }], frames = 0) {
  const entries = [...initial];
  let at = entries.length - 1;
  const listeners: (() => void)[] = [];
  const history = {
    get state() {
      return entries[at];
    },
    pushState(s: unknown) {
      entries.splice(at + 1, Infinity, s);
      at++;
    },
    go(n: number) {
      setTimeout(() => {
        if (at + n < 0) return;
        at += n;
        for (const l of listeners) l();
      }, 1);
    },
  };
  return {
    win: { length: frames, history, addEventListener: (_: string, l: () => void) => listeners.push(l), removeEventListener: () => {}, setTimeout, clearTimeout } as unknown as Parameters<typeof createBackStack>[0],
    back: () => history.go(-1),
    entries,
    position: () => at,
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());
const settle = () => vi.advanceTimersByTime(20);

/** A layer that Back closes, as a dialog's component does. */
function open(stack: ReturnType<typeof createBackStack>, name: string, log: string[], refuse = () => false) {
  const gone = stack.add(() => (refuse() ? undefined : close));
  const close = () => {
    log.push(name);
    gone();
  };
  return gone;
}

describe('createBackStack', () => {
  it('one entry per layer; Back closes the newest, and with none open it leaves', () => {
    const w = fakeWindow();
    const stack = createBackStack(w.win);
    const log: string[] = [];
    open(stack, 'screen', log);
    settle();
    open(stack, 'dialog', log);
    settle();
    expect(w.entries).toEqual([{ page: 1 }, { page: 1, hlgDepth: 1 }, { page: 1, hlgDepth: 2 }]);
    w.back();
    settle();
    expect(log).toEqual(['dialog']);
    w.back();
    settle();
    expect(log).toEqual(['dialog', 'screen']);
    expect(w.position()).toBe(0);
  });

  it('closed by its own button: its entry goes too', () => {
    const w = fakeWindow();
    const stack = createBackStack(w.win);
    const gone = open(stack, 'dialog', []);
    settle();
    expect(w.position()).toBe(1);
    gone();
    settle();
    expect(w.position()).toBe(0);
  });

  it('a dialog that replaces a menu keeps the entry', () => {
    const w = fakeWindow();
    const stack = createBackStack(w.win);
    const log: string[] = [];
    const menu = open(stack, 'menu', log);
    settle();
    menu();
    open(stack, 'dialog', log);
    settle();
    expect(w.position()).toBe(1);
    expect(w.entries).toHaveLength(2);
    w.back();
    settle();
    expect(log).toEqual(['dialog']);
  });

  it('a layer that cannot close now stays, with its entry; a later Back closes it', () => {
    const w = fakeWindow();
    const stack = createBackStack(w.win);
    const log: string[] = [];
    let busy = true;
    open(stack, 'dialog', log, () => busy);
    settle();
    w.back();
    settle();
    expect(log).toEqual([]);
    expect(w.position()).toBe(1);
    busy = false;
    w.back();
    settle();
    expect(log).toEqual(['dialog']);
  });

  it('entries left by a reload are dropped at the start', () => {
    const w = fakeWindow([{ page: 1 }, { page: 1, hlgDepth: 1 }, { page: 1, hlgDepth: 2 }]);
    createBackStack(w.win).start();
    settle();
    expect(w.position()).toBe(0);
  });

  describe('with a frame, whose own history lies in between', () => {
    const start = () => {
      const w = fakeWindow([{ dashboard: 1 }, { page: 1 }], 1);
      return { w, stack: createBackStack(w.win), log: [] as string[] };
    };

    it('a closed layer leaves its entry, and the next one takes it', () => {
      const { w, stack, log } = start();
      const gone = open(stack, 'preview', log);
      settle();
      gone();
      settle();
      expect(w.position()).toBe(2);
      open(stack, 'graph', log);
      settle();
      expect(w.entries).toHaveLength(3);
      w.back();
      settle();
      expect(log).toEqual(['graph']);
      expect(w.position()).toBe(1);
    });

    it('Back skips the entry that was left: with nothing open it leaves the page', () => {
      const { w, stack, log } = start();
      const gone = open(stack, 'preview', log);
      settle();
      gone();
      settle();
      w.back();
      settle();
      expect(w.position()).toBe(0);
    });

    it('and with a layer open below, it closes that one', () => {
      const { w, stack, log } = start();
      open(stack, 'screen', log);
      settle();
      const gone = open(stack, 'dialog', log);
      settle();
      gone();
      settle();
      expect(w.position()).toBe(3);
      w.back();
      settle();
      expect(log).toEqual(['screen']);
      expect(w.position()).toBe(1);
    });
  });
});
