/**
 * *(brands, spec §13.18)* The sample brand pack (`samplePack/`) for tests: its folder, a changed copy in a temporary folder, and the
 * neighbours of a brand.yaml value.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SAMPLE_PACK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'samplePack');

export interface PackCopy {
  dir: string;
  close(): Promise<void>;
}

/** A copy of the sample pack with brand.yaml put through `edit` and `files` written over it (null: removed). */
export async function packCopy(edit: (yaml: string) => string = (s) => s, files: Record<string, string | Uint8Array | null> = {}): Promise<PackCopy> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg brand ✨-'));
  await fsp.writeFile(path.join(dir, 'brand.yaml'), edit(await fsp.readFile(path.join(SAMPLE_PACK, 'brand.yaml'), 'utf8')));
  for (const name of ['landing.css', 'logo.svg']) await fsp.writeFile(path.join(dir, name), await fsp.readFile(path.join(SAMPLE_PACK, name)));
  for (const [name, body] of Object.entries(files)) {
    if (body === null) await fsp.rm(path.join(dir, name), { force: true });
    else await fsp.writeFile(path.join(dir, name), body);
  }
  return { dir, close: () => fsp.rm(dir, { recursive: true, force: true }) };
}
