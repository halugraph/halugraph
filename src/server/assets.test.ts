/**
 * AssetIndex (spec §12 "Storage", "Server & API"): content-addressed uploads streamed to disk with a
 * size limit, dedup, the listing with facts (sha256, MIME, dimensions, duration), removal and the
 * `'change'` event — against real temp folders.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeRng } from '../shared/testHelpers';
import { AssetIndex, DEFAULT_MAX_ATTACHMENT_BYTES, UPLOAD_TMP_DIR, clearFactsCache, readAssetFacts } from './assets';
import { isStoreError } from './paths';

const tmpDirs: string[] = [];
async function tmp(prefix = 'hlg assets ü-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

function png(width: number, height: number, extra = 0): Buffer {
  const b = Buffer.alloc(33 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

/** An async iterable of `data` in chunks of `size` bytes. */
async function* chunks(data: Uint8Array, size = 7): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < data.length; i += size) {
    await Promise.resolve();
    yield data.subarray(i, i + size);
  }
}

async function project(): Promise<{ root: string; index: AssetIndex }> {
  const base = await tmp();
  const root = path.join(base, 'my project ✨');
  await fsp.mkdir(root, { recursive: true });
  return { root, index: new AssetIndex(root) };
}

async function expectStoreError(p: Promise<unknown>, status: number, message?: RegExp): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, 'expected a StoreError').not.toBeNull();
  expect(isStoreError(err), String(err)).toBe(true);
  expect((err as { status: number }).status).toBe(status);
  if (message) expect((err as Error).message).toMatch(message);
  expect((err as { hint?: string }).hint, 'errors carry a hint').toBeTruthy();
}

describe('upload', () => {
  it('stores the bytes content-addressed and answers the facts', async () => {
    const { root, index } = await project();
    const data = png(640, 480, 100);
    const res = await index.upload('Layout Sketch.PNG', chunks(data), { maxBytes: DEFAULT_MAX_ATTACHMENT_BYTES });
    const hash = sha(data);
    expect(res).toEqual({ file: `assets/${hash.slice(0, 16)}-Layout-Sketch.png`, sha256: hash, size: data.length, mime: 'image/png', width: 640, height: 480, existed: false });
    expect(fs.readFileSync(path.join(root, res.file))).toEqual(data);
    // no temp file left behind
    expect(fs.readdirSync(path.join(root, UPLOAD_TMP_DIR))).toEqual([]);
  });

  it('the same bytes and name again → the same file, existed: true', async () => {
    const { root, index } = await project();
    const data = Buffer.from('a,b\n1,2\n');
    const a = await index.upload('data.csv', chunks(data), { maxBytes: 1000 });
    const b = await index.upload('data.csv', chunks(data, 1), { maxBytes: 1000 });
    expect(a.existed).toBe(false);
    expect(b).toEqual({ ...a, existed: true });
    expect(a.mime).toBe('text/csv');
    expect(fs.readdirSync(path.join(root, 'assets'))).toEqual([path.basename(a.file)]);
  });

  it('the same bytes under another name → another file (the name is part of the address)', async () => {
    const { index } = await project();
    const data = Buffer.from('hello');
    const a = await index.upload('a.txt', chunks(data), { maxBytes: 100 });
    const b = await index.upload('b.txt', chunks(data), { maxBytes: 100 });
    expect(a.file).not.toBe(b.file);
    expect(a.sha256).toBe(b.sha256);
  });

  it('two concurrent uploads of the same bytes → one file, exactly one existed: false', async () => {
    const { root, index } = await project();
    const data = png(10, 10, 50_000);
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => index.upload('same.png', chunks(data, 1000 + i * 17), { maxBytes: 1e6 })));
    expect(new Set(results.map((r) => r.file)).size).toBe(1);
    expect(results.filter((r) => !r.existed)).toHaveLength(1);
    expect(fs.readdirSync(path.join(root, 'assets'))).toHaveLength(1);
    expect(fs.readdirSync(path.join(root, UPLOAD_TMP_DIR))).toEqual([]);
  });

  it('many concurrent uploads of different files all land', async () => {
    const { root, index } = await project();
    const rng = makeRng(42);
    const files = Array.from({ length: 20 }, (_, i) => {
      const b = Buffer.alloc(100 + rng.int(5000));
      for (let j = 0; j < b.length; j++) b[j] = rng.int(256);
      return { name: `f${i}.bin`, data: b };
    });
    const results = await Promise.all(files.map((f) => index.upload(f.name, chunks(f.data, 333), { maxBytes: 1e6 })));
    expect(new Set(results.map((r) => r.file)).size).toBe(20);
    for (const [i, r] of results.entries()) expect(fs.readFileSync(path.join(root, r.file))).toEqual(files[i].data);
    expect((await index.list()).map((a) => a.file)).toEqual(results.map((r) => r.file).sort());
  });

  it('over the size limit → 413 with a hint; nothing stored, the temp file removed', async () => {
    const { root, index } = await project();
    const data = Buffer.alloc(1001, 1);
    await expectStoreError(index.upload('big.bin', chunks(data, 100), { maxBytes: 1000 }), 413, /1000 bytes|limit/);
    expect(fs.existsSync(path.join(root, 'assets')) ? fs.readdirSync(path.join(root, 'assets')) : []).toEqual([]);
    expect(fs.readdirSync(path.join(root, UPLOAD_TMP_DIR))).toEqual([]);
    // exactly at the limit is fine
    const ok = await index.upload('ok.bin', chunks(Buffer.alloc(1000, 1), 100), { maxBytes: 1000 });
    expect(ok.size).toBe(1000);
  });

  it('a stream that fails midway leaves nothing behind and rethrows', async () => {
    const { root, index } = await project();
    async function* broken(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('abc');
      throw new Error('connection reset');
    }
    await expect(index.upload('x.bin', broken(), { maxBytes: 100 })).rejects.toThrow(/connection reset/);
    expect(fs.readdirSync(path.join(root, UPLOAD_TMP_DIR))).toEqual([]);
    expect(await index.list()).toEqual([]);
  });

  /** Make `fsp.open` hand out handles whose `write` is `write(real, chunk, call)` (the upload's temp file). */
  function patchWrites(write: (real: fsp.FileHandle, chunk: Uint8Array, call: number) => Promise<{ bytesWritten: number }>) {
    const open = fsp.open.bind(fsp);
    let calls = 0;
    return vi.spyOn(fsp, 'open').mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
      const real = await open(...args);
      return new Proxy(real, {
        get(target, prop) {
          if (prop === 'write') return (chunk: Uint8Array) => write(target, chunk, calls++);
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    });
  }

  it('short writes (the OS wrote only part of a chunk) are completed — the stored file is exactly the bytes hashed', async () => {
    // review M3: one `handle.write(chunk)` per chunk silently dropped the rest of a short write, storing a
    // truncated file under the full file's sha256
    const { root, index } = await project();
    const data = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
    const spy = patchWrites(async (real, chunk) => {
      const half = Math.max(1, Math.floor(chunk.byteLength / 2));
      const r = await real.write(chunk.subarray(0, half));
      return { bytesWritten: r.bytesWritten };
    });
    try {
      const up = await index.upload('short.bin', chunks(data, 999), { maxBytes: 1e6 });
      expect(up.sha256).toBe(sha(data));
      expect(fs.readFileSync(path.join(root, up.file))).toEqual(data);
    } finally {
      spy.mockRestore();
    }
  });

  it('a full disk → 507 with a hint (not "internal error"); the temp file is removed', async () => {
    const { root, index } = await project();
    const spy = patchWrites(async (real, chunk, call) => {
      if (call >= 1) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      return real.write(chunk);
    });
    try {
      await expectStoreError(index.upload('full.bin', chunks(Buffer.alloc(100, 3), 10), { maxBytes: 1e6 }), 507, /space|full/i);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readdirSync(path.join(root, UPLOAD_TMP_DIR))).toEqual([]);
    expect(await index.list()).toEqual([]);
  });

  it.each(['open', 'mkdir'] as const)('a full disk while creating the upload temp file (%s) → 507 with a hint too', async (fn) => {
    const { root, index } = await project();
    const real = fsp[fn].bind(fsp) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fsp, fn).mockImplementation((async (...args: unknown[]) => {
      if (String(args[0]).includes(path.join('agents', 'tmp'))) throw Object.assign(new Error(`ENOSPC: no space left on device, ${fn}`), { code: 'ENOSPC' });
      return real(...args);
    }) as never);
    try {
      await expectStoreError(index.upload('full.bin', chunks(Buffer.alloc(100, 3), 10), { maxBytes: 1e6 }), 507, /space|full/i);
    } finally {
      spy.mockRestore();
    }
    const tmpDir = path.join(root, UPLOAD_TMP_DIR);
    expect(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).filter((f) => f.startsWith('.hlg-upload')) : []).toEqual([]);
    expect(await index.list()).toEqual([]);
  });

  it('an aborted upload (signal) leaves nothing behind', async () => {
    const { root, index } = await project();
    const ac = new AbortController();
    async function* slow(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('abc');
      ac.abort();
      yield Buffer.from('def');
    }
    await expect(index.upload('x.bin', slow(), { maxBytes: 100, signal: ac.signal })).rejects.toThrow();
    expect(fs.readdirSync(path.join(root, UPLOAD_TMP_DIR))).toEqual([]);
    expect(await index.list()).toEqual([]);
  });

  it('names that differ only in case reuse the existing spelling (one file on macOS / Windows too)', async () => {
    const { root, index } = await project();
    const data = png(5, 5);
    const a = await index.upload('Photo.PNG', chunks(data), { maxBytes: 1e5 });
    const b = await index.upload('photo.png', chunks(data), { maxBytes: 1e5 });
    expect(a.file).toMatch(/-Photo\.png$/);
    expect(b).toEqual({ ...a, existed: true });
    expect(fs.readdirSync(path.join(root, 'assets'))).toEqual([path.basename(a.file)]);
    // other bytes under the same name are another file (another hash)
    const c = await index.upload('photo.png', chunks(png(6, 6)), { maxBytes: 1e5 });
    expect(c.existed).toBe(false);
    expect(c.file).toMatch(/-photo\.png$/);
  });

  it('assets being a file (not a folder) → 409 with a hint; the temp file is removed', async () => {
    const { root, index } = await project();
    fs.writeFileSync(path.join(root, 'assets'), 'not a folder');
    await expectStoreError(index.upload('x.txt', chunks(Buffer.from('x')), { maxBytes: 10 }), 409, /assets/);
    expect(fs.readdirSync(path.join(root, UPLOAD_TMP_DIR))).toEqual([]);
  });

  it('empty files are fine', async () => {
    const { index } = await project();
    const r = await index.upload('empty.csv', chunks(Buffer.alloc(0)), { maxBytes: 10 });
    expect(r).toMatchObject({ size: 0, sha256: sha(''), mime: 'text/csv' });
  });

  it('hostile names are sanitized into a plain file directly in assets/', async () => {
    const { root, index } = await project();
    for (const name of ['../../etc/passwd', '..\\..\\win.ini', '/abs/path/x.png', 'with space ünï.wav', 'CON', '__proto__', '.hidden', '%2e%2e%2fx', 'a\u0000b', '🎉.png', 'x'.repeat(300) + '.png']) {
      const r = await index.upload(name, chunks(Buffer.from(`content of ${name}`)), { maxBytes: 1e5 });
      expect(r.file, name).toMatch(/^assets\/[0-9a-f]{16}-[^/\\]+$/);
      expect(path.dirname(path.join(root, r.file)), name).toBe(path.join(root, 'assets'));
      expect(Buffer.byteLength(path.basename(r.file)), name).toBeLessThanOrEqual(255);
    }
    expect(fs.readdirSync(root).sort()).toEqual(['agents', 'assets']);
  });

  it('empty / missing / overlong names → 400', async () => {
    const { index } = await project();
    for (const name of ['', '   ', 'x'.repeat(1025)]) await expectStoreError(index.upload(name, chunks(Buffer.from('x')), { maxBytes: 10 }), 400);
    // the message says what is wrong (a 10 KB name is not "missing")
    await expectStoreError(index.upload('x'.repeat(10_000), chunks(Buffer.from('x')), { maxBytes: 10 }), 400, /too long.*10000/);
    // exactly 1024 characters is fine
    expect((await index.upload('y'.repeat(1024), chunks(Buffer.from('y')), { maxBytes: 10 })).size).toBe(1);
  });

  it('the declared type is only a fallback', async () => {
    const { index } = await project();
    const png1 = await index.upload('photo.jpg', chunks(png(2, 2)), { maxBytes: 100, declared: 'image/jpeg' });
    expect(png1.mime).toBe('image/png');
    const glb = await index.upload('model.glb', chunks(Buffer.from([1, 2, 3, 4, 5])), { maxBytes: 100, declared: 'model/gltf-binary' });
    expect(glb.mime).toBe('model/gltf-binary');
    const none = await index.upload('blob', chunks(Buffer.from([1, 2, 3, 4, 6])), { maxBytes: 100, declared: 'application/octet-stream' });
    expect(none.mime).toBe('application/octet-stream');
  });

  it('a tampered existing file (same address, other bytes) is replaced', async () => {
    const { root, index } = await project();
    const data = Buffer.from('original bytes');
    const r = await index.upload('t.txt', chunks(data), { maxBytes: 100 });
    fs.writeFileSync(path.join(root, r.file), 'tampered!');
    const again = await index.upload('t.txt', chunks(data), { maxBytes: 100 });
    expect(again.existed).toBe(false);
    expect(fs.readFileSync(path.join(root, r.file))).toEqual(data);
  });

  it('emits change after an upload that added a file (not for a duplicate)', async () => {
    const { index } = await project();
    const onChange = vi.fn();
    index.on('change', onChange);
    await index.upload('a.txt', chunks(Buffer.from('a')), { maxBytes: 10 });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(index.current().map((a) => a.mime)).toEqual(['text/plain']);
    await index.upload('a.txt', chunks(Buffer.from('a')), { maxBytes: 10 });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe('sweepStaleUploads', () => {
  it('removes upload temp files of processes that are gone (a crash mid-upload), keeps live ones and everything else', async () => {
    const { root, index } = await project();
    const dir = path.join(root, UPLOAD_TMP_DIR);
    await fsp.mkdir(dir, { recursive: true });
    const dead = '.hlg-upload-2147483646-0a0b0c0d0e0f.tmp';
    const mine = `.hlg-upload-${process.pid}-0a0b0c0d0e0f.tmp`;
    const parent = `.hlg-upload-${process.ppid}-0a0b0c0d0e0f.tmp`;
    for (const f of [dead, mine, parent, 'README.md', 'agent-notes.txt']) await fsp.writeFile(path.join(dir, f), 'x');
    expect(await index.sweepStaleUploads()).toEqual([dead]);
    expect(fs.readdirSync(dir).sort()).toEqual([mine, parent, 'README.md', 'agent-notes.txt'].sort());
    // no agents/tmp at all → nothing to do
    expect(await (await project()).index.sweepStaleUploads()).toEqual([]);
  });
});

describe('listing', () => {
  it('lists content-addressed files directly in assets/ (sorted), with facts; ignores everything else', async () => {
    const { root, index } = await project();
    const dir = path.join(root, 'assets');
    await fsp.mkdir(path.join(dir, 'sub'), { recursive: true });
    const img = png(3, 4);
    const imgName = `${sha(img).slice(0, 16)}-pic.png`;
    fs.writeFileSync(path.join(dir, imgName), img);
    const txt = Buffer.from('x,y\n');
    const txtName = `${sha(txt).slice(0, 16)}-a.csv`;
    fs.writeFileSync(path.join(dir, txtName), txt);
    // ignored: README, dot files, temp files, hand-named files, sub folders, symlinks, upper-case hex
    fs.writeFileSync(path.join(dir, 'README.md'), '# assets');
    fs.writeFileSync(path.join(dir, '.gitkeep'), '');
    fs.writeFileSync(path.join(dir, `${'0'.repeat(16)}-x.png.tmp`), 'x');
    fs.writeFileSync(path.join(dir, 'logo.png'), img);
    fs.writeFileSync(path.join(dir, 'sub', `${'1'.repeat(16)}-deep.png`), img);
    fs.writeFileSync(path.join(dir, `${'ABCDEF0123456789'}-upper.png`), img);
    fs.symlinkSync('/etc/hostname', path.join(dir, `${'2'.repeat(16)}-link.txt`));
    fs.mkdirSync(path.join(dir, `${'3'.repeat(16)}-folder.png`));
    const list = await index.list();
    expect(list).toEqual(
      [
        { file: `assets/${imgName}`, size: img.length, mime: 'image/png', sha256: sha(img), width: 3, height: 4 },
        { file: `assets/${txtName}`, size: txt.length, mime: 'text/csv', sha256: sha(txt) },
      ].sort((a, b) => (a.file < b.file ? -1 : 1)),
    );
    expect(await index.record()).toEqual(Object.fromEntries(list.map((a) => [a.file, a])));
    expect(index.current()).toEqual(list);
  });

  it('no assets/ folder → empty', async () => {
    const { index } = await project();
    expect(await index.list()).toEqual([]);
    expect(index.current()).toEqual([]);
  });

  it('assets/ being a file → empty (no throw)', async () => {
    const { root, index } = await project();
    fs.writeFileSync(path.join(root, 'assets'), 'not a folder');
    expect(await index.list()).toEqual([]);
  });

  it('facts are cached by name, size and mtime — a change is noticed', async () => {
    const { root, index } = await project();
    const r = await index.upload('n.txt', chunks(Buffer.from('one')), { maxBytes: 100 });
    const abs = path.join(root, r.file);
    fs.writeFileSync(abs, 'two!');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(abs, past, past);
    const list = await index.list();
    expect(list[0].sha256).toBe(sha('two!'));
    expect(list[0].size).toBe(4);
  });

  it('refresh emits change only when the listing changed', async () => {
    const { root, index } = await project();
    const onChange = vi.fn();
    index.on('change', onChange);
    expect(await index.refresh()).toBe(false);
    const data = Buffer.from('ext');
    await fsp.mkdir(path.join(root, 'assets'));
    fs.writeFileSync(path.join(root, 'assets', `${sha(data).slice(0, 16)}-ext.txt`), data);
    expect(await index.refresh()).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(await index.refresh()).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('readAssetFacts reads big files in a stream (head + tail + hash)', async () => {
    const dir = await tmp();
    const abs = path.join(dir, 'big.bin');
    const rng = makeRng(9);
    const big = Buffer.alloc(3 * 1024 * 1024 + 17);
    for (let i = 0; i < big.length; i += 4096) big[i] = rng.int(256);
    png(1234, 567).copy(big, 0);
    fs.writeFileSync(abs, big);
    clearFactsCache();
    expect(await readAssetFacts(abs, 'big.png')).toEqual({ size: big.length, sha256: sha(big), mime: 'image/png', width: 1234, height: 567 });
  });
});

describe('open / remove', () => {
  it('open() finds only listed assets by their file name', async () => {
    const { root, index } = await project();
    const r = await index.upload('o.txt', chunks(Buffer.from('o')), { maxBytes: 10 });
    const name = path.basename(r.file);
    const found = await index.open(name);
    expect(found?.abs).toBe(path.join(root, r.file));
    expect(found?.info).toMatchObject({ file: r.file, mime: 'text/plain' });
    for (const bad of ['', '.', '..', `../${name}`, `sub/${name}`, `${name}/`, 'README.md', `assets/${name}`, name.toUpperCase(), `${name}\0`, `..%2f${name}`]) {
      expect(await index.open(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('remove() deletes the given files and returns what was removed', async () => {
    const { root, index } = await project();
    const a = await index.upload('a.txt', chunks(Buffer.from('a')), { maxBytes: 10 });
    const b = await index.upload('b.txt', chunks(Buffer.from('b')), { maxBytes: 10 });
    const onChange = vi.fn();
    index.on('change', onChange);
    expect(await index.remove([a.file, 'assets/0000000000000000-missing.txt'])).toEqual([a.file]);
    expect(fs.existsSync(path.join(root, a.file))).toBe(false);
    expect(fs.existsSync(path.join(root, b.file))).toBe(true);
    expect(index.current().map((x) => x.file)).toEqual([b.file]);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('remove() refuses anything that is not an asset path (no traversal)', async () => {
    const { root, index } = await project();
    fs.writeFileSync(path.join(root, 'keep.txt'), 'keep');
    await expectStoreError(index.remove(['../keep.txt']), 400);
    await expectStoreError(index.remove(['assets/../keep.txt']), 400);
    await expectStoreError(index.remove(['keep.txt']), 400);
    expect(fs.existsSync(path.join(root, 'keep.txt'))).toBe(true);
  });
});
