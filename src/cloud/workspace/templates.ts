/**
 * A new project from a template, inside the workspace (spec §13.8 New project from a template): `cloneTemplate`
 * clones the template's repository into a staging folder and checks it like an import, `applyTemplateHlg` puts the
 * dialog's title and description into `.hlg` and commits it as the user. `ProjectDirs.createFromTemplate`
 * (projects.ts) renames the result into `~/projects/<slug>`; the supervisor's `POST /control/projects/template`
 * calls it.
 *
 * The repository is untrusted, whoever configured its URL (it can change at any time):
 *   - the URL passes `templateRepoProblem` again (https://; http:// only with `insecureHttp` on a loopback host), the
 *     branch `isValidBranchName`, before git runs;
 *   - every git runs with an environment built from PATH alone (`gitBaseEnv`: HOME=/nonexistent, no system or global
 *     configuration, no prompt — the user's `insteadOf`, proxies, credential helpers, filters and hooks play no part)
 *     and `templateGitConfig`: the job's safety configuration (no hooks, https only — http with `insecureHttp` —, no
 *     credential helper, redirects only on the first request, fsck of every object) plus no askpass, no bundle URIs,
 *     no submodules, NTFS / HFS path protection, no automatic gc or maintenance, and an abort below 1 KiB/s for 60 s;
 *   - `git clone --quiet --no-checkout --single-branch --no-tags [--branch <b>]` while a watchdog walks the folder every
 *     `watchIntervalMs` and stops git (its process group) past `maxRepoBytes`; HEAD must be a usable branch,
 *     `count-objects` within `maxObjects` / `maxRepoBytes`;
 *   - `verifyAndCheckout` (gitOps.ts, shared with the import): `fsck --strict`, the commit, the tree's size
 *     (`ls-tree -r -t -l`: ≤ `maxEntries` files and folders — a folder stored once but reused at many paths is
 *     checked out at every one —, ≤ `maxBlobBytes` of blobs) and its symbolic links (`checkTreeLinks`) before anything
 *     is checked out; the checkout (`git reset --hard`) watched like the clone: its own `.gitattributes` (ident, eol,
 *     working-tree-encoding) can write a file far larger than its blob, so past `maxCheckoutBytes` (allocated) or
 *     `maxEntries` + `CHECKOUT_EXTRA_INODES` new inodes git is stopped, and the folder is measured once more after it
 *     (`checkoutCaps`); then `.hlg`: a regular file ≤ `maxHlgBytes` that `parseHlgYaml` reads without an error;
 *   - `git remote remove origin` (no tracking ref: a template has no push target);
 *   - all of it within `budgetMs`; any failure removes the folder.
 *
 * Refusals are `ProjectError`s: 400 bad-request (the request), 409 not-a-project, 413 template-too-large, 422
 * template-invalid, 502 template-unavailable (any other clone failure), 503 (stopped: the supervisor shuts down),
 * 504 timeout, 507 full. Their messages go to the gateway's journal only; the user reads the gateway's own words.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isValidBranchName, isValidSlug } from '../../shared/cloudNames';
import { parseHlgYaml, serializeHlgYaml } from '../../shared/yaml';
import { atomicWrite, rmrf } from '../../server/fsutil';
import { Git } from '../../server/git';
import type { TemplateSource } from '../contracts';
import { gitBaseEnv, gitSafetyConfig } from '../job/job';
import { templateRepoProblem } from '../templateRepo';
import { gitErrorLine, runGit, type GitRunResult } from './gitExec';
import { streamGit, verifyAndCheckout } from './gitOps';
import { ProjectError } from './projectError';
import { walkUsage } from './usage';

export interface TemplateLimits {
  /** The whole `cloneTemplate`; each git gets what is left. */
  budgetMs: number;
  /** The folder while git downloads (watchdog), and count-objects' size + size-pack. */
  maxRepoBytes: number;
  /** count-objects: count + in-pack. */
  maxObjects: number;
  /** `ls-tree -r -t` entries of the commit: files and folders (each path a folder is checked out at). */
  maxEntries: number;
  /** The sum of the commit's blob sizes. */
  maxBlobBytes: number;
  /**
   * What the checkout may add to the folder (allocated bytes, measured by the watchdog and once after it): the files as
   * the template's own `.gitattributes` write them (ident, eol, working-tree-encoding can make one far larger than its
   * blob), the folders, the index.
   */
  maxCheckoutBytes: number;
  /** `.hlg`. */
  maxHlgBytes: number;
  /** How often the watchdog walks the folder during the clone. */
  watchIntervalMs: number;
}

/** The bounds of a template (spec §13.8); tests lower them. */
export const TEMPLATE_LIMITS: Readonly<TemplateLimits> = Object.freeze({
  budgetMs: 5 * 60_000,
  maxRepoBytes: 512 * 1024 * 1024,
  maxObjects: 200_000,
  maxEntries: 50_000,
  maxBlobBytes: 1024 * 1024 * 1024,
  maxCheckoutBytes: 1536 * 1024 * 1024,
  maxHlgBytes: 1024 * 1024,
  watchIntervalMs: 1000,
});

/** The inodes git itself may add during the checkout besides the tree's entries (the index, ORIG_HEAD, locks …). */
export const CHECKOUT_EXTRA_INODES = 32;

/** The caps of the checkout's watchdog: what the folder held before (`walkUsage`) plus what the checkout may add. */
export function checkoutCaps(before: { bytes: number; inodes: number }, limits: Pick<TemplateLimits, 'maxCheckoutBytes' | 'maxEntries'>): { maxBytes: number; maxInodes: number } {
  return { maxBytes: before.bytes + limits.maxCheckoutBytes, maxInodes: before.inodes + limits.maxEntries + CHECKOUT_EXTRA_INODES };
}

/** A watchdog over a folder (see `watchFolder`). */
export interface FolderWatch {
  /** Aborted past a cap, or when the outer signal aborts. */
  readonly signal: AbortSignal;
  /** The cap it went past, or null (also when the outer signal aborted it). */
  exceeded(): 'bytes' | 'inodes' | null;
  /** No more walks; a walk still running no longer counts. */
  stop(): void;
}

/**
 * Walk `folder` (`walkUsage`: allocated bytes, inodes) every `intervalMs`, one walk at a time, and abort `signal` once it
 * holds more than `maxBytes` or `maxInodes` — the git that runs with that signal is killed (its process group).
 */
export function watchFolder(folder: string, o: { maxBytes: number; maxInodes: number; intervalMs: number; signal?: AbortSignal }): FolderWatch {
  const ac = new AbortController();
  let over: 'bytes' | 'inodes' | null = null;
  let walking = false;
  let live = true;
  const onAbort = (): void => ac.abort();
  if (o.signal?.aborted) ac.abort();
  else o.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setInterval(() => {
    if (walking || !live || ac.signal.aborted) return;
    walking = true;
    void walkUsage(folder)
      .then((u) => {
        if (!live || ac.signal.aborted) return;
        const why = u.bytes > o.maxBytes ? 'bytes' : u.inodes > o.maxInodes ? 'inodes' : null;
        if (why) {
          over = why;
          ac.abort();
        }
      })
      .catch(() => undefined)
      .finally(() => (walking = false));
  }, o.intervalMs);
  timer.unref();
  return {
    signal: ac.signal,
    exceeded: () => over,
    stop: () => {
      live = false;
      clearInterval(timer);
      o.signal?.removeEventListener('abort', onAbort);
    },
  };
}

/** The hint of a refused symbolic link of a template. */
export const TEMPLATE_LINK_FIX = 'Links in a template must point to files inside it. Tell the administrator.';

/** The longest path record of `ls-tree` read (git's checkout refuses far shorter ones anyway). */
const MAX_TREE_RECORD = 64 * 1024;

/** The `-c` pairs of every git of a template clone (spec §13.8). */
export function templateGitConfig(insecureHttp: boolean): string[] {
  const pairs = [
    'core.askPass=',
    'fetch.fsckObjects=true',
    'transfer.bundleURI=false',
    'submodule.recurse=false',
    'core.protectNTFS=true',
    'core.protectHFS=true',
    'gc.auto=0',
    'maintenance.auto=false',
    'http.lowSpeedLimit=1024',
    'http.lowSpeedTime=60',
  ];
  return [...gitSafetyConfig(insecureHttp), ...pairs.flatMap((p) => ['-c', p])];
}

const tooLarge = (message: string) => new ProjectError(413, message, 'template-too-large');
const invalid = (message: string, hint?: string) => new ProjectError(422, message, 'template-invalid', hint);
const notAProject = (why: string) => new ProjectError(409, `the template is not a halugraph project (${why})`, 'not-a-project');
const stopped = () => new ProjectError(503, 'stopped: the workspace is shutting down');

/** A failed `git clone` → its refusal: a full disk 507, a check of the objects 422, anything else 502. */
export function classifyCloneFailure(stderr: string): ProjectError {
  if (/no space left on device|disk quota exceeded/i.test(stderr)) return new ProjectError(507, 'the workspace is full: the template does not fit', 'full');
  if (/fsck|index-pack failed/i.test(stderr)) return invalid(`the template is not valid: ${gitErrorLine(stderr)}`);
  return new ProjectError(502, `the template could not be fetched: ${gitErrorLine(stderr)}`, 'template-unavailable');
}

/** `git count-objects -v` → objects (loose + packed) and bytes (KiB × 1024); null when unreadable. *(M7, zip)* Also the `.zip` import's step 5. */
export function countObjects(stdout: string): { objects: number; bytes: number } | null {
  const v = new Map<string, number>();
  for (const line of stdout.split('\n')) {
    const m = /^([a-z-]+): (\d+)$/.exec(line.trim());
    if (m) v.set(m[1], Number(m[2]));
  }
  const need = ['count', 'size', 'in-pack', 'size-pack'];
  if (!need.every((k) => Number.isSafeInteger(v.get(k)))) return null;
  return { objects: v.get('count')! + v.get('in-pack')!, bytes: (v.get('size')! + v.get('size-pack')!) * 1024 };
}

/**
 * The size of a commit's tree from `git ls-tree -r -t -l -z --full-tree <sha>` (records `<mode> <type> <oid> <size>\t<path>\0`;
 * `-t`: every folder too, at every path it is checked out at — a tree object reused at many paths costs one object but
 * as many folders), streamed: past `maxEntries` files and folders or `maxBlobBytes` of blobs it throws 413 (git is stopped).
 * *(M7, zip)* Exported with plain limits for the `.zip` import's step 7 (HEAD's tree), which maps its 413 to
 * `zip-too-large` · `history-tree` and its 422 to `zip-invalid` · `history-objects` (the messages to the journal only).
 */
export async function checkTreeSize(repo: string, sha: string, o: { env: NodeJS.ProcessEnv; config: readonly string[]; timeoutMs: number; signal?: AbortSignal; limits: { maxEntries: number; maxBlobBytes: number } }): Promise<void> {
  let pending = Buffer.alloc(0);
  let entries = 0;
  let blobBytes = 0;
  const record = (rec: Buffer): void => {
    const tab = rec.indexOf(0x09);
    if (tab < 0) throw invalid('the template cannot be read: an unexpected tree listing');
    const [mode, type, oid, size] = rec.subarray(0, tab).toString('latin1').trim().split(/ +/);
    if (!mode || !type || !oid || size === undefined) throw invalid('the template cannot be read: an unexpected tree listing');
    entries++;
    if (entries > o.limits.maxEntries) throw tooLarge(`the template has more than ${o.limits.maxEntries} files and folders`);
    if (type === 'blob') {
      const n = Number(size);
      if (!Number.isSafeInteger(n) || n < 0) throw invalid('the template cannot be read: an unexpected tree listing');
      blobBytes += n;
      if (blobBytes > o.limits.maxBlobBytes) throw tooLarge(`the template's files are larger than ${o.limits.maxBlobBytes} bytes`);
    }
  };
  await streamGit([...o.config, 'ls-tree', '-r', '-t', '-l', '-z', '--full-tree', sha], { cwd: repo, env: o.env, timeoutMs: o.timeoutMs, signal: o.signal }, null, (chunk) => {
    let buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    for (let nul = buf.indexOf(0); nul >= 0; nul = buf.indexOf(0)) {
      record(buf.subarray(0, nul));
      buf = buf.subarray(nul + 1);
    }
    if (buf.length > MAX_TREE_RECORD) throw invalid('the template cannot be read: a path is too long');
    pending = Buffer.from(buf);
  });
  if (pending.length > 0) throw invalid('the template cannot be read: an unexpected tree listing');
}

/**
 * Run the checkout of `dest` under a watchdog (`checkoutCaps` over what the folder holds before it; the template's own
 * `.gitattributes` decide how large its files are written) and measure the folder once more after it: past a cap → 413.
 */
export async function watchedCheckout(dest: string, limits: TemplateLimits, checkout: (signal: AbortSignal) => Promise<GitRunResult>, signal: AbortSignal | undefined): Promise<GitRunResult> {
  const caps = checkoutCaps(await walkUsage(dest), limits);
  const tooBig = (why: 'bytes' | 'inodes', during: boolean): ProjectError => {
    const stoppedWhile = during ? ' (stopped while checking out)' : '';
    return tooLarge(why === 'bytes' ? `the template's checkout is larger than ${limits.maxCheckoutBytes} bytes${stoppedWhile}` : `the template's checkout makes more than ${limits.maxEntries} files and folders${stoppedWhile}`);
  };
  const watch = watchFolder(dest, { ...caps, intervalMs: limits.watchIntervalMs, signal });
  let r: GitRunResult;
  try {
    r = await checkout(watch.signal);
  } catch (err) {
    const why = watch.exceeded();
    if (why) throw tooBig(why, true);
    throw err;
  } finally {
    watch.stop();
  }
  const why = watch.exceeded();
  if (why) throw tooBig(why, true);
  // git finished between two walks: what it wrote counts all the same
  const after = await walkUsage(dest);
  if (after.bytes > caps.maxBytes) throw tooBig('bytes', false);
  if (after.inodes > caps.maxInodes) throw tooBig('inodes', false);
  return r;
}

/**
 * Clone the template `source` into `dest` (which must not exist; its parent must), check it (see the module header)
 * and remove `origin`. → the commit and its branch. On any failure `dest` is removed.
 */
export async function cloneTemplate(o: { source: TemplateSource; dest: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; limits?: Partial<TemplateLimits> }): Promise<{ sha: string; branch: string }> {
  const limits: TemplateLimits = { ...TEMPLATE_LIMITS, ...o.limits };
  const { source, dest } = o;
  if (typeof source?.id !== 'string' || !isValidSlug(source.id)) throw new ProjectError(400, 'invalid template id', 'bad-request');
  const insecureHttp = source.insecureHttp === true;
  const urlProblem = typeof source.url === 'string' ? templateRepoProblem(source.url, { allowHttp: insecureHttp }) : 'is missing';
  if (urlProblem) throw new ProjectError(400, `the template's repository ${urlProblem}`, 'bad-request');
  if (source.branch !== undefined && (typeof source.branch !== 'string' || !isValidBranchName(source.branch))) throw new ProjectError(400, 'invalid branch name', 'bad-request');
  if (o.signal?.aborted) throw stopped();
  // never removes what it did not make
  if (await fsp.lstat(dest).then(() => true, () => false)) throw new ProjectError(500, 'the staging folder exists already');

  const started = performance.now();
  const left = (): number => limits.budgetMs - (performance.now() - started);
  const timeout = () => new ProjectError(504, `downloading the template took longer than ${Math.round(limits.budgetMs / 1000)} s`, 'timeout');
  const env = gitBaseEnv(o.env ?? process.env);
  const config = templateGitConfig(insecureHttp);
  /** A git in `dest` within the budget; stopped or timed out → 503 / 504. */
  const run = async (args: readonly string[]): Promise<GitRunResult> => {
    if (left() <= 0) throw timeout();
    const r = await runGit([...config, ...args], { cwd: dest, env, timeoutMs: Math.max(1, left()), signal: o.signal });
    if (r.aborted) throw stopped();
    if (r.timedOut) throw timeout();
    return r;
  };

  try {
    // 1. the clone, watched: past maxRepoBytes git is stopped while it downloads
    const watch = watchFolder(dest, { maxBytes: limits.maxRepoBytes, maxInodes: Infinity, intervalMs: limits.watchIntervalMs, signal: o.signal });
    let clone: GitRunResult;
    try {
      const branchArgs = source.branch !== undefined ? ['--branch', source.branch] : [];
      clone = await runGit([...config, 'clone', '--quiet', '--no-checkout', '--single-branch', '--no-tags', ...branchArgs, '--', source.url, dest], {
        cwd: path.dirname(dest),
        env,
        timeoutMs: Math.max(1, left()),
        signal: watch.signal,
      });
    } finally {
      watch.stop();
    }
    if (watch.exceeded()) throw tooLarge(`the template is larger than ${limits.maxRepoBytes} bytes (stopped while downloading)`);
    if (o.signal?.aborted) throw stopped();
    if (clone.timedOut) throw timeout();
    if (clone.code !== 0) throw classifyCloneFailure(clone.stderr);

    // 2. a branch halugraph can use; the repository's size
    const head = await run(['symbolic-ref', '--quiet', 'HEAD']);
    const ref = head.stdout.trim();
    if (head.code !== 0 || !ref.startsWith('refs/heads/')) throw invalid('the template is not on a branch');
    const branch = ref.slice('refs/heads/'.length);
    if (!isValidBranchName(branch)) throw invalid("the template's branch has a name halugraph cannot use");
    const co = await run(['count-objects', '-v']);
    const counted = co.code === 0 ? countObjects(co.stdout) : null;
    if (!counted) throw invalid('the template cannot be read: git count-objects failed');
    if (counted.objects > limits.maxObjects) throw tooLarge(`the template has more than ${limits.maxObjects} objects`);
    if (counted.bytes > limits.maxRepoBytes) throw tooLarge(`the template is larger than ${limits.maxRepoBytes} bytes`);

    // 3.–5. fsck, the commit, the tree's size and links, the checkout (watched), a regular .hlg (shared with the import)
    const sha = await verifyAndCheckout({
      dest,
      env,
      timeoutMs: left,
      config,
      what: 'the template',
      noCommit: 'the template has no commit',
      invalid,
      notAProject: () => notAProject('no .hlg file at its root'),
      linkFix: TEMPLATE_LINK_FIX,
      signal: o.signal,
      stopped: (r) => (r.aborted ? stopped() : timeout()),
      beforeCheckout: (commit) => checkTreeSize(dest, commit, { env, config, timeoutMs: Math.max(1, left()), signal: o.signal, limits }),
      watchCheckout: (checkout) => watchedCheckout(dest, limits, checkout, o.signal),
    });
    const hlgFile = path.join(dest, '.hlg');
    const st = await fsp.lstat(hlgFile);
    if (!st.isFile()) throw notAProject('no .hlg file at its root');
    if (st.size > limits.maxHlgBytes) throw notAProject(`its .hlg is larger than ${limits.maxHlgBytes} bytes`);
    const errors = parseHlgYaml(await fsp.readFile(hlgFile, 'utf8')).diagnostics.filter((d) => d.severity === 'error');
    if (errors.length > 0) throw notAProject(`its .hlg cannot be read: ${errors[0].message.slice(0, 200)}`);

    // 6. no remote: the first Push asks where to send it
    const remove = await run(['remote', 'remove', 'origin']);
    if (remove.code !== 0) throw new ProjectError(500, `git remote remove failed: ${gitErrorLine(remove.stderr)}`);
    return { sha, branch };
  } catch (err) {
    await rmrf(dest).catch(() => undefined);
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOSPC' || code === 'EDQUOT') throw new ProjectError(507, 'the workspace is full: the template does not fit', 'full');
    // a step cut short by the end of the budget (a listing's own timer) is a timeout, whatever it reported
    if (err instanceof ProjectError && (err.status === 400 || err.status === 422) && left() <= 0) throw timeout();
    if (err instanceof ProjectError && err.status === 400) throw invalid(err.message, err.hint);
    throw err;
  }
}

/**
 * The dialog's title and description into the cloned `.hlg` (spec §13.8): `name` ← the title trimmed, else the slug
 * (as for an empty project); `description` ← the dialog's when it is not blank, else the template's; every other key
 * stays. Only when that changes something is the file rewritten (`serializeHlgYaml`: the template's comments go) and
 * committed alone — "halugraph: new project <slug> from the template <id>" — with the identity of an empty project's
 * first commit (`env`: the workspace's HOME and its ~/.gitconfig; else halugraph <halugraph@localhost>), hooks off.
 */
export async function applyTemplateHlg(root: string, o: { slug: string; templateId: string; name?: string; description?: string; env?: NodeJS.ProcessEnv }): Promise<{ commit: string | null }> {
  const file = path.join(root, '.hlg');
  const parsed = parseHlgYaml(await fsp.readFile(file, 'utf8'));
  const name = o.name?.trim() || o.slug;
  const description = o.description?.trim() ? o.description : parsed.value.description;
  if (parsed.value.name === name && parsed.value.description === description) return { commit: null };
  await atomicWrite(file, serializeHlgYaml({ ...parsed.value, name, description }));
  const git = new Git(root, { env: { ...(o.env ?? process.env), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null' } });
  return { commit: await git.commitPaths(`halugraph: new project ${o.slug} from the template ${o.templateId}`, ['.hlg']) };
}
