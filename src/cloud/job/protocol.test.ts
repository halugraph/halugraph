import { PassThrough, Readable } from 'node:stream';
import { makeRng } from '../../shared/testHelpers';
import {
  asJobResult,
  encodeJobRequest,
  isValidGitUrl,
  jobOutcomeOf,
  isValidRepo,
  parseJobRequest,
  parseJobResult,
  readJobOutput,
  readLine,
  stripControls,
  takeBytes,
  writeJobInput,
  type JobWireRequest,
} from './protocol';

const REQ: JobWireRequest = { token: 'ghs_abc123', gitUrl: 'https://github.com', repo: 'skmp/my-synth', branch: 'main', kind: 'push' };

async function collect(r: Readable): Promise<Buffer> {
  const out: Buffer[] = [];
  for await (const c of r) out.push(c as Buffer);
  return Buffer.concat(out);
}

describe('job request line (spec §13.8)', () => {
  it('round-trips a valid request', () => {
    expect(parseJobRequest(encodeJobRequest(REQ).trim())).toEqual({ ok: true, request: REQ });
    expect(parseJobRequest(JSON.stringify({ ...REQ, kind: 'import', branch: '' }))).toMatchObject({ ok: true });
    expect(parseJobRequest(JSON.stringify({ ...REQ, gitUrl: 'http://127.0.0.1:4567', insecureHttp: true }))).toMatchObject({ ok: true });
  });

  it('push as a new branch: sourceBranch names the branch inside the bundle (push only, a valid branch name)', () => {
    const asNew: JobWireRequest = { ...REQ, branch: 'halugraph/20261001-1230', sourceBranch: 'feature/ä' };
    expect(parseJobRequest(encodeJobRequest(asNew).trim())).toEqual({ ok: true, request: asNew });
    for (const sourceBranch of ['x:main', '+main', '-f', '', 'main..x', 'a\nb', 5, null, true]) {
      expect(parseJobRequest(JSON.stringify({ ...REQ, sourceBranch })), JSON.stringify(sourceBranch)).toMatchObject({ ok: false, error: expect.stringMatching(/sourceBranch/) });
    }
    for (const kind of ['pull', 'import']) {
      expect(parseJobRequest(JSON.stringify({ ...REQ, kind, sourceBranch: 'main' })), kind).toMatchObject({ ok: false, error: expect.stringMatching(/sourceBranch/) });
    }
  });

  it.each([
    ['x:main', 'a refspec separator'],
    ['+main', 'a force refspec'],
    ['-f', 'an option'],
    ['', 'empty (push)'],
    ['main..x', 'a range'],
    ['refs/../x', 'a dot segment'],
    ['a\nb', 'a line break'],
  ])('refuses the branch %j (%s)', (branch) => {
    expect(parseJobRequest(JSON.stringify({ ...REQ, branch }))).toMatchObject({ ok: false, error: expect.stringMatching(/branch/) });
  });

  it('refuses anything else that is not exactly a request', () => {
    const bad: unknown[] = [
      { ...REQ, kind: 'clone' },
      { ...REQ, token: '' },
      { ...REQ, token: 'a b' },
      { ...REQ, token: 'x\r\nX-Evil: 1' },
      { ...REQ, gitUrl: 'http://github.com' },
      { ...REQ, gitUrl: 'ext::sh -c touch% /tmp/pwned' },
      { ...REQ, gitUrl: 'file:///etc' },
      { ...REQ, gitUrl: 'https://user:pw@github.com' },
      { ...REQ, gitUrl: 'https://github.com/' },
      { ...REQ, gitUrl: 'https://github.com/evil' },
      { ...REQ, gitUrl: 'https://github.com?x=1' },
      { ...REQ, repo: '../etc' },
      { ...REQ, repo: 'skmp/..' },
      { ...REQ, repo: 'skmp/x.git' },
      { ...REQ, repo: 'skmp' },
      { ...REQ, repo: 'a/b/c' },
      { ...REQ, insecureHttp: 'yes' },
      { ...REQ, extra: 1 },
      { ...REQ, branch: 5 },
      [REQ],
      null,
      'str',
    ];
    for (const b of bad) expect(parseJobRequest(JSON.stringify(b)).ok, JSON.stringify(b)).toBe(false);
    expect(parseJobRequest('{not json').ok).toBe(false);
  });

  it('knows valid git origins and repository names', () => {
    expect(isValidGitUrl('https://github.com', false)).toBe(true);
    expect(isValidGitUrl('https://ghe.example.com:8443', false)).toBe(true);
    expect(isValidGitUrl('http://127.0.0.1:1234', false)).toBe(false);
    expect(isValidGitUrl('http://127.0.0.1:1234', true)).toBe(true);
    expect(isValidRepo('skmp/.github')).toBe(true);
    expect(isValidRepo('Some-Org/repo_name.v2')).toBe(true);
    expect(isValidRepo('-x/y')).toBe(false);
  });
});

describe('job result line', () => {
  it('keeps only well-formed fields of an untrusted result', () => {
    const sha = 'a'.repeat(40);
    expect(parseJobResult(JSON.stringify({ ok: true, old: null, new: sha }))).toEqual({ ok: true, old: null, new: sha });
    expect(parseJobResult(JSON.stringify({ ok: true, new: sha, branch: 'main', bundleBytes: 12 }))).toEqual({ ok: true, new: sha, branch: 'main', bundleBytes: 12 });
    expect(parseJobResult(JSON.stringify({ ok: false, code: 'evil', error: 'line\nINJECTED\u0007', old: 'nope', branch: '-f', rejected: 'yes' }))).toEqual({ ok: false, error: 'line INJECTED ' });
    expect(parseJobResult(JSON.stringify({ ok: true, bundleBytes: 12 }))).toBeNull(); // a bundle without a commit
    for (const n of [-1, 1.5, 3 * 1024 ** 3, '12']) expect(parseJobResult(JSON.stringify({ ok: true, new: sha, bundleBytes: n }))).toBeNull();
    for (const x of ['', 'null', '[]', '{"ok":"true"}', '{']) expect(parseJobResult(x)).toBeNull();
    expect(parseJobResult(JSON.stringify({ ok: false, error: 'é'.repeat(900) }))!.error).toHaveLength(500);
    // asJobResult checks an already parsed result the same way (wsd's answers, untrusted by the gateway)
    expect(asJobResult({ ok: true, new: sha, branch: 'trunk', bundleBytes: 3 })).toEqual({ ok: true, new: sha, branch: 'trunk', bundleBytes: 3 });
    expect(asJobResult({ ok: false, code: 'rejected', rejected: true, old: sha, branch: '+x' })).toEqual({ ok: false, code: 'rejected', rejected: true, old: sha });
    for (const v of [null, undefined, 'x', [], { ok: 'true' }]) expect(asJobResult(v), JSON.stringify(v)).toBeNull();
    expect(stripControls('a\r\n\tb c')).toBe('a b c');
  });
});

describe('job outcome (what wsd hands on, spec §13.8)', () => {
  const sha = 'b'.repeat(40);
  it('push: old, new, rejected, code and error; never a branch', () => {
    expect(jobOutcomeOf({ kind: 'push', branch: 'main' }, { ok: true, old: null, new: sha })).toEqual({ ok: true, old: null, new: sha });
    expect(jobOutcomeOf({ kind: 'push', branch: 'main' }, { ok: true, old: null, new: sha, branch: 'other' })).toEqual({ ok: true, old: null, new: sha });
    expect(jobOutcomeOf({ kind: 'push', branch: 'main' }, { ok: false, rejected: true, code: 'rejected', old: sha, error: 'moved' })).toEqual({ ok: false, rejected: true, code: 'rejected', old: sha, error: 'moved' });
    expect(jobOutcomeOf({ kind: 'push', branch: 'main' }, { ok: false })).toEqual({ ok: false, code: 'failed' });
  });
  it('import with branch "": the default branch the job found', () => {
    expect(jobOutcomeOf({ kind: 'import', branch: '' }, { ok: true, new: sha, branch: 'trunk', bundleBytes: 9 })).toEqual({ ok: true, new: sha, branch: 'trunk' });
    // a job that does not say which branch it fetched cannot be imported
    expect(jobOutcomeOf({ kind: 'import', branch: '' }, { ok: true, new: sha, bundleBytes: 9 })).toMatchObject({ ok: false, code: 'failed', error: expect.stringMatching(/branch/) });
  });
  it('pull / import of a named branch: that branch, never another', () => {
    expect(jobOutcomeOf({ kind: 'pull', branch: 'feature/ä' }, { ok: true, new: sha, branch: 'feature/ä' })).toEqual({ ok: true, new: sha, branch: 'feature/ä' });
    expect(jobOutcomeOf({ kind: 'pull', branch: 'main' }, { ok: true, new: sha })).toEqual({ ok: true, new: sha, branch: 'main' });
    expect(jobOutcomeOf({ kind: 'import', branch: 'main' }, { ok: true, new: sha, branch: 'evil' })).toMatchObject({ ok: false, code: 'failed', error: expect.stringMatching(/branch/) });
    expect(jobOutcomeOf({ kind: 'pull', branch: 'main' }, { ok: false, code: 'auth-failed', error: 'no' })).toEqual({ ok: false, code: 'auth-failed', error: 'no' });
  });
});

describe('job stream framing', () => {
  it('reads one line across chunks and leaves the rest readable', async () => {
    const seed = 0x10b;
    const rng = makeRng(seed);
    for (let i = 0; i < 50; i++) {
      const payload = Buffer.from(Array.from({ length: rng.int(5000) }, () => rng.int(256)));
      const all = Buffer.concat([Buffer.from('{"ünï":"cödé"}\n'), payload]);
      const chunks: Buffer[] = [];
      for (let p = 0; p < all.length; ) {
        const n = 1 + rng.int(40);
        chunks.push(all.subarray(p, p + n));
        p += n;
      }
      const s = Readable.from(chunks);
      expect(await readLine(s, 1024), `seed ${seed} iteration ${i}`).toBe('{"ünï":"cödé"}');
      expect((await collect(s)).equals(payload), `seed ${seed} iteration ${i}`).toBe(true);
    }
  });

  it('a line that is too long is an error; an empty stream gives null', async () => {
    await expect(readLine(Readable.from([Buffer.alloc(2000, 0x41)]), 1024)).rejects.toThrow(/too long/);
    await expect(readLine(Readable.from([Buffer.alloc(600, 0x41), Buffer.alloc(600, 0x41), Buffer.from('\n')]), 1024)).rejects.toThrow(/too long/);
    expect(await readLine(Readable.from([]), 1024)).toBeNull();
    expect(await readLine(Readable.from([Buffer.from('no newline')]), 1024)).toBeNull();
  });

  it('takes exactly n bytes and reports a stream that ends early', async () => {
    const s = Readable.from([Buffer.from('abcdef'), Buffer.from('ghij')]);
    expect((await collect(takeBytes(s, 8))).toString()).toBe('abcdefgh');
    expect((await collect(takeBytes(Readable.from([]), 0))).length).toBe(0);
    await expect(collect(takeBytes(Readable.from([Buffer.from('abc')]), 10))).rejects.toThrow(/7 bytes early/);
  });

  it('writes the request and the bundle, and reads a result with its bundle back', async () => {
    const stdin = new PassThrough();
    const got = collect(stdin);
    await writeJobInput(stdin, REQ, Readable.from([Buffer.from('BUNDLE')]));
    expect((await got).toString()).toBe(JSON.stringify(REQ) + '\nBUNDLE');
    const sha = 'b'.repeat(40);
    const stdout = Readable.from([Buffer.from(JSON.stringify({ ok: true, new: sha, branch: 'main', bundleBytes: 4 }) + '\nBUNDtrailing')]);
    const out = await readJobOutput(stdout);
    expect(out.result).toEqual({ ok: true, new: sha, branch: 'main', bundleBytes: 4 });
    expect((await collect(out.bundle!)).toString()).toBe('BUND');
    expect((await readJobOutput(Readable.from([]))).result).toMatchObject({ ok: false, error: expect.stringMatching(/without a result/) });
    expect((await readJobOutput(Readable.from([Buffer.from('garbage\n')]))).result).toMatchObject({ ok: false, error: expect.stringMatching(/invalid result/) });
  });
});
