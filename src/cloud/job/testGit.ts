/**
 * Test-only git fixtures for the job and wsd tests: a temp folder, git run with a clean configuration (the
 * developer's own ~/.gitconfig never matters), bare "GitHub" repositories served by `createFakeGitHttp` on
 * 127.0.0.1, and source repositories to make bundles from. Never imported by product code.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createFakeGitHttp } from '../testing/fakeGitHttp';

export interface GitWorld {
  dir: string;
  /** Environment for the test's own git commands (clean global config). */
  env: NodeJS.ProcessEnv;
  /** Root of the served bare repositories (`<root>/<owner>/<repo>.git`). */
  root: string;
  /** http://127.0.0.1:<port> */
  url: string;
  /** token → "owner/repo" */
  tokens: Map<string, string>;
  record: { method: string; path: string; repo: string; user: string | null; status: number }[];
  git(cwd: string, args: string[], extraEnv?: NodeJS.ProcessEnv): string;
  /** A bare repository on the fake GitHub. */
  bare(fullName: string, defaultBranch?: string): string;
  /** A working repository with one commit on `branch` (returns its folder). */
  source(name: string, branch?: string): string;
  commit(repo: string, file: string, content: string): string;
  bundle(repo: string, ref: string): Buffer;
  close(): Promise<void>;
}

export async function makeGitWorld(): Promise<GitWorld> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg job ü-'));
  const home = path.join(dir, 'home');
  await fsp.mkdir(home);
  const cfg = path.join(home, '.gitconfig');
  await fsp.writeFile(cfg, '[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: cfg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()),
    LC_ALL: 'C',
  };
  const root = path.join(dir, 'github');
  await fsp.mkdir(root);
  const tokens = new Map<string, string>();
  const record: GitWorld['record'] = [];
  const handler = createFakeGitHttp({ root, tokenRepo: (t) => tokens.get(t) ?? null, record });
  const server = http.createServer((req, res) => {
    if (!handler(req, res)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const git = (cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
    execFileSync('git', args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let n = 0;
  return {
    dir,
    env,
    root,
    url,
    tokens,
    record,
    git,
    bare(fullName, defaultBranch = 'main') {
      const p = path.join(root, `${fullName}.git`);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      git(dir, ['init', '--bare', '--quiet', `--initial-branch=${defaultBranch}`, p]);
      return p;
    },
    source(name, branch = 'main') {
      const p = path.join(dir, 'src', name);
      fs.mkdirSync(p, { recursive: true });
      git(p, ['init', '--quiet', `--initial-branch=${branch}`]);
      fs.writeFileSync(path.join(p, '.hlg'), 'main: main\n');
      git(p, ['add', '.']);
      git(p, ['commit', '--quiet', '-m', 'first']);
      return p;
    },
    commit(repo, file, content) {
      fs.writeFileSync(path.join(repo, file), content);
      git(repo, ['add', file]);
      git(repo, ['commit', '--quiet', '-m', `change ${++n}`]);
      return git(repo, ['rev-parse', 'HEAD']);
    },
    bundle(repo, ref) {
      return execFileSync('git', ['bundle', 'create', '-', ref], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await fsp.rm(dir, { recursive: true, force: true });
    },
  };
}
