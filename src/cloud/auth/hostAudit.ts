/**
 * Audit records the host CLI leaves for the gateway (spec §13.10). The CLI runs on the host and never writes the
 * audit log itself — the HMAC chain has one writer, the gateway — so an action such as `users retire` or a
 * `workspaces stop` is
 * recorded in `data_dir/gateway/host-audit/<yyyymmddThhmmssmmmZ>-<8 hex>.json` (0600 in a 0700 folder, the data
 * folder's owner, written atomically), and the gateway's revocation sweep (`revoke.ts`, every 5 s, also at start)
 * writes each into the audit log and removes it.
 *
 * * `beginHostAudit` writes the record **before** the action (`state: 'pending'`); when it cannot, it throws and
 *   the CLI refuses the action — the rule "a failure to write the audit log refuses the action".
 * * `ticket.finish({result, reason})` rewrites it with the outcome (`state: 'done'`). A record still pending after
 *   `HOST_AUDIT_PENDING_MAX_MS` (30 min: the command died) is audited as `failed`, "outcome unknown".
 * * *(featured)* `ticket.cancel()` removes a pending record whose action turned out to change nothing (`sites pin` on a
 *   work already where it was asked to be): a request that changes nothing writes nothing (spec §13.16 Audit).
 * * `drainHostAudit` audits finished (or abandoned) records in the order they were made, as
 *   `{event, actor: null, target, result, reason: "halugraph-cloud at <time>: <reason>"}`. A record stays when the
 *   audit write fails (retried by the next sweep; written exactly once). A damaged record, or one naming an event the
 *   host CLI never writes, is renamed `<name>.invalid` and logged — never audited.
 */
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AuditLog, Clock } from '../contracts';
import type { IdentityAuditEvent } from './audit';
import { cleanText, ensurePrivateDir, errCode, readIfExists, writeFileAtomic, type Owner } from './files';

export const HOST_AUDIT_PENDING_MAX_MS = 30 * 60_000;

/**
 * The events the host CLI may report (spec §13.10): `volume-retired` (`users retire`), `workspace-stopped`
 * (`workspaces stop` / `stop --outdated` / `stop-all`, `gateway/workspacesCli.ts`), *(spec §13.13)* the site
 * takedowns `site-unpublished` (`sites unpublish`, `users retire`), `site-blocked` and `site-unblocked` (`sites block`
 * / `unblock`, `gateway/sitesCli.ts`) and *(featured, spec §13.16)* the pins `featured-pin` / `featured-move` (`sites
 * pin`) and `featured-unpin` (`sites unpin`, and every pin `sites unpublish`, `sites block` and `users retire` remove), and
 * *(spec §13.3 Sign-up with a CD-Key)* `cdkeys-created` / `cdkeys-revoked` (`cdkeys create` / `revoke`), `account-password-set`
 * (`users passwd`), `account-deleted` (`users delete`) and `account-blocked` (`users revoke` of a signed-up login).
 */
export const HOST_AUDIT_EVENTS = ['volume-retired', 'workspace-stopped', 'site-unpublished', 'site-blocked', 'site-unblocked', 'featured-pin', 'featured-move', 'featured-unpin', 'cdkeys-created', 'cdkeys-revoked', 'account-password-set', 'account-deleted', 'account-blocked'] as const satisfies readonly (
  | IdentityAuditEvent
  | 'workspace-stopped'
  | 'site-unpublished'
  | 'site-blocked'
  | 'site-unblocked'
  | 'featured-pin'
  | 'featured-move'
  | 'featured-unpin'
  | 'cdkeys-created'
  | 'cdkeys-revoked'
  | 'account-password-set'
  | 'account-deleted'
  | 'account-blocked'
)[];
export type HostAuditEvent = (typeof HOST_AUDIT_EVENTS)[number];

type Result = 'ok' | 'refused' | 'failed';

export interface HostAuditRecord {
  schema: 1;
  event: HostAuditEvent;
  target: string;
  requestedAt: string;
  state: 'pending' | 'done';
  result?: Result;
  reason?: string;
}

export interface HostAuditTicket {
  /** The record file. */
  file: string;
  /** Record the outcome; throws when the record cannot be written. */
  finish(r: { result: Result; reason: string }): Promise<void>;
  /** Remove the pending record: the action changed nothing (never throws; a record already gone is fine). */
  cancel(): Promise<void>;
}

const FILE_RE = /^\d{8}T\d{9}Z-[0-9a-f]{8}\.json$/;
const RESULTS: readonly string[] = ['ok', 'refused', 'failed'];

export const hostAuditDir = (dataDir: string) => path.join(dataDir, 'gateway', 'host-audit');

function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:.]/g, '');
}

/** Write the pending record of an action the host CLI is about to take (throws when it cannot). */
export async function beginHostAudit(
  dataDir: string,
  r: { event: HostAuditEvent; target: string },
  clock: Clock,
  owner?: Owner | null,
): Promise<HostAuditTicket> {
  const dir = hostAuditDir(dataDir);
  const file = path.join(dir, `${stamp(clock.now())}-${randomBytes(4).toString('hex')}.json`);
  const base: HostAuditRecord = { schema: 1, event: r.event, target: cleanText(r.target, 512) ?? '', requestedAt: new Date(clock.now()).toISOString(), state: 'pending' };
  await ensurePrivateDir(dir, owner);
  await writeFileAtomic(file, JSON.stringify(base) + '\n', { owner });
  return {
    file,
    async finish({ result, reason }) {
      const done: HostAuditRecord = { ...base, state: 'done', result, reason: cleanText(reason, 1024) ?? '' };
      await writeFileAtomic(file, JSON.stringify(done) + '\n', { owner });
    },
    async cancel() {
      await fsp.rm(file, { force: true }).catch(() => undefined);
    },
  };
}

function parseRecord(raw: unknown): HostAuditRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1 || !(HOST_AUDIT_EVENTS as readonly unknown[]).includes(r.event) || typeof r.target !== 'string') return null;
  if (typeof r.requestedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(r.requestedAt) || !Number.isFinite(Date.parse(r.requestedAt))) return null;
  if (r.state === 'pending') return r as unknown as HostAuditRecord;
  if (r.state !== 'done' || typeof r.result !== 'string' || !RESULTS.includes(r.result) || (r.reason !== undefined && typeof r.reason !== 'string')) return null;
  return r as unknown as HostAuditRecord;
}

/** Audit the host CLI's finished records (the gateway). → how many were written. */
export async function drainHostAudit(o: { dataDir: string; audit: Pick<AuditLog, 'write'>; clock: Clock; log: (line: string) => void }): Promise<number> {
  const dir = hostAuditDir(o.dataDir);
  let names: string[];
  try {
    names = (await fsp.readdir(dir)).filter((n) => FILE_RE.test(n)).sort();
  } catch (e) {
    if (errCode(e) === 'ENOENT') return 0;
    throw e;
  }
  let written = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    const buf = await readIfExists(file);
    if (!buf) continue;
    let rec: HostAuditRecord | null = null;
    try {
      rec = parseRecord(JSON.parse(buf.toString('utf8')));
    } catch {
      rec = null;
    }
    if (!rec) {
      await fsp.rename(file, `${file}.invalid`).catch(() => undefined);
      o.log(`host audit: ${name} is not a record of the host CLI — set aside as ${name}.invalid`);
      continue;
    }
    let result: Result;
    let reason: string;
    if (rec.state === 'done') {
      result = rec.result!;
      reason = rec.reason ?? '';
    } else if (o.clock.now() - Date.parse(rec.requestedAt) >= HOST_AUDIT_PENDING_MAX_MS) {
      result = 'failed';
      reason = `outcome unknown: the command recorded no result within ${HOST_AUDIT_PENDING_MAX_MS / 60_000} min`;
    } else continue; // still running
    try {
      await o.audit.write({ event: rec.event, actor: null, target: rec.target, result, reason: `halugraph-cloud at ${rec.requestedAt}: ${reason}` });
    } catch (e) {
      o.log(`host audit: ${name} could not be audited yet (${(e as Error).message}); retrying`);
      break; // keep the order: the next sweep starts here again
    }
    written++;
    await fsp.unlink(file).catch((e: unknown) => o.log(`host audit: ${name} was audited but could not be removed: ${(e as Error).message}`));
  }
  return written;
}
