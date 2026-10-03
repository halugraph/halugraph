import type { CloudOperation } from '../shared/cloudApi';
import { CloudApiError } from './api';
import { operationWarnings, pollOperation } from './operations';

const op = (state: CloudOperation['state'], extra: Partial<CloudOperation> = {}): CloudOperation => ({
  id: 'op1',
  kind: 'create',
  state,
  startedAt: '2026-10-01T00:00:00Z',
  ...extra,
});

/** A sleep that never waits but records the requested delays. */
function fakeSleep() {
  const delays: number[] = [];
  return { delays, sleep: async (ms: number) => void delays.push(ms) };
}

describe('pollOperation (spec §13.6: long operations answer 202, the page polls)', () => {
  it('returns a finished operation at once without polling', async () => {
    const get = vi.fn();
    const s = fakeSleep();
    expect(await pollOperation(get, op('done'), { sleep: s.sleep })).toEqual(op('done'));
    expect(get).not.toHaveBeenCalled();
  });

  it('polls until done, reporting each update (progress lines)', async () => {
    const answers = [op('running', { progress: 'Creating the project…' }), op('running', { progress: 'Committing…' }), op('done')];
    const get = vi.fn(async () => answers.shift()!);
    const updates: (string | undefined)[] = [];
    const s = fakeSleep();
    const end = await pollOperation(get, op('running'), { sleep: s.sleep, intervalMs: 700, onUpdate: (o) => updates.push(o.progress ?? o.state) });
    expect(end.state).toBe('done');
    expect(get).toHaveBeenCalledTimes(3);
    expect(get).toHaveBeenCalledWith('op1');
    expect(updates).toEqual(['Creating the project…', 'Committing…', 'done']);
    expect(s.delays).toEqual([700, 700, 700]);
  });

  it('a failed operation is returned with its error', async () => {
    const get = vi.fn(async () => op('failed', { error: { code: 'not-a-project', message: 'no .hlg at the root' } }));
    const end = await pollOperation(get, op('running'), { sleep: fakeSleep().sleep });
    expect(end.error?.code).toBe('not-a-project');
  });

  it('an operation the gateway no longer knows (404) ends as failed', async () => {
    const get = vi.fn(async () => {
      throw new CloudApiError(404, 'not found');
    });
    const end = await pollOperation(get, op('running'), { sleep: fakeSleep().sleep });
    expect(end.state).toBe('failed');
    expect(end.error?.message).toMatch(/no longer known/);
  });

  it('rides out a few transient failures (network, 502, 503) and waits Retry-After on 429 / 503', async () => {
    const seq: (CloudOperation | CloudApiError)[] = [
      new CloudApiError(0, 'offline'),
      new CloudApiError(503, 'your workspace is starting', undefined, undefined, 2),
      new CloudApiError(429, 'slow down', undefined, undefined, 5),
      op('done'),
    ];
    const get = vi.fn(async () => {
      const next = seq.shift()!;
      if (next instanceof CloudApiError) throw next;
      return next;
    });
    const s = fakeSleep();
    expect((await pollOperation(get, op('running'), { sleep: s.sleep, intervalMs: 1000 })).state).toBe('done');
    expect(s.delays).toEqual([1000, 1000, 2000, 5000]);
  });

  it('gives up after too many failures in a row (throws the last error)', async () => {
    const get = vi.fn(async () => {
      throw new CloudApiError(502, 'the workspace sent an invalid answer');
    });
    await expect(pollOperation(get, op('running'), { sleep: fakeSleep().sleep, maxFailures: 3 })).rejects.toThrow(/invalid answer/);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('a 401 stops polling at once (the page is on its way to the sign-in)', async () => {
    const get = vi.fn(async () => {
      throw new CloudApiError(401, 'signed out', undefined, undefined, undefined, true);
    });
    await expect(pollOperation(get, op('running'), { sleep: fakeSleep().sleep })).rejects.toMatchObject({ signedOut: true });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('stops when aborted (the page went away)', async () => {
    const ctl = new AbortController();
    const get = vi.fn(async () => {
      ctl.abort();
      return op('running');
    });
    await expect(pollOperation(get, op('running'), { sleep: fakeSleep().sleep, signal: ctl.signal })).rejects.toThrow(/aborted/);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('the default sleep is a real timer that an abort cuts short', async () => {
    const ctl = new AbortController();
    const get = vi.fn(async () => op('running'));
    const p = pollOperation(get, op('running'), { intervalMs: 60_000, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 10);
    await expect(p).rejects.toThrow(/aborted/);
    expect(get).not.toHaveBeenCalled();
  });
});

describe('operationWarnings (M7, zip)', () => {
  it('the strings of `warnings`, at most 20; none, or not a list → []', () => {
    expect(operationWarnings(op('done'))).toEqual([]);
    expect(operationWarnings(op('done', { warnings: ['a', 1 as unknown as string, 'b', null as unknown as string] }))).toEqual(['a', 'b']);
    expect(operationWarnings(op('done', { warnings: Array.from({ length: 25 }, (_, i) => `w${i}`) }))).toHaveLength(20);
    expect(operationWarnings(op('done', { warnings: 'a' as unknown as string[] }))).toEqual([]);
  });
});
