/**
 * Host commands of the identity area (spec §13.1, §13.3, §13.10), run by the operator on the host:
 *
 *   halugraph-cloud acl check [file] [--json]    the parsed list, or the error with line:column (exit 1)
 *   halugraph-cloud users list [--json]          profiles: id, login, number, ACL standing
 *   halugraph-cloud users revoke <login>         end sessions + stop the workspace within 15 s; logins stay refused
 *                                                 until the ACL file changes (works while the ACL is invalid)
 *   halugraph-cloud users rebind <login>         release a login bound to another GitHub id (cloud-login-rebound)
 *   halugraph-cloud audit verify [--key-file f]  check the audit chain
 *
 * Every command takes `--config <cloud.yaml>` (default /etc/halugraph/cloud.yaml). `acl check <file>` checks a draft
 * (the schema only; owner and mode are checked for the installed file). The CLI never touches sessions: it leaves a
 * marker that the running gateway applies (`revoke.ts`). Files it writes take the data folder's owner (it runs as
 * root, the gateway as `halugraph`). Exit codes: 0 ok, 1 failure, 2 usage.
 */
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Clock, CloudConfig, GatewaySecrets } from '../contracts';
import { decideAcl, parseAcl, readAclFile, type AclParse } from './acl';
import { createAuditLog } from './audit';
import { ownerOf } from './files';
import { requestRevocation, readRevocation } from './revoke';
import { createUserStore } from './users';

export const DEFAULT_CONFIG = '/etc/halugraph/cloud.yaml';

export interface CliIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env?: Record<string, string | undefined>;
  clock?: Clock;
  loadConfig?: (file: string) => Promise<CloudConfig>;
  loadSecrets?: (config: CloudConfig, env: Record<string, string | undefined>) => Promise<GatewaySecrets>;
}

const systemClock: Clock = { now: () => Date.now() };

function defaultIo(): CliIo {
  return { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s), env: process.env };
}

interface Parsed {
  positional: string[];
  config: string;
  json: boolean;
  help: boolean;
  keyFile?: string;
  bad?: string;
}

function parseArgs(argv: readonly string[], command: string): Parsed {
  const args = argv[0] === command ? argv.slice(1) : [...argv];
  const p: Parsed = { positional: [], config: DEFAULT_CONFIG, json: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') p.json = true;
    else if (a === '-h' || a === '--help') p.help = true;
    else if (a === '--config' || a === '--key-file') {
      const v = args[++i];
      if (v === undefined) p.bad = `${a} needs a value`;
      else if (a === '--config') p.config = v;
      else p.keyFile = v;
    } else if (a.startsWith('--config=')) p.config = a.slice('--config='.length);
    else if (a.startsWith('--key-file=')) p.keyFile = a.slice('--key-file='.length);
    else if (a.startsWith('-')) p.bad = `unknown option ${a}`;
    else p.positional.push(a);
  }
  return p;
}

async function loadConfig(io: CliIo, file: string): Promise<CloudConfig> {
  if (io.loadConfig) return io.loadConfig(file);
  const { loadCloudConfig } = await import('../config');
  return loadCloudConfig(file);
}

async function withConfig(io: CliIo, p: Parsed, fn: (config: CloudConfig) => Promise<number>): Promise<number> {
  let config: CloudConfig;
  try {
    config = await loadConfig(io, p.config);
  } catch (e) {
    io.stderr(`halugraph-cloud: ${(e as Error).message}\n`);
    return 1;
  }
  return fn(config);
}

const pad = (s: string, n: number) => (s.length >= n ? s + ' ' : s + ' '.repeat(n - s.length));

function printAcl(io: CliIo, where: string, parsed: AclParse & { ok: true }, sha256: string | undefined, json: boolean, note?: string): void {
  if (json) {
    io.stdout(JSON.stringify({ ok: true, path: where, sha256, users: parsed.acl.users }, null, 2) + '\n');
    return;
  }
  io.stdout(`${where}: valid (${parsed.acl.users.length} users${sha256 ? `, sha256 ${sha256}` : ''})\n`);
  if (note) io.stdout(`  (${note})\n`);
  const width = Math.max(8, ...parsed.acl.users.map((u) => u.github.length + 2));
  for (const u of parsed.acl.users) {
    const limits = Object.entries(u.overrides)
      .map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}=${v}`)
      .join(' ');
    io.stdout(`  ${pad(u.github, width)}${pad(u.id !== undefined ? `id ${u.id}` : 'no id', 13)}${pad(u.role, 7)}${limits}`.trimEnd() + '\n');
  }
}

const ACL_HELP = 'usage: halugraph-cloud acl check [file] [--json] [--config <cloud.yaml>]\n';
const USERS_HELP = 'usage: halugraph-cloud users {list [--json] | revoke <login> | rebind <login>} [--config <cloud.yaml>]\n';
const AUDIT_HELP = 'usage: halugraph-cloud audit verify [--key-file <file>] [--config <cloud.yaml>]\n';

export async function runAclCli(argv: readonly string[], io: CliIo = defaultIo()): Promise<number> {
  const p = parseArgs(argv, 'acl');
  if (p.help) {
    io.stdout(ACL_HELP);
    return 0;
  }
  if (p.bad || p.positional[0] !== 'check' || p.positional.length > 2) {
    io.stderr(`halugraph-cloud: ${p.bad ?? 'unknown acl command'}\n${ACL_HELP}`);
    return 2;
  }
  return withConfig(io, p, async (config) => {
    const draft = p.positional[1];
    let text: string;
    let sha256: string | undefined;
    const where = draft ?? config.aclPath;
    if (draft !== undefined) {
      try {
        text = await fsp.readFile(draft, 'utf8');
      } catch (e) {
        io.stderr(`${draft}: cannot be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})\n`);
        return 1;
      }
    } else {
      const file = await readAclFile(config.aclPath, config.insecureDev);
      if (!file.ok) {
        io.stderr(`${file.error}\n`);
        return 1;
      }
      text = new TextDecoder('utf-8').decode(file.bytes);
      sha256 = createHash('sha256').update(file.bytes).digest('hex');
    }
    const parsed = parseAcl(text, config.limitsMax);
    if (!parsed.ok) {
      if (p.json) io.stdout(JSON.stringify({ ok: false, path: where, error: parsed.error, line: parsed.line, column: parsed.column }, null, 2) + '\n');
      io.stderr(parsed.line === undefined ? `${where}: ${parsed.error}\n` : `${where}:${parsed.error}\n`);
      return 1;
    }
    printAcl(io, where, parsed, sha256, p.json, draft !== undefined ? 'a draft: its owner and mode are not checked; run "acl check" without a file for the installed ACL' : undefined);
    return 0;
  });
}

export async function runUsersCli(argv: readonly string[], io: CliIo = defaultIo()): Promise<number> {
  const p = parseArgs(argv, 'users');
  if (p.help) {
    io.stdout(USERS_HELP);
    return 0;
  }
  const [cmd, login, ...extra] = p.positional;
  if (p.bad || cmd === undefined || extra.length > 0) {
    io.stderr(`halugraph-cloud: ${p.bad ?? 'missing users command'}\n${USERS_HELP}`);
    return 2;
  }
  if (cmd === 'retire') {
    io.stderr('halugraph-cloud: users retire is not available yet (it needs the wsd verb retire, spec §13.1)\n');
    return 1;
  }
  if (!['list', 'revoke', 'rebind'].includes(cmd) || (cmd !== 'list' && login === undefined) || (cmd === 'list' && login !== undefined)) {
    io.stderr(`halugraph-cloud: ${cmd === 'list' ? 'users list takes no login' : `users ${cmd} needs a login`}\n${USERS_HELP}`);
    return 2;
  }
  return withConfig(io, p, async (config) => {
    const clock = io.clock ?? systemClock;
    const owner = await ownerOf(config.dataDir);
    const users = createUserStore({ dataDir: config.dataDir, clock, owner });
    try {
      if (cmd === 'list') {
        const file = await readAclFile(config.aclPath, config.insecureDev);
        const parsed = file.ok ? parseAcl(new TextDecoder('utf-8').decode(file.bytes), config.limitsMax) : null;
        const rows = [];
        for (const u of await users.list()) {
          const d = parsed?.ok ? decideAcl(parsed.acl, { id: u.id, login: u.login }, config) : null;
          const marker = await readRevocation(config.dataDir, u.id);
          rows.push({
            id: u.id,
            login: u.login,
            seq: u.seq,
            acl: d === null ? 'unknown' : d.allowed ? d.role : 'denied',
            revoked: marker?.kind === 'revoke',
            projects: Object.keys(u.projects).length,
            createdAt: u.createdAt,
            lastLoginAt: u.lastLoginAt,
          });
        }
        if (p.json) {
          io.stdout(JSON.stringify({ users: rows, acl: parsed?.ok ? 'valid' : 'invalid' }, null, 2) + '\n');
          return 0;
        }
        if (!parsed?.ok) io.stdout(`(the ACL ${config.aclPath} is invalid: ${file.ok ? (parsed as { error: string }).error : file.error})\n`);
        io.stdout(`${pad('id', 12)}${pad('login', 28)}${pad('n', 6)}${pad('acl', 16)}${pad('projects', 10)}last login\n`);
        for (const r of rows) {
          const standing = r.revoked ? 'revoked' : r.acl === 'denied' ? 'not in the ACL' : r.acl;
          io.stdout(`${pad(String(r.id), 12)}${pad(r.login, 28)}${pad(String(r.seq), 6)}${pad(standing, 16)}${pad(String(r.projects), 10)}${r.lastLoginAt}\n`);
        }
        return 0;
      }
      const profile = await users.byLogin(login!);
      if (!profile) {
        io.stderr(`halugraph-cloud: no user ${login} (see halugraph-cloud users list)\n`);
        return 1;
      }
      if (cmd === 'revoke') {
        await requestRevocation(config.dataDir, { id: profile.id, login: profile.login, kind: 'revoke' }, clock, owner);
        io.stdout(
          `revoked ${profile.login} (GitHub id ${profile.id}): the gateway ends their sessions and stops their workspace within 15 s.\n` +
            `New logins stay refused until ${config.aclPath} changes — remove ${profile.login} from it. Their data stays.\n`,
        );
        return 0;
      }
      const released = await users.releaseLogin(profile.login);
      if (!released) {
        io.stderr(`halugraph-cloud: no user ${login}\n`);
        return 1;
      }
      await requestRevocation(config.dataDir, { id: profile.id, login: profile.login, kind: 'rebind' }, clock, owner);
      io.stdout(
        `released the login ${profile.login} from the GitHub id ${profile.id}: whoever owns ${profile.login} on GitHub now can sign in.\n` +
          `The old account keeps its data and number and gets its own login back at its next sign-in; its sessions end within 15 s.\n`,
      );
      return 0;
    } catch (e) {
      io.stderr(`halugraph-cloud: ${(e as Error).message}\n`);
      return 1;
    }
  });
}

function decodeKey(raw: Buffer): Uint8Array | null {
  if (raw.length === 32) return new Uint8Array(raw);
  const text = raw.toString('utf8').trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return new Uint8Array(Buffer.from(text, 'hex'));
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
    const b = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (b.length === 32) return new Uint8Array(b);
  }
  return null;
}

export async function runAuditCli(argv: readonly string[], io: CliIo = defaultIo()): Promise<number> {
  const p = parseArgs(argv, 'audit');
  if (p.help) {
    io.stdout(AUDIT_HELP);
    return 0;
  }
  if (p.bad || p.positional[0] !== 'verify' || p.positional.length !== 1) {
    io.stderr(`halugraph-cloud: ${p.bad ?? 'unknown audit command'}\n${AUDIT_HELP}`);
    return 2;
  }
  return withConfig(io, p, async (config) => {
    let key: Uint8Array | null;
    try {
      if (p.keyFile !== undefined) {
        key = decodeKey(await fsp.readFile(p.keyFile));
        if (!key) {
          io.stderr(`halugraph-cloud: ${p.keyFile} must hold the 32 bytes of the session key (raw, base64 or hex)\n`);
          return 1;
        }
      } else {
        const load = io.loadSecrets ?? (async (c: CloudConfig, env: Record<string, string | undefined>) => (await import('../config')).loadGatewaySecrets(c, env));
        key = (await load(config, io.env ?? {})).sessionKey;
      }
    } catch (e) {
      io.stderr(`halugraph-cloud: ${(e as Error).message}\n`);
      return 1;
    }
    const log = createAuditLog({ dataDir: config.dataDir, key, clock: io.clock ?? systemClock });
    const r = await log.verify();
    const dir = path.join(config.dataDir, 'gateway', 'audit');
    if (r.ok) {
      io.stdout(`audit: ok (${r.lines} lines in ${dir})\n`);
      return 0;
    }
    io.stderr(`audit: broken at ${path.join(dir, r.file)}:${r.line} — that line or the one before it was changed, removed or inserted\n`);
    return 1;
  });
}
