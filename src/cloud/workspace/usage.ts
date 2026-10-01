/**
 * Disk usage by a walk (spec §13.1 per-project sizes, §13.5 `plain-dir` volumes): the allocated size
 * (`st_blocks` × 512) of every entry, each inode once (hard links, and entries shared between walks through
 * the `seen` set), symlinks never followed (their own entry counts). Iterative (no recursion depth), a few
 * directories at a time. Display and development only; production usage is `statfs` in wsd.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Clock } from '../contracts';

export interface WalkResult {
  bytes: number;
  /** Entries counted (files, folders, links …). */
  inodes: number;
}

const CONCURRENCY = 8;

/** Walk `root` (a missing root is 0). `seen` holds `dev:ino` keys already counted. */
export async function walkUsage(root: string, seen: Set<string> = new Set()): Promise<WalkResult> {
  let bytes = 0;
  let inodes = 0;
  const count = (st: { dev: bigint; ino: bigint; blocks: bigint }): boolean => {
    const key = `${st.dev}:${st.ino}`;
    if (seen.has(key)) return false;
    seen.add(key);
    bytes += Number(st.blocks) * 512;
    inodes++;
    return true;
  };
  const top = await fsp.lstat(root, { bigint: true }).catch(() => null);
  if (!top) return { bytes: 0, inodes: 0 };
  count(top);
  if (!top.isDirectory()) return { bytes, inodes };

  const queue: string[] = [root];
  const worker = async (): Promise<void> => {
    for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
      const names = await fsp.readdir(dir).catch(() => [] as string[]);
      for (const name of names) {
        const p = path.join(dir, name);
        const st = await fsp.lstat(p, { bigint: true }).catch(() => null);
        if (!st) continue;
        if (count(st) && st.isDirectory()) queue.push(p);
      }
    }
  };
  // workers end when the queue is empty at the moment they look; loop until no work remains
  while (queue.length) await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  return { bytes, inodes };
}

/** A measurement taken at most every `maxAgeMs` (by the injected clock); concurrent callers share one run. */
export class CachedMeasure<T> {
  private value: { at: number; value: T } | null = null;
  private inflight: Promise<T> | null = null;

  constructor(
    private readonly clock: Clock,
    private readonly maxAgeMs: number,
    private readonly measure: () => Promise<T>,
  ) {}

  get(): Promise<T> {
    if (this.value && this.clock.now() - this.value.at < this.maxAgeMs) return Promise.resolve(this.value.value);
    this.inflight ??= this.measure().then(
      (value) => {
        this.value = { at: this.clock.now(), value };
        this.inflight = null;
        return value;
      },
      (err: unknown) => {
        this.inflight = null;
        throw err;
      },
    );
    return this.inflight;
  }

  /** Forget the cached value (the next `get` measures again). */
  invalidate(): void {
    this.value = null;
  }
}
