/**
 * The audit log (spec §13.10): `data_dir/gateway/audit/audit-YYYY-MM.jsonl` (UTC month, 0600 in a 0700 folder),
 * one JSON object per line `{ts, event, actor, ip, requestId, target, result, reason?, prev}`, also copied to the
 * journal through `log`. `prev` is the HMAC-SHA-256 (keyed by the gateway's `session-key`) of the previous line's
 * exact text, across month files and restarts; the very first line chains from the empty string.
 *
 * * **A write failure throws** — the caller refuses the action it would have recorded. A partly written line is
 *   cut off again, and a torn last line left by a crash is cut before the next write, so the chain stays whole.
 * * **Never secrets.** Fields are cut to fixed lengths and stripped of control characters (a line break cannot
 *   forge a line), and every string is scrubbed: GitHub tokens (`gh?_…`, `github_pat_…`) and long mixed-case
 *   base64url runs (cookie values, `state`, PKCE verifiers, workspace keys) become `[redacted]`; lower-case hex
 *   (git shas, SHA-256 digests) stays readable.
 * * **Kept 12 months**: the first write of a month removes files older than 12 months and records the chain's new
 *   start in `audit-anchor.json` (itself HMAC'd), so `verify` still checks the oldest remaining line and notices a
 *   file removed by hand.
 * * `verify()` walks every file in order → `{ok, lines}` or the first bad `{file, line}` (1-based).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AdminAuditResponse, AuditEntry } from '../../shared/cloudApi';
import type { AuditLog, Clock } from '../contracts';
import { cleanText, ensurePrivateDir, errCode, readIfExists, removeIfExists, writeFileAtomic, type Owner } from './files';

export interface AuditLogOptions {
  dataDir: string;
  /** The gateway's session key (32 bytes). */
  key: Uint8Array;
  clock: Clock;
  /** The journal (stdout under systemd). */
  log?: (line: string) => void;
  /** Months kept besides the current one (default 12). */
  retentionMonths?: number;
  owner?: Owner | null;
  /** Test-only: runs after a line's bytes were written, before they are synced (a throw simulates a failed disk). */
  afterWriteForTests?: () => void;
}

const FILE_RE = /^audit-(\d{4})-(\d{2})\.jsonl$/;
const ANCHOR_FILE = 'audit-anchor.json';
const RESULTS = new Set(['ok', 'refused', 'failed']);

export function auditFileName(ms: number): string {
  const d = new Date(ms);
  return `audit-${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}.jsonl`;
}

function monthIndex(file: string): number {
  const m = FILE_RE.exec(file);
  return m ? Number(m[1]) * 12 + Number(m[2]) - 1 : -1;
}

/** Replace token-like strings by `[redacted]` (see the module header). */
export function redactSecrets(s: string): string {
  return s
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})/g, '[redacted]')
    .replace(/[A-Za-z0-9_-]{32,}/g, (run) => (/[A-Z]/.test(run) && /[a-z]/.test(run) ? '[redacted]' : run));
}

function field(v: unknown, max: number): string | undefined {
  const t = cleanText(v, max * 2);
  if (t === undefined) return undefined;
  return Array.from(redactSecrets(t)).slice(0, max).join('');
}

export function createAuditLog(o: AuditLogOptions): AuditLog & { dir: string } {
  if (!(o.key instanceof Uint8Array) || o.key.length === 0) throw new Error('the audit log needs the session key');
  const dir = path.join(o.dataDir, 'gateway', 'audit');
  const retention = o.retentionMonths ?? 12;
  const mac = (text: string) => createHmac('sha256', o.key).update(text).digest('hex');
  let lastLine: string | null | undefined; // undefined: not loaded; null: no line yet
  let lastPurgeMonth = -1;
  let queue: Promise<unknown> = Promise.resolve();

  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };

  async function files(): Promise<string[]> {
    try {
      return (await fsp.readdir(dir)).filter((f) => FILE_RE.test(f)).sort();
    } catch (e) {
      if (errCode(e) === 'ENOENT') return [];
      throw e;
    }
  }

  /** The last complete line of the newest file; cuts a torn tail first. */
  async function loadLastLine(): Promise<string | null> {
    const all = await files();
    for (let i = all.length - 1; i >= 0; i--) {
      const file = path.join(dir, all[i]);
      const buf = (await readIfExists(file)) ?? Buffer.alloc(0);
      let text = buf.toString('utf8');
      if (text !== '' && !text.endsWith('\n')) {
        const cut = text.lastIndexOf('\n') + 1;
        await fsp.truncate(file, Buffer.byteLength(text.slice(0, cut)));
        o.log?.(`audit: cut a torn last line in ${all[i]}`);
        text = text.slice(0, cut);
      }
      const ls = text.split('\n').filter((l) => l !== '');
      if (ls.length > 0) return ls[ls.length - 1];
    }
    return null;
  }

  async function purge(now: number): Promise<void> {
    const current = monthIndex(auditFileName(now));
    if (current === lastPurgeMonth) return;
    lastPurgeMonth = current;
    const all = await files();
    const old = all.filter((f) => monthIndex(f) < current - retention);
    if (old.length === 0) return;
    const keep = all.filter((f) => !old.includes(f));
    if (keep.length > 0) {
      const first = ((await readIfExists(path.join(dir, keep[0]))) ?? Buffer.alloc(0)).toString('utf8').split('\n')[0];
      const prev = (JSON.parse(first) as { prev?: unknown }).prev;
      if (typeof prev === 'string') {
        const anchor = { file: keep[0], prev, mac: mac(`anchor:${keep[0]}:${prev}`) };
        await writeFileAtomic(path.join(dir, ANCHOR_FILE), JSON.stringify(anchor) + '\n', { owner: o.owner });
      }
    }
    for (const f of old) await removeIfExists(path.join(dir, f));
  }

  async function readAnchor(): Promise<{ file?: unknown; prev?: unknown; mac?: unknown } | null> {
    try {
      const raw = await readIfExists(path.join(dir, ANCHOR_FILE));
      const v = raw ? (JSON.parse(raw.toString('utf8')) as unknown) : null;
      return v && typeof v === 'object' ? (v as { file?: unknown; prev?: unknown; mac?: unknown }) : null;
    } catch {
      return null;
    }
  }

  async function append(file: string, line: string): Promise<void> {
    const fh = await fsp.open(file, 'a', 0o600);
    let size = -1;
    try {
      size = (await fh.stat()).size;
      await fh.write(line + '\n');
      o.afterWriteForTests?.();
      await fh.datasync();
    } catch (e) {
      if (size >= 0) await fh.truncate(size).catch(() => undefined);
      throw e;
    } finally {
      await fh.close();
    }
  }

  return {
    dir,
    write(entry) {
      return serial(async () => {
        if (!RESULTS.has(entry.result)) throw new Error(`audit: invalid result ${JSON.stringify(entry.result)}`);
        const event = field(entry.event, 64);
        if (!event) throw new Error('audit: an entry needs an event');
        const now = o.clock.now();
        await ensurePrivateDir(dir, o.owner);
        if (lastLine === undefined) lastLine = await loadLastLine();
        const actor =
          entry.actor && Number.isSafeInteger(entry.actor.id) ? { id: entry.actor.id, login: field(entry.actor.login, 64) ?? '' } : null;
        const record: AuditEntry = {
          ts: new Date(now).toISOString(),
          event,
          actor,
          ip: field(entry.ip, 64),
          requestId: field(entry.requestId, 64),
          target: field(entry.target, 512),
          result: entry.result,
          reason: field(entry.reason, 1024),
          prev: mac(lastLine ?? ''),
        };
        const line = JSON.stringify(record);
        await append(path.join(dir, auditFileName(now)), line);
        lastLine = line;
        o.log?.(`audit: ${line}`);
        await purge(now).catch((e) => o.log?.(`audit: could not remove old files: ${(e as Error).message}`));
      });
    },

    async read(before, limit = 100) {
      const max = Math.max(1, Math.min(500, Math.floor(limit)));
      const all = (await files()).reverse();
      let startFile = 0;
      let startIndex = Number.POSITIVE_INFINITY;
      const m = before ? /^(audit-\d{4}-\d{2}\.jsonl):(\d+)$/.exec(before) : null;
      if (m && all.includes(m[1])) {
        startFile = all.indexOf(m[1]);
        startIndex = Number(m[2]);
      }
      const out: { entry: AuditEntry; cursor: string }[] = [];
      for (let f = startFile; f < all.length && out.length <= max; f++) {
        const text = ((await readIfExists(path.join(dir, all[f]))) ?? Buffer.alloc(0)).toString('utf8');
        const ls = text.split('\n');
        if (ls[ls.length - 1] === '') ls.pop();
        const from = f === startFile ? Math.min(ls.length, startIndex) - 1 : ls.length - 1;
        for (let i = from; i >= 0 && out.length <= max; i--) {
          try {
            out.push({ entry: JSON.parse(ls[i]) as AuditEntry, cursor: `${all[f]}:${i}` });
          } catch {
            // a damaged line: verify() reports it
          }
        }
      }
      const res: AdminAuditResponse = { entries: out.slice(0, max).map((x) => x.entry) };
      if (out.length > max) res.next = out[max - 1].cursor;
      return res;
    },

    async verify() {
      const all = await files();
      let prevLine: string | null = null;
      let count = 0;
      const anchor = await readAnchor();
      const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
      for (const file of all) {
        const text = ((await readIfExists(path.join(dir, file))) ?? Buffer.alloc(0)).toString('utf8');
        if (text === '') continue;
        const ls = text.split('\n');
        const torn = ls.pop() !== '';
        for (let i = 0; i < ls.length; i++) {
          let prev: unknown;
          try {
            const obj = JSON.parse(ls[i]) as unknown;
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, file, line: i + 1 };
            prev = (obj as { prev?: unknown }).prev;
          } catch {
            return { ok: false, file, line: i + 1 };
          }
          if (typeof prev !== 'string') return { ok: false, file, line: i + 1 };
          let good: boolean;
          if (prevLine !== null) good = same(prev, mac(prevLine));
          else
            good =
              same(prev, mac('')) ||
              (anchor !== null &&
                anchor.file === file &&
                anchor.prev === prev &&
                typeof anchor.mac === 'string' &&
                same(anchor.mac, mac(`anchor:${file}:${prev}`)));
          if (!good) return { ok: false, file, line: i + 1 };
          prevLine = ls[i];
          count++;
        }
        if (torn) return { ok: false, file, line: ls.length + 1 };
      }
      return { ok: true, lines: count };
    },
  };
}
