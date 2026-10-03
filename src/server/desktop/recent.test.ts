/**
 * `<H>/desktop/recent.json` (spec §14.5 step 5): read, add (newest first, no duplicates, at most 10, atomic, the
 * format of the spec), and the picker's start folder (the newest that still exists, else the home folder).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RECENT_MAX } from '../../shared/desktop';
import { removeTree } from '../testSpawn';
import { addRecent, pickerStartFolder, readRecent } from './recent';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

describe('recent.json', () => {
  it('missing, not JSON, not the shape → nothing', async () => {
    const dir = await tmp('hlg-recent-');
    const file = path.join(dir, 'desktop', 'recent.json');
    expect(await readRecent(file)).toEqual([]);
    await fsp.mkdir(path.dirname(file));
    for (const text of ['{', '[]', '{"folders": "x"}', '\uFEFF{"folders": 3}']) {
      await fsp.writeFile(file, text);
      expect(await readRecent(file), text).toEqual([]);
    }
    await fsp.writeFile(file, '\uFEFF{"folders": ["/a", 3, "/b", "/a"]}');
    expect(await readRecent(file)).toEqual(['/a', '/b']);
  });

  it('add: in front, an older copy dropped, at most 10; written as JSON.stringify(_, null, 2) + LF (folders created)', async () => {
    const dir = await tmp('hlg-recent-add-');
    const file = path.join(dir, 'h', 'desktop', 'recent.json');
    await addRecent(file, '/p/one ✨', 'linux');
    await addRecent(file, '/p/two', 'linux');
    await addRecent(file, '/p/one ✨', 'linux');
    expect(fs.readFileSync(file, 'utf8')).toBe(`${JSON.stringify({ folders: ['/p/one ✨', '/p/two'] }, null, 2)}\n`);
    for (let i = 0; i < 12; i++) await addRecent(file, `/p/${i}`, 'linux');
    const folders = await readRecent(file);
    expect(folders).toHaveLength(RECENT_MAX);
    expect(folders[0]).toBe('/p/11');
    // Windows compares roots ignoring letter case
    const win = path.join(dir, 'win.json');
    await addRecent(win, 'C:\\Users\\Ada\\Synth', 'win32');
    await addRecent(win, 'c:\\users\\ada\\synth', 'win32');
    expect(await readRecent(win)).toEqual(['c:\\users\\ada\\synth']);
  });

  it('keeps unknown keys of the file', async () => {
    const dir = await tmp('hlg-recent-keep-');
    const file = path.join(dir, 'recent.json');
    await fsp.writeFile(file, JSON.stringify({ folders: ['/a'], future: { x: 1 } }));
    await addRecent(file, '/b', 'linux');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ folders: ['/b', '/a'], future: { x: 1 } });
  });

  it('the picker opens on the newest recent folder that still exists, else the home folder', async () => {
    const dir = await tmp('hlg-recent-start-');
    const file = path.join(dir, 'recent.json');
    const home = path.join(dir, 'home');
    expect(await pickerStartFolder(file, home)).toBe(home);
    const kept = path.join(dir, 'kept ü');
    await fsp.mkdir(kept);
    await fsp.writeFile(path.join(dir, 'a file'), '');
    await fsp.writeFile(file, JSON.stringify({ folders: [path.join(dir, 'gone'), path.join(dir, 'a file'), kept] }));
    expect(await pickerStartFolder(file, home)).toBe(kept);
  });
});
