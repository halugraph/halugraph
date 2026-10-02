/**
 * `halugraph-cloud sites …` (spec §13.13 Access and takedown): the operator's view of published sites and the
 * takedowns that do not wait for the admin page.
 *
 *   halugraph-cloud sites list [--json]
 *   halugraph-cloud sites unpublish <login> (<slug> | --project <id> | --all) [--purge] [--reason <text>]
 *   halugraph-cloud sites block <login> --reason <text>
 *   halugraph-cloud sites unblock <login>
 *   halugraph-cloud sites rebuild-index [--apply] [--force]
 *
 * Every command takes `--config <cloud.yaml>` (default /etc/halugraph/cloud.yaml). Run as root (D6): it reads the
 * ACL first (for `list`'s states), then drops to the data folder's owner for good (`dropToDataOwner`) before it
 * touches data_dir. Every change goes through `sites/.lock` (the site store, `sites.ts`, opened without creating
 * anything), and the gateway sees it within 1 s. The CLI never deletes a snapshot itself: an unpublish quarantines it
 * for 30 days as evidence (`--purge`: deleted at the gateway's next sweep), and the gateway's sweep deletes.
 *
 * Host-audit records (`hostAudit.ts`, written before the change, the outcome after): `site-unpublished`
 * (`<login>/<slug>`), `site-blocked` and `site-unblocked` (`<login>`), reason `cli[: <reason>]`. A **takedown**
 * (`unpublish`, `block`) goes on when its record cannot be written: a warning on stderr names what was not recorded,
 * and the line goes to the system journal (`logger -t halugraph-cloud`). `unblock` is refused without its record.
 * `rebuild-index` (`rebuildSiteIndex`) rebuilds `index.json` from the manifests: a dry run unless `--apply`, refused
 * while the index is valid unless `--force`; `blocks.json` is never touched.
 *
 * A login is found by its profile (a profile that cannot be read is named), else by the login the site index last
 * saw; a slug by the project's current slug, else by the slug an orphan was published under. Exit codes: 0 done,
 * 1 failed, 2 usage.
 */
import { spawn } from 'node:child_process';
import { normalizeLogin, siteOriginOf } from '../../shared/cloudNames';
import { decideAcl, parseAcl, readAclFile } from '../auth/acl';
import { dropToDataOwner, processPrivileges, type Owner, type PrivilegeOps } from '../auth/files';
import { beginHostAudit, type HostAuditEvent, type HostAuditTicket } from '../auth/hostAudit';
import { createUserStore, ProfileError } from '../auth/users';
import type { AclDecision, Clock, CloudConfig, SiteRecord, UserProfile } from '../contracts';
import { siteStateOf } from './siteRouting';
import { openSiteStore, rebuildSiteIndex, SiteStoreError, type LocalSiteStore, type LocalUserSites } from './sites';

export const SITES_USAGE = `usage: halugraph-cloud sites <command> [--config <cloud.yaml>]

  list [--json]                                    every published site: owner, path, build, size, state
  unpublish <login> (<slug> | --project <id> | --all) [--purge] [--reason <text>]
                                                   take sites down at once; kept 30 days as evidence (--purge: deleted)
  block <login> --reason <text>                    take all of a user's sites offline and refuse their publishes
  unblock <login>                                  lift a block
  rebuild-index [--apply] [--force]                rebuild sites/index.json from the snapshots (a dry run without --apply)

--config defaults to /etc/halugraph/cloud.yaml.`;

const DEFAULT_CONFIG = '/etc/halugraph/cloud.yaml';
/** Who the store and the records name for a CLI takedown. */
export const SITES_CLI_ACTOR = 'halugraph-cloud (host)';
const MAX_REASON = 200;
const PROJECT_ID_RE = /^[0-9a-f]{12}$/;

type Target = { slug: string } | { projectId: string } | { all: true };
type Parsed =
  | { cmd: 'help' }
  | { cmd: 'list'; config: string; json: boolean }
  | { cmd: 'unpublish'; config: string; login: string; target: Target; purge: boolean; reason: string | null }
  | { cmd: 'block'; config: string; login: string; reason: string }
  | { cmd: 'unblock'; config: string; login: string }
  | { cmd: 'rebuild-index'; config: string; apply: boolean; force: boolean };

/** `sites …` arguments → the command, or the usage problem. */
export function parseSitesArgs(argv: readonly string[]): Parsed | string {
  const rest: string[] = [];
  let config = DEFAULT_CONFIG;
  const flags = new Set<string>();
  let project: string | null = null;
  let reason: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return { cmd: 'help' };
    if (a === '--config' || a === '--project' || a === '--reason') {
      const v = argv[++i];
      if (v === undefined) return `${a} needs a value`;
      if (a === '--config') config = v;
      else if (a === '--project') project = v;
      else reason = v;
    } else if (a === '--json' || a === '--all' || a === '--purge' || a === '--apply' || a === '--force') flags.add(a);
    else if (a.startsWith('-')) return `unknown option ${a}`;
    else rest.push(a);
  }
  const only = (...allowed: string[]) => [...flags].every((f) => allowed.includes(f)) && (project === null || allowed.includes('--project')) && (reason === null || allowed.includes('--reason'));
  if (reason !== null && (reason.trim() === '' || reason.length > MAX_REASON || /[\p{Cc}]/u.test(reason))) return `--reason is text of 1 to ${MAX_REASON} characters on one line`;
  const [cmd, ...args] = rest;
  if (cmd === undefined) return 'a command is required';
  const loginOf = (raw: string | undefined) => (raw === undefined ? null : normalizeLogin(raw));
  switch (cmd) {
    case 'list':
      if (args.length > 0 || !only('--json')) return 'list takes only --json';
      return { cmd: 'list', config, json: flags.has('--json') };
    case 'unpublish': {
      if (!only('--all', '--purge', '--project', '--reason')) return 'unpublish takes --project, --all, --purge and --reason';
      const login = loginOf(args[0]);
      if (login === null) return args[0] === undefined ? 'unpublish needs a login' : `"${args[0]}" is not a login`;
      const ways = (args.length === 2 ? 1 : 0) + (project !== null ? 1 : 0) + (flags.has('--all') ? 1 : 0);
      if (args.length > 2 || ways !== 1) return 'unpublish needs exactly one of <slug>, --project <id> or --all';
      if (project !== null && !PROJECT_ID_RE.test(project)) return '--project wants a project id (12 hex)';
      const target: Target = project !== null ? { projectId: project } : flags.has('--all') ? { all: true } : { slug: args[1] };
      return { cmd: 'unpublish', config, login, target, purge: flags.has('--purge'), reason };
    }
    case 'block': {
      const login = loginOf(args[0]);
      if (login === null || args.length !== 1 || !only('--reason')) return 'block takes one login and --reason <text>';
      if (reason === null) return 'block needs --reason <text>';
      return { cmd: 'block', config, login, reason };
    }
    case 'unblock': {
      const login = loginOf(args[0]);
      if (login === null || args.length !== 1 || !only()) return 'unblock takes one login';
      return { cmd: 'unblock', config, login };
    }
    case 'rebuild-index':
      if (args.length > 0 || !only('--apply', '--force')) return 'rebuild-index takes --apply and --force';
      return { cmd: 'rebuild-index', config, apply: flags.has('--apply'), force: flags.has('--force') };
    default:
      return `unknown command ${cmd}`;
  }
}

export interface SitesCliDeps {
  loadConfig?: (file: string) => Promise<CloudConfig>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  clock?: Clock;
  /** The process's privilege calls (tests: a fake; null: never drop). Default: the real ones. */
  privileges?: PrivilegeOps | null;
  /** The ACL as root reads it, before the drop (default: the installed file); null when it cannot be read. */
  acl?: (config: CloudConfig) => Promise<((identity: { id: number; login: string }) => AclDecision) | null>;
  /** The system journal (default: `logger -t halugraph-cloud`). */
  journal?: (line: string) => Promise<void>;
}

async function defaultLoadConfig(file: string): Promise<CloudConfig> {
  return (await import('../config')).loadCloudConfig(file);
}

async function defaultAcl(config: CloudConfig): Promise<((identity: { id: number; login: string }) => AclDecision) | null> {
  const kind = config.auth ?? 'github';
  const file = await readAclFile(config.aclPath, config.insecureDev, kind);
  if (!file.ok) return null;
  const parsed = parseAcl(new TextDecoder('utf-8').decode(file.bytes), config.limitsMax, kind);
  if (!parsed.ok) return null;
  return (identity) => decideAcl(parsed.acl, identity, config);
}

/** `logger -t halugraph-cloud <line>`; never throws (the journal is the last resort). */
function defaultJournal(line: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const p = spawn('logger', ['-t', 'halugraph-cloud', line], { stdio: 'ignore' });
      p.on('error', () => resolve());
      p.on('close', () => resolve());
    } catch {
      resolve();
    }
  });
}

const pad = (s: string, n: number) => (s.length >= n ? `${s} ` : s + ' '.repeat(n - s.length));
const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

export async function runSitesCli(argv: readonly string[], deps: SitesCliDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const err = deps.err ?? ((l: string) => console.error(l));
  const journal = deps.journal ?? defaultJournal;
  const parsed = parseSitesArgs(argv);
  if (typeof parsed === 'string') {
    err(`halugraph-cloud sites: ${parsed}\n${SITES_USAGE}`);
    return 2;
  }
  if (parsed.cmd === 'help') {
    out(SITES_USAGE);
    return 0;
  }
  const fail = (msg: string) => {
    err(`halugraph-cloud sites: ${msg}`);
    return 1;
  };
  let config: CloudConfig;
  try {
    config = await (deps.loadConfig ?? defaultLoadConfig)(parsed.config);
  } catch (e) {
    return fail((e as Error).message);
  }
  const clock = deps.clock ?? { now: () => Date.now() };
  let store: LocalSiteStore | null = null;
  try {
    // what needs root first (the ACL), then the data folder's owner, for good, before data_dir is touched (D6)
    const decide = parsed.cmd === 'list' ? await (deps.acl ?? defaultAcl)(config).catch(() => null) : null;
    const owner: Owner | null = await dropToDataOwner(config.dataDir, deps.privileges === undefined ? processPrivileges : deps.privileges);
    const users = createUserStore({ dataDir: config.dataDir, clock, owner, log: () => undefined });

    if (parsed.cmd === 'rebuild-index') {
      const logins = new Map((await users.list()).map((p) => [p.id, p.login]));
      const plan = await rebuildSiteIndex({ dataDir: config.dataDir, clock, owner, logins, apply: parsed.apply, force: parsed.force });
      out(`index.json was ${plan.indexWas}. ${plan.written ? 'wrote' : 'would write'} ${plan.sites.length} site(s) of ${new Set(plan.sites.map((s) => s.userId)).size} user(s):`);
      for (const s of plan.sites) out(`  ${pad(logins.get(s.userId) ?? `user ${s.userId}`, 24)}${pad(s.slug, 24)}${pad(s.projectId, 14)}${pad(s.version, 26)}${s.publishedAt}`);
      for (const q of plan.quarantined) out(`  quarantined (kept, not served): ${q.version} of ${logins.get(q.userId) ?? `user ${q.userId}`}/${q.slug} until ${q.until}`);
      for (const v of plan.retired) out(`  taken down or replaced (never made live again; the gateway deletes it in 5 min): ${v}`);
      for (const v of plan.older) out(`  an older snapshot, left unnamed (the gateway deletes it after 1 h): ${v}`);
      for (const s of plan.skipped) out(`  skipped ${s.version}: ${s.why} (left alone)`);
      out('Defaults are not recoverable: each user chooses again. blocks.json is not touched.');
      if (plan.backup) out(`The replaced index.json is kept as ${plan.backup}.`);
      if (!plan.written) out('Nothing was written: run again with --apply to write it.');
      else out('The gateway reads it within 1 s.');
      return 0;
    }

    store = await openSiteStore({ dataDir: config.dataDir, clock, owner, create: false, refreshMs: 0, publish: config.publish ?? null });
    const exists = await import('node:fs/promises').then((f) =>
      f.lstat(store!.dir).then(
        () => true,
        () => false,
      ),
    );
    if (parsed.cmd === 'list') {
      if (!exists) {
        out(`no published sites (${store.dir} does not exist)`);
        return 0;
      }
      return await list(store, users, config, decide, parsed.json, out, err);
    }
    if (!exists) return fail(`${store.dir} does not exist: nothing was ever published here`);
    if (store.state() !== 'ok') return fail(`published sites are damaged (${store.damage()}); repair first: restore sites/index.json, or halugraph-cloud sites rebuild-index. For a takedown now, see "Emergency takedown" in the runbook (a Cloudflare rule, or a2dissite halugraph-publish).`);

    // the user: by profile, else by the login the site index last saw
    let profile: UserProfile | null = null;
    try {
      profile = await users.byLogin(parsed.login);
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      err(`halugraph-cloud sites: ${e.message}`);
    }
    const userId = profile?.id ?? store.all().find((u) => u.login === parsed.login)?.userId ?? null;
    if (userId === null) return fail(`no user ${parsed.login} with published sites (see halugraph-cloud sites list)`);
    const login = profile?.login ?? parsed.login;

    /** The pending record; null when it cannot be written (`takedown`: go on, warn and journal; else refuse). */
    const record = async (event: HostAuditEvent, target: string, takedown: boolean): Promise<HostAuditTicket | null | 'refused'> => {
      try {
        return await beginHostAudit(config.dataDir, { event, target }, clock, owner);
      } catch (e) {
        const what = `${event} ${target}`;
        if (!takedown) {
          err(`halugraph-cloud sites: cannot record ${what} in the audit log (${(e as Error).message}), so nothing was ${event === 'site-unblocked' ? 'unblocked' : 'changed'}`);
          return 'refused';
        }
        err(`halugraph-cloud sites: warning: not recorded in the audit log: ${what} (${(e as Error).message}); the takedown goes on and the system journal gets it`);
        await journal(`halugraph-cloud sites: not recorded in the audit log: ${what} by ${SITES_CLI_ACTOR}`);
        return null;
      }
    };
    const finish = async (t: HostAuditTicket | null, result: 'ok' | 'failed', reason: string) => {
      if (!t) return;
      await t.finish({ result, reason }).catch((e: Error) => err(`halugraph-cloud sites: the audit record ${t.file} could not be completed (${e.message}); the gateway audits it as "outcome unknown"`));
    };

    if (parsed.cmd === 'block' || parsed.cmd === 'unblock') {
      const event = parsed.cmd === 'block' ? 'site-blocked' : 'site-unblocked';
      const t = await record(event, login, parsed.cmd === 'block');
      if (t === 'refused') return 1;
      const why = parsed.cmd === 'block' ? `cli: ${parsed.reason}` : 'cli';
      try {
        if (parsed.cmd === 'block') await store.block(userId, SITES_CLI_ACTOR, parsed.reason);
        else await store.unblock(userId);
      } catch (e) {
        await finish(t, 'failed', `${why}: ${(e as Error).message}`);
        throw e;
      }
      await finish(t, 'ok', why);
      out(parsed.cmd === 'block' ? `blocked ${login}: their published sites are offline (kept) and publishing is refused. The gateway sees it within 1 s.` : `unblocked ${login}: their sites are served again (if they may publish).`);
      return 0;
    }

    // unpublish
    const us: LocalUserSites = store.ofUser(userId);
    const currentSlug = (s: SiteRecord) => {
      const p = profile && Object.prototype.hasOwnProperty.call(profile.projects, s.projectId) ? profile.projects[s.projectId] : undefined;
      return p && p.id === s.projectId ? p.slug : null;
    };
    const tg = parsed.target;
    const targets =
      'all' in tg
        ? us.sites
        : 'projectId' in tg
          ? us.sites.filter((s) => s.projectId === tg.projectId)
          : (() => {
              const live = us.sites.filter((s) => currentSlug(s) === tg.slug);
              return live.length > 0 ? live : us.sites.filter((s) => currentSlug(s) === null && s.slug === tg.slug);
            })();
    if (targets.length === 0) return fail('all' in tg ? `${login} has no published sites` : `${login} has no published site ${'projectId' in tg ? `of project ${tg.projectId}` : tg.slug}`);
    let failed = 0;
    for (const s of targets) {
      const slug = currentSlug(s) ?? s.slug;
      const t = await record('site-unpublished', `${login}/${slug}`, true);
      const why = `cli${parsed.reason ? `: ${parsed.reason}` : ''}${parsed.purge ? ', purged' : ''}`;
      try {
        await store.unpublish(userId, s.projectId, 'cli', { by: SITES_CLI_ACTOR, reason: parsed.reason ?? 'unpublished from the host (halugraph-cloud sites unpublish)', purge: parsed.purge });
        await finish(t === 'refused' ? null : t, 'ok', why);
        out(
          parsed.purge
            ? `unpublished ${login}/${slug} (version ${s.version}): deleted at the gateway's next sweep (--purge).`
            : `unpublished ${login}/${slug} (version ${s.version}): kept 30 days as evidence, never served.`,
        );
      } catch (e) {
        failed++;
        await finish(t === 'refused' ? null : t, 'failed', `${why}: ${(e as Error).message}`);
        err(`halugraph-cloud sites: unpublishing ${login}/${slug} failed: ${(e as Error).message}`);
      }
    }
    if (failed === 0) out('The gateway sees it within 1 s.');
    return failed > 0 ? 1 : 0;
  } catch (e) {
    if (e instanceof SiteStoreError && e.code === 'sites-unavailable') return fail(`${e.message} — repair first: halugraph-cloud sites rebuild-index`);
    return fail((e as Error).message);
  } finally {
    await store?.close();
  }
}

async function list(
  store: LocalSiteStore,
  users: { get(id: number): Promise<UserProfile | null> },
  config: CloudConfig,
  decide: ((identity: { id: number; login: string }) => AclDecision) | null,
  json: boolean,
  out: (l: string) => void,
  err: (l: string) => void,
): Promise<number> {
  const damaged = store.state() !== 'ok';
  const rows = [];
  const blocks = [];
  for (const u of store.all()) {
    const profile = await users.get(u.userId).catch(() => null);
    const login = profile?.login ?? (u.login || `user ${u.userId}`);
    const decision = profile && decide ? decide({ id: profile.id, login: profile.login }) : null;
    if (u.block) blocks.push({ userId: u.userId, login, ...u.block });
    for (const s of u.sites) {
      const project = profile && Object.prototype.hasOwnProperty.call(profile.projects, s.projectId) ? profile.projects[s.projectId] : undefined;
      const slug = project?.id === s.projectId ? project.slug : s.slug;
      const state = siteStateOf({ publish: config.publish, decision: profile && decide ? decision : null, profile, blocked: u.block !== null, projectId: s.projectId });
      const url = state === 'served' && config.publish ? `${siteOriginOf(config.publicUrl, config.publish.domain, config.previewPort, login)}/${slug}/` : undefined;
      rows.push({
        userId: u.userId,
        login,
        projectId: s.projectId,
        slug,
        ...(url ? { url } : {}),
        version: s.version,
        compile: s.compile,
        publishedAt: s.publishedAt,
        bytes: s.bytes,
        files: s.files,
        isDefault: u.defaultProjectId === s.projectId,
        state,
      });
    }
  }
  const quarantined = store.quarantined();
  if (json) {
    out(JSON.stringify({ storage: damaged ? 'damaged' : 'ok', ...(damaged ? { damage: store.damage() } : {}), sites: rows, quarantined, blocks }, null, 2));
    return damaged ? 1 : 0;
  }
  if (damaged) err(`halugraph-cloud sites: published sites are damaged (${store.damage()}); nothing is served. Repair: restore sites/index.json, or halugraph-cloud sites rebuild-index`);
  if (rows.length === 0 && quarantined.length === 0 && blocks.length === 0) out(damaged ? 'storage damaged' : 'no published sites');
  if (rows.length > 0) {
    out(`${pad('LOGIN', 24)}${pad('SLUG', 24)}${pad('PROJECT', 14)}${pad('COMPILE', 20)}${pad('PUBLISHED', 26)}${pad('SIZE', 11)}${pad('FILES', 7)}${pad('DEFAULT', 9)}STATE`);
    for (const r of rows)
      out(`${pad(r.login, 24)}${pad(r.slug, 24)}${pad(r.projectId, 14)}${pad(r.compile, 20)}${pad(r.publishedAt, 26)}${pad(mb(r.bytes), 11)}${pad(String(r.files), 7)}${pad(r.isDefault ? 'default' : '', 9)}${r.state}`);
  }
  for (const q of quarantined) out(`quarantined: ${q.version} (user ${q.userId}, ${q.slug}) by ${q.by} at ${q.at} until ${q.until}: ${q.reason}`);
  for (const b of blocks) out(`blocked: ${b.login} by ${b.by} at ${b.at}: ${b.reason}`);
  if (decide === null) out('(the ACL could not be read: states are unknown)');
  return damaged ? 1 : 0;
}
