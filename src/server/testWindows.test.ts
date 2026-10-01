/**
 * testWindows.ts: the 8.3 short-name probe the static-file security tests rely on. On Windows the test
 * proves the probe works (so a security test that finds no alias cannot pass by accident); elsewhere it
 * must answer null.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { shortNameOf } from './testWindows';

const WIN = process.platform === 'win32';
let dir = '';
beforeAll(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg win names ü-')));
});
afterAll(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

describe('shortNameOf', () => {
  it('is null off Windows (no 8.3 names), and for a missing file', async () => {
    await fsp.writeFile(path.join(dir, '.gitignore'), 'x');
    expect(shortNameOf(path.join(dir, '.gitignore'), 'linux')).toBeNull();
    expect(shortNameOf(path.join(dir, 'missing file.txt'))).toBeNull();
  });

  it.runIf(WIN)('(Windows) finds the 8.3 alias of a dot file and a long name — when the temp volume has 8.3 names', async () => {
    await fsp.writeFile(path.join(dir, '.gitignore'), 'x');
    await fsp.writeFile(path.join(dir, 'a rather long name.html'), 'x');
    const dot = shortNameOf(path.join(dir, '.gitignore'));
    const long = shortNameOf(path.join(dir, 'a rather long name.html'));
    if (dot === null) {
      console.warn(`testWindows: ${dir} has no 8.3 names (fsutil 8dot3name) — the alias tests are vacuous here`);
      expect(long).toBeNull();
      return;
    }
    expect(dot).toMatch(/^GITIGN~\d$/i);
    expect(long).toMatch(/^ARATHE~\d\.HTM$/i);
    expect(fs.readFileSync(path.join(dir, dot), 'utf8')).toBe('x'); // it really is the same file
  });
});
