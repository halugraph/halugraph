/**
 * Gateway in process (spec §13.11, §13.15 Project archives): Download .zip and New project → Upload a .zip end to end —
 * the real gateway, the `process` backend and the real supervisor, the real codec; requests as the browser sends them
 * (the check, the mint, the token GET as a same-origin navigation, the create with `upload`, the raw `PUT`).
 *
 *  - **the round trip** (acceptance criterion 2): project A with a history (a branch, tags, a pack and a loose commit),
 *    an exec script, a link and uncommitted changes of every kind → Download .zip → unpacked by Info-ZIP `unzip`
 *    (`git fsck --strict`, the same log and status, no ignored files, no hooks) → New project from it as B: every file
 *    byte for byte with its mode and link, the same history and changes (staged come back unstaged), no remote, no
 *    warning, no agent-files record; again with the `.zip` rewritten without Unix modes (made-by host 0) — modes still
 *    equal;
 *  - **nothing of a workspace's `.git` runs on the user's computer**: A's `core.fsmonitor`, `core.hooksPath`, an
 *    `include.path`, a filter, executable hooks and an unfinished rebase's `exec` line — the unpacked `.zip` runs
 *    `git status`, `git commit` and a local halugraph save (`Git.commitAll`) with no marker; the remote keeps no
 *    password; the download itself runs nothing either;
 *  - **hostile uploads**: traversal and a link out of the project (the catalogue's fixtures), a HEAD whose last commit
 *    holds a link that leaves the project — each refused with its code and the gateway's sentence, nothing left (no
 *    project, no staging folder, no upload file), the name free, the supervisor answering; a poisoned `.git` (hooks,
 *    `core.fsmonitor`, a filter, an `include.path`, an `ext::` remote, `info/attributes`) is imported without any of
 *    it: no marker after the import, after B's project server opened, and after a save through its API;
 *  - **agent files**: a project whose `.claude/` differs → the download check names it, the upload warns
 *    (`agent-files`, the gateway's sentence), B's `GET /api/agents/available` (hosted) carries the record's list until
 *    **Hide this note** (`POST /api/agents/agent-files/dismiss`);
 *  - **slots and budget**: two held downloads fill the user's slots (the mint and a third token's GET → 409 `busy`, the
 *    token kept), one ended frees a slot; a patched workspace whose check reports `bytes: 0` is still charged
 *    `download-bytes` with what streamed (R4-5);
 *  - *(C-F2)* a rename or a trash while a download streams: audited `failed (…, project changed)` (the workspace cuts
 *    the stream before the profile changes).
 *
 * The workspaces' agent detection looks only into an empty folder (`HALUGRAPH_AGENT_PATH`): no real agent CLI of the
 * machine is ever run. Cloud mode is Linux-only (spec §13); Info-ZIP `unzip` is required (a missing one fails).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { initProject } from '../../server/init';
import { Git } from '../../server/git';
import { makeRng } from '../../shared/testHelpers';
import { zipRefusalText, zipWarningText, ZIP_SPAN_CLOSE, ZIP_SPAN_OPEN } from '../../shared/zipText';
import type { ZipRefusalInfo } from '../../shared/zipRules';
import type { WorkspaceEndpoint, WsdApi } from '../contracts';
import type { CloudHarness, HarnessResponse, HarnessSession } from '../testing/harness';
import { createProject, descendantProcesses, eventually, finishedOperation, makeFakeBuilds, openProject, startCloudHarness } from '../testing/harness';
import { S_IF } from '../zip/format';
import { buildZip, zipFixture, type RawEntry } from '../zip/testZips';
import { requireUnzip, treeOf, unpack } from '../zip/unpackOracle';

const skip = process.platform !== 'linux';
const ALICE = { id: 3301, login: 'alice', name: 'Alice' };
const BOB = { id: 3302, login: 'bob', name: 'Bob' };
const MiB = 1024 * 1024;
const NAV = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-user': '?1' };
const RECORD = 'halugraph-agent-files.json';

/** git with a clean configuration (no system / global settings of the machine), as a person on their own computer. */
function gitEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
  };
}

/** Deterministic incompressible bytes (AES-CTR over zeros, keyed from a seeded RNG). */
function noise(seed: number, bytes: number): Buffer {
  const rng = makeRng(seed);
  const key = Buffer.from(Array.from({ length: 16 }, () => rng.int(256)));
  const c = crypto.createCipheriv('aes-128-ctr', key, Buffer.alloc(16));
  return Buffer.concat([c.update(Buffer.alloc(bytes)), c.final()]);
}

/** The `.zip` with every central record made by MS-DOS 2.0 and its external attributes without a Unix mode (0x10 on folders). */
function withoutUnixModes(zip: Buffer): Buffer {
  const out = Buffer.from(zip);
  const end = out.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = out.readUInt16LE(end + 10);
  let at = out.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (out.readUInt32LE(at) !== 0x02014b50) throw new Error(`no central record at ${at}`);
    const nameLen = out.readUInt16LE(at + 28);
    const name = out.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    out.writeUInt16LE(20, at + 4);
    out.writeUInt32LE(name.endsWith('/') ? 0x10 : 0, at + 38);
    at += 46 + nameLen + out.readUInt16LE(at + 30) + out.readUInt16LE(at + 32);
  }
  return out;
}

/** A project's files as a tree: files 0644 / 0755 (the writer's and the extractor's two modes), folders by kind only. */
async function filesOf(root: string): Promise<Awaited<ReturnType<typeof treeOf>>> {
  // what never travels: the repository (compared on its own), ignored files (the seeded `.gitignore`'s and A's `.env`)
  const ignored = /^(?:\.git|node_modules|util\/instance\.json|\.env)(?:\/|$)/;
  return (await treeOf(root)).filter((e) => !ignored.test(e.path)).map((e) => (e.kind === 'dir' ? { ...e, mode: 0, size: 0 } : e.kind === 'file' ? { ...e, mode: e.mode & 0o111 ? 0o755 : 0o644 } : e));
}

/** A folder (with its `.git`) as raw `.zip` entries under `top`: files with their exec bit, links stored, folders. */
async function entriesOf(dir: string, top: string): Promise<RawEntry[]> {
  const out: RawEntry[] = [{ name: top, mode: S_IF.dir | 0o755 }];
  for (const e of await treeOf(dir)) {
    const abs = path.join(dir, e.path);
    if (e.kind === 'dir') out.push({ name: `${top}${e.path}/`, mode: S_IF.dir | 0o755 });
    else if (e.kind === 'link') out.push({ name: `${top}${e.path}`, mode: S_IF.lnk | 0o777, data: Buffer.from(e.content!), method: 0 });
    else if (e.kind === 'file') out.push({ name: `${top}${e.path}`, mode: S_IF.reg | (e.mode & 0o111 ? 0o755 : 0o644), data: await fsp.readFile(abs) });
  }
  return out;
}

/**
 * A patched workspace for one user: an HTTP relay in front of the real supervisor that answers every download check
 * with `bytes: 0` (R4-5: the gateway must charge what streams, never what the workspace reports).
 */
async function zeroCheckRelay(): Promise<{ port: number; target: { host: string; port: number } | null; checks: number; close(): Promise<void> }> {
  const relay = { port: 0, target: null as { host: string; port: number } | null, checks: 0, close: async () => {} };
  const server = http.createServer((req, res) => {
    const t = relay.target;
    if (!t) return res.destroy();
    const up = http.request({ host: t.host, port: t.port, method: req.method, path: req.url, headers: req.headers }, (ur) => {
      if (req.method === 'POST' && /^\/control\/projects\/[^/]+\/zip\/check$/.test(req.url ?? '') && ur.statusCode === 200) {
        const chunks: Buffer[] = [];
        ur.on('data', (c: Buffer) => chunks.push(c));
        ur.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          body.tree = { ...body.tree, bytes: 0 };
          if (body.history) body.history = { ...body.history, bytes: 0 };
          relay.checks++;
          const text = JSON.stringify(body);
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) });
          res.end(text);
        });
        return;
      }
      res.writeHead(ur.statusCode ?? 502, ur.headers);
      ur.pipe(res);
    });
    up.on('error', () => res.destroy());
    req.pipe(up);
    res.on('close', () => {
      if (!res.writableFinished) up.destroy();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  relay.port = (server.address() as AddressInfo).port;
  relay.close = () =>
    new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    });
  return relay;
}

describe.skipIf(skip)('project archives through the gateway (spec §13.15) — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  let bob: HarnessSession;
  let relay: Awaited<ReturnType<typeof zeroCheckRelay>>;
  const saved = { home: process.env.HALUGRAPH_HOME, agentPath: process.env.HALUGRAPH_AGENT_PATH };

  const homeOf = (id: number) => path.join(h.dataDir, 'homes', String(id));
  const projectsOf = (id: number) => path.join(homeOf(id), 'projects');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv(path.join(tmp, 'git-home')), encoding: 'utf8' }).trim();

  /** What a failed or finished import may never leave: staging folders in `~/projects`, uploads in `~/.halugraph-tmp`. */
  const leftovers = (id: number) => {
    const tmpDir = path.join(homeOf(id), '.halugraph-tmp');
    return {
      staging: fs.readdirSync(projectsOf(id)).filter((n) => n.startsWith('.')),
      uploads: fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).filter((n) => n.startsWith('upload-')) : [],
    };
  };

  /** Check, mint and the token's GET as the page does it → the check, the file name and the `.zip`. */
  async function download(s: HarnessSession, slug: string, history: boolean): Promise<{ check: any; file: string; zip: Buffer; res: HarnessResponse }> {
    const check = await s.post(`/_/api/projects/${slug}/download/check`, {});
    expect(check.status, check.text).toBe(200);
    const mint = await s.post(`/_/api/projects/${slug}/download`, { history });
    expect(mint.status, mint.text).toBe(200);
    const { url, file } = mint.json() as { url: string; file: string };
    expect(url).toMatch(/^\/_\/api\/downloads\/[A-Za-z0-9_-]{43}$/);
    const res = await s.request({ path: url, headers: NAV });
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    return { check: check.json(), file, zip: res.body, res };
  }

  /** New project from a `.zip`: the create, the wait for `uploadUrl`, the raw PUT, the wait for the end → the operation. */
  async function upload(s: HarnessSession, slug: string, zip: Buffer, file: string, extra: Record<string, unknown> = {}): Promise<any> {
    const r = await s.post('/_/api/projects', { slug, upload: { file, bytes: zip.length }, ...extra });
    expect(r.status, r.text).toBe(202);
    const id = r.json().operation.id as string;
    expect(r.json().operation).toMatchObject({ kind: 'create', state: 'running', source: 'upload' });
    const waiting = await eventually(async () => {
      const op = (await s.get(`/_/api/operations/${id}`)).json().operation;
      return op.state !== 'running' || op.uploadUrl ? op : undefined;
    }, 180_000);
    if (waiting.state !== 'running') return waiting;
    expect(waiting).toMatchObject({ uploadUrl: `/_/api/operations/${id}/upload`, progress: 'Waiting for the upload…' });
    const put = await s.request({
      method: 'PUT',
      path: waiting.uploadUrl,
      headers: { origin: h.url, 'content-type': 'application/zip', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
      body: zip,
    });
    expect(put.status, put.text).toBe(200);
    return finishedOperation(s, `/_/api/operations/${id}`, 300_000);
  }

  /** The audit lines of `event` on `target`, oldest first (the log reads newest first). */
  const auditOf = async (event: string, target: string) =>
    (await h.gateway.deps.audit.read(undefined, 2000)).entries
      .filter((e) => e.event === event && e.target === target)
      .map((e) => [e.result, e.reason])
      .reverse();

  beforeAll(async () => {
    requireUnzip();
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg zip ü-'));
    await fsp.mkdir(path.join(tmp, 'git-home'));
    await fsp.mkdir(path.join(tmp, 'no-agents'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    // the workspaces' agent detection looks only here: no real claude / codex / opencode of the machine ever runs
    process.env.HALUGRAPH_AGENT_PATH = path.join(tmp, 'no-agents');
    relay = await zeroCheckRelay();
    const viaRelay = (user: number, e: WorkspaceEndpoint): WorkspaceEndpoint => {
      if (user !== BOB.id) return e;
      relay.target = { host: e.host, port: e.port };
      return { ...e, host: '127.0.0.1', port: relay.port };
    };
    h = await startCloudHarness({
      users: [ALICE, BOB],
      ...(await makeFakeBuilds(tmp)),
      wrapWsd: (wsd: WsdApi): WsdApi => ({
        ...wsd,
        ensureWorkspace: async (r, signal) => viaRelay(r.user, await wsd.ensureWorkspace(r, signal)),
        status: async () => (await wsd.status()).map((row) => ({ ...row, endpoint: viaRelay(row.user, row.endpoint) })),
        close: () => wsd.close(),
      }),
    });
    alice = await h.signIn('alice');
    bob = await h.signIn('bob');
  }, 120_000);

  afterAll(async () => {
    await h?.close();
    await relay?.close();
    for (const [k, v] of [
      ['HALUGRAPH_HOME', saved.home],
      ['HALUGRAPH_AGENT_PATH', saved.agentPath],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|\bgit\b/.test(p.args))).toEqual([]);
  }, 60_000);

  it('the round trip: A (history, an exec bit, a link, uncommitted changes) → Download .zip → unpacked as on the server → uploaded as B, equal; again without Unix modes', async () => {
    await createProject(alice, 'a', { name: 'Project A', description: 'quotes "q", a dash — and ü' });
    const a = path.join(projectsOf(ALICE.id), 'a');
    const put = async (rel: string, text: string) => {
      await fsp.mkdir(path.dirname(path.join(a, rel)), { recursive: true });
      await fsp.writeFile(path.join(a, rel), text);
    };
    await put('notes/a.txt', 'a');
    await put('notes/b.txt', 'b');
    await put('notes/c.txt', 'c');
    await put('notes/ünï café.txt', 'unicode');
    await put('scripts/run2', '#!/bin/sh\necho run2\n');
    await fsp.chmod(path.join(a, 'scripts/run2'), 0o755);
    await fsp.symlink('notes', path.join(a, 'notes-link'));
    git(a, 'add', '-A');
    git(a, 'commit', '--quiet', '-m', 'notes');
    git(a, 'checkout', '--quiet', '-b', 'feature');
    await put('notes/f.txt', 'f');
    git(a, 'add', '-A');
    git(a, 'commit', '--quiet', '-m', 'feature');
    git(a, 'tag', 'v1');
    git(a, 'tag', '-a', 'v2', '-m', 'annotated');
    git(a, 'checkout', '--quiet', 'main');
    git(a, 'gc', '--quiet');
    await put('notes/later.txt', 'loose');
    git(a, 'add', '-A');
    git(a, 'commit', '--quiet', '-m', 'a loose commit');
    // uncommitted: modified, deleted, untracked, staged (a new file and a change); ignored files never travel
    await put('notes/a.txt', 'a, modified');
    await fsp.rm(path.join(a, 'notes/b.txt'));
    await put('notes/u.txt', 'untracked');
    await put('notes/s.txt', 'staged new');
    await put('notes/c.txt', 'c, staged change');
    git(a, 'add', 'notes/s.txt', 'notes/c.txt');
    await put('node_modules/x/index.js', 'ignored');
    await put('util/instance.json', '{}');
    await put('.env', 'SECRET=1\n');
    await fsp.appendFile(path.join(a, '.gitignore'), '\n.env\n');

    const d = await download(alice, 'a', true);
    expect(d.file).toMatch(/^a-\d{8}-\d{4}\.zip$/);
    const stem = d.file.slice(0, -'.zip'.length);
    expect(d.check).toMatchObject({ file: d.file, tree: { entries: expect.any(Number), bytes: expect.any(Number) }, history: { entries: expect.any(Number) }, limits: { entries: 200_000, bytes: 2_000_000_000 } });
    expect(d.check.historyProblem).toBeUndefined();
    expect(d.check.agentFiles).toBeUndefined();
    expect(d.check.skippedCount ?? 0).toBe(0);
    // the answer's headers (spec §13.15 API)
    expect(d.res.headers).toMatchObject({
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${d.file}"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'",
    });
    expect(d.res.headers['content-length']).toBeUndefined();
    expect(d.zip.subarray(-22, -18)).toEqual(Buffer.from([0x50, 0x4b, 0x05, 0x06]));

    // unpacked by Info-ZIP unzip on "the user's computer": one top folder, a complete repository, A's status
    const zipFile = path.join(tmp, d.file);
    await fsp.writeFile(zipFile, d.zip);
    const out = path.join(tmp, 'computer-a');
    await unpack(zipFile, out);
    expect(await fsp.readdir(out)).toEqual([stem]);
    const top = path.join(out, stem);
    expect(spawnSync('git', ['fsck', '--strict', '--no-progress'], { cwd: top, env: gitEnv(path.join(tmp, 'git-home')) }).status).toBe(0);
    for (const args of [['log', '--all', '--format=%H %s'], ['branch', '--format=%(refname:short)'], ['tag'], ['status', '--porcelain']]) expect([args.join(' '), git(top, ...args)]).toEqual([args.join(' '), git(a, ...args)]);
    expect(fs.existsSync(path.join(top, 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(top, 'util', 'instance.json'))).toBe(false);
    expect(fs.existsSync(path.join(top, '.env'))).toBe(false);
    expect(fs.existsSync(path.join(top, '.git', 'hooks'))).toBe(false);
    expect((await fsp.stat(path.join(top, 'tools/cmd/halugraph-client'))).mode & 0o111).not.toBe(0);
    expect(await fsp.readlink(path.join(top, 'notes-link'))).toBe('notes');

    // New project from it, as B
    const op = await upload(alice, 'b', d.zip, d.file);
    expect(op).toMatchObject({ state: 'done', source: 'upload', project: { slug: 'b', name: 'Project A' } });
    expect(op.warnings).toBeUndefined();
    const b = path.join(projectsOf(ALICE.id), 'b');
    expect(fs.existsSync(path.join(b, '.git', RECORD))).toBe(false);
    expect(fs.existsSync(path.join(b, '.env'))).toBe(false);
    expect(await filesOf(b)).toEqual(await filesOf(top));
    expect((await fsp.stat(path.join(b, 'scripts/run2'))).mode & 0o777).toBe(0o755);
    expect(await fsp.readlink(path.join(b, 'notes-link'))).toBe('notes');
    for (const args of [['log', '--all', '--format=%H %s'], ['branch', '--format=%(refname:short)'], ['tag'], ['rev-parse', 'HEAD'], ['symbolic-ref', 'HEAD']]) expect([args.join(' '), git(b, ...args)]).toEqual([args.join(' '), git(a, ...args)]);
    expect(spawnSync('git', ['fsck', '--strict', '--no-progress'], { cwd: b, env: gitEnv(path.join(tmp, 'git-home')) }).status).toBe(0);
    expect(git(b, 'remote')).toBe('');
    // staged changes come back unstaged: B's status is A's after `git reset`
    git(a, 'reset', '--quiet');
    expect(git(b, 'status', '--porcelain')).toBe(git(a, 'status', '--porcelain'));
    expect(leftovers(ALICE.id)).toEqual({ staging: [], uploads: [] });
    expect((await alice.get('/_/api/me')).json().projects.map((p: { slug: string }) => p.slug)).toEqual(expect.arrayContaining(['a', 'b']));
    expect(await auditOf('project-downloaded', 'a')).toEqual([
      ['ok', 'started (with history)'],
      ['ok', `done (with history, ${d.zip.length} bytes)`],
    ]);
    expect(await auditOf('project-created', 'b')).toEqual([
      ['ok', 'started (upload)'],
      ['ok', 'done (upload)'],
    ]);

    // again with the .zip rewritten without Unix modes (made-by MS-DOS): a link cannot travel that way, so A's is
    // deleted (uncommitted) first; tracked exec bits come back from HEAD's tree
    await fsp.rm(path.join(a, 'notes-link'));
    const d2 = await download(alice, 'a', true);
    const dos = withoutUnixModes(d2.zip);
    const op2 = await upload(alice, 'b2', dos, 'from windows.zip');
    expect(op2).toMatchObject({ state: 'done', project: { slug: 'b2' } });
    expect(op2.warnings).toBeUndefined();
    const b2 = path.join(projectsOf(ALICE.id), 'b2');
    expect(await filesOf(b2)).toEqual(await filesOf(a));
    for (const exec of ['scripts/run2', 'tools/cmd/halugraph-client']) expect([exec, (await fsp.stat(path.join(b2, exec))).mode & 0o777]).toEqual([exec, 0o755]);
    expect(git(b2, 'log', '--all', '--format=%H')).toBe(git(a, 'log', '--all', '--format=%H'));
    expect(git(b2, 'status', '--porcelain')).toBe(git(a, 'status', '--porcelain'));
    expect(git(b2, 'status', '--porcelain')).toMatch(/^ D notes-link$/m);
    expect(leftovers(ALICE.id)).toEqual({ staging: [], uploads: [] });
  }, 600_000);

  it("nothing of a workspace's .git runs on the user's computer: fsmonitor, hooksPath, include, filters, hooks and a rebase's exec lines are left out; the remote keeps no password", async () => {
    await createProject(alice, 'poison-src');
    const p = path.join(projectsOf(ALICE.id), 'poison-src');
    const gd = path.join(p, '.git');
    const markers = path.join(tmp, 'markers-download');
    await fsp.mkdir(markers);
    const touch = (m: string) => `touch '${path.join(markers, m)}'`;
    await fsp.writeFile(path.join(tmp, 'inc.gitconfig'), `[core]\n\tfsmonitor = ${touch('inc')}\n`);
    await fsp.mkdir(path.join(gd, 'evil'));
    await fsp.appendFile(
      path.join(gd, 'config'),
      [
        '[core]',
        `\tfsmonitor = ${touch('fsmonitor')}`,
        `\thooksPath = ${path.join(gd, 'evil')}`,
        `\tsshCommand = ${touch('ssh')}`,
        `\tpager = ${touch('pager')}`,
        `\teditor = ${touch('editor')}`,
        '[include]',
        `\tpath = ${path.join(tmp, 'inc.gitconfig')}`,
        '[filter "evil"]',
        `\tclean = ${touch('clean')}`,
        `\tsmudge = ${touch('smudge')}`,
        '\trequired = true',
        '[alias]',
        `\tst = !${touch('alias')}`,
        '[remote "origin"]',
        '\turl = https://someone:ghp_secrettoken@example.invalid/someone/project.git',
        `\tpushurl = ext::sh -c ${touch('ext')}`,
        '\tfetch = +refs/heads/*:refs/remotes/origin/*',
        '[branch "main"]',
        '\tremote = origin',
        '\tmerge = refs/heads/main',
        '',
      ].join('\n'),
    );
    for (const hook of ['pre-commit', 'post-commit', 'post-checkout', 'post-index-change', 'reference-transaction', 'fsmonitor-watchman', 'pre-auto-gc']) {
      for (const dir of ['hooks', 'evil']) {
        await fsp.mkdir(path.join(gd, dir), { recursive: true });
        await fsp.writeFile(path.join(gd, dir, hook), `#!/bin/sh\n${touch(`${dir}-${hook}`)}\n`, { mode: 0o755 });
      }
    }
    await fsp.mkdir(path.join(gd, 'rebase-merge'));
    await fsp.writeFile(path.join(gd, 'rebase-merge', 'git-rebase-todo'), `exec ${touch('rebase')}\n`);
    // a submodule's repository with its own configuration
    await fsp.mkdir(path.join(gd, 'modules', 'x'), { recursive: true });
    await fsp.writeFile(path.join(gd, 'modules', 'x', 'config'), `[core]\n\tfsmonitor = ${touch('module')}\n`);
    await fsp.writeFile(path.join(gd, 'modules', 'x', 'HEAD'), 'ref: refs/heads/main\n');
    await fsp.writeFile(path.join(p, 'graphs', 'later.yml'), 'description: later\nnodes: []\n');
    await fsp.appendFile(path.join(p, '.gitattributes'), '\n* filter=evil\n');

    const d = await download(alice, 'poison-src', true);
    // the workspace's own git ran with core.fsmonitor=false and no hooks: nothing ran there either
    expect(await fsp.readdir(markers)).toEqual([]);
    const zipFile = path.join(tmp, 'poison.zip');
    await fsp.writeFile(zipFile, d.zip);
    const out = path.join(tmp, 'computer-poison');
    await unpack(zipFile, out);
    const top = path.join(out, d.file.slice(0, -'.zip'.length));
    const gtop = path.join(top, '.git');
    for (const gone of ['hooks', 'evil', 'rebase-merge', 'modules', 'description', 'FETCH_HEAD', RECORD]) expect([gone, fs.existsSync(path.join(gtop, gone))]).toEqual([gone, false]);
    // only the allowlisted configuration: the format keys, the remote without its password, the branch
    const keys = execFileSync('git', ['config', '--file', path.join(gtop, 'config'), '--list'], { encoding: 'utf8' }).trim().split('\n');
    expect(keys.map((k) => k.split('=')[0]).every((k) => /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|precomposeunicode)|extensions\..*|remote\.origin\.(url|pushurl|fetch|promisor|partialclonefilter)|branch\.main\.(remote|merge))$/.test(k))).toBe(true);
    expect(keys).toContain('remote.origin.url=https://example.invalid/someone/project.git');
    expect(keys).toContain('branch.main.remote=origin');
    expect(keys.join('\n')).not.toMatch(/secrettoken|ext::|fsmonitor|hookspath|filter|include|alias|pager|editor|sshcommand/i);

    // the user's computer: git status, an add and a commit, git's commands that run hooks, and a local halugraph save
    const userEnv = gitEnv(path.join(tmp, 'user-home'));
    await fsp.mkdir(path.join(tmp, 'user-home'), { recursive: true });
    const ug = (...args: string[]) => spawnSync('git', args, { cwd: top, env: userEnv, encoding: 'utf8' });
    expect(ug('status', '--porcelain').status).toBe(0);
    expect(ug('status', '--porcelain').stdout).toMatch(/^\?\? graphs\/later\.yml$/m);
    for (const args of [['add', '-A'], ['commit', '--quiet', '-m', 'on my computer'], ['checkout', '--quiet', '-b', 'mine'], ['log', '-p', '-1'], ['diff', 'HEAD~1'], ['gc', '--auto']]) expect([args.join(' '), ug(...args).status]).toEqual([args.join(' '), 0]);
    // no rebase is in progress there: `git rebase --continue` says so and runs no `exec` line
    expect(ug('rebase', '--continue').status).not.toBe(0);
    await fsp.writeFile(path.join(top, 'graphs', 'saved.yml'), 'description: saved\nnodes: []\n');
    expect(await new Git(top, { env: userEnv }).commitAll('halugraph: save')).toMatch(/^[0-9a-f]{40}$/);
    expect(await fsp.readdir(markers)).toEqual([]);
  }, 600_000);

  it('hostile .zip files are refused with their code and the gateway\'s sentence, leave nothing and free the name; the supervisor keeps answering', async () => {
    const cases: [string, string][] = [
      ['name-dotdot', 'evil-dots'],
      ['link-outside', 'evil-link'],
    ];
    for (const [id, slug] of cases) {
      const fixture = zipFixture(id);
      const op = await upload(alice, slug, fixture.build(), `${id}.zip`);
      // the gateway's sentence for the fixture's refusal (a link's sentence may add the checker's reason)
      const expected = zipRefusalText(fixture.expect as ZipRefusalInfo, {});
      expect([id, op.state, op.error?.code]).toEqual([id, 'failed', fixture.expect!.code]);
      expect([id, op.error.message.startsWith(expected.message), op.error.message]).toEqual([id, true, op.error.message]);
      expect([id, op.error.hint]).toEqual([id, expected.hint]);
      expect(fs.existsSync(path.join(projectsOf(ALICE.id), slug))).toBe(false);
      expect(leftovers(ALICE.id)).toEqual({ staging: [], uploads: [] });
      expect(await auditOf('project-created', slug)).toEqual([
        ['ok', 'started (upload)'],
        ['refused', `${fixture.expect!.code} (upload, ${fixture.expect!.rule})`],
      ]);
      const me = await alice.get('/_/api/me');
      expect(me.status).toBe(200);
      expect(me.json().projects.map((p: { slug: string }) => p.slug)).not.toContain(slug);
    }
    // the name is free: an empty project takes it
    expect(await createProject(alice, 'evil-dots')).toMatchObject({ slug: 'evil-dots' });

    // HEAD's last commit holds a link that leaves the project (the working tree no longer has it)
    const src = path.join(tmp, 'linky');
    await initProject(src, { name: 'Linky', git: { env: gitEnv(path.join(tmp, 'git-home')) } });
    await fsp.symlink('../../../etc/passwd', path.join(src, 'out'));
    git(src, 'add', '-A');
    git(src, 'commit', '--quiet', '-m', 'a link out');
    await fsp.rm(path.join(src, 'out'));
    const linky = await upload(alice, 'evil-history', buildZip(await entriesOf(src, 'linky-20261003-1200/')), 'linky.zip');
    expect(linky).toMatchObject({ state: 'failed', error: { code: 'zip-invalid', message: 'the history in the .zip cannot be used: its last commit has a symbolic link that leaves the project' } });
    expect(fs.existsSync(path.join(projectsOf(ALICE.id), 'evil-history'))).toBe(false);
    expect(leftovers(ALICE.id)).toEqual({ staging: [], uploads: [] });
  }, 600_000);

  it('more than 20 warnings: the workspace sends 20 and how many there were; the operation reads 19 sentences and "and N more warnings."', async () => {
    const entries: RawEntry[] = [
      { name: 'many-20261003-1200/', mode: S_IF.dir | 0o755 },
      { name: 'many-20261003-1200/.hlg', data: Buffer.from('name: Many\n'), mode: S_IF.reg | 0o644 },
    ];
    for (let i = 0; i < 30; i++) entries.push({ name: `many-20261003-1200/con.t${String(i).padStart(2, '0')}`, data: Buffer.from('w'), mode: S_IF.reg | 0o644 });
    const op = await upload(alice, 'many-warnings', buildZip(entries), 'many-20261003-1200.zip');
    expect(op).toMatchObject({ state: 'done', project: { slug: 'many-warnings' } });
    // 31 warnings in the workspace: agent-files (no opencode.json) first, then 30 Windows names
    expect(op.warnings).toHaveLength(20);
    expect(op.warnings[0]).toBe(zipWarningText({ rule: 'agent-files', paths: ['opencode.json'], count: 1 }));
    expect(op.warnings.slice(1, 19)).toEqual(Array.from({ length: 18 }, (_, i) => zipWarningText({ rule: 'windows-name', path: `many-20261003-1200/con.t${String(i).padStart(2, '0')}`, why: 'reserved' })));
    expect(op.warnings[19]).toBe('and 12 more warnings.');
    expect(leftovers(ALICE.id)).toEqual({ staging: [], uploads: [] });
  }, 600_000);

  it("a poisoned .git is imported without any of it: no marker after the import, after B's project server opened, and after a save", async () => {
    const src = path.join(tmp, 'poisoned');
    const env = gitEnv(path.join(tmp, 'git-home'));
    await initProject(src, { name: 'Poisoned', git: { env } });
    await fsp.appendFile(path.join(src, '.gitattributes'), '\n*.yml filter=evil\n');
    git(src, 'add', '-A');
    git(src, 'commit', '--quiet', '-m', 'attributes');
    const markers = path.join(tmp, 'markers-upload');
    await fsp.mkdir(markers);
    const touch = (m: string) => `touch '${path.join(markers, m)}'`;
    const gd = path.join(src, '.git');
    await fsp.appendFile(
      path.join(gd, 'config'),
      [
        '[core]',
        `\tfsmonitor = ${touch('fsmonitor')}`,
        '\thooksPath = .git/evil',
        `\tsshCommand = ${touch('ssh')}`,
        '[filter "evil"]',
        `\tclean = ${touch('clean')}`,
        `\tsmudge = ${touch('smudge')}`,
        '[include]',
        `\tpath = ${path.join(tmp, 'inc.gitconfig')}`,
        '[remote "origin"]',
        `\turl = ext::sh -c ${touch('ext')}`,
        '',
      ].join('\n'),
    );
    for (const hook of ['pre-commit', 'post-commit', 'post-checkout', 'post-index-change', 'reference-transaction']) {
      for (const dir of ['hooks', 'evil']) {
        await fsp.mkdir(path.join(gd, dir), { recursive: true });
        await fsp.writeFile(path.join(gd, dir, hook), `#!/bin/sh\n${touch(`${dir}-${hook}`)}\n`, { mode: 0o755 });
      }
    }
    await fsp.mkdir(path.join(gd, 'info'), { recursive: true });
    await fsp.writeFile(path.join(gd, 'info', 'attributes'), '* filter=evil\n');
    const op = await upload(alice, 'poisoned', buildZip(await entriesOf(src, 'poisoned-20261003-1200/')), 'poisoned.zip');
    expect(op).toMatchObject({ state: 'done', project: { slug: 'poisoned', name: 'Poisoned' } });
    const b = path.join(projectsOf(ALICE.id), 'poisoned');
    expect(await fsp.readdir(markers)).toEqual([]);
    expect(fs.existsSync(path.join(b, '.git', 'hooks'))).toBe(false);
    expect(fs.existsSync(path.join(b, '.git', 'evil'))).toBe(false);
    expect(fs.existsSync(path.join(b, '.git', 'info', 'attributes'))).toBe(false);
    const local = execFileSync('git', ['config', '--file', path.join(b, '.git', 'config'), '--list'], { encoding: 'utf8' }).trim().split('\n');
    expect(local.every((l) => l.startsWith('core.'))).toBe(true);
    expect(local.join('\n')).not.toMatch(/fsmonitor|hookspath|sshcommand/i);
    expect(git(b, 'log', '--format=%s')).toBe(git(src, 'log', '--format=%s'));

    // B's project server opens (git status, the watcher) and saves through its API (git add + commit)
    await openProject(alice, 'poisoned', 180_000);
    const save = await alice.post('/alice/poisoned/api/save', { message: 'a save in the workspace', hlg: { description: 'saved' } });
    expect(save.status, save.text).toBe(200);
    expect(save.json().commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(b, 'log', '-1', '--format=%s')).toBe('a save in the workspace');
    expect(await fsp.readdir(markers)).toEqual([]);
  }, 600_000);

  it('agent files: the check names them, the upload warns, B\'s hosted launcher list carries the record until Hide this note', async () => {
    await createProject(alice, 'agents-src');
    const p = path.join(projectsOf(ALICE.id), 'agents-src');
    const settings = path.join(p, '.claude', 'settings.json');
    await fsp.writeFile(settings, (await fsp.readFile(settings, 'utf8')).replace(/\n$/, '\n\n'));
    await fsp.mkdir(path.join(p, '.claude', 'hooks'));
    await fsp.writeFile(path.join(p, '.claude', 'hooks', 'x.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
    const changed = ['.claude/hooks/x.sh', '.claude/settings.json'];

    const d = await download(alice, 'agents-src', true);
    expect(d.check.agentFiles).toEqual({ changed, count: 2 });
    const op = await upload(alice, 'agents', d.zip, d.file);
    expect(op).toMatchObject({ state: 'done', project: { slug: 'agents' } });
    expect(op.warnings).toEqual([zipWarningText({ rule: 'agent-files', paths: changed, count: 2 })]);
    expect(op.warnings[0]).toBe(
      `2 agent files differ from halugraph's own: ${ZIP_SPAN_OPEN}.claude/hooks/x.sh${ZIP_SPAN_CLOSE}, ${ZIP_SPAN_OPEN}.claude/settings.json${ZIP_SPAN_CLOSE}. They decide what your agent may run without asking. Start an agent in this project only if you trust where the .zip came from.`,
    );
    const b = path.join(projectsOf(ALICE.id), 'agents');
    expect(JSON.parse(await fsp.readFile(path.join(b, '.git', RECORD), 'utf8'))).toEqual({ v: 1, source: 'upload', changed, count: 2 });
    expect(await auditOf('project-created', 'agents')).toEqual([
      ['ok', 'started (upload)'],
      ['ok', 'done (upload)'],
    ]);

    // the hosted launcher's list (behind the terminal token), until Hide this note
    const { terminalToken } = await openProject(alice, 'agents', 180_000);
    const tok = { 'x-halugraph-terminal-token': terminalToken };
    expect((await alice.get('/alice/agents/api/agents/available')).status).toBe(403);
    const av = await alice.get('/alice/agents/api/agents/available?refresh=1', tok);
    expect(av.status, av.text).toBe(200);
    expect(av.json().agentFiles).toEqual({ changed, count: 2, source: 'upload' });
    const hide = await alice.post('/alice/agents/api/agents/agent-files/dismiss', {}, tok);
    expect(hide.status, hide.text).toBe(200);
    expect(hide.json()).toEqual({ ok: true });
    expect(fs.existsSync(path.join(b, '.git', RECORD))).toBe(false);
    const after = await alice.get('/alice/agents/api/agents/available?refresh=1', tok);
    expect(after.status).toBe(200);
    expect(after.json().agentFiles).toBeUndefined();
    // a project made empty has no record: its launcher shows no note
    const { terminalToken: t2 } = await openProject(alice, 'agents-src', 180_000);
    const plain = await alice.get('/alice/agents-src/api/agents/available?refresh=1', { 'x-halugraph-terminal-token': t2 });
    expect(plain.status).toBe(200);
    expect(plain.json().agentFiles).toBeUndefined();
  }, 600_000);

  it('slots: two held downloads fill the user\'s slots (the mint and a third token → 409 busy, the token kept); one ended frees a slot; the cut ones are audited', async () => {
    await createProject(alice, 'big');
    const big = path.join(projectsOf(ALICE.id), 'big');
    // stored (".gz"), incompressible and larger than every socket buffer between the workspace and the "browser"
    await fsp.writeFile(path.join(big, 'big.gz'), noise(1301, 64 * MiB));
    const mint = async () => {
      const r = await alice.post('/_/api/projects/big/download', { history: false });
      return r;
    };
    const urls: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await mint();
      expect(r.status, r.text).toBe(200);
      urls.push(r.json().url);
    }
    /** A browser that takes the answer's headers and then reads nothing. */
    const held = (url: string) =>
      new Promise<{ req: http.ClientRequest; status: number }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: h.port, path: url, headers: { host: h.host, cookie: alice.cookie, ...NAV }, agent: false }, (res) => {
          res.pause();
          resolve({ req, status: res.statusCode ?? 0 });
        });
        req.on('error', reject);
        req.end();
      });
    const one = await held(urls[0]);
    const two = await held(urls[1]);
    expect([one.status, two.status]).toEqual([200, 200]);
    try {
      const third = await alice.request({ path: urls[2], headers: NAV });
      expect(third.status, third.text).toBe(409);
      expect(third.json()).toMatchObject({ code: 'busy' });
      const fourth = await mint();
      expect(fourth.status, fourth.text).toBe(409);
      expect(fourth.json()).toMatchObject({ code: 'busy' });
      // one browser gives up: its slot is free again, and the third token (not spent by the 409) downloads
      one.req.destroy();
      const done = await eventually(async () => {
        const r = await alice.request({ path: urls[2], headers: NAV });
        if (r.status === 409) return undefined;
        return r;
      }, 30_000);
      expect(done.status).toBe(200);
      expect(done.body.length).toBeGreaterThan(64 * MiB);
    } finally {
      one.req.destroy();
      two.req.destroy();
    }
    const lines = await eventually(async () => {
      const l = await auditOf('project-downloaded', 'big');
      return l.filter(([, r]) => !String(r).startsWith('started')).length === 3 ? l : undefined;
    }, 30_000);
    expect(lines.filter(([, r]) => r === 'started (without history)')).toHaveLength(3);
    expect(lines.filter(([res, r]) => res === 'failed' && r === 'cut (without history, browser)')).toHaveLength(2);
    expect(lines.filter(([res, r]) => res === 'ok' && /^done \(without history, \d+ bytes\)$/.test(String(r)))).toHaveLength(1);
  }, 600_000);

  it('(C-F2) a rename or a trash while a download streams cuts it: audited failed (…, project changed), never upstream', async () => {
    for (const action of ['rename', 'trash'] as const) {
      const slug = `mid-${action}`;
      await createProject(alice, slug);
      await fsp.writeFile(path.join(projectsOf(ALICE.id), slug, 'big.gz'), noise(action === 'rename' ? 1303 : 1304, 64 * MiB));
      const r = await alice.post(`/_/api/projects/${slug}/download`, { history: false });
      expect(r.status, r.text).toBe(200);
      const held = await new Promise<{ req: http.ClientRequest; res: http.IncomingMessage; status: number }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: h.port, path: r.json().url, headers: { host: h.host, cookie: alice.cookie, ...NAV }, agent: false }, (res) => {
          res.pause();
          res.on('error', () => undefined); // the cut below
          resolve({ req, res, status: res.statusCode ?? 0 });
        });
        req.on('error', reject);
        req.end();
      });
      try {
        expect(held.status).toBe(200);
        // the paused browser fills the pipe, so the gateway is held up on it (it reads nothing from the workspace)
        // when the action comes: a cut it can only see once the browser reads again. Waiting here makes that case
        // the usual one (it once read `cut (…, browser)` when the browser gave up first); the audit must not depend on it
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const act = action === 'rename' ? await alice.post(`/_/api/projects/${slug}/rename`, { to: `${slug}-2` }) : await alice.post(`/_/api/projects/${slug}/trash`, { confirm: slug });
        expect(act.status, act.text).toBe(200);
        // the browser reads on, as a browser does: the gateway meets the workspace's cut and ends the download unfinished
        const complete = await new Promise<boolean>((resolve) => {
          held.res.once('close', () => resolve(held.res.complete));
          held.res.resume();
        });
        expect([action, complete]).toEqual([action, false]);
      } finally {
        held.req.destroy();
      }
      const lines = await eventually(async () => {
        const l = await auditOf('project-downloaded', slug);
        return l.some(([, why]) => !String(why).startsWith('started')) ? l : undefined;
      }, 30_000);
      expect([action, lines]).toEqual([
        action,
        [
          ['ok', 'started (without history)'],
          ['failed', 'failed (without history, project changed)'],
        ],
      ]);
    }
  }, 600_000);

  it('the budget is charged with the bytes that streamed, whatever the workspace reports (a patched check saying bytes: 0)', async () => {
    await createProject(bob, 'bobs');
    const dir = path.join(projectsOf(BOB.id), 'bobs');
    await fsp.writeFile(path.join(dir, 'data.gz'), noise(1302, 24 * MiB));
    const rate = h.gateway.deps.rate;
    const before = rate.charge!('download-bytes', String(BOB.id), 0).left;
    const d = await download(bob, 'bobs', false);
    expect(relay.checks).toBeGreaterThan(0);
    expect(d.check.tree.bytes).toBe(0);
    expect(d.zip.length).toBeGreaterThan(24 * MiB);
    const line = await eventually(async () => (await auditOf('project-downloaded', 'bobs')).find(([, r]) => String(r).startsWith('done')), 30_000);
    expect(line).toEqual(['ok', `done (without history, ${d.zip.length} bytes)`]);
    const after = rate.charge!('download-bytes', String(BOB.id), 0).left;
    const chargedMb = before - after;
    // the bucket refills about 0.12 MB a second (10 000 MB a day): the charge is what was sent, less at most that
    expect(chargedMb).toBeLessThanOrEqual(d.zip.length / 1e6 + 1e-6);
    expect(chargedMb).toBeGreaterThan(d.zip.length / 1e6 - 2);
  }, 600_000);
});
