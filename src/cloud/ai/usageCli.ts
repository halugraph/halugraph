/**
 * `halugraph-cloud ai usage [--day YYYY-MM-DD] [--json]` (spec §13.17 The broker, Metering; the runbook's "A damaged
 * usage file"): one UTC day of halugraph AI's usage as the broker recorded it — `usage-<day>.json` in its state folder
 * (`/var/lib/halugraph-ai`): the totals (used, reserved, requests, charged as reserved, input above the bound), the use per model (when the file
 * has it; reservations spent after a crash name no model, so it can sum to less than the total), one row
 * per user (the login from the gateway's profiles in cloud.yaml's `data_dir`, else the id), the used-up marks, whether
 * the day was summarised, whether it is the fail-closed file of a damaged day, and the damaged copies kept beside it.
 *
 * **Read-only**: it never writes, renames or creates anything (the broker owns the folder; to reopen a damaged day
 * the operator stops the unit and removes the file — the runbook). Files are opened `O_NOFOLLOW` and must be regular
 * files. The day defaults to today (UTC). Root only — the folder is the broker's (0700) — unless `--state-dir` names
 * the folder (a copy, tests). `--config` (default `/etc/halugraph/cloud.yaml`) only names `data_dir` for the logins;
 * without it the rows show ids.
 *
 * `halugraph-cloud ai preflight …` comes here too and goes on to `preflightCli.ts`.
 *
 * Exit codes: 0 shown; 1 no file for the day, a file that cannot be read or was written by a newer halugraph, not
 * root; 2 a usage error (an unknown verb or option, a malformed day).
 */
import { constants as fsc } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { LOGIN_RE } from '../../shared/cloudNames';
import { formatUsd, isAiModel, isUtcDay, utcDay } from '../../shared/halugraphAi';
import { DEFAULT_CONFIG_PATH, loadCloudConfig } from '../config';
import type { Clock } from '../contracts';
import { AI_USAGE_SCHEMA } from './usage';

/** The broker's state folder (`StateDirectory=halugraph-ai`). */
export const AI_STATE_DIR = '/var/lib/halugraph-ai';
/** The usage file's schema this halugraph reads (spec §13.17 Metering; usage.ts writes it). */
export { AI_USAGE_SCHEMA };
/** A usage file larger than this is not read (a day of 100 000 users is far below). */
const MAX_USAGE_BYTES = 64 * 1024 * 1024;

export const AI_USAGE_HELP = `usage: halugraph-cloud ai usage [--day YYYY-MM-DD] [--json] [--state-dir <dir>] [--config <cloud.yaml>]

One UTC day of halugraph AI's usage as the broker recorded it (spec §13.17), read-only:
the totals, the use per model, one row per user, the used-up marks and whether the day's file is damaged.
  --day <day>        the UTC day (default: today)
  --json             the day as JSON
  --state-dir <dir>  the broker's state folder (default ${AI_STATE_DIR}; root only)
  --config <file>    cloud.yaml, for the logins of data_dir's profiles (default ${DEFAULT_CONFIG_PATH})

also: halugraph-cloud ai preflight --key-file <file>: ask Google whether the models of cloud.yaml work (ai preflight --help)`;

export interface AiUsageIo {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** `process.getuid` (tests). */
  getuid?: () => number;
  clock?: Clock;
}

interface UserRow {
  userId: number;
  login: string | null;
  microUsd: number;
  reservedMicroUsd: number;
  requests: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

const whole = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Read a regular file without following a link (≤ `max` bytes). */
async function readNoFollow(file: string, max: number): Promise<string> {
  const fh = await fsp.open(file, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw Object.assign(new Error(`${file} is not a regular file`), { code: 'ENOTREG' });
    if (st.size > max) throw new Error(`${file} is larger than ${max} bytes`);
    return await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
}

/** The login of a profile in `data_dir/users/<id>/profile.json`, read-only; null when there is none or it is odd. */
async function loginOf(dataDir: string, id: number): Promise<string | null> {
  try {
    const p = JSON.parse(await readNoFollow(path.join(dataDir, 'users', String(id), 'profile.json'), 1024 * 1024)) as unknown;
    return isObj(p) && p.id === id && typeof p.login === 'string' && LOGIN_RE.test(p.login) ? p.login : null;
  } catch {
    return null;
  }
}

const millions = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n));

export async function runAiUsage(argv: readonly string[], io: AiUsageIo = {}): Promise<number> {
  const out = io.stdout ?? ((l: string) => console.log(l));
  const err = io.stderr ?? ((l: string) => console.error(l));
  const clock = io.clock ?? { now: () => Date.now() };
  const [verb, ...rest] = argv;
  if (verb === '--help' || verb === '-h' || verb === 'help') {
    out(AI_USAGE_HELP);
    return 0;
  }
  if (verb === 'preflight') return (await import('./preflightCli')).runAiPreflight(rest, io);
  if (verb !== 'usage') {
    err(verb === undefined ? 'halugraph-cloud ai: which? usage or preflight' : `halugraph-cloud ai: unknown verb ${JSON.stringify(verb)}`);
    err(AI_USAGE_HELP);
    return 2;
  }
  let day: string | null = null;
  let json = false;
  let stateDir: string | null = null;
  let configPath = DEFAULT_CONFIG_PATH;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const value = (): string | null => {
      const v = rest[++i];
      return v === undefined ? null : v;
    };
    if (a === '--help' || a === '-h') {
      out(AI_USAGE_HELP);
      return 0;
    } else if (a === '--json') json = true;
    else if (a === '--day') {
      const v = value();
      if (v === null || !isUtcDay(v)) {
        err(`halugraph-cloud ai usage: --day wants a day YYYY-MM-DD (got ${v === null ? 'nothing' : JSON.stringify(v)})`);
        return 2;
      }
      day = v;
    } else if (a === '--state-dir') {
      const v = value();
      if (v === null || v === '') {
        err('halugraph-cloud ai usage: --state-dir wants a folder');
        return 2;
      }
      stateDir = path.resolve(v);
    } else if (a === '--config') {
      const v = value();
      if (v === null || v === '') {
        err('halugraph-cloud ai usage: --config wants a file');
        return 2;
      }
      configPath = v;
    } else {
      err(`halugraph-cloud ai usage: unknown option ${JSON.stringify(a)}`);
      err(AI_USAGE_HELP);
      return 2;
    }
  }
  const uid = (io.getuid ?? (() => process.getuid?.() ?? 0))();
  if (stateDir === null && uid !== 0) {
    err(`halugraph-cloud ai usage: run it as root (sudo): ${AI_STATE_DIR} is halugraph-ai's own folder`);
    return 1;
  }
  const dir = stateDir ?? AI_STATE_DIR;
  const theDay = day ?? utcDay(clock.now());
  const name = `usage-${theDay}.json`;
  const file = path.join(dir, name);

  let text: string;
  try {
    text = await readNoFollow(file, MAX_USAGE_BYTES);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') err(`halugraph-cloud ai usage: no usage file for ${theDay} in ${dir}`);
    else if (code === 'ELOOP' || code === 'ENOTREG') err(`halugraph-cloud ai usage: ${file} is not a regular file — not read`);
    else err(`halugraph-cloud ai usage: ${file} cannot be read: ${(e as Error).message}`);
    return 1;
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    err(`halugraph-cloud ai usage: ${file} cannot be read (it is not JSON: damaged — runbook "A damaged usage file")`);
    return 1;
  }
  if (!isObj(doc)) {
    err(`halugraph-cloud ai usage: ${file} cannot be read (not a usage file)`);
    return 1;
  }
  if (typeof doc.schema === 'number' && doc.schema > AI_USAGE_SCHEMA) {
    err(`halugraph-cloud ai usage: ${file} was written by a newer halugraph (schema ${doc.schema}); this one reads schema ${AI_USAGE_SCHEMA}`);
    return 1;
  }
  if (doc.schema !== AI_USAGE_SCHEMA) {
    err(`halugraph-cloud ai usage: ${file} cannot be read (no schema ${AI_USAGE_SCHEMA})`);
    return 1;
  }

  // the gateway's profiles, for the logins (read-only); without a configuration the rows show ids
  let dataDir: string | null = null;
  try {
    dataDir = (await loadCloudConfig(configPath)).dataDir;
  } catch (e) {
    err(`halugraph-cloud ai usage: no logins (${configPath}: ${(e as Error).message.split('\n')[0]}); the rows show user ids`);
  }

  const total = isObj(doc.total) ? doc.total : {};
  const charged = isObj(total.chargedAsReserved) ? total.chargedAsReserved : {};
  const usersObj = isObj(doc.users) ? doc.users : {};
  const rows: UserRow[] = [];
  for (const [id, v] of Object.entries(usersObj)) {
    if (!/^[1-9]\d{0,15}$/.test(id) || !isObj(v)) continue;
    const userId = Number(id);
    if (!Number.isSafeInteger(userId)) continue;
    rows.push({
      userId,
      login: dataDir === null ? null : await loginOf(dataDir, userId),
      microUsd: whole(v.microUsd),
      reservedMicroUsd: whole(v.reservedMicroUsd),
      requests: whole(v.requests),
      inputTokens: whole(v.inputTokens),
      cachedTokens: whole(v.cachedTokens),
      outputTokens: whole(v.outputTokens),
    });
  }
  rows.sort((a, b) => a.userId - b.userId);
  // only Gemini ids: the names reach the root operator's terminal
  const models = Object.entries(isObj(doc.models) ? doc.models : {})
    .filter((e): e is [string, Record<string, unknown>] => isAiModel(e[0]) && isObj(e[1]))
    .map(([model, v]) => ({ model, microUsd: whole(v.microUsd), requests: whole(v.requests), inputTokens: whole(v.inputTokens), cachedTokens: whole(v.cachedTokens), outputTokens: whole(v.outputTokens), chargedAsReserved: whole(v.chargedAsReserved) }));
  const usedUp = isObj(doc.usedUp) ? doc.usedUp : {};
  const usedUpUsers = Array.isArray(usedUp.users) ? usedUp.users.filter((u): u is number => typeof u === 'number' && Number.isSafeInteger(u) && u > 0) : [];
  // exactly the names the store gives its copies (as doctor): the folder is the broker's, and a name with terminal
  // escapes must never reach the root operator's terminal
  const damagedCopies = (await fsp.readdir(dir).catch(() => [] as string[]))
    .filter((f) => f.startsWith(`usage-${theDay}.damaged-`) && /^usage-\d{4}-\d{2}-\d{2}\.damaged-\d+\.json$/.test(f))
    .sort();
  const summary = {
    day: theDay,
    file,
    total: {
      microUsd: whole(total.microUsd),
      reservedMicroUsd: whole(total.reservedMicroUsd),
      requests: whole(total.requests),
      chargedAsReserved: { requests: whole(charged.requests), microUsd: whole(charged.microUsd) },
      estimateBelowActual: whole(total.estimateBelowActual),
    },
    ...(models.length > 0 ? { models } : {}),
    users: rows,
    usedUp: { total: usedUp.total === true, users: usedUpUsers },
    summarized: doc.summarized === true,
    damaged: doc.damaged === true,
    damagedCopies,
  };
  if (json) {
    out(JSON.stringify(summary, null, 2));
    return 0;
  }
  const who = (id: number) => rows.find((r) => r.userId === id)?.login ?? String(id);
  const t = summary.total;
  out(`halugraph AI usage of ${theDay} (UTC) — ${file}`);
  out(
    `  total: ${formatUsd(t.microUsd)} used, ${formatUsd(t.reservedMicroUsd)} reserved · ${t.requests} requests · ${rows.length} users · ` +
      `charged as reserved: ${t.chargedAsReserved.requests} requests, ${formatUsd(t.chargedAsReserved.microUsd)} · input above the bound: ${t.estimateBelowActual}`,
  );
  if (models.length > 0) {
    out('  by model:');
    for (const m of models) {
      out(
        `    ${m.model}: ${formatUsd(m.microUsd)} · ${m.requests} requests · in ${millions(m.inputTokens)}, cached ${millions(m.cachedTokens)}, out ${millions(m.outputTokens)}` +
          (m.chargedAsReserved > 0 ? ` · charged as reserved: ${m.chargedAsReserved}` : ''),
      );
    }
  }
  out(`  used up: ${summary.usedUp.total ? 'everyone' : 'not for everyone'}${usedUpUsers.length > 0 ? `; users: ${usedUpUsers.map(who).join(', ')}` : ''}`);
  out(`  summarized: ${summary.summarized ? 'yes' : 'no'}`);
  if (summary.damaged) out(`  damaged: this is the fail-closed file of a damaged day — halugraph AI is closed until 00:00 UTC (runbook: A damaged usage file)`);
  for (const c of damagedCopies) out(`  damaged copy: ${c}`);
  if (rows.length > 0) {
    out('');
    out(`  ${'user'.padEnd(24)} ${'used'.padStart(9)} ${'reserved'.padStart(9)} ${'requests'.padStart(9)} ${'in'.padStart(7)} ${'cached'.padStart(7)} ${'out'.padStart(7)}`);
    for (const r of rows) {
      out(
        `  ${(r.login ?? String(r.userId)).padEnd(24)} ${formatUsd(r.microUsd).padStart(9)} ${formatUsd(r.reservedMicroUsd).padStart(9)} ${String(r.requests).padStart(9)} ` +
          `${millions(r.inputTokens).padStart(7)} ${millions(r.cachedTokens).padStart(7)} ${millions(r.outputTokens).padStart(7)}`,
      );
    }
  }
  return 0;
}
