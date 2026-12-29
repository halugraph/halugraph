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
 *   (git shas, SHA-256 digests) stays readable. Anything shaped like a CD-Key becomes `[CD-Key]`.
 * * **Kept 12 months**: the first write of a month removes files older than 12 months and records the chain's new
 *   start in `audit-anchor.json` (itself HMAC'd), so `verify` still checks the oldest remaining line and notices a
 *   file removed by hand.
 * * **The head** `audit-head.json` (HMAC'd, rewritten after every line) names the newest line — its file, its number
 *   and the HMAC of its text — so `verify` notices the newest lines cut off, the newest month file removed, or the
 *   head itself removed or moved back. Lines after the head are fine (a crash between a line and its head). A head
 *   that cannot be written goes to the journal; the line is in the log, so the action is not refused.
 * * `verify()` walks every file in order → `{ok, lines}` or the first bad `{file, line}` (1-based); a head that does
 *   not match → the line it names.
 * * **A bounded queue** (round 5): lines are written one at a time (fsynced), and at most `maxQueued`
 *   (`AUDIT_MAX_QUEUED`, 2000) wait their turn. Past that a write fails at once with `AuditBusyError` — never an
 *   unbounded chain of promises; a caller that must refuse its action (a login start) refuses it, and a best-effort
 *   line (`request-refused`, gateway/refusalAudit.ts) is counted instead, keeping well below the bound through
 *   `pending()` (`auditBacklog`).
 * * **`idle()`** (`auditIdle`) settles when no line waits or is being written, including lines accepted while it
 *   waits: the gateway's `close()` waits for it, within its budget, so no line is written after it returns.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AdminAuditResponse, AuditEntry } from '../../shared/cloudApi';
import { redactCdKeys } from '../../shared/cdKey';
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
  /** Lines that may wait to be written (default `AUDIT_MAX_QUEUED`); past it a write fails at once. */
  maxQueued?: number;
}

/** Lines that may wait to be written before a write fails at once (`AuditBusyError`). */
export const AUDIT_MAX_QUEUED = 2000;

/** A write refused because too many lines wait to be written (the caller refuses its action, as for any failure). */
export class AuditBusyError extends Error {
  override name = 'AuditBusyError';
}

/** Lines waiting to be written in `audit` (0 for a log that does not say). */
export function auditBacklog(audit: AuditLog): number {
  const pending = (audit as { pending?: () => number }).pending;
  return typeof pending === 'function' ? pending.call(audit) : 0;
}

/** Settles when `audit` has no line waiting or being written (`idle()`; at once for a log that does not say). */
export async function auditIdle(audit: AuditLog): Promise<void> {
  const idle = (audit as { idle?: () => Promise<void> }).idle;
  if (typeof idle === 'function') await idle.call(audit);
}

/**
 * The events the identity area writes, kebab-case as spec §13.10 lists them: `login-started`, `login-succeeded`,
 * `login-refused` (with the code), `logout`, `session-ended` (expired, end-all, cap, a session ended from the list,
 * `users rebind`), `acl-loaded` (SHA-256, entry count) / `acl-invalid`, `revoked` (an ACL removal or `users revoke`),
 * and `volume-retired` (`users retire`, reported by the host CLI through `hostAudit.ts`). *(spec §13.3 Sign-up with a CD-Key)*
 * `account-created`, `signup-refused` (with the code) and `account-password-changed`. *(assistants, spec §13.19)*
 * `assistant-refused`.
 */
export const IDENTITY_AUDIT_EVENTS = [
  'login-started',
  'login-succeeded',
  'login-refused',
  'logout',
  'session-ended',
  'acl-loaded',
  'acl-invalid',
  'revoked',
  'volume-retired',
  // (spec §13.3 Sign-up with a CD-Key)
  'account-created',
  'signup-refused',
  'account-password-changed',
  // (assistants, spec §13.19) `assistant-connected` and `assistant-ended` are written by src/cloud/assistants
  'assistant-refused',
] as const;
export type IdentityAuditEvent = (typeof IDENTITY_AUDIT_EVENTS)[number];

/** An audit entry of the identity area (its event typed). */
export type IdentityAuditEntry = Omit<Parameters<AuditLog['write']>[0], 'event'> & { event: IdentityAuditEvent };

const FILE_RE = /^audit-(\d{4})-(\d{2})\.jsonl$/;
const ANCHOR_FILE = 'audit-anchor.json';
const HEAD_FILE = 'audit-head.json';
const RESULTS = new Set(['ok', 'refused', 'failed']);

export function auditFileName(ms: number): string {
  const d = new Date(ms);
  return `audit-${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}.jsonl`;
}

function monthIndex(file: string): number {
  const m = FILE_RE.exec(file);
  return m ? Number(m[1]) * 12 + Number(m[2]) - 1 : -1;
}

/** Replace token-like strings by `[redacted]`, and anything shaped like a CD-Key by `[CD-Key]` (see the module header). */
export function redactSecrets(s: string): string {
  return redactCdKeys(s)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})/g, '[redacted]')
    .replace(/[A-Za-z0-9_-]{32,}/g, (run) => (/[A-Z]/.test(run) && /[a-z]/.test(run) ? '[redacted]' : run));
}

function field(v: unknown, max: number): string | undefined {
  const t = cleanText(v, max * 2);
  if (t === undefined) return undefined;
  return Array.from(redactSecrets(t)).slice(0, max).join('');
}

export function createAuditLog(o: AuditLogOptions): AuditLog & { dir: string; pending(): number; idle(): Promise<void> } {
  if (!(o.key instanceof Uint8Array) || o.key.length === 0) throw new Error('the audit log needs the session key');
  const dir = path.join(o.dataDir, 'gateway', 'audit');
  const retention = o.retentionMonths ?? 12;
  const mac = (text: string) => createHmac('sha256', o.key).update(text).digest('hex');
  let lastLine: string | null | undefined; // undefined: not loaded; null: no line yet
  /** Where the last line is: its file and 1-based number (null: no line yet). */
  let lastPos: { file: string; n: number } | null = null;
  const headMac = (file: string, line: number, last: string) => mac(`head:${file}:${line}:${last}`);
  let lastPurgeMonth = -1;
  let queue: Promise<unknown> = Promise.resolve();
  const maxQueued = Math.max(1, o.maxQueued ?? AUDIT_MAX_QUEUED);
  /** Writes accepted and not yet settled. */
  let queued = 0;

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
      if (ls.length > 0) {
        lastPos = { file: all[i], n: ls.length };
        return ls[ls.length - 1];
      }
    }
    lastPos = null;
    return null;
  }

  async function countLines(name: string): Promise<number> {
    const text = ((await readIfExists(path.join(dir, name))) ?? Buffer.alloc(0)).toString('utf8');
    return text.split('\n').filter((l) => l !== '').length;
  }

  async function writeHead(file: string, line: number, text: string): Promise<void> {
    const last = mac(text);
    const head = { file, line, last, mac: headMac(file, line, last) };
    try {
      await writeFileAtomic(path.join(dir, HEAD_FILE), JSON.stringify(head) + '\n', { owner: o.owner });
    } catch (e) {
      o.log?.(`audit: the head record could not be written (${(e as Error).message}); the next line rewrites it`);
    }
  }

  async function readHead(): Promise<{ file: string; line: number; last: string; ok: boolean } | null> {
    let raw: Buffer | null;
    try {
      raw = await readIfExists(path.join(dir, HEAD_FILE));
    } catch {
      return { file: '', line: 0, last: '', ok: false };
    }
    if (!raw) return null;
    try {
      const h = JSON.parse(raw.toString('utf8')) as { file?: unknown; line?: unknown; last?: unknown; mac?: unknown };
      if (typeof h.file !== 'string' || !FILE_RE.test(h.file) || !Number.isSafeInteger(h.line) || typeof h.last !== 'string' || typeof h.mac !== 'string')
        return { file: typeof h.file === 'string' && FILE_RE.test(h.file) ? h.file : '', line: 0, last: '', ok: false };
      const want = headMac(h.file, h.line as number, h.last);
      const ok = h.mac.length === want.length && timingSafeEqual(Buffer.from(h.mac), Buffer.from(want));
      return { file: h.file, line: h.line as number, last: h.last, ok };
    } catch {
      return { file: '', line: 0, last: '', ok: false };
    }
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
    pending: () => queued,
    async idle() {
      // the queue's tail, again while lines were accepted meanwhile
      for (let tail = queue; ; tail = queue) {
        await tail;
        if (queue === tail) return;
      }
    },
    write(entry) {
      if (queued >= maxQueued) return Promise.reject(new AuditBusyError(`audit: ${queued} lines are waiting to be written; this one is refused`));
      queued++;
      const done = () => {
        queued--;
      };
      const written = serial(async () => {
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
        const name = auditFileName(now);
        const n = lastPos && lastPos.file === name ? lastPos.n + 1 : (await countLines(name)) + 1;
        await append(path.join(dir, name), line);
        lastLine = line;
        lastPos = { file: name, n };
        await writeHead(name, n, line);
        o.log?.(`audit: ${line}`);
        await purge(now).catch((e) => o.log?.(`audit: could not remove old files: ${(e as Error).message}`));
      });
      written.then(done, done);
      return written;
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
      const head = await readHead();
      let headSeen = false;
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
          if (head?.ok && head.file === file && head.line === i + 1 && same(head.last, mac(ls[i]))) headSeen = true;
          prevLine = ls[i];
          count++;
        }
        if (torn) return { ok: false, file, line: ls.length + 1 };
      }
      // the newest line the head names must still be there (else lines were cut off or a file was removed)
      if (head === null) {
        if (count > 0) return { ok: false, file: all[all.length - 1] ?? auditFileName(o.clock.now()), line: count + 1 };
      } else if (!head.ok || !headSeen) return { ok: false, file: head.file || (all[all.length - 1] ?? auditFileName(o.clock.now())), line: Math.max(1, head.line) };
      return { ok: true, lines: count };
    },
  };
}
