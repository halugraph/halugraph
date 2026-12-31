/** `take` of scripts/atto-core.mjs with a small checkout made here (spec §15.2). The copy itself: src/shared/atto/core.test.ts. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FILES, sha256, take } from './atto-core.mjs';

let from: string;
const git = (...args: string[]) => execFileSync('git', ['-C', from, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' });
const source = (files: Record<string, Uint8Array>) => JSON.parse(Buffer.from(files['core/SOURCE.json']).toString('utf8')) as { commit: string; uncommitted?: true; files: Record<string, string> };
const text = (b: Uint8Array) => Buffer.from(b).toString('utf8');

beforeAll(() => {
  from = fs.mkdtempSync(path.join(os.tmpdir(), 'atto core ü-'));
  git('init', '-q');
  for (const file of Object.values(FILES)) {
    fs.mkdirSync(path.dirname(path.join(from, file)), { recursive: true });
    fs.writeFileSync(path.join(from, file), `first ${file}\n`);
  }
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  fs.writeFileSync(path.join(from, FILES['core/solve.ts']), 'edited\n');
});
afterAll(() => fs.rmSync(from, { recursive: true, force: true, maxRetries: 3 }));

it('takes the files of a commit, whatever lies in the working tree', () => {
  const files = take({ from });
  expect(Object.keys(files).sort()).toEqual([...Object.keys(FILES), 'core/SOURCE.json'].sort());
  expect(text(files['core/solve.ts'])).toBe(`first ${FILES['core/solve.ts']}\n`);
  const s = source(files);
  expect(s.commit).toBe(git('rev-parse', 'HEAD').trim());
  expect(s).not.toHaveProperty('uncommitted');
  for (const [file, hash] of Object.entries(s.files)) expect(sha256(files[file])).toBe(hash);
});

it('says so when it takes files that are not committed, and changes nothing there', () => {
  const before = git('status', '--porcelain');
  const files = take({ from, workingTree: true });
  expect(text(files['core/solve.ts'])).toBe('edited\n');
  expect(source(files).uncommitted).toBe(true);
  expect(git('status', '--porcelain')).toBe(before);
});

it('refuses a commit that is not there', () => {
  expect(() => take({ from, commit: 'no-such-commit' })).toThrow();
});
