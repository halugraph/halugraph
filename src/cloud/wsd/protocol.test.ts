import { PassThrough, Readable } from 'node:stream';
import { makeRng } from '../../shared/testHelpers';
import { encodeFrame, END_FRAME, framedInput, isWsdErrorCode, parseWsdRequest, readExactly } from './protocol';

const GIB = 1024 ** 3;
const LIMITS = { quotaBytes: 50 * GIB, cpus: 4, memoryBytes: 6 * GIB, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50_000_000, tmpBytes: 2 * GIB };

async function collect(r: Readable): Promise<Buffer> {
  const out: Buffer[] = [];
  for await (const c of r) out.push(c as Buffer);
  return Buffer.concat(out);
}

describe('wsd request lines (spec §13.1)', () => {
  it('accepts every verb in its exact form', () => {
    const ok = [
      { verb: 'ping' },
      { verb: 'status' },
      { verb: 'firewall_check' },
      { verb: 'stop_all', reason: 'shutdown' },
      { verb: 'stop_workspace', user: 1, reason: 'idle' },
      { verb: 'usage', user: 1 },
      { verb: 'retire', user: 1 },
      { verb: 'grow', user: 1, gb: 60 },
      { verb: 'ensure_workspace', user: 1, seq: 7, login: 'skmp', limits: LIMITS, version: '0.7.0' },
      { verb: 'ensure_workspace', user: 1, seq: 7, login: 'some-artist_acme', name: 'Ünï Cödé', limits: { ...LIMITS, cpus: 0.5 }, version: '0.7.0-rc.1' },
      { verb: 'job', user: 1, seq: 7, kind: 'import', installationId: 2, repoId: 3, fullName: 'a/b', branch: '', userToken: 'ghu_x' },
    ];
    for (const r of ok) expect(parseWsdRequest(JSON.stringify(r)), JSON.stringify(r)).toEqual({ ok: true, request: r });
  });

  it('refuses anything else (seeded mutations of valid requests)', () => {
    const base: Record<string, unknown>[] = [
      { verb: 'stop_workspace', user: 1, reason: 'idle' },
      { verb: 'grow', user: 1, gb: 60 },
      { verb: 'ensure_workspace', user: 1, seq: 7, login: 'skmp', limits: LIMITS, version: '0.7.0' },
    ];
    // values that are wrong for every field (a fractional cpus or a short version would be valid)
    const bad: unknown[] = ['', -1, -0.5, 'X Y', null, true, [], {}, '../etc', 'a\nb', 1e300];
    const seed = 0x3e5;
    const rng = makeRng(seed);
    for (let i = 0; i < 400; i++) {
      const b = { ...rng.pick(base) };
      const keys = Object.keys(b).filter((k) => k !== 'verb');
      const k = rng.pick(keys);
      const v = rng.pick(bad);
      if (k === 'limits') b.limits = rng.chance(0.5) ? v : { ...LIMITS, [rng.pick(Object.keys(LIMITS))]: v };
      else b[k] = v;
      expect(parseWsdRequest(JSON.stringify(b)).ok, `seed ${seed} iteration ${i}: ${JSON.stringify(b)}`).toBe(false);
    }
    for (const extra of [{ path: '/etc' }, { image: 'x' }, { HostConfig: {} }]) {
      expect(parseWsdRequest(JSON.stringify({ verb: 'ping', ...extra })).ok).toBe(false);
      expect(parseWsdRequest(JSON.stringify({ ...base[2], ...extra })).ok).toBe(false);
    }
    for (const t of ['', '[]', 'null', '"ping"', '{"verb":"PING"}', '{"verb":"stop_all","reason":"Shutdown"}', '{"verb":"grow","user":1,"gb":20000}']) expect(parseWsdRequest(t).ok, t).toBe(false);
    expect(parseWsdRequest(JSON.stringify({ ...base[2], limits: { ...LIMITS, quotaBytes: 1024 } })).ok).toBe(false);
  });

  it('knows its error codes', () => {
    expect(isWsdErrorCode('cloud-store-full')).toBe(true);
    expect(isWsdErrorCode('pwned')).toBe(false);
  });
});

describe('push framing', () => {
  it('passes the payload through and ends at the end frame (bytes after it stay unread)', async () => {
    const s = new PassThrough();
    s.end(Buffer.concat([encodeFrame(Buffer.from('ab')), encodeFrame(Buffer.alloc(0x10000, 7)), END_FRAME, Buffer.from('trailing')]));
    expect((await collect(framedInput(s, 1e9))).length).toBe(2 + 0x10000);
    expect(await readExactly(s, 8)).toEqual(Buffer.from('trailing'));
  });

  it('a stream without the end frame, a frame over 1 MiB or too much in all is an error', async () => {
    const missing = new PassThrough();
    missing.end(encodeFrame(Buffer.from('abc')));
    await expect(collect(framedInput(missing, 1e9))).rejects.toThrow(/end frame/);
    const cut = new PassThrough();
    cut.end(encodeFrame(Buffer.from('abcdef')).subarray(0, 7));
    await expect(collect(framedInput(cut, 1e9))).rejects.toThrow(/inside a frame/);
    const big = new PassThrough();
    const h = Buffer.alloc(4);
    h.writeUInt32BE(1024 * 1024 + 1);
    big.end(h);
    await expect(collect(framedInput(big, 1e9))).rejects.toThrow(/1 MiB/);
    const total = new PassThrough();
    total.end(Buffer.concat([encodeFrame(Buffer.alloc(10)), encodeFrame(Buffer.alloc(10)), END_FRAME]));
    await expect(collect(framedInput(total, 15))).rejects.toThrow(/too large/);
  });

  it('reads exactly across chunk boundaries (seeded)', async () => {
    const seed = 0xf4a;
    const rng = makeRng(seed);
    const s = new PassThrough();
    const data = Buffer.from(Array.from({ length: 300_000 }, () => rng.int(256)));
    void (async () => {
      for (let p = 0; p < data.length; ) {
        const n = 1 + rng.int(70_000);
        s.write(data.subarray(p, p + n));
        p += n;
        await new Promise((r) => setImmediate(r));
      }
      s.end();
    })();
    const got: Buffer[] = [];
    for (const n of [1, 4, 70_000, 100_000, 129_995]) got.push((await readExactly(s, n))!);
    expect(Buffer.concat(got).equals(data), `seed ${seed}`).toBe(true);
    expect(await readExactly(s, 1)).toBeNull();
  });
});
