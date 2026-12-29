/**
 * `halugraph-cloud sites …` (spec §13.13 Access and takedown): the operator's view of published sites and the
 * takedowns that do not wait for the admin page.
 *
 *   halugraph-cloud sites list [--json]
 *   halugraph-cloud sites unpublish <login> (<slug> | --project <id> | --all) [--purge] [--reason <text>]
 *   halugraph-cloud sites block <login> --reason <text>
 *   halugraph-cloud sites unblock <login>
 *   halugraph-cloud sites featured [--json]
 *   halugraph-cloud sites pin <login> (<slug> | --project <id>) [--at N] [--build <compile>]
 *   halugraph-cloud sites unpin <login> (<slug> | --project <id> | --all)
 *   halugraph-cloud sites rebuild-index [--apply] [--force]
 *
 * Every command takes `--config <cloud.yaml>` (default /etc/halugraph/cloud.yaml). Run as root (D6): it reads the
 * ACL first (for `list`'s states; the accounts made with a CD-Key are merged in after the drop, `auth/access.ts`), then drops to the data folder's owner for good (`dropToDataOwner`) before it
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
 * *(featured, spec §13.16 Host CLI)* The Featured page's pins (`featured.json`, through the same store and lock):
 * * `featured [--json]`: the pins in order — position, place (`hero`, `place N`) or state (`featuredPinState` with the
 *   ACL as read at start, the profile and the store; past `max_featured`: `over-limit`), `<login>/<slug>`, the approved
 *   and live builds, who pinned and approved it when, the live build's card title (else the slug).
 * * `pin`: the API's checks and refusals (`FEATURED_REFUSAL_TEXT`): a new pin or an approval needs a live site and
 *   `featuredPinState` `shown` or `changed`; `--build` must be the live build; `--at` 1…n+1 (pinned: 1…n); a new pin
 *   stays within `max_featured`. On a work already pinned it **approves its live build** — also the build already
 *   approved: the approval is renewed (the admin page's Approve) — and moves it with `--at`; a pinned work whose site
 *   is gone is only moved (`--at`; without it, or with `--build`: not published); nothing to change writes nothing.
 *   Under `sites/.lock`, before the write, it re-checks as the API's route does — the profile (the opt-out, the
 *   project) and the work's state on the store as it is then on disk (a block since the command started) — and the
 *   pin's presence (`expectPinned`: `pins-changed`). `pinnedBy` / `approvedBy` is `FEATURED_BY_HOST`. Its host-audit record
 *   (`featured-pin` for a pin or an approval, `featured-move` for a move; reason `at <n>, build <compile>`, `approved
 *   build <compile>[, at <n>]`, `<from> → <to>`; a store refusal `failed`, `refused <code>`) is written first: without
 *   it nothing changes (like `unblock`).
 * * `unpin`: reason `cli`, a `featured-unpin` record per pin; it goes on without its record (a warning and the
 *   journal), like a takedown. `--project` reaches a pin whose project and site are gone.
 * * `unpublish` and `block` print every pin the store removed in the same write ("unpinned … from the Featured page (was
 *   N)") and record it as `featured-unpin` (`quarantined`, `blocked`); a removal the store could not write to
 *   `featured.json` is a warning (the gateway removes it within 10 minutes). `list` marks featured works (`featured N`;
 *   `--json`: `featured: n`).
 * * A damaged `featured.json` (`cloud-featured-damaged`): `featured`, `pin` and `unpin` name the problem (never the
 *   content) and change nothing; takedowns go on without touching it.
 *
 * A login is found by its profile (a profile that cannot be read is named), else by the login the site index last
 * saw; a slug by the project's current slug, else by the slug an orphan was published under. Exit codes: 0 done,
 * 1 failed, 2 usage.
 */
import { spawn } from 'node:child_process';
import type { FeaturedState } from '../../shared/cloudApi';
import { normalizeLogin, siteOriginOf } from '../../shared/cloudNames';
import { isCompileIdText } from '../../shared/compileIds';
import { FEATURED_BY_HOST, FEATURED_REFUSAL_TEXT, FEATURED_STATE_TEXT, FEATURED_WRITE_WARNING, featuredMax } from '../../shared/featured';
import { readAccess } from '../auth/access';
import { readAclFile } from '../auth/acl';
import { dropToDataOwner, processPrivileges, type Owner, type PrivilegeOps } from '../auth/files';
import { beginHostAudit, type HostAuditEvent, type HostAuditTicket } from '../auth/hostAudit';
import { createUserStore, ProfileError, type LocalUserStore } from '../auth/users';
import type { AclDecision, Clock, CloudConfig, FeaturedOut, FeaturedPinResult, FeaturedRemoved, FeaturedStoreErrorCode, SiteRecord, UserProfile } from '../contracts';
import { findPin } from './featuredFile';
import { createSiteCards } from './siteCards';
import { featuredPinState, siteStateOf } from './siteRouting';
import { openSiteStore, rebuildSiteIndex, SiteStoreError, type LocalSiteStore, type LocalUserSites, type SiteStoreFaults } from './sites';

export const SITES_USAGE = `usage: halugraph-cloud sites <command> [--config <cloud.yaml>]

  list [--json]                                    every published site: owner, path, build, size, state
  unpublish <login> (<slug> | --project <id> | --all) [--purge] [--reason <text>]
                                                   take sites down at once; kept 30 days as evidence (--purge: deleted)
  block <login> --reason <text>                    take all of a user's sites offline and refuse their publishes
  unblock <login>                                  lift a block
  featured [--json]                                the pins of the Featured page on the publish domain, in order
  pin <login> (<slug> | --project <id>) [--at N] [--build <compile>]
                                                   pin a work's live build (last, or at N); on a pinned work: approve
                                                   its live build and move it to N; --build: the build you looked at
  unpin <login> (<slug> | --project <id> | --all)  take works off the Featured page
  rebuild-index [--apply] [--force]                rebuild sites/index.json from the snapshots (a dry run without --apply)

--config defaults to /etc/halugraph/cloud.yaml.`;

const DEFAULT_CONFIG = '/etc/halugraph/cloud.yaml';
/** Who the store and the records name for a CLI takedown. */
export const SITES_CLI_ACTOR = 'halugraph-cloud (host)';
const MAX_REASON = 200;
const PROJECT_ID_RE = /^[0-9a-f]{12}$/;
/** `--at`: a position (featured.json holds at most 1000 pins). */
const AT_RE = /^[1-9][0-9]{0,3}$/;

type Target = { slug: string } | { projectId: string } | { all: true };
type Parsed =
  | { cmd: 'help' }
  | { cmd: 'list'; config: string; json: boolean }
  | { cmd: 'unpublish'; config: string; login: string; target: Target; purge: boolean; reason: string | null }
  | { cmd: 'block'; config: string; login: string; reason: string }
  | { cmd: 'unblock'; config: string; login: string }
  | { cmd: 'featured'; config: string; json: boolean }
  | { cmd: 'pin'; config: string; login: string; target: { slug: string } | { projectId: string }; at: number | null; build: string | null }
  | { cmd: 'unpin'; config: string; login: string; target: Target }
  | { cmd: 'rebuild-index'; config: string; apply: boolean; force: boolean };

/** `sites …` arguments → the command, or the usage problem. */
export function parseSitesArgs(argv: readonly string[]): Parsed | string {
  const rest: string[] = [];
  let config = DEFAULT_CONFIG;
  const flags = new Set<string>();
  let project: string | null = null;
  let reason: string | null = null;
  let at: string | null = null;
  let build: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return { cmd: 'help' };
    if (a === '--config' || a === '--project' || a === '--reason' || a === '--at' || a === '--build') {
      const v = argv[++i];
      if (v === undefined) return `${a} needs a value`;
      if (a === '--config') config = v;
      else if (a === '--project') project = v;
      else if (a === '--at') at = v;
      else if (a === '--build') build = v;
      else reason = v;
    } else if (a === '--json' || a === '--all' || a === '--purge' || a === '--apply' || a === '--force') flags.add(a);
    else if (a.startsWith('-')) return `unknown option ${a}`;
    else rest.push(a);
  }
  const only = (...allowed: string[]) =>
    [...flags].every((f) => allowed.includes(f)) &&
    (project === null || allowed.includes('--project')) &&
    (reason === null || allowed.includes('--reason')) &&
    (at === null || allowed.includes('--at')) &&
    (build === null || allowed.includes('--build'));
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
    case 'featured':
      if (args.length > 0 || !only('--json')) return 'featured takes only --json';
      return { cmd: 'featured', config, json: flags.has('--json') };
    case 'pin': {
      if (!only('--project', '--at', '--build')) return 'pin takes --project, --at and --build';
      const login = loginOf(args[0]);
      if (login === null) return args[0] === undefined ? 'pin needs a login' : `"${args[0]}" is not a login`;
      const ways = (args.length === 2 ? 1 : 0) + (project !== null ? 1 : 0);
      if (args.length > 2 || ways !== 1) return 'pin needs exactly one of <slug> or --project <id>';
      if (project !== null && !PROJECT_ID_RE.test(project)) return '--project wants a project id (12 hex)';
      if (at !== null && !AT_RE.test(at)) return '--at wants a position (1, 2, …)';
      if (build !== null && !isCompileIdText(build)) return '--build wants a compile id (as sites featured shows it)';
      return { cmd: 'pin', config, login, target: project !== null ? { projectId: project } : { slug: args[1] }, at: at === null ? null : Number(at), build };
    }
    case 'unpin': {
      if (!only('--project', '--all')) return 'unpin takes --project and --all';
      const login = loginOf(args[0]);
      if (login === null) return args[0] === undefined ? 'unpin needs a login' : `"${args[0]}" is not a login`;
      const ways = (args.length === 2 ? 1 : 0) + (project !== null ? 1 : 0) + (flags.has('--all') ? 1 : 0);
      if (args.length > 2 || ways !== 1) return 'unpin needs exactly one of <slug>, --project <id> or --all';
      if (project !== null && !PROJECT_ID_RE.test(project)) return '--project wants a project id (12 hex)';
      return { cmd: 'unpin', config, login, target: project !== null ? { projectId: project } : flags.has('--all') ? { all: true } : { slug: args[1] } };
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
  /** *(featured)* The site store's fault injection (tests). */
  faults?: SiteStoreFaults;
  /** *(featured)* Wraps the user store (tests: a profile that changes while a pin waits for the lock). */
  wrapUsers?: (users: LocalUserStore) => LocalUserStore;
}

async function defaultLoadConfig(file: string): Promise<CloudConfig> {
  return (await import('../config')).loadCloudConfig(file);
}

type Decide = (identity: { id: number; login: string }) => AclDecision;

/**
 * *(spec §13.3 Sign-up with a CD-Key)* The merged view of who may sign in, once root is dropped (`readAccess`); null, with a line
 * that says why, when acl.yaml or the accounts file cannot be used: every state is then unknown.
 */
async function decideAfterDrop(config: CloudConfig, aclFile: Awaited<ReturnType<typeof readAclFile>>, err: (line: string) => void): Promise<Decide | null> {
  const access = await readAccess(config, aclFile);
  if (!access.load.ok) return null;
  if (config.signup && access.problem !== undefined) {
    err(`halugraph-cloud sites: the accounts made with a CD-Key cannot be used: ${access.problem}`);
    return null;
  }
  return (identity) => access.decide(identity) ?? { allowed: false, code: 'cloud-acl-denied', reason: 'unknown' };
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
    const needsAcl = parsed.cmd === 'list' || parsed.cmd === 'featured' || parsed.cmd === 'pin';
    const given = needsAcl && deps.acl ? await deps.acl(config).catch(() => null) : null;
    const aclFile = needsAcl && !deps.acl ? await readAclFile(config.aclPath, config.insecureDev, config.auth ?? 'github').catch(() => null) : null;
    const owner: Owner | null = await dropToDataOwner(config.dataDir, deps.privileges === undefined ? processPrivileges : deps.privileges);
    // the accounts file is the gateway's: only read once root is gone
    const decide = aclFile ? await decideAfterDrop(config, aclFile, err) : given;
    const plainUsers = createUserStore({ dataDir: config.dataDir, clock, owner, log: () => undefined });
    const users = deps.wrapUsers ? deps.wrapUsers(plainUsers) : plainUsers;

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

    store = await openSiteStore({ dataDir: config.dataDir, clock, owner, create: false, refreshMs: 0, publish: config.publish ?? null, ...(deps.faults ? { faults: deps.faults } : {}) });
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
    if (parsed.cmd === 'featured') {
      if (!exists) {
        out(`no pins (${store.dir} does not exist)`);
        return 0;
      }
      return await featuredList(store, users, config, decide, parsed.json, clock, out, err);
    }
    if (!exists) return fail(`${store.dir} does not exist: nothing was ever published here`);
    if (store.state() !== 'ok') return fail(`published sites are damaged (${store.damage()}); repair first: restore sites/index.json, or halugraph-cloud sites rebuild-index. For a takedown now, see "Emergency takedown" in the runbook (a Cloudflare rule, or a2dissite halugraph-publish).`);

    // the user: by profile, else by the login the site index last saw
    let profile: UserProfile | null = null;
    let profileUnreadable = false;
    try {
      profile = await users.byLogin(parsed.login);
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      profileUnreadable = true;
      err(`halugraph-cloud sites: ${e.message}`);
    }
    const userId = profile?.id ?? store.all().find((u) => u.login === parsed.login)?.userId ?? null;
    if (userId === null) return fail(`no user ${parsed.login} with published sites (see halugraph-cloud sites list)`);
    const login = profile?.login ?? parsed.login;

    /** The pending record; null when it cannot be written (`takedown`: go on, warn and journal; else refuse). */
    const record = async (event: HostAuditEvent, target: string, takedown: boolean, nothingWas = event === 'site-unblocked' ? 'unblocked' : 'changed'): Promise<HostAuditTicket | null | 'refused'> => {
      try {
        return await beginHostAudit(config.dataDir, { event, target }, clock, owner);
      } catch (e) {
        const what = `${event} ${target}`;
        if (!takedown) {
          err(`halugraph-cloud sites: cannot record ${what} in the audit log (${(e as Error).message}), so nothing was ${nothingWas}`);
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
    const us: LocalUserSites = store.ofUser(userId);
    const currentSlug = (s: SiteRecord) => {
      const p = profile && Object.prototype.hasOwnProperty.call(profile.projects, s.projectId) ? profile.projects[s.projectId] : undefined;
      return p && p.id === s.projectId ? p.slug : null;
    };
    /** *(featured)* A work's slug: the project's current one, else its site's, else (nothing left) its project id. */
    const slugOf = (projectId: string) => {
      const p = profile && Object.prototype.hasOwnProperty.call(profile.projects, projectId) ? profile.projects[projectId] : undefined;
      return p && p.id === projectId ? p.slug : (us.sites.find((x) => x.projectId === projectId)?.slug ?? projectId);
    };
    const workOf = (projectId: string) => `${login}/${slugOf(projectId)}`;
    /** *(featured)* The pins a takedown removed: printed and recorded (`featured-unpin`); one not written yet is a warning. */
    const reportUnpinned = async (removed: readonly FeaturedRemoved[]) => {
      for (const r of removed) {
        const work = workOf(r.pin.projectId);
        if (r.pending) {
          err(`halugraph-cloud sites: warning: ${work}: ${FEATURED_WRITE_WARNING}`);
          continue;
        }
        out(`unpinned ${work} from the Featured page (was ${r.position}).`);
        const t = await record('featured-unpin', work, true);
        await finish(t === 'refused' ? null : t, 'ok', r.reason);
      }
    };

    if (parsed.cmd === 'block' || parsed.cmd === 'unblock') {
      const event = parsed.cmd === 'block' ? 'site-blocked' : 'site-unblocked';
      const t = await record(event, login, parsed.cmd === 'block');
      if (t === 'refused') return 1;
      const why = parsed.cmd === 'block' ? `cli: ${parsed.reason}` : 'cli';
      const unpinned: FeaturedOut = {};
      try {
        if (parsed.cmd === 'block') await store.block(userId, SITES_CLI_ACTOR, parsed.reason, unpinned);
        else await store.unblock(userId);
      } catch (e) {
        await finish(t, 'failed', `${why}: ${(e as Error).message}`);
        await reportUnpinned(unpinned.unpinned ?? []);
        throw e;
      }
      await finish(t, 'ok', why);
      out(parsed.cmd === 'block' ? `blocked ${login}: their published sites are offline (kept) and publishing is refused. The gateway sees it within 1 s.` : `unblocked ${login}: their sites are served again (if they may publish).`);
      await reportUnpinned(unpinned.unpinned ?? []);
      return 0;
    }

    /** `sites pin` (see the module header). */
    const pinWork = async (projectId: string, at: number | null, build: string | null): Promise<number> => {
      const st = store!;
      if (!config.publish) return fail('publishing is off (cloud.yaml has no publishing section): nothing can be featured');
      const work = workOf(projectId);
      const site = us.sites.find((x) => x.projectId === projectId) ?? null;
      const pins = st.featured().pins;
      const i = findPin(pins, userId!, projectId);
      const pinned = i >= 0;
      // on a pinned work with a live site, `pin` approves that build (also the one already approved: the approval is
      // renewed); a pinned work whose site is gone can only be moved (--at), never approved
      const approving = pinned && site !== null;
      const moving = pinned && at !== null && at !== i + 1;
      if (!site && (!pinned || build !== null)) return fail(`cannot pin ${work}: ${FEATURED_STATE_TEXT['not-published']}`);
      if (pinned && !site && at === null) return fail(`cannot approve ${work}: ${FEATURED_STATE_TEXT['not-published']} (it can only be moved with --at, or unpinned)`);
      // a new pin and an approval need a servable work; a move is allowed in any state
      if (!pinned || approving) {
        const state = stateOf(config, decide, profileUnreadable ? undefined : profile, st.ofUser(userId!).block !== null, { projectId, version: pinned ? pins[i].version : site!.version }, site);
        if (state === 'opted-out') return fail(FEATURED_REFUSAL_TEXT.optedOut(login));
        if (state !== 'shown' && state !== 'changed') return fail(FEATURED_REFUSAL_TEXT.notServed(state));
      }
      if (build !== null && site && build !== site.compile) return fail(FEATURED_REFUSAL_TEXT.buildChanged(login, slugOf(projectId)));
      const last = pinned ? pins.length : pins.length + 1;
      if (at !== null && at > last) return fail(`--at ${at} is not between 1 and ${last}`);
      const max = featuredMax(config.publish);
      if (!pinned && pins.length >= max) return fail(max === 0 ? FEATURED_REFUSAL_TEXT.turnedOff : FEATURED_REFUSAL_TEXT.tooMany(pins.length, max));
      if (pinned && !approving && !moving) {
        out(`${work} is pinned at ${i + 1}: nothing to change.`);
        return 0;
      }
      const t = await record(!pinned || approving ? 'featured-pin' : 'featured-move', work, false, pinned ? 'changed' : 'pinned');
      if (t === 'refused') return 1;
      // under sites/.lock, before the write, as the API's route: the owner's profile again (the opt-out, the project)
      // and the work's state on the store as it is now on disk (a block or an unpublish since this command started)
      let rechecked: FeaturedState | 'shown' = 'shown';
      const check = async (): Promise<FeaturedStoreErrorCode | null> => {
        let p: UserProfile | null;
        try {
          p = await users.get(userId!);
        } catch {
          rechecked = 'unknown';
          return 'not-served';
        }
        const now = st.ofUser(userId!);
        const live = now.sites.find((x) => x.projectId === projectId) ?? null;
        const s = stateOf(config, decide, p, now.block !== null, { projectId, version: live?.version ?? '' }, live);
        if (s === 'shown') return null;
        if (s === 'opted-out') return 'feature-opt-out';
        if (s === 'not-published') return 'not-published';
        rechecked = s;
        return 'not-served';
      };
      let r: FeaturedPinResult;
      try {
        r = await st.pin({
          userId: userId!,
          projectId,
          ...(at !== null ? { at } : {}),
          ...(approving ? { approve: true } : {}),
          ...(build !== null ? { build } : {}),
          by: FEATURED_BY_HOST,
          max,
          ...(!pinned || approving ? { check } : {}),
          // under the lock the pin must still be there (an approval, a move) or still not be (a new pin)
          expectPinned: pinned,
        });
      } catch (e) {
        const code = e instanceof SiteStoreError ? e.code : null;
        await finish(t, 'failed', code ? `refused ${code}` : (e as Error).message);
        if (code === 'feature-opt-out') return fail(FEATURED_REFUSAL_TEXT.optedOut(login));
        if (code === 'not-served') return fail(FEATURED_REFUSAL_TEXT.notServed(rechecked === 'shown' ? 'unknown' : rechecked));
        if (code === 'not-published') return fail(`cannot pin ${work}: ${FEATURED_STATE_TEXT['not-published']}`);
        if (code === 'pins-changed') return fail(`${work} was ${pinned ? 'unpinned' : 'pinned'} meanwhile, so nothing was changed (see halugraph-cloud sites featured)`);
        return fail(code ? (e as Error).message : `pinning ${work} failed: ${(e as Error).message}`);
      }
      if (r.action === 'unchanged') {
        await t?.cancel();
        out(`${work} is pinned at ${r.position}: nothing to change.`);
        return 0;
      }
      if (r.action === 'pinned') {
        await finish(t, 'ok', `at ${r.position}, build ${r.pin.compile}`);
        out(`pinned ${work} (build ${r.pin.compile}) at ${r.position} on the Featured page. The gateway sees it within 1 s.`);
      } else if (r.action === 'approved') {
        await finish(t, 'ok', `approved build ${r.pin.compile}${r.position !== r.from ? `, at ${r.position}` : ''}`);
        out(`approved build ${r.pin.compile} of ${work} (at ${r.position}). The gateway sees it within 1 s.`);
      } else {
        await finish(t, 'ok', `${r.from} → ${r.position}`);
        out(`moved ${work} from ${r.from} to ${r.position} on the Featured page. The gateway sees it within 1 s.`);
      }
      return 0;
    };

    /** `sites unpin` (see the module header): a record per pin first; the unpin goes on without one. */
    const unpinWorks = async (projectId: string | null): Promise<number> => {
      const st = store!;
      const mine = st.featured().pins.filter((x) => x.userId === userId && (projectId === null || x.projectId === projectId));
      if (mine.length === 0) {
        out(projectId === null ? `${login} has no pinned works: nothing to unpin.` : `${workOf(projectId)} is not pinned: nothing to unpin.`);
        return 0;
      }
      const tickets = new Map<string, HostAuditTicket | null>();
      for (const x of mine) {
        const t = await record('featured-unpin', workOf(x.projectId), true);
        tickets.set(`${x.projectId} ${x.pinnedAt}`, t === 'refused' ? null : t);
      }
      let removed: FeaturedRemoved[];
      try {
        removed = await st.unpin(userId!, projectId, 'cli');
      } catch (e) {
        for (const t of tickets.values()) await finish(t, 'failed', `cli: ${(e as Error).message}`);
        return fail(`unpinning failed: ${(e as Error).message}`);
      }
      for (const r of removed) {
        const key = `${r.pin.projectId} ${r.pin.pinnedAt}`;
        // a pin made meanwhile (another process) is recorded now
        let t = tickets.get(key);
        if (t === undefined) {
          const late = await record('featured-unpin', workOf(r.pin.projectId), true);
          t = late === 'refused' ? null : late;
        }
        tickets.delete(key);
        await finish(t, 'ok', 'cli');
        out(`unpinned ${workOf(r.pin.projectId)} from the Featured page (was ${r.position}).`);
      }
      // a pin removed meanwhile by someone else: this command changed nothing there
      for (const t of tickets.values()) await t?.cancel();
      out('The gateway sees it within 1 s.');
      return 0;
    };

    if (parsed.cmd === 'pin' || parsed.cmd === 'unpin') {
      const f = store.featured();
      if (f.state === 'damaged') return fail(featuredDamageText(f.problem ?? 'featured.json is damaged'));
      // the work: --project, else the project's current slug, else the slug an orphan was published under
      const tg = parsed.target;
      let projectId: string | null = null;
      if ('projectId' in tg) projectId = tg.projectId;
      else if ('slug' in tg) {
        const own = profile ? Object.entries(profile.projects).find(([id, p]) => p.id === id && p.slug === tg.slug) : undefined;
        projectId = own?.[0] ?? us.sites.find((x) => currentSlug(x) === null && x.slug === tg.slug)?.projectId ?? null;
        if (projectId === null) return fail(`${login} has no published site ${tg.slug}`);
      }
      if (parsed.cmd === 'unpin') return await unpinWorks(projectId);
      return await pinWork(projectId!, parsed.at, parsed.build);
    }

    // unpublish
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
      const unpinned: FeaturedOut = {};
      try {
        await store.unpublish(userId, s.projectId, 'cli', { by: SITES_CLI_ACTOR, reason: parsed.reason ?? 'unpublished from the host (halugraph-cloud sites unpublish)', purge: parsed.purge }, unpinned);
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
      // removed in the same write, before the index (also when the rest of it failed)
      await reportUnpinned(unpinned.unpinned ?? []);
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

/** *(featured)* A damaged `featured.json`: the problem (never the content) and the fix. */
function featuredDamageText(problem: string): string {
  return `${problem}: the Featured page shows nothing and its pins cannot change. Repair: restore sites/featured.json from a backup, or delete it (every pin is lost)`;
}

/** *(featured)* A pin's state by rules 1–5 (`featuredPinState`); `unknown` while the ACL could not be read or publishing is off. */
function stateOf(
  config: CloudConfig,
  decide: ((identity: { id: number; login: string }) => AclDecision) | null,
  profile: UserProfile | null | undefined,
  blocked: boolean,
  pin: { projectId: string; version: string },
  site: Pick<SiteRecord, 'version'> | null,
): 'shown' | Exclude<FeaturedState, 'over-limit'> {
  if (decide === null || !config.publish) return 'unknown';
  return featuredPinState({ publish: config.publish, decision: profile ? decide({ id: profile.id, login: profile.login }) : null, profile, blocked, pin, site });
}

/** `sites featured` (see the module header). */
async function featuredList(
  store: LocalSiteStore,
  users: { get(id: number): Promise<UserProfile | null> },
  config: CloudConfig,
  decide: ((identity: { id: number; login: string }) => AclDecision) | null,
  json: boolean,
  clock: Clock,
  out: (l: string) => void,
  err: (l: string) => void,
): Promise<number> {
  const max = featuredMax(config.publish);
  const f = store.featured();
  if (f.state === 'damaged') {
    const problem = f.problem ?? 'featured.json is damaged';
    if (json) out(JSON.stringify({ storage: 'damaged', damage: problem, max, pins: [] }, null, 2));
    else err(`halugraph-cloud sites: ${featuredDamageText(problem)}`);
    return 1;
  }
  const unknownStore = store.state() !== 'ok';
  const cards = createSiteCards({ sites: store, clock, log: (l) => err(`halugraph-cloud sites: ${l}`) });
  const rows = [];
  let shown = 0;
  for (const [i, pin] of f.pins.entries()) {
    const us = store.ofUser(pin.userId);
    let profile: UserProfile | null | undefined;
    try {
      profile = await users.get(pin.userId);
    } catch {
      profile = undefined;
    }
    const login = profile?.login ?? (us.login || `user ${pin.userId}`);
    const site = us.sites.find((x) => x.projectId === pin.projectId) ?? null;
    let state: 'shown' | FeaturedState = unknownStore ? 'unknown' : stateOf(config, decide, profile, us.block !== null, pin, site);
    if (state === 'shown' && shown >= max) state = 'over-limit';
    const place = state === 'shown' ? ++shown : undefined;
    const project = profile && Object.prototype.hasOwnProperty.call(profile.projects, pin.projectId) ? profile.projects[pin.projectId] : undefined;
    const slug = project && project.id === pin.projectId ? project.slug : (site?.slug ?? pin.projectId);
    const card = site ? await cards.get(site.version) : null;
    rows.push({
      position: i + 1,
      ...(place !== undefined ? { place } : {}),
      state,
      userId: pin.userId,
      login,
      projectId: pin.projectId,
      slug,
      title: card?.title ?? slug,
      version: pin.version,
      compile: pin.compile,
      ...(site ? { live: { version: site.version, compile: site.compile, publishedAt: site.publishedAt } } : {}),
      pinnedAt: pin.pinnedAt,
      pinnedBy: pin.pinnedBy,
      ...(pin.approvedAt !== undefined ? { approvedAt: pin.approvedAt, approvedBy: pin.approvedBy } : {}),
      ...(pin.hiddenSince !== undefined ? { hiddenSince: pin.hiddenSince, hiddenAs: pin.hiddenAs } : {}),
    });
  }
  if (json) {
    out(JSON.stringify({ storage: unknownStore ? 'unknown' : 'ok', max, shown, pins: rows }, null, 2));
    return unknownStore ? 1 : 0;
  }
  if (unknownStore) err(`halugraph-cloud sites: published sites are damaged (${store.damage()}); the states are unknown`);
  if (rows.length === 0) {
    out(`no pins: the publish domain itself redirects to ${config.publicUrl}`);
    return unknownStore ? 1 : 0;
  }
  out(`${pad('POS', 5)}${pad('PLACE', 15)}${pad('WORK', 34)}${pad('APPROVED', 20)}${pad('LIVE', 20)}${pad('PINNED BY', 25)}${pad('PINNED AT', 26)}${pad('APPROVED BY / AT', 50)}TITLE`);
  for (const r of rows) {
    const where = r.place === 1 ? 'hero' : r.place !== undefined ? `place ${r.place}` : r.state;
    const approved = r.approvedAt !== undefined ? `${r.approvedBy} ${r.approvedAt}` : '-';
    out(`${pad(String(r.position), 5)}${pad(where, 15)}${pad(`${r.login}/${r.slug}`, 34)}${pad(r.compile, 20)}${pad(r.live?.compile ?? '-', 20)}${pad(r.pinnedBy, 25)}${pad(r.pinnedAt, 26)}${pad(approved, 50)}${r.title}`);
  }
  out(`${shown} shown of ${rows.length} (at most ${max})`);
  if (decide === null) out('(the ACL could not be read: states are unknown)');
  return unknownStore ? 1 : 0;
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
  // *(featured)* the 1-based position of each pinned work
  const f = store.featured();
  const positions = new Map(f.pins.map((p, i) => [`${p.userId}/${p.projectId}`, i + 1]));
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
        ...(positions.has(`${u.userId}/${s.projectId}`) ? { featured: positions.get(`${u.userId}/${s.projectId}`) } : {}),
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
      out(`${pad(r.login, 24)}${pad(r.slug, 24)}${pad(r.projectId, 14)}${pad(r.compile, 20)}${pad(r.publishedAt, 26)}${pad(mb(r.bytes), 11)}${pad(String(r.files), 7)}${pad(r.isDefault ? 'default' : '', 9)}${r.state}${r.featured !== undefined ? `  featured ${r.featured}` : ''}`);
  }
  if (f.state === 'damaged') err(`halugraph-cloud sites: ${featuredDamageText(f.problem ?? 'featured.json is damaged')}`);
  for (const q of quarantined) out(`quarantined: ${q.version} (user ${q.userId}, ${q.slug}) by ${q.by} at ${q.at} until ${q.until}: ${q.reason}`);
  for (const b of blocks) out(`blocked: ${b.login} by ${b.by} at ${b.at}: ${b.reason}`);
  if (decide === null) out('(the ACL could not be read: states are unknown)');
  return damaged ? 1 : 0;
}
