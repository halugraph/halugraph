import { execFile } from 'node:child_process';
import http from 'node:http';
import { promisify } from 'node:util';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { makeGitWorld, type GitWorld } from '../job/testGit';
import { startAnonymousGitServer } from './fakeGitHttp';

const POSIX = process.platform !== 'win32';
const d = POSIX ? describe : describe.skip;

function get(url: string, auth?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: auth ? { authorization: auth } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
  });
}

/** git against the in-process server must not block the event loop (execFileSync would deadlock). */
const gitAsync = (w: GitWorld, cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) => promisify(execFile)('git', args, { cwd, env: { ...w.env, ...env } });

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

d('fake smart HTTP git (spec §13.11; cloud mode is Linux-only (spec §13))', () => {
  let w: GitWorld;
  beforeEach(async () => {
    w = await makeGitWorld();
    w.tokens.set('ghs_good', 'skmp/synth');
    w.tokens.set('ghs_other', 'skmp/other');
  });
  afterEach(async () => {
    await w.close();
  });

  it('serves a repository to its own token only', async () => {
    w.bare('skmp/synth');
    w.bare('skmp/other');
    const refs = `${w.url}/skmp/synth.git/info/refs?service=git-upload-pack`;
    const ok = await get(refs, basic('x-access-token', 'ghs_good'));
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toBe('application/x-git-upload-pack-advertisement');
    expect((await get(refs)).status).toBe(401);
    expect((await get(refs)).headers['www-authenticate']).toBe('Basic realm="GitHub"');
    expect((await get(refs, basic('x-access-token', 'ghs_nope'))).status).toBe(401);
    expect((await get(refs, basic('someone', 'ghs_good'))).status).toBe(401);
    expect((await get(refs, basic('x-access-token', 'ghs_other'))).status).toBe(403);
    expect((await get(`${w.url}/skmp/missing.git/info/refs?service=git-upload-pack`, basic('x-access-token', 'ghs_good'))).status).toBe(403);
    w.tokens.set('ghs_missing', 'skmp/missing');
    expect((await get(`${w.url}/skmp/missing.git/info/refs?service=git-upload-pack`, basic('x-access-token', 'ghs_missing'))).status).toBe(404);
    // dumb HTTP and anything outside the smart endpoints is never served
    expect((await get(`${w.url}/skmp/synth.git/config`, basic('x-access-token', 'ghs_good'))).status).toBe(404);
    expect((await get(`${w.url}/skmp/synth.git/objects/info/packs`, basic('x-access-token', 'ghs_good'))).status).toBe(404);
    expect((await get(`${w.url}/nothing`)).status).toBe(404); // not a repository path: the handler declined it
    expect(w.record.map((r) => r.status)).toEqual([200, 401, 401, 401, 401, 403, 403, 404, 404, 404]);
  });

  it('clone and push through it with the token as an extra header', async () => {
    const remote = w.bare('skmp/synth');
    const src = w.source('synth');
    const header = ['-c', `http.${w.url}/.extraheader=AUTHORIZATION: basic ${Buffer.from('x-access-token:ghs_good').toString('base64')}`];
    await gitAsync(w, src, [...header, 'push', '--quiet', `${w.url}/skmp/synth.git`, 'main']);
    expect(w.git(remote, ['rev-parse', 'main'])).toBe(w.git(src, ['rev-parse', 'HEAD']));
    const clone = `${w.dir}/clone`;
    await gitAsync(w, w.dir, [...header, 'clone', '--quiet', `${w.url}/skmp/synth.git`, clone]);
    expect(w.git(clone, ['rev-parse', 'HEAD'])).toBe(w.git(src, ['rev-parse', 'HEAD']));
    await expect(gitAsync(w, w.dir, ['clone', '--quiet', `${w.url}/skmp/synth.git`, `${w.dir}/clone2`], { GIT_TERMINAL_PROMPT: '0' })).rejects.toThrow(/Authentication|terminal prompts/);
  });
});

d('anonymous read-only smart HTTP (templates, spec §13.8, §13.11; cloud mode is Linux-only (spec §13))', () => {
  let w: GitWorld;
  beforeEach(async () => {
    w = await makeGitWorld();
  });
  afterEach(async () => {
    await w.close();
  });

  it('clones without any authentication; refuses receive-pack (403) and serves nothing else (404)', async () => {
    const record: { method: string; path: string; repo: string; user: string | null; status: number }[] = [];
    const root = path.join(w.dir, 'public');
    const bare = path.join(root, 'templates', 'haluworld.git');
    await fsp.mkdir(path.dirname(bare), { recursive: true });
    w.git(w.dir, ['init', '--bare', '--quiet', '--initial-branch=main', bare]);
    const src = w.source('hw');
    w.git(src, ['push', '--quiet', bare, 'main']);
    const server = await startAnonymousGitServer({ root, record });
    try {
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const repo = `${server.url}/templates/haluworld.git`;
      const clone = path.join(w.dir, 'clone');
      await gitAsync(w, w.dir, ['clone', '--quiet', repo, clone], { GIT_TERMINAL_PROMPT: '0' });
      expect(w.git(clone, ['rev-parse', 'HEAD'])).toBe(w.git(src, ['rev-parse', 'HEAD']));
      // no Authorization header was ever needed
      expect(record.every((r) => r.user === null)).toBe(true);
      expect(record.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(2);
      // read only: a push is refused, so is its advertisement
      w.commit(clone, 'x.txt', 'x');
      await expect(gitAsync(w, clone, ['push', '--quiet', repo, 'HEAD:main'], { GIT_TERMINAL_PROMPT: '0' })).rejects.toThrow(/403|Read only/);
      expect((await get(`${repo}/info/refs?service=git-receive-pack`)).status).toBe(403);
      expect((await get(`${repo}/info/refs?service=git-receive-pack`)).body).toBe('Read only.\n');
      // dumb HTTP, other paths, a missing repository
      expect((await get(`${repo}/info/refs`)).status).toBe(404);
      expect((await get(`${repo}/HEAD`)).status).toBe(404);
      expect((await get(`${repo}/config`)).status).toBe(404);
      expect((await get(`${server.url}/templates/missing.git/info/refs?service=git-upload-pack`)).status).toBe(404);
      expect((await get(`${server.url}/nothing`)).status).toBe(404);
      expect(w.git(bare, ['rev-parse', 'main'])).toBe(w.git(src, ['rev-parse', 'HEAD'])); // unchanged
    } finally {
      await server.close();
    }
  });

  it('the authenticated mode is unchanged: without a token it is 401 even for a public-looking path', async () => {
    w.bare('templates/haluworld');
    expect((await get(`${w.url}/templates/haluworld.git/info/refs?service=git-upload-pack`)).status).toBe(401);
  });
});
