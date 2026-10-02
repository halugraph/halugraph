/**
 * cloneTemplate / applyTemplateHlg (spec §13.8 New project from a template) against a real git over a public,
 * read-only smart HTTP server on 127.0.0.1 (`startAnonymousGitServer`, `insecureHttp`). The repositories are
 * untrusted: every refusal leaves nothing behind, git never reads the caller's own configuration.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { removeTree } from '../../server/testSpawn';
import { parseHlgYaml } from '../../shared/yaml';
import { startAnonymousGitServer, type AnonymousGitServer } from '../testing/fakeGitHttp';
import { descendantProcesses } from '../testing/harness';
import { ProjectError } from './projects';
import type { GitRunResult } from './gitExec';
import { applyTemplateHlg, CHECKOUT_EXTRA_INODES, checkoutCaps, classifyCloneFailure, cloneTemplate, TEMPLATE_LIMITS, TEMPLATE_LINK_FIX, templateGitConfig, watchedCheckout, watchFolder, type TemplateLimits } from './templates';

type FileSpec = string | Buffer | { symlink: string } | { gitlink: string };

let dir: string;
let served: string;
let server: AnonymousGitServer;
let makerEnv: NodeJS.ProcessEnv;
let projects: string;
let n = 0;

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = makerEnv): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function writeFiles(work: string, files: Record<string, FileSpec>): Promise<void> {
  for (const [name, spec] of Object.entries(files)) {
    const p = path.join(work, name);
    await fsp.mkdir(path.dirname(p), { recursive: true });
    if (typeof spec === 'string' || Buffer.isBuffer(spec)) await fsp.writeFile(p, spec);
    else if ('symlink' in spec) await fsp.symlink(spec.symlink, p);
  }
}

/** Stage `files` (gitlinks straight into the index: `git add -A` would drop them, there is no checkout of them). */
async function stage(work: string, files: Record<string, FileSpec>): Promise<void> {
  await writeFiles(work, files);
  git(work, ['add', '-A']);
  for (const [name, spec] of Object.entries(files)) {
    if (typeof spec === 'object' && !Buffer.isBuffer(spec) && 'gitlink' in spec) git(work, ['update-index', '--add', '--cacheinfo', `160000,${spec.gitlink},${name}`]);
  }
}

/**
 * A served template `<url>/templates/<id>.git`: one commit per entry of `commits` on `defaultBranch` (more branches
 * and tags on request) → its URL.
 */
async function template(
  id: string,
  commits: Record<string, FileSpec>[],
  o: { defaultBranch?: string; branches?: Record<string, Record<string, FileSpec>>; tags?: string[]; bare?: 'empty' } = {},
): Promise<string> {
  const branch = o.defaultBranch ?? 'main';
  const bare = path.join(served, 'templates', `${id}.git`);
  await fsp.mkdir(path.dirname(bare), { recursive: true });
  git(dir, ['init', '--bare', '--quiet', `--initial-branch=${branch}`, bare]);
  if (o.bare === 'empty') return `${server.url}/templates/${id}.git`;
  const work = path.join(dir, 'work', `${id}-${++n}`);
  await fsp.mkdir(work, { recursive: true });
  git(work, ['init', '--quiet', `--initial-branch=${branch}`]);
  for (const [i, files] of commits.entries()) {
    await stage(work, files);
    git(work, ['commit', '--quiet', '--allow-empty', '-m', `template commit ${i + 1}`]);
  }
  for (const t of o.tags ?? []) git(work, ['tag', '-a', '-m', t, t]);
  for (const [b, files] of Object.entries(o.branches ?? {})) {
    git(work, ['checkout', '--quiet', '-b', b]);
    await stage(work, files);
    git(work, ['commit', '--quiet', '-m', `on ${b}`]);
    git(work, ['checkout', '--quiet', branch]);
  }
  git(work, ['push', '--quiet', bare, '--all']);
  if (o.tags?.length) git(work, ['push', '--quiet', bare, '--tags']);
  return `${server.url}/templates/${id}.git`;
}

const HLG = 'halugraph: 0.1.0\nname: haluworld\ndescription: Hello, world.\nmain: main\ncreated: 2026-01-01T00:00:00Z\nmood: sunny\n';

function dest(slug = 'x'): string {
  return path.join(projects, `.template-${slug}-${crypto.randomBytes(6).toString('hex')}`);
}

async function refusal(p: Promise<unknown>): Promise<ProjectError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ProjectError);
    return e as ProjectError;
  }
  throw new Error('expected a ProjectError');
}

/** Nothing of a refused clone is left: neither `d` nor anything else in ~/projects. */
async function nothingLeft(d: string): Promise<void> {
  expect(fs.existsSync(d), d).toBe(false);
  expect(await fsp.readdir(projects)).toEqual([]);
}

const gitProcesses = (): string[] => descendantProcesses().map((p) => p.args).filter((a) => /\bgit\b/.test(a));

describe.skipIf(process.platform === 'win32')('cloneTemplate (spec §13.8 New project from a template) — cloud mode is Linux-only (spec §13)', () => {
  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg tpl ü-'));
    const home = path.join(dir, 'maker home');
    await fsp.mkdir(home);
    await fsp.writeFile(path.join(home, '.gitconfig'), '[user]\n\tname = Template Maker\n\temail = maker@example.invalid\n');
    makerEnv = {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()),
      LC_ALL: 'C',
    };
    served = path.join(dir, 'served');
    server = await startAnonymousGitServer({ root: served });
  });
  afterAll(async () => {
    await server?.close();
    await removeTree(dir);
  });
  beforeEach(async () => {
    projects = path.join(dir, `home ${++n}`, 'projects');
    await fsp.mkdir(projects, { recursive: true });
  });

  it('the git configuration of every step (spec §13.8): job-style safety plus the template flags; http only with insecureHttp', () => {
    const cfg = templateGitConfig(false).join(' ');
    for (const pair of [
      'core.hooksPath=/dev/null',
      'protocol.allow=never',
      'protocol.https.allow=always',
      'credential.helper=',
      'core.askPass=',
      'http.followRedirects=initial',
      'transfer.fsckObjects=true',
      'fetch.fsckObjects=true',
      'transfer.bundleURI=false',
      'submodule.recurse=false',
      'core.protectNTFS=true',
      'core.protectHFS=true',
      'gc.auto=0',
      'maintenance.auto=false',
      'http.lowSpeedLimit=1024',
      'http.lowSpeedTime=60',
    ]) {
      expect(cfg).toContain(`-c ${pair}`);
    }
    expect(cfg).not.toContain('protocol.http.allow');
    expect(templateGitConfig(true).join(' ')).toContain('-c protocol.http.allow=always');
    expect(TEMPLATE_LIMITS).toEqual({
      budgetMs: 300_000,
      maxRepoBytes: 512 * 1024 * 1024,
      maxObjects: 200_000,
      maxEntries: 50_000,
      maxBlobBytes: 1024 * 1024 * 1024,
      maxCheckoutBytes: 1536 * 1024 * 1024,
      maxHlgBytes: 1024 * 1024,
      watchIntervalMs: 1000,
    });
  });

  it('clones the default branch with its history, no tags, no remote — and ignores a hostile git configuration of the caller', async () => {
    const url = await template('haluworld', [{ '.hlg': HLG, 'graphs/main.yml': 'nodes: []\n', '.gitattributes': '* filter=x\n' }, { 'README.md': '# haluworld\n' }], {
      defaultBranch: 'trunk',
      branches: { other: { 'other.txt': 'x' } },
      tags: ['v1'],
    });
    // the caller's environment points git at a hostile configuration: none of it may play a part
    const hostile = path.join(dir, `hostile ${n}`);
    const hooks = path.join(hostile, 'hooks');
    await fsp.mkdir(hooks, { recursive: true });
    const marker = (name: string) => path.join(hostile, `ran-${name}`);
    for (const h of ['post-checkout', 'pre-commit', 'post-commit', 'reference-transaction', 'post-index-change']) {
      await fsp.writeFile(path.join(hooks, h), `#!/bin/sh\ntouch '${marker(h)}'\n`, { mode: 0o755 });
    }
    const fsmonitor = path.join(hostile, 'fsmonitor.sh');
    await fsp.writeFile(fsmonitor, `#!/bin/sh\ntouch '${marker('fsmonitor')}'\n`, { mode: 0o755 });
    const cfg = [
      `[url "http://127.0.0.1:1/"]\n\tinsteadOf = ${server.url}/`,
      '[http]\n\tproxy = http://127.0.0.1:1',
      `[credential]\n\thelper = "!touch '${marker('credential')}'"`,
      `[core]\n\thooksPath = ${hooks}\n\tfsmonitor = ${fsmonitor}\n\taskPass = /bin/false`,
      `[filter "x"]\n\tsmudge = "touch '${marker('smudge')}'; cat"\n\tclean = cat\n\trequired = true`,
      '[protocol]\n\tallow = always',
    ].join('\n');
    await fsp.writeFile(path.join(hostile, '.gitconfig'), `${cfg}\n`);
    const env = { ...process.env, HOME: hostile, GIT_CONFIG_GLOBAL: path.join(hostile, '.gitconfig'), GIT_CONFIG_SYSTEM: path.join(hostile, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '0', GIT_DIR: hostile, GIT_CONFIG_PARAMETERS: "'http.proxy'='http://127.0.0.1:1'" };
    const d = dest('hello');
    const r = await cloneTemplate({ source: { id: 'haluworld', url, insecureHttp: true }, dest: d, env });
    expect(r.branch).toBe('trunk');
    expect(r.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(d, ['rev-parse', 'HEAD'])).toBe(r.sha);
    expect(git(d, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/trunk');
    expect(git(d, ['log', '--format=%s']).split('\n')).toEqual(['template commit 2', 'template commit 1']);
    expect(fs.readFileSync(path.join(d, '.hlg'), 'utf8')).toBe(HLG);
    expect(fs.readFileSync(path.join(d, 'README.md'), 'utf8')).toBe('# haluworld\n');
    expect(git(d, ['status', '--porcelain'])).toBe('');
    // only the one branch, no tags, no remote (and nothing about one in .git/config)
    expect(git(d, ['for-each-ref', '--format=%(refname)'])).toBe('refs/heads/trunk');
    expect(git(d, ['remote'])).toBe('');
    expect(() => git(d, ['config', '--local', '--get-regexp', '^(remote|branch)\\.'])).toThrow();
    expect(fs.readFileSync(path.join(d, '.git', 'config'), 'utf8')).not.toMatch(/remote|branch|insteadOf|proxy|hooksPath|fsmonitor/i);
    for (const m of ['credential', 'smudge', 'fsmonitor', 'post-checkout', 'pre-commit', 'post-commit', 'reference-transaction', 'post-index-change']) expect(fs.existsSync(marker(m)), m).toBe(false);
    expect(gitProcesses()).toEqual([]);
  });

  it('a configured branch: that branch only, at its commit', async () => {
    const url = await template('branchy', [{ '.hlg': HLG }], { branches: { 'stable/ü': { '.hlg': `${HLG}extra: 1\n`, 'stable.txt': 's' } } });
    const d = dest();
    const r = await cloneTemplate({ source: { id: 'branchy', url, branch: 'stable/ü', insecureHttp: true }, dest: d, env: process.env });
    expect(r.branch).toBe('stable/ü');
    expect(git(d, ['for-each-ref', '--format=%(refname)'])).toBe('refs/heads/stable/ü');
    expect(fs.readFileSync(path.join(d, 'stable.txt'), 'utf8')).toBe('s');
    expect(git(d, ['log', '--format=%s']).split('\n')).toEqual(['on stable/ü', 'template commit 1']);
  });

  it('submodules are never fetched: a gitlink is no more than an empty folder', async () => {
    const elsewhere = await template('elsewhere', [{ '.hlg': HLG, 'secret.txt': 'from elsewhere' }]);
    const url = await template('subby', [{ '.hlg': HLG, '.gitmodules': `[submodule "sub"]\n\tpath = sub\n\turl = ${elsewhere}\n`, sub: { gitlink: 'a'.repeat(40) } }]);
    const d = dest();
    await cloneTemplate({ source: { id: 'subby', url, insecureHttp: true }, dest: d, env: process.env });
    // git reset --hard leaves an uninitialized submodule out (a plain checkout makes it an empty folder): either way empty
    const sub = path.join(d, 'sub');
    if (fs.existsSync(sub)) expect(fs.readdirSync(sub)).toEqual([]);
    expect(fs.existsSync(path.join(d, '.git', 'modules'))).toBe(false);
    expect(fs.readFileSync(path.join(d, '.git', 'config'), 'utf8')).not.toContain('submodule');
    expect(git(d, ['ls-files', '--stage', 'sub'])).toBe(`160000 ${'a'.repeat(40)} 0\tsub`);
  });

  it.each([
    ['no .hlg', { 'README.md': 'not a project' }],
    ['.hlg a symbolic link', { 'real.yml': HLG, '.hlg': { symlink: 'real.yml' } }],
    ['.hlg a folder', { '.hlg/x': 'y' }],
    ['.hlg with a YAML error', { '.hlg': 'name: [unclosed\n' }],
    ['.hlg not a mapping', { '.hlg': '- a\n- b\n' }],
  ] as [string, Record<string, FileSpec>][])('not a project (%s) → 409 not-a-project, nothing left', async (name, files) => {
    const id = `nap-${++n}`;
    const url = await template(id, [files]);
    const d = dest();
    const e = await refusal(cloneTemplate({ source: { id, url, insecureHttp: true }, dest: d, env: process.env }));
    expect([e.status, e.code], `${name}: ${e.message}`).toEqual([409, 'not-a-project']);
    await nothingLeft(d);
  });

  it('a .hlg over the limit → 409 not-a-project', async () => {
    const url = await template('bighlg', [{ '.hlg': `${HLG}# ${'x'.repeat(200)}\n` }]);
    const d = dest();
    const e = await refusal(cloneTemplate({ source: { id: 'bighlg', url, insecureHttp: true }, dest: d, env: process.env, limits: { maxHlgBytes: 100 } }));
    expect([e.status, e.code]).toEqual([409, 'not-a-project']);
    await nothingLeft(d);
  });

  it.each([
    ['k → /etc/passwd', '/etc/passwd'],
    ['k → ../../x', '../../x'],
    ['k → ..', '..'],
  ])('a refused symbolic link (%s) → 422 template-invalid, nothing checked out, nothing left', async (_name, target) => {
    const id = `linky-${++n}`;
    const url = await template(id, [{ '.hlg': HLG, k: { symlink: target } }]);
    const d = dest();
    const e = await refusal(cloneTemplate({ source: { id, url, insecureHttp: true }, dest: d, env: process.env }));
    expect([e.status, e.code]).toEqual([422, 'template-invalid']);
    expect(e.message).toContain('k → ');
    expect(e.hint).toBe(TEMPLATE_LINK_FIX);
    await nothingLeft(d);
  });

  it('limits: objects, tree entries, blob bytes, repository bytes → 413 template-too-large, nothing left', async () => {
    const url = await template('roomy', [{ '.hlg': HLG, 'a.txt': 'a'.repeat(2000), 'b.txt': 'b', 'c.txt': 'c', 'd/e.txt': 'e' }, { 'f.txt': 'f' }]);
    const cases: [string, Partial<TemplateLimits>][] = [
      ['objects', { maxObjects: 3 }],
      ['entries', { maxEntries: 3 }],
      ['blob bytes', { maxBlobBytes: 1000 }],
      ['repository bytes', { maxRepoBytes: 1024, watchIntervalMs: 5 }],
    ];
    for (const [name, limits] of cases) {
      const d = dest();
      const e = await refusal(cloneTemplate({ source: { id: 'roomy', url, insecureHttp: true }, dest: d, env: process.env, limits }));
      expect([e.status, e.code], `${name}: ${e.message}`).toEqual([413, 'template-too-large']);
      await nothingLeft(d);
    }
    // within the limits it is fine (7 entries: 6 files and the folder d)
    const d = dest();
    await cloneTemplate({ source: { id: 'roomy', url, insecureHttp: true }, dest: d, env: process.env, limits: { maxObjects: 50, maxEntries: 7, maxBlobBytes: 5000 } });
    expect(fs.existsSync(path.join(d, '.hlg'))).toBe(true);
    const d2 = dest();
    const e = await refusal(cloneTemplate({ source: { id: 'roomy', url, insecureHttp: true }, dest: d2, env: process.env, limits: { maxEntries: 6 } }));
    expect([e.status, e.code, e.message]).toEqual([413, 'template-too-large', 'the template has more than 6 files and folders']);
    expect(fs.existsSync(d2)).toBe(false);
  });

  it('folders count as entries: one folder stored once but reused at many paths is checked out at every one → 413, nothing left', async () => {
    // 30 copies of a 10-deep chain x<i>/d/…/d/f: git stores the chain once (31 files, 13 objects), the checkout makes
    // 330 folders — 361 entries in all
    const files: Record<string, FileSpec> = { '.hlg': HLG };
    for (let i = 0; i < 30; i++) files[`x${i}/${Array(10).fill('d').join('/')}/f`] = 'x';
    const url = await template('dirs', [files]);
    const d = dest();
    const e = await refusal(cloneTemplate({ source: { id: 'dirs', url, insecureHttp: true }, dest: d, env: process.env, limits: { maxEntries: 360 } }));
    expect([e.status, e.code, e.message]).toEqual([413, 'template-too-large', 'the template has more than 360 files and folders']);
    await nothingLeft(d);
    expect(gitProcesses()).toEqual([]);
    const ok = dest();
    await cloneTemplate({ source: { id: 'dirs', url, insecureHttp: true }, dest: ok, env: process.env, limits: { maxEntries: 361 } });
    expect(fs.readFileSync(path.join(ok, 'x29', ...Array(10).fill('d'), 'f'), 'utf8')).toBe('x');
  });

  const IDS = '$Id$'.repeat(16 * 1024);
  const utf32le = (s: string): Buffer => {
    const b = Buffer.alloc(s.length * 4);
    for (let i = 0; i < s.length; i++) b.writeUInt32LE(s.charCodeAt(i), i * 4);
    return b;
  };
  it.each([
    ['ident', 'big.txt ident\n', IDS],
    // the working tree holds UTF-32: `git add` stores it as UTF-8 (the blob: 64 KiB)
    ['ident, eol=crlf and working-tree-encoding', 'big.txt ident eol=crlf working-tree-encoding=UTF-32LE\n', utf32le(IDS)],
  ] as [string, string, FileSpec][])("the checkout is measured: a .gitattributes that writes files larger than their blobs (%s) → 413, git stopped, nothing left", async (_name, attrs, big) => {
    // a blob of 64 KiB of `$Id$`, checked out as `$Id: <40 hex> $` each: about 770 KB (×4 again as UTF-32)
    const id = `expand-${++n}`;
    const url = await template(id, [{ '.hlg': HLG, '.gitattributes': attrs, 'big.txt': big }]);
    const d = dest();
    const limits: Partial<TemplateLimits> = { maxBlobBytes: 128 * 1024, maxCheckoutBytes: 512 * 1024, watchIntervalMs: 5 };
    const e = await refusal(cloneTemplate({ source: { id, url, insecureHttp: true }, dest: d, env: process.env, limits }));
    expect([e.status, e.code], e.message).toEqual([413, 'template-too-large']);
    expect(e.message).toMatch(/^the template's checkout is larger than 524288 bytes/);
    await nothingLeft(d);
    expect(gitProcesses()).toEqual([]);
    // the attributes themselves are honoured: with room for it, the file is checked out expanded
    const ok = dest();
    await cloneTemplate({ source: { id, url, insecureHttp: true }, dest: ok, env: process.env, limits: { ...limits, maxCheckoutBytes: 16 * 1024 * 1024 } });
    expect(fs.statSync(path.join(ok, 'big.txt')).size).toBeGreaterThan(700_000);
  });

  it('checkoutCaps: the checkout may add maxCheckoutBytes, and maxEntries inodes plus a few of git\'s own (the index …)', () => {
    expect(checkoutCaps({ bytes: 1000, inodes: 30 }, { ...TEMPLATE_LIMITS, maxEntries: 5 })).toEqual({ maxBytes: 1000 + TEMPLATE_LIMITS.maxCheckoutBytes, maxInodes: 30 + 5 + CHECKOUT_EXTRA_INODES });
    expect(CHECKOUT_EXTRA_INODES).toBeGreaterThanOrEqual(8);
    expect(CHECKOUT_EXTRA_INODES).toBeLessThanOrEqual(64);
  });

  it('the watchdog stops a download that grows past the limit while git still runs (git killed, nothing left)', async () => {
    // incompressible content, deterministic (a hash chain), served slowly through a throttling proxy
    const chunks: Buffer[] = [];
    let h = Buffer.from('haluworld');
    for (let i = 0; i < (3 * 1024 * 1024) / 32; i++) chunks.push((h = crypto.createHash('sha256').update(h).digest()));
    await template('huge', [{ '.hlg': HLG, 'big.bin': Buffer.concat(chunks) }]);
    const upstream = new URL(server.url);
    const proxy = http.createServer((req, res) => {
      const up = http.request({ host: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers: req.headers }, (ur) => {
        res.writeHead(ur.statusCode ?? 502, ur.headers);
        const slow = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            let off = 0;
            const push = () => {
              if (off >= chunk.length) return cb();
              this.push(chunk.subarray(off, off + 16 * 1024));
              off += 16 * 1024;
              setTimeout(push, 10);
            };
            push();
          },
        });
        ur.pipe(slow).pipe(res);
      });
      up.on('error', () => res.destroy());
      req.pipe(up);
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
    try {
      const url = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}/templates/huge.git`;
      const d = dest();
      const e = await refusal(cloneTemplate({ source: { id: 'huge', url, insecureHttp: true }, dest: d, env: process.env, limits: { maxRepoBytes: 512 * 1024, watchIntervalMs: 20 } }));
      expect([e.status, e.code]).toEqual([413, 'template-too-large']);
      expect(e.message).toMatch(/while downloading/);
      await nothingLeft(d);
      expect(gitProcesses()).toEqual([]);
    } finally {
      proxy.closeAllConnections();
      await new Promise((r) => proxy.close(r));
    }
  });

  it('the time budget: a server that never answers → 504 timeout, git and its helpers killed, nothing left', async () => {
    const sockets = new Set<net.Socket>();
    const stall = net.createServer((s) => {
      sockets.add(s);
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => stall.listen(0, '127.0.0.1', () => r()));
    try {
      const url = `http://127.0.0.1:${(stall.address() as net.AddressInfo).port}/templates/stall.git`;
      const d = dest();
      const e = await refusal(cloneTemplate({ source: { id: 'stall', url, insecureHttp: true }, dest: d, env: process.env, limits: { budgetMs: 1500 } }));
      expect([e.status, e.code]).toEqual([504, 'timeout']);
      await nothingLeft(d);
      expect(gitProcesses()).toEqual([]);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => stall.close(r));
    }
  });

  it('a signal stops the clone (the supervisor shutting down): 503, nothing left', async () => {
    const sockets = new Set<net.Socket>();
    const stall = net.createServer((s) => {
      sockets.add(s);
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => stall.listen(0, '127.0.0.1', () => r()));
    try {
      const url = `http://127.0.0.1:${(stall.address() as net.AddressInfo).port}/templates/stall.git`;
      const d = dest();
      const ac = new AbortController();
      const p = cloneTemplate({ source: { id: 'stall', url, insecureHttp: true }, dest: d, env: process.env, signal: ac.signal });
      await new Promise<void>((r) => {
        const t = setInterval(() => {
          if (sockets.size > 0) {
            clearInterval(t);
            r();
          }
        }, 10);
      });
      ac.abort();
      const e = await refusal(p);
      expect(e.status).toBe(503);
      await nothingLeft(d);
      expect(gitProcesses()).toEqual([]);
      // an aborted signal never starts git
      const e2 = await refusal(cloneTemplate({ source: { id: 'stall', url, insecureHttp: true }, dest: d, env: process.env, signal: AbortSignal.abort() }));
      expect(e2.status).toBe(503);
      await nothingLeft(d);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => stall.close(r));
    }
  });

  it('a repository that cannot be fetched → 502 template-unavailable: a closed port, a missing repository, a missing branch', async () => {
    const closed = await new Promise<number>((r) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const port = (s.address() as net.AddressInfo).port;
        s.close(() => r(port));
      });
    });
    const url = await template('present', [{ '.hlg': HLG }]);
    for (const [name, source] of [
      ['closed port', { id: 'x', url: `http://127.0.0.1:${closed}/templates/x.git`, insecureHttp: true }],
      ['missing repository', { id: 'x', url: `${server.url}/templates/missing.git`, insecureHttp: true }],
      ['missing branch', { id: 'present', url, branch: 'nope', insecureHttp: true }],
    ] as const) {
      const d = dest();
      const e = await refusal(cloneTemplate({ source, dest: d, env: process.env }));
      expect([e.status, e.code], `${name}: ${e.message}`).toEqual([502, 'template-unavailable']);
      expect(e.message).toMatch(/^the template could not be fetched: /);
      await nothingLeft(d);
    }
  });

  it('an empty repository, or a tag instead of a branch → 422 template-invalid', async () => {
    const empty = await template('empty-repo', [], { bare: 'empty' });
    const d1 = dest();
    const e1 = await refusal(cloneTemplate({ source: { id: 'empty-repo', url: empty, insecureHttp: true }, dest: d1, env: process.env }));
    expect([e1.status, e1.code], e1.message).toEqual([422, 'template-invalid']);
    await nothingLeft(d1);
    const tagged = await template('tagged', [{ '.hlg': HLG }], { tags: ['v1'] });
    const d2 = dest();
    const e2 = await refusal(cloneTemplate({ source: { id: 'tagged', url: tagged, branch: 'v1', insecureHttp: true }, dest: d2, env: process.env }));
    expect([e2.status, e2.code], e2.message).toEqual([422, 'template-invalid']);
    await nothingLeft(d2);
  });

  it('a URL or branch the rule refuses never reaches git (400 bad-request)', async () => {
    const record: { method: string; path: string; repo: string; user: string | null; status: number }[] = [];
    const watched = await startAnonymousGitServer({ root: served, record });
    try {
      await template('ok', [{ '.hlg': HLG }]);
      for (const source of [
        { id: 'ok', url: `${watched.url}/templates/ok.git` }, // http without insecureHttp
        { id: 'ok', url: `file://${served}/templates/ok.git`, insecureHttp: true },
        { id: 'ok', url: `${served}/templates/ok.git`, insecureHttp: true },
        { id: 'ok', url: 'ext::sh -c touch% /tmp/x', insecureHttp: true },
        { id: 'ok', url: `${watched.url}/templates/ok.git`, branch: '-f', insecureHttp: true },
        { id: 'ok', url: `${watched.url}/templates/ok.git`, branch: '--upload-pack=touch', insecureHttp: true },
        { id: 'Not A Slug', url: `${watched.url}/templates/ok.git`, insecureHttp: true },
      ]) {
        const d = dest();
        const e = await refusal(cloneTemplate({ source, dest: d, env: process.env }));
        expect([e.status, e.code], JSON.stringify(source)).toEqual([400, 'bad-request']);
        await nothingLeft(d);
      }
      expect(record).toEqual([]);
    } finally {
      await watched.close();
    }
  });

  it('classifyCloneFailure: a full disk → 507 full, fsck → 422, anything else → 502', () => {
    expect(classifyCloneFailure('fatal: write error: No space left on device\n')).toMatchObject({ status: 507, code: 'full' });
    expect(classifyCloneFailure('error: unable to write file: Disk quota exceeded')).toMatchObject({ status: 507, code: 'full' });
    expect(classifyCloneFailure('error: object 1234: badTimezone: invalid author/committer line - bad time zone\nfatal: fsck error in packed object\nfatal: index-pack failed\n')).toMatchObject({ status: 422, code: 'template-invalid' });
    expect(classifyCloneFailure("fatal: unable to access 'https://x/': Could not resolve host: x\n")).toMatchObject({ status: 502, code: 'template-unavailable', message: "the template could not be fetched: fatal: unable to access 'https://x/': Could not resolve host: x" });
    expect(classifyCloneFailure('')).toMatchObject({ status: 502, code: 'template-unavailable' });
  });
});

describe.skipIf(process.platform === 'win32')('watchFolder (the watchdog of a template\'s clone and checkout) — cloud mode is Linux-only (spec §13)', () => {
  let folder: string;
  beforeEach(async () => {
    folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg watch ü-'));
  });
  afterEach(async () => {
    await removeTree(folder);
  });
  const abortOf = (signal: AbortSignal): Promise<void> => (signal.aborted ? Promise.resolve() : new Promise((r) => signal.addEventListener('abort', () => r(), { once: true })));

  it('past maxBytes (allocated) its signal aborts and it says why', async () => {
    const w = watchFolder(folder, { maxBytes: 64 * 1024, maxInodes: Infinity, intervalMs: 5 });
    try {
      await fsp.writeFile(path.join(folder, 'small'), 'x');
      await new Promise((r) => setTimeout(r, 50));
      expect([w.signal.aborted, w.exceeded()]).toEqual([false, null]);
      await fsp.writeFile(path.join(folder, 'big'), crypto.randomBytes(256 * 1024));
      await abortOf(w.signal);
      expect(w.exceeded()).toBe('bytes');
    } finally {
      w.stop();
    }
  });

  it('past maxInodes (files and folders, nested) its signal aborts and it says why', async () => {
    const w = watchFolder(folder, { maxBytes: Infinity, maxInodes: 10, intervalMs: 5 });
    try {
      await fsp.mkdir(path.join(folder, 'a', 'b', 'c'), { recursive: true });
      await new Promise((r) => setTimeout(r, 50));
      expect(w.exceeded()).toBe(null);
      for (let i = 0; i < 10; i++) await fsp.writeFile(path.join(folder, 'a', 'b', 'c', `f${i}`), '');
      await abortOf(w.signal);
      expect(w.exceeded()).toBe('inodes');
    } finally {
      w.stop();
    }
  });

  /** A checkout that writes into `folder` until its signal stops it (≤ `max` steps), then fails like a killed git. */
  const writer = (make: (i: number) => Promise<void>, max = 2000) => {
    const w = {
      stoppedBySignal: false,
      run: async (signal: AbortSignal): Promise<GitRunResult> => {
        for (let i = 0; i < max && !signal.aborted; i++) {
          await make(i);
          await new Promise((r) => setTimeout(r, 2));
        }
        w.stoppedBySignal = signal.aborted;
        if (!signal.aborted) return { code: 0, stdout: '', stderr: '', timedOut: false, aborted: false };
        throw new ProjectError(503, 'stopped: git was killed');
      },
    };
    return w;
  };
  const roomy = (over: Partial<TemplateLimits>): TemplateLimits => ({ ...TEMPLATE_LIMITS, watchIntervalMs: 5, ...over });

  it('watchedCheckout: a checkout still writing past maxCheckoutBytes is stopped through its signal → 413', async () => {
    const w = writer((i) => fsp.writeFile(path.join(folder, `f${i}`), crypto.randomBytes(16 * 1024)));
    const e = await refusal(watchedCheckout(folder, roomy({ maxCheckoutBytes: 64 * 1024 }), w.run, undefined));
    expect([e.status, e.code, e.message]).toEqual([413, 'template-too-large', "the template's checkout is larger than 65536 bytes (stopped while checking out)"]);
    expect(w.stoppedBySignal).toBe(true);
  });

  it('watchedCheckout: a checkout still making folders past maxEntries (+ git\'s own) is stopped → 413', async () => {
    const w = writer((i) => fsp.mkdir(path.join(folder, `d${i}`)));
    const e = await refusal(watchedCheckout(folder, roomy({ maxEntries: 10 }), w.run, undefined));
    expect([e.status, e.code, e.message]).toEqual([413, 'template-too-large', "the template's checkout makes more than 10 files and folders (stopped while checking out)"]);
    expect(w.stoppedBySignal).toBe(true);
  });

  it('watchedCheckout: what a fast checkout wrote between two walks is measured after it → 413; within the caps its result', async () => {
    const quick = (bytes: number) => async (): Promise<GitRunResult> => {
      await fsp.writeFile(path.join(folder, `q${bytes}`), crypto.randomBytes(bytes));
      return { code: 0, stdout: '', stderr: '', timedOut: false, aborted: false };
    };
    const slow = roomy({ maxCheckoutBytes: 64 * 1024, watchIntervalMs: 60_000 });
    const e = await refusal(watchedCheckout(folder, slow, quick(256 * 1024), undefined));
    expect(e.message).toBe("the template's checkout is larger than 65536 bytes");
    await removeTree(folder);
    await fsp.mkdir(folder);
    expect(await watchedCheckout(folder, slow, quick(8 * 1024), undefined)).toMatchObject({ code: 0 });
    // an outer stop is no size problem: its own error stands
    const outer = new AbortController();
    const stop = watchedCheckout(folder, roomy({}), async (signal) => {
      outer.abort();
      expect(signal.aborted).toBe(true);
      throw new ProjectError(503, 'stopped: the workspace is shutting down');
    }, outer.signal);
    expect(await refusal(stop)).toMatchObject({ status: 503 });
  });

  it('an outer signal aborts it (exceeded stays null); after stop() nothing is measured any more', async () => {
    const outer = new AbortController();
    const w = watchFolder(folder, { maxBytes: 1, maxInodes: 1, intervalMs: 5, signal: outer.signal });
    w.stop();
    await fsp.writeFile(path.join(folder, 'big'), crypto.randomBytes(64 * 1024));
    await new Promise((r) => setTimeout(r, 60));
    expect([w.signal.aborted, w.exceeded()]).toEqual([false, null]);
    const w2 = watchFolder(folder, { maxBytes: Infinity, maxInodes: Infinity, intervalMs: 5, signal: outer.signal });
    outer.abort();
    expect(w2.signal.aborted).toBe(true);
    expect(w2.exceeded()).toBe(null);
    w2.stop();
    // an outer signal aborted already: aborted from the start
    const w3 = watchFolder(folder, { maxBytes: Infinity, maxInodes: Infinity, intervalMs: 5, signal: outer.signal });
    expect(w3.signal.aborted).toBe(true);
    w3.stop();
  });
});

describe.skipIf(process.platform === 'win32')('applyTemplateHlg (spec §13.8: the dialog\'s title and description, committed as the user) — cloud mode is Linux-only (spec §13)', () => {
  let tdir: string;
  let home: string;
  let userEnv: NodeJS.ProcessEnv;

  async function cloned(hlg: string): Promise<string> {
    const root = path.join(tdir, `p${++n}`);
    await fsp.mkdir(root);
    git(root, ['init', '--quiet', '--initial-branch=main'], userEnv);
    await fsp.writeFile(path.join(root, '.hlg'), hlg);
    await fsp.writeFile(path.join(root, 'notes.txt'), 'left alone');
    git(root, ['add', '.hlg'], userEnv);
    git(root, ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Template Maker', '-c', 'user.email=maker@example.invalid', 'commit', '--quiet', '-m', 'template'], userEnv);
    return root;
  }

  beforeEach(async () => {
    tdir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg tpl hlg ü-'));
    home = path.join(tdir, 'home');
    await fsp.mkdir(home);
    await fsp.writeFile(path.join(home, '.gitconfig'), '[user]\n\tname = Ada Lovelace\n\temail = 42+ada@users.noreply.github.com\n');
    userEnv = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()), LC_ALL: 'C' };
  });
  afterEach(async () => {
    await removeTree(tdir);
  });

  it('name ← the title (else the slug), description ← the dialog\'s (else the template\'s); every other key stays; one commit of .hlg alone as the user', async () => {
    const root = await cloned(HLG);
    const before = git(root, ['rev-parse', 'HEAD'], userEnv);
    const r = await applyTemplateHlg(root, { slug: 'hello', templateId: 'haluworld', name: '  My synth  ', description: '', env: userEnv });
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
    const parsed = parseHlgYaml(fs.readFileSync(path.join(root, '.hlg'), 'utf8'));
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.value).toEqual({ halugraph: '0.1.0', name: 'My synth', description: 'Hello, world.', main: 'main', created: '2026-01-01T00:00:00Z', extra: { mood: 'sunny' } });
    expect(git(root, ['rev-parse', 'HEAD~1'], userEnv)).toBe(before);
    expect(git(root, ['log', '-1', '--format=%s|%an|%ae'], userEnv)).toBe('halugraph: new project hello from the template haluworld|Ada Lovelace|42+ada@users.noreply.github.com');
    expect(git(root, ['show', '--name-only', '--format=', 'HEAD'], userEnv)).toBe('.hlg');
    expect(git(root, ['status', '--porcelain'], userEnv)).toBe('?? notes.txt');
  });

  it('without a title the slug; a description replaces the template\'s', async () => {
    const root = await cloned(HLG);
    await applyTemplateHlg(root, { slug: 'hello', templateId: 'haluworld', description: 'A synth for my band ✨', env: userEnv });
    expect(parseHlgYaml(fs.readFileSync(path.join(root, '.hlg'), 'utf8')).value).toMatchObject({ name: 'hello', description: 'A synth for my band ✨' });
  });

  it('nothing to change → no rewrite, no commit (comments of the template stay)', async () => {
    const text = `# the template's own comment\n${HLG.replace('name: haluworld', 'name: hello')}`;
    const root = await cloned(text);
    const before = git(root, ['rev-parse', 'HEAD'], userEnv);
    expect(await applyTemplateHlg(root, { slug: 'hello', templateId: 'haluworld', env: userEnv })).toEqual({ commit: null });
    expect(fs.readFileSync(path.join(root, '.hlg'), 'utf8')).toBe(text);
    expect(git(root, ['rev-parse', 'HEAD'], userEnv)).toBe(before);
  });

  it('a workspace without an identity commits as halugraph <halugraph@localhost>; the user\'s hooks never run', async () => {
    await fsp.rm(path.join(home, '.gitconfig'));
    const hooks = path.join(tdir, 'hooks');
    await fsp.mkdir(hooks);
    for (const h of ['pre-commit', 'commit-msg', 'post-commit']) await fsp.writeFile(path.join(hooks, h), `#!/bin/sh\ntouch '${path.join(tdir, `ran-${h}`)}'\n`, { mode: 0o755 });
    await fsp.writeFile(path.join(home, '.gitconfig'), `[core]\n\thooksPath = ${hooks}\n`);
    const root = await cloned(HLG);
    await applyTemplateHlg(root, { slug: 'hello', templateId: 'haluworld', env: userEnv });
    expect(git(root, ['log', '-1', '--format=%an <%ae>'], userEnv)).toBe('halugraph <halugraph@localhost>');
    for (const h of ['pre-commit', 'commit-msg', 'post-commit']) expect(fs.existsSync(path.join(tdir, `ran-${h}`)), h).toBe(false);
  });
});
