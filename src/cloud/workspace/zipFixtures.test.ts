/**
 * *(M7, zip; spec §13.15 Reading, Layout; acceptance criterion 3)* Every fixture of the codec's catalogue
 * (`src/cloud/zip/testZips.ts` `ZIP_FIXTURES`) through the supervisor as the gateway drives it — `POST /control/uploads`,
 * then `POST /control/projects/zip` (projects.ts `createFromZip`, zipImport.ts, the real reader and extractor) — gives its
 * `code` and `rule` (and the path, target, count, limit the fixture names), or is accepted with its entries and the
 * reader's warnings. After each: no project, no staging folder and no upload left, the name free, the supervisor still
 * answering. Then the bomb repositories (a delta bomb). Cloud mode is Linux-only (spec §13): the suite skips elsewhere.
 */
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ZIP_RULES, type ZipRefusalInfo } from '../../shared/zipRules';
import { extractEntries } from '../zip/extract';
import { openZip } from '../zip/read';
import { FIXTURE_HLG, ZIP_FIXTURES, buildZip, type ZipFixture } from '../zip/testZips';
import type { ZipReadLimits } from '../zip/types';
import { deltaBombPack } from './testZipFakes';
import { startZipWorld, type ZipWorld } from './testZipSupervisor';

const LINUX = process.platform === 'linux';
let w: ZipWorld;
/** The reader limits the running fixture needs (`ZipFixture.limits`). */
let fixtureLimits: Partial<ZipReadLimits> = {};

beforeAll(async () => {
  if (!LINUX) return;
  w = await startZipWorld({ zipImportCodec: { openZip: (file, limits) => openZip(file, { ...limits, ...fixtureLimits }), extractEntries } });
});
afterAll(async () => {
  await w?.close();
});

const READER_WARNINGS: readonly string[] = ['case-collision', 'windows-name', 'name-codepage'];

/** The mode the import writes for an accepted fixture's file entry (spec §13.15 Modes; no history in these). */
function expectedMode(e: { name: string; executable?: boolean; unixMode?: boolean }): number {
  if (e.unixMode === false) return e.name.startsWith('tools/cmd/') ? 0o755 : 0o644;
  return e.executable ? 0o755 : 0o644;
}

describe.skipIf(!LINUX)('(M7, zip) every fixture of the catalogue through createFromZip (cloud mode is Linux-only, spec §13)', () => {
  it('the catalogue holds every rule the reader decides', () => {
    const rules = new Set(ZIP_FIXTURES.flatMap((f) => (f.expect ? [f.expect.rule] : [])));
    for (const rule of ['not-a-zip', 'structure', 'entries', 'uncompressed-bytes', 'central-directory', 'encrypted', 'method', 'header-mismatch', 'overlap', 'size-mismatch', 'crc', 'name-dots', 'name-absolute', 'name-git', 'duplicate', 'unicode-duplicate', 'type-conflict', 'entry-type', 'special-file', 'link', 'nested-git', 'no-hlg'] as const) {
      expect(Object.values(ZIP_RULES).flat()).toContain(rule);
      expect([rule, rules.has(rule)]).toEqual([rule, true]);
    }
  });

  ZIP_FIXTURES.forEach((fx: ZipFixture, i: number) => {
    it(`${fx.id}: ${fx.what} → ${fx.expect ? `${fx.expect.code} · ${fx.expect.rule}` : 'accepted'}`, async () => {
      fixtureLimits = fx.limits ?? {};
      const slug = `fx-${i}`;
      const before = await w.leftovers();
      const bytes = fx.build();
      try {
        if (bytes.length === 0) {
          // the gateway never sends an empty body (bytes ≥ 1); the workspace refuses one too, and keeps nothing
          await expect(w.client.saveUpload!(Readable.from([bytes]), 0, new AbortController().signal)).rejects.toThrow();
          expect(await w.leftovers()).toEqual(before);
          return;
        }
        const got = await w.create(bytes, { slug, file: `${fx.id}.zip` }).then(
          (made) => ({ made, err: null }),
          (err: unknown) => ({ made: null, err: err as { status?: number; code?: string; refusal?: ZipRefusalInfo } }),
        );
        if (fx.expect) {
          expect(got.made).toBeNull();
          expect(got.err?.refusal).toMatchObject(fx.expect);
          expect(got.err?.status).toBe(fx.expect.code === 'zip-too-large' ? 413 : 422);
          expect(await w.leftovers()).toEqual(before);
        } else {
          expect(got.err).toBeNull();
          expect(got.made).toMatchObject({ slug });
          const root = path.join(w.projects, slug);
          for (const e of fx.entries ?? []) {
            const st = await fsp.lstat(path.join(root, ...e.name.replace(/\/$/, '').split('/')));
            const kind = st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'file';
            expect([e.name, kind]).toEqual([e.name, e.kind ?? (e.name.endsWith('/') ? 'dir' : 'file')]);
            if (kind === 'file') expect([e.name, st.mode & 0o777]).toEqual([e.name, expectedMode(e)]);
          }
          const readerWarnings = (got.made!.warnings ?? []).filter((x) => READER_WARNINGS.includes(x.rule));
          if (fx.warnings) expect(readerWarnings).toMatchObject(fx.warnings);
          expect(await w.leftovers()).toEqual({ projects: [...before.projects, slug].sort(), tmp: before.tmp });
          await fsp.rm(root, { recursive: true, force: true });
        }
        // the name is free and the supervisor answers
        expect(await fsp.lstat(path.join(w.projects, slug)).catch(() => null)).toBeNull();
        expect((await w.call('GET', '/control/zip')).json).toEqual({ zip: 1 });
      } finally {
        fixtureLimits = {};
      }
    });
  });

  it('the bomb repositories: a delta bomb (16 MiB of zeros and a ref-delta declaring 4 GiB) → 413 history-size, the capped git dies, the supervisor answers, nothing left', async () => {
    const before = await w.leftovers();
    const pack = deltaBombPack();
    const sha = createHash('sha1').update(pack.subarray(pack.length - 20)).digest('hex');
    const blob = createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${16 * 1024 * 1024}\0`), Buffer.alloc(16 * 1024 * 1024)])).digest('hex');
    const zip = buildZip([
      { name: '.hlg', data: Buffer.from(FIXTURE_HLG) },
      { name: '.git/HEAD', data: Buffer.from(`${blob}\n`) },
      { name: `.git/objects/pack/pack-${sha}.pack`, data: pack },
    ]);
    const err = await w.create(zip, { slug: 'bomb', file: 'bomb.zip' }).then(
      () => null,
      (e: unknown) => e as { status?: number; refusal?: ZipRefusalInfo },
    );
    expect(err?.status).toBe(413);
    expect(err?.refusal).toMatchObject({ code: 'zip-too-large', rule: 'history-size' });
    expect(await w.leftovers()).toEqual(before);
    expect((await w.call('GET', '/control/zip')).json).toEqual({ zip: 1 });
  });
});
