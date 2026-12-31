/**
 * The atto programs of a project (docs/spec.md §15.1): what is in `atto/`, and the text of one file. This server only reads them.
 * Whoever writes them, the agent or an editor, does it on disk; nothing here or in the routes changes a file.
 *
 * The files are not trusted. A name has to be a graph name, so it can lead nowhere else. A link is followed for a file that is in
 * the project and never for a folder, so the walk has no circles and does not leave the project. A file is opened without waiting,
 * looked at again when it is open, and read up to one byte over the limit: a pipe or an endless file cannot hold the server.
 *
 * `AttoIndex` keeps the last listing. `refresh(files)` looks again and emits `'change'` with the new one if something differs; the files
 * that the watcher named are read again even when size and times say that nothing happened. A named file that is over the limit of the
 * listing is a `'change'` too, although the listing is the same: a page that shows it reads it again then.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { ATTO_LIMITS, type AttoFileInfo, type AttoFileResponse, type AttoListResponse } from '../shared/atto/contract';
import { isValidEntityName } from '../shared/names';
import { compareStrings } from '../shared/util';
import { isTempFile } from './fsutil';
import { StoreError, existsWithExactCase, isInside } from './paths';

export const ATTO_DIR = 'atto';
export const ATTO_EXT = '.atto';
/** Entries of `atto/` that one walk looks at. */
const MAX_ENTRIES = 20_000;
/** Files that are read at the same time. */
const READERS = 8;
/** Never waits for the other end of a pipe (POSIX). Windows has no pipes in a folder. */
const OPEN_FLAGS: number | string = fs.constants.O_NONBLOCK === undefined ? 'r' : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;

/** `audio/env` for `atto/audio/env.atto`; null for a path that is no program. */
export function attoNameOf(rel: string): string | null {
  if (!rel.startsWith(`${ATTO_DIR}/`) || !rel.endsWith(ATTO_EXT) || isTempFile(rel)) return null;
  const name = rel.slice(ATTO_DIR.length + 1, -ATTO_EXT.length);
  return isValidEntityName(name) ? name : null;
}

type Found = Omit<AttoFileInfo, 'name' | 'file'> & { text?: string };

const refuse = (refused: NonNullable<AttoFileInfo['refused']>, bytes = 0): Found => ({ bytes, version: '', refused });

/** Stamp of a file as it was read. */
const stampOf = (st: fs.Stats) => `${st.size} ${st.mtimeMs} ${st.ctimeMs} ${st.ino}`;

/** The file at `abs`, whatever it is. null: it is not there. */
async function readAtto(root: string, abs: string, limit: number): Promise<{ found: Found; stamp: string } | null> {
  let handle: fsp.FileHandle | null = null;
  try {
    const real = await fsp.realpath(abs);
    if (!isInside(real, await fsp.realpath(root))) return { found: refuse('unreadable'), stamp: '' };
    // Before the open, because opening a device can do something. After it again, because it may be another file by now.
    if (!(await fsp.stat(real)).isFile()) return { found: refuse('unreadable'), stamp: '' };
    handle = await fsp.open(real, OPEN_FLAGS);
    const st = await handle.stat();
    if (!st.isFile()) return { found: refuse('unreadable'), stamp: '' };
    // A folder or link on the way can be another one since the check above: what is open has to be a file of the project now.
    // Windows does not give both ways of asking the same numbers, and links need a right there.
    const again = await fsp.realpath(abs);
    const now = await fsp.stat(again);
    if (!isInside(again, await fsp.realpath(root)) || (process.platform !== 'win32' && (now.ino !== st.ino || now.dev !== st.dev))) return { found: refuse('unreadable'), stamp: '' };
    const stamp = stampOf(st);
    if (st.size > limit) return { found: refuse('large', st.size), stamp };
    const buf = Buffer.alloc(limit + 1);
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await handle.read(buf, n, buf.length - n, n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n > limit) return { found: refuse('large', n), stamp };
    const bytes = buf.subarray(0, n);
    if (bytes.includes(0)) return { found: refuse('not-text', n), stamp };
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return { found: refuse('not-text', n), stamp };
    }
    return { found: { bytes: n, version: createHash('sha256').update(bytes).digest('hex').slice(0, 16), text }, stamp };
  } catch (err) {
    // A link to nothing is there and cannot be read.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && !(await fsp.lstat(abs).catch(() => null))) return null;
    return { found: refuse('unreadable'), stamp: '' };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export class AttoIndex extends EventEmitter {
  private listing: AttoListResponse = { files: [], left: 0 };
  private cache = new Map<string, { stamp: string; info: AttoFileInfo }>();
  /** Files to read again whatever their stamp says. */
  private named = new Set<string>();
  private running: Promise<AttoListResponse> | null = null;
  private again = false;

  constructor(
    private readonly root: string,
    private readonly limits: { files: number; fileBytes: number } = ATTO_LIMITS,
  ) {
    super();
  }

  /** The listing of the last `refresh`. */
  current(): AttoListResponse {
    return this.listing;
  }

  /** Looks again. Calls that come while it does share one more look, so the answer is never older than the call. Never rejects. */
  refresh(changed: Iterable<string> = []): Promise<AttoListResponse> {
    for (const rel of changed) this.named.add(rel);
    this.again = true;
    this.running ??= (async () => {
      while (this.again) {
        this.again = false;
        const named = this.named;
        this.named = new Set();
        const next = await this.list(named);
        const unlisted = next.left > 0 && [...named].some((file) => !next.files.some((f) => f.file === file));
        if (!unlisted && JSON.stringify(next) === JSON.stringify(this.listing)) continue;
        this.listing = next;
        this.emit('change', next);
      }
      this.running = null;
      return this.listing;
    })();
    return this.running;
  }

  /** One program with its text; null when there is none of this name. */
  async read(name: string): Promise<AttoFileResponse | null> {
    if (!isValidEntityName(name)) throw new StoreError(400, `invalid program name ${JSON.stringify(name)}`, 'Use the name as GET /api/atto lists it, e.g. ?name=env or ?name=audio/env.');
    const file = `${ATTO_DIR}/${name}${ATTO_EXT}`;
    // On a disk that does not tell letter cases apart, another spelling is no second program.
    if (!(await this.plainFolders(file)) || !existsWithExactCase(this.root, file)) return null;
    const read = await readAtto(this.root, path.join(this.root, file), this.limits.fileBytes);
    return read && { name, file, ...read.found };
  }

  /** Whether every folder on the way is a real one and no link. */
  private async plainFolders(file: string): Promise<boolean> {
    let dir = this.root;
    for (const segment of file.split('/').slice(0, -1)) {
      dir = path.join(dir, segment);
      if (!(await fsp.lstat(dir).catch(() => null))?.isDirectory()) return false;
    }
    return true;
  }

  private async walk(): Promise<{ files: string[]; left: number }> {
    const files: string[] = [];
    let left = 0;
    let seen = 0;
    const folders = (await this.plainFolders(`${ATTO_DIR}/x`)) ? [ATTO_DIR] : [];
    for (const folder of folders) {
      let dir: fs.Dir;
      try {
        dir = await fsp.opendir(path.join(this.root, folder));
      } catch {
        continue; // gone or closed to us
      }
      try {
        for await (const e of dir) {
          if (++seen > MAX_ENTRIES) return { files, left: left + 1 };
          const rel = `${folder}/${e.name}`;
          if (e.name.startsWith('.') || isTempFile(e.name)) continue;
          if (e.isDirectory()) folders.push(rel);
          else if (attoNameOf(rel) !== null) files.push(rel);
          else if (e.name.endsWith(ATTO_EXT)) left++;
        }
      } catch {
        // the folder went away while it was read
      }
    }
    return { files, left };
  }

  private async list(named: ReadonlySet<string>): Promise<AttoListResponse> {
    const found = await this.walk();
    const files = found.files.sort(compareStrings).slice(0, this.limits.files);
    const cache = new Map<string, { stamp: string; info: AttoFileInfo }>();
    const queue = [...files];
    const worker = async () => {
      for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
        const abs = path.join(this.root, file);
        const old = named.has(file) ? undefined : this.cache.get(file);
        const st = old?.stamp ? await fsp.stat(abs).catch(() => null) : null;
        if (old && st?.isFile() && stampOf(st) === old.stamp) {
          cache.set(file, old);
          continue;
        }
        const read = await readAtto(this.root, abs, this.limits.fileBytes);
        if (!read) continue;
        const { text: _text, ...rest } = read.found;
        cache.set(file, { stamp: read.stamp, info: { name: attoNameOf(file)!, file, ...rest } });
      }
    };
    await Promise.all(Array.from({ length: READERS }, worker));
    this.cache = cache;
    return { files: files.flatMap((f) => cache.get(f)?.info ?? []), left: found.left + found.files.length - files.length };
  }
}

/** `GET /api/atto` and `GET /api/atto/file?name=`. */
export function attoRouter(index: AttoIndex): express.Router {
  const router = express.Router();
  router.get('/', async (_req, res) => {
    res.json((await index.refresh()) satisfies AttoListResponse);
  });
  router.get('/file', async (req, res) => {
    const { name } = req.query;
    if (typeof name !== 'string' || name === '') throw new StoreError(400, 'query parameter "name" must be given once', 'Pass the name as GET /api/atto lists it, e.g. ?name=env or ?name=audio/env.');
    const file = await index.read(name);
    if (!file) throw new StoreError(404, `there is no program ${JSON.stringify(name)}`, 'List the programs with GET /api/atto.');
    res.json(file satisfies AttoFileResponse);
  });
  return router;
}
