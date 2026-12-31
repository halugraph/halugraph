import type { AttoFileInfo, AttoFileResponse } from '../../shared/atto/contract';
import { api, ApiRequestError } from '../api/client';
import { Checks } from '../test/attoChecks';
import { EDIT_MS, OLD_DRAWING_MS, attoTabState, enterAttoFunction, markAttoSeen, openAttoTab, resetAttoForTests, setAttoView, tryAttoAgain, useAtto } from './atto';
import { onUiEvent } from './events';
import { UNLINK_GRACE_MS, useStore } from './store';

let disk: Record<string, string | AttoFileInfo['refused']>;
let checks: Checks;
const read = vi.fn();

const isRefused = (x: string | undefined): x is NonNullable<AttoFileInfo['refused']> => x === 'large' || x === 'not-text' || x === 'unreadable';
const infoFor = (name: string): AttoFileInfo => {
  const text = disk[name];
  return { name, file: `atto/${name}.atto`, bytes: 1, ...(isRefused(text) ? { version: '', refused: text } : { version: `v:${text}` }) };
};
/** What the server says after something changed. */
const tell = (left = 0) => useStore.setState({ atto: { files: Object.keys(disk).sort().map(infoFor), left } });
const settle = () => vi.advanceTimersByTimeAsync(0);
const doc = (name = 'env') => useAtto.getState().docs[name];
const body = (text: string) => `atto core 1\nunit env\n\n${text}`;
const SUM = body('fn main()\n  var sum = 0\n  sum += 2\n  do print(sum)\n');
const SUM_FLOAT = body('fn main()\n  var sum = 0\n  sum += 2\n  sum += 0.5\n  do print(sum)\n');

async function openEnv(text = SUM) {
  disk = { env: text };
  tell();
  const close = openAttoTab('env');
  await settle();
  checks.run('env');
  return close;
}

beforeEach(() => {
  vi.useFakeTimers();
  checks = new Checks();
  resetAttoForTests(checks);
  useStore.setState({ atto: null, wsConnected: true });
  read.mockReset().mockImplementation(async (name: string): Promise<AttoFileResponse> => {
    if (!(name in disk)) throw new ApiRequestError(404, { error: 'no such program' });
    const text = disk[name];
    return isRefused(text) ? infoFor(name) : { ...infoFor(name), text };
  });
  vi.spyOn(api, 'getAttoFile').mockImplementation(read);
});
afterEach(() => {
  resetAttoForTests();
  useStore.setState({ atto: null });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('a tab reads its file once and shows shape, then types; a file without a tab is not read', async () => {
  disk = { env: SUM, other: SUM };
  tell();
  openAttoTab('env');
  expect(doc().state).toBe('loading');
  await settle();
  checks.run('env', 'shape');
  expect(doc()).toMatchObject({ state: 'ready', file: { text: SUM, report: null } });
  checks.run('env');
  expect(doc().file?.report?.functions[0].name).toBe('main');
  tell();
  await settle();
  expect(read.mock.calls).toEqual([['env']]);
});

describe('an edit on disk', () => {
  it('is read, checked once it is quiet, and told with the types that changed', async () => {
    await openEnv();
    disk.env = body('fn main()\n  var sum = 1\n  do print(sum)\n');
    tell();
    await settle();
    await vi.advanceTimersByTimeAsync(EDIT_MS - 1);
    expect(checks.waiting.size).toBe(0);
    disk.env = SUM_FLOAT;
    tell();
    await vi.advanceTimersByTimeAsync(EDIT_MS - 1);
    expect(checks.waiting.size).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(checks.run('env')).toBe(SUM_FLOAT);
    expect(doc().file?.changes).toEqual([expect.objectContaining({ label: 'sum', before: 'int', after: 'float', edited: false })]);
  });

  it('the old drawing stays until the types are there, at most a moment', async () => {
    await openEnv();
    disk.env = SUM_FLOAT;
    tell();
    await vi.advanceTimersByTimeAsync(EDIT_MS);
    checks.run('env', 'shape');
    expect(doc().file).toMatchObject({ text: SUM, report: {} });
    await vi.advanceTimersByTimeAsync(OLD_DRAWING_MS);
    expect(doc().file).toMatchObject({ text: SUM_FLOAT, report: null });
  });

  it('several edits add up until they are seen', async () => {
    await openEnv();
    const edit = async (text: string) => {
      disk.env = text;
      tell();
      await vi.advanceTimersByTimeAsync(EDIT_MS);
      checks.run('env');
    };
    await edit(SUM_FLOAT);
    await edit(SUM_FLOAT.replace('  do print', '  note one more\n  do print'));
    expect(doc().file?.changes).toHaveLength(1);
    markAttoSeen('env');
    expect(doc().file?.changes).toEqual([]);
    await edit(SUM_FLOAT);
    expect(doc().file?.changes).toEqual([]);
    await edit(SUM);
    expect(doc().file?.changes).toEqual([expect.objectContaining({ before: 'float', after: 'int' })]);
  });

  it('a type of a line that is newer than what was seen is told too', async () => {
    await openEnv(body('fn main()\n  let float gain = 0.5\n'));
    for (const more of ['  var sum = 1\n', '  var sum = 1\n  sum = sum * gain\n']) {
      disk.env = body(`fn main()\n  let float gain = 0.5\n${more}`);
      tell();
      await vi.advanceTimersByTimeAsync(EDIT_MS);
      checks.run('env');
    }
    expect(doc().file?.changes).toEqual([expect.objectContaining({ label: 'sum', before: 'int', after: 'float', edited: false })]);
  });

  it('**Try again** while an edit waits checks the new text once', async () => {
    await openEnv();
    disk.env = SUM_FLOAT;
    tell();
    await vi.advanceTimersByTimeAsync(EDIT_MS);
    checks.waiting.get('env')!.onStop('time');
    disk.env = SUM;
    tell();
    await settle();
    tryAttoAgain('env');
    expect(checks.run('env')).toBe(SUM);
    await vi.advanceTimersByTimeAsync(1000);
    expect(checks.waiting.size).toBe(0);
    expect(doc().file).toMatchObject({ text: SUM, report: {} });
  });

  it('a program over the limit of the listing is read again when the server tells something', async () => {
    disk = { env: SUM };
    const list = () => useStore.setState({ atto: { files: [], left: 1 } });
    list();
    openAttoTab('env');
    await settle();
    checks.run('env');
    disk.env = SUM_FLOAT;
    list();
    await vi.advanceTimersByTimeAsync(EDIT_MS);
    expect(checks.run('env')).toBe(SUM_FLOAT);
  });

  it('back to the text on screen: nothing is checked', async () => {
    await openEnv();
    disk.env = SUM_FLOAT;
    tell();
    await settle();
    disk.env = SUM;
    tell();
    await vi.advanceTimersByTimeAsync(1000);
    expect(checks.waiting.size).toBe(0);
    expect(doc().file?.text).toBe(SUM);
  });

  it('while the tab is closed: read when it is opened again, and still compared with what was seen', async () => {
    const close = await openEnv();
    close();
    disk.env = SUM_FLOAT;
    tell();
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(1);
    openAttoTab('env');
    await vi.advanceTimersByTimeAsync(EDIT_MS);
    checks.run('env');
    expect(doc().file?.changes).toHaveLength(1);
  });

  it('a tab closed while its file is read or checked starts over', async () => {
    disk = { env: SUM };
    tell();
    openAttoTab('env')();
    await settle();
    expect(checks.waiting.size).toBe(0);
    const close = openAttoTab('env');
    await settle();
    expect(checks.waiting.size).toBe(1);
    close();
    expect(checks.waiting.size).toBe(0);
    openAttoTab('env');
    await settle();
    checks.run('env');
    expect(doc().file?.report).toBeTruthy();
  });
});

describe('a check that was stopped', () => {
  it('leaves the program without types, is not tried again by itself, and gets longer when asked', async () => {
    disk = { env: SUM };
    tell();
    openAttoTab('env');
    await settle();
    const c = checks.waiting.get('env')!;
    expect(c.budgetMs).toBe(10_000);
    checks.run('env', 'shape');
    checks.waiting.clear();
    c.onStop('time');
    expect(doc().file).toMatchObject({ report: null, stopped: 'time', shape: { unit: 'env' } });
    tell();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(checks.waiting.size).toBe(0);
    tryAttoAgain('env');
    expect(doc().file?.stopped).toBeUndefined();
    expect(checks.waiting.get('env')?.budgetMs).toBe(60_000);
    checks.run('env');
    expect(doc().file?.report).toBeTruthy();
  });

  it('before anything was found: the text is still there', async () => {
    disk = { env: SUM };
    tell();
    openAttoTab('env');
    await settle();
    checks.waiting.get('env')!.onStop('crash');
    expect(doc()).toMatchObject({ state: 'ready', file: { text: SUM, stopped: 'crash', shape: { unit: '' } } });
  });
});

describe('gone, back, renamed', () => {
  it('not found after a moment; when it comes back, so does everything of it', async () => {
    await openEnv();
    setAttoView('env', { selected: ['k1'] });
    disk = {};
    tell();
    await vi.advanceTimersByTimeAsync(UNLINK_GRACE_MS - 1);
    expect(doc().state).toBe('ready');
    await vi.advanceTimersByTimeAsync(1);
    expect(doc().state).toBe('missing');
    disk = { env: SUM_FLOAT };
    tell();
    await vi.advanceTimersByTimeAsync(EDIT_MS);
    checks.run('env');
    expect(doc()).toMatchObject({ state: 'ready', file: { text: SUM_FLOAT } });
    expect(doc().file?.changes).toHaveLength(1);
    expect(attoTabState(useAtto.getState(), 'env').view.selected).toEqual(['k1']);
  });

  it('written again at once (an editor that replaces the file): nobody notices', async () => {
    await openEnv();
    disk = {};
    tell();
    await vi.advanceTimersByTimeAsync(200);
    disk = { env: SUM };
    tell();
    await vi.advanceTimersByTimeAsync(5000);
    expect(doc().state).toBe('ready');
    expect(checks.waiting.size).toBe(0);
  });

  it.each([
    ['in one step', 0],
    ['first gone, then new', 800],
  ])('renamed %s: the tabs follow with what was open in them', async (_, wait) => {
    await openEnv();
    openAttoTab('env#main');
    const key = doc().file!.shape.functions[0].key;
    enterAttoFunction('env#main', key, { kind: 'use', use: 'main()' }, [{ fn: 'x', use: { kind: 'any' } }]);
    const events: [string, string][][] = [];
    const off = onUiEvent('attoRenamed', ({ tabs }) => events.push(tabs));
    if (wait) {
      disk = {};
      tell();
      await vi.advanceTimersByTimeAsync(wait);
    }
    disk = { 'audio/env2': SUM, twin: 'something else' };
    tell();
    off();
    expect(events).toEqual([[['env', 'audio/env2'], ['env#main', 'audio/env2#main']]]);
    expect(useAtto.getState().docs).toMatchObject({ 'audio/env2': { state: 'ready', file: { info: { name: 'audio/env2' }, report: {} } } });
    expect(useAtto.getState().docs).not.toHaveProperty('env');
    expect(attoTabState(useAtto.getState(), 'audio/env2#main')).toMatchObject({ path: [{ fn: 'x' }], view: { uses: { [key]: { use: 'main()' } } } });
    openAttoTab('audio/env2');
    await vi.advanceTimersByTimeAsync(5000);
    expect(checks.waiting.size).toBe(0);
    expect(doc('audio/env2').state).toBe('ready');
  });

  it('an older copy of the same bytes is not the new name', async () => {
    disk = { env: SUM, copy: SUM };
    tell();
    openAttoTab('env');
    await settle();
    checks.run('env');
    disk = { copy: SUM };
    tell();
    await vi.advanceTimersByTimeAsync(UNLINK_GRACE_MS);
    expect(doc().state).toBe('missing');
  });
});

it('a file that is not read says why, and is read once it can be', async () => {
  disk = { env: 'large' };
  tell();
  openAttoTab('env');
  await settle();
  expect(doc()).toMatchObject({ state: 'refused', refused: 'large', file: null });
  disk = { env: SUM };
  tell();
  await settle();
  checks.run('env');
  expect(doc().state).toBe('ready');
  expect(doc().refused).toBeUndefined();
});

it('an answer that is overtaken by a newer one is dropped', async () => {
  let slow: (r: AttoFileResponse) => void = () => {};
  disk = { env: SUM };
  read.mockImplementationOnce(() => new Promise<AttoFileResponse>((r) => (slow = r)));
  tell();
  openAttoTab('env');
  disk = { env: SUM_FLOAT };
  tell();
  await settle();
  slow({ name: 'env', file: 'atto/env.atto', bytes: 1, version: `v:${SUM}`, text: SUM });
  await settle();
  expect(checks.run('env')).toBe(SUM_FLOAT);
});

it('no connection: said, and read again when it is back', async () => {
  disk = { env: SUM };
  read.mockRejectedValueOnce(new ApiRequestError(0, { error: 'network' }));
  tell();
  openAttoTab('env');
  await settle();
  expect(doc().state).toBe('failed');
  useStore.setState({ wsConnected: false });
  useStore.setState({ wsConnected: true });
  await settle();
  checks.run('env');
  expect(doc().state).toBe('ready');
});

it('a tab of a stored layout before the listing is known, and with an older server', async () => {
  disk = { env: SUM };
  openAttoTab('env');
  openAttoTab('nowhere');
  await settle();
  checks.run('env');
  tell();
  await vi.advanceTimersByTimeAsync(UNLINK_GRACE_MS);
  expect(read.mock.calls.filter(([n]) => n === 'env')).toHaveLength(1);
  expect([doc().state, doc('nowhere').state]).toEqual(['ready', 'missing']);
});

it('an example needs no server', async () => {
  disk = {};
  openAttoTab('example:same');
  openAttoTab('example:nothing');
  vi.useRealTimers();
  await vi.waitFor(() => expect(checks.waiting.has('example:same')).toBe(true));
  checks.run('example:same');
  await vi.waitFor(() => expect(doc('example:nothing').state).toBe('missing'));
  expect(doc('example:same').file?.report?.functions.map((f) => f.name)).toEqual(['same', 'main']);
  expect(read).not.toHaveBeenCalled();
});

it('names that every object has are only names', async () => {
  disk = { constructor: SUM };
  tell();
  openAttoTab('constructor');
  await settle();
  checks.run('constructor');
  expect(useAtto.getState().docs['constructor'].file?.text).toBe(SUM);
});
