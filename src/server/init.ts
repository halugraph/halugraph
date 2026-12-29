/**
 * Project initialization (spec §2): seed `templates/project` into a folder, then put it under git.
 *
 * Git policy:
 *  - folder not inside any git work tree → `git init` + initial commit;
 *  - folder inside a work tree whose ignore rules exclude it (e.g. a `$HOME` dotfiles repository that
 *    ignores `*`) → treated like "not inside": own `git init` + initial commit (git would refuse to add
 *    anything there, so saves could never be committed otherwise);
 *  - folder is the top level of an existing repository → a commit in that repository of exactly the
 *    files this call created (plus `.gitignore` when rules were added) — the user's pending edits,
 *    untracked files and staged changes are left as they are (Git.commitPaths);
 *  - folder nested inside a larger repository → no nested repository and no commit (the user's
 *    repository is left alone; later saves commit only the project folder, see git.ts).
 * The initial commit is only made when this call created files or the repository (re-running init on
 * a complete project makes no commit; re-running it on one missing template files commits just those).
 *
 * *(tracked prompts, spec §6.7)* When one call creates the project (`.hlg`) and its repository, it stores the
 * conversation: `halugraph.conversation=on` in that repository's git config, unless a value is there. In a repository
 * that was there before (it may be public) init sets nothing, and the UI asks.
 *
 * `.gitignore`: the rules spec §2 requires (`REQUIRED_GITIGNORE`) that the file lacks are appended —
 * typically when the folder already had its own `.gitignore` (so the template's was skipped) — so saves
 * never commit runtime files, `node_modules/`, build outputs or *(plugins)* Claude Code's personal files. The user's
 * own lines stay untouched.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HALUGRAPH_VERSION } from '../shared/version';
import { parseHlgYaml, serializeHlgYaml } from '../shared/yaml';
import { atomicWrite } from './fsutil';
import { Git, type GitOptions } from './git';
import { StoreError, HLG_FILE, findTemplatesDir, sameFolder } from './paths';
import { EXECUTABLE_DIR, materializeTemplate } from './templates';

const GITIGNORE = '.gitignore';
export const INIT_COMMIT_MESSAGE = 'halugraph: initialize project';
/**
 * Ignore rules every project's `.gitignore` must contain (spec §2), in order. *(plugins)* The last two are Claude
 * Code's personal files for one project — its local settings (the user's "don't ask again" answers, `--scope local`
 * plugin choices) and the user's own notes: git's global excludes cover the first only when `core.excludesFile` is
 * git's default, and a tracked local settings file would be repository content to Claude Code.
 */
export const REQUIRED_GITIGNORE: readonly string[] = [
  'node_modules/',
  'util/*.sock',
  'util/instance.json',
  'agents/tmp/*',
  '!agents/tmp/README.md',
  'agents/compiles/build/',
  'agents/compiles/node_modules/',
  '.claude/settings.local.json',
  'CLAUDE.local.md',
];
/** Name used when neither an explicit name nor a folder name is available (e.g. root "/"). */
const FALLBACK_PROJECT_NAME = 'halugraph-project';

export interface InitOptions {
  /** Project name (default: the folder name). */
  name?: string;
  /** What the user is building (default ""). */
  description?: string;
  /** Creation time written to `.hlg` (default: now). */
  now?: Date;
  /** Template folder (default: findTemplatesDir()). */
  templateDir?: string;
  /** Options for the Git wrapper (binary, env — tests use this). */
  git?: GitOptions;
}

export interface InitResult {
  /** Absolute project root. */
  root: string;
  /** Project-relative files seeded from the template. */
  created: string[];
  /** Project-relative files that already existed and were left alone. */
  skipped: string[];
  /** Sha of the initial commit, or null (nothing to commit / nested in a parent repository). */
  commit: string | null;
  /** True when this call ran `git init`. */
  gitInitialized: boolean;
}

/** Collapse line breaks (and the whitespace around them) to single spaces and trim. */
export function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

/** True when `root/.hlg` exists and is a file. */
export async function isProject(root: string): Promise<boolean> {
  try {
    return (await fsp.stat(path.join(root, HLG_FILE))).isFile();
  } catch {
    return false;
  }
}


/**
 * Initialize (or complete) a project at `root`: create the folder, seed missing template files
 * (never overwriting), fix up `.hlg` if placeholder substitution could not express the values, and
 * commit per the git policy in the module header. Throws StoreError 500 when git is not installed
 * (before touching anything) and 400 when `root` is a file.
 */
export async function initProject(root: string, opts: InitOptions = {}): Promise<InitResult> {
  const abs = path.resolve(root);
  const st = await fsp.stat(abs).catch(() => null);
  if (st && !st.isDirectory()) {
    throw new StoreError(400, `${abs} is not a folder`, 'Give halugraph a folder path (it is created when missing).');
  }
  const git = new Git(abs, opts.git);
  if (!(await git.isAvailable())) {
    throw new StoreError(500, 'git is not installed (or not on PATH)', 'halugraph commits every save with git. Install git (https://git-scm.com/downloads) and try again.');
  }
  const templateDir = opts.templateDir ?? findTemplatesDir();
  await fsp.mkdir(abs, { recursive: true });

  const name = oneLine(opts.name ?? '') || path.basename(abs) || FALLBACK_PROJECT_NAME;
  const description = oneLine(opts.description ?? '');
  const created = (opts.now ?? new Date()).toISOString();
  const result = await materializeTemplate(templateDir, abs, {
    PROJECT_NAME: name,
    PROJECT_DESCRIPTION: description,
    HALUGRAPH_VERSION,
    CREATED: created,
  });
  if (result.created.includes(HLG_FILE)) await repairHlg(path.join(abs, HLG_FILE), { name, description, created });
  const amendedGitignore = await ensureGitignoreRules(path.join(abs, GITIGNORE));

  const toplevel = await git.toplevel();
  let gitInitialized = false;
  let commit: string | null = null;
  // the launchers stay executable in the repository even where the file system has no executable bit
  // (Windows: git's core.fileMode=false would record them as 100644)
  const executable = result.created.filter((f) => f.startsWith(EXECUTABLE_DIR));
  if (toplevel === null || (!sameFolder(toplevel, abs) && (await git.isIgnored()))) {
    await git.init();
    gitInitialized = true;
    commit = await git.commitAll(INIT_COMMIT_MESSAGE, { executable });
    if (result.created.includes(HLG_FILE)) await storeConversation(git);
  } else if (sameFolder(toplevel, abs) && (result.created.length > 0 || amendedGitignore)) {
    // the user's repository: commit what init created (and the .gitignore rules it added), nothing else
    commit = await git.commitPaths(INIT_COMMIT_MESSAGE, amendedGitignore ? [...result.created, GITIGNORE] : result.created, { executable });
  }
  return { root: abs, created: result.created, skipped: result.skipped, commit, gitInitialized };
}

/** A failure leaves the choice open: the UI then asks. */
async function storeConversation(git: Git): Promise<void> {
  try {
    if ((await git.conversationChoice()) === null) await git.setConversationChoice('on');
  } catch {
    // unset
  }
}

/**
 * Append the REQUIRED_GITIGNORE rules missing from an existing `.gitignore` (compared line by line,
 * trimmed), under a short comment. Returns whether the file changed. A `.gitignore` that is not a
 * regular file is left alone.
 */
export async function ensureGitignoreRules(file: string): Promise<boolean> {
  const st = await fsp.stat(file).catch(() => null);
  if (!st?.isFile()) return false;
  const text = await fsp.readFile(file, 'utf8');
  const present = new Set(text.split(/\r?\n/).map((line) => line.trim()));
  const missing = REQUIRED_GITIGNORE.filter((rule) => !present.has(rule));
  if (missing.length === 0) return false;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const separator = text === '' || text.endsWith('\n') ? '' : eol;
  const block = ["# halugraph: runtime files, dependencies, build outputs and Claude Code's personal files (added by halugraph init)", ...missing].join(eol);
  await atomicWrite(file, `${text}${separator}${text === '' ? '' : eol}${block}${eol}`);
  return true;
}

/** Rewrite a freshly seeded `.hlg` with the serializer when it does not read back as intended. */
async function repairHlg(file: string, want: { name: string; description: string; created: string }): Promise<void> {
  const text = await fsp.readFile(file, 'utf8');
  const parsed = parseHlgYaml(text);
  const hlg = parsed.value;
  const ok = !parsed.diagnostics.some((d) => d.severity === 'error') && hlg.name === want.name && hlg.description === want.description;
  if (ok) return;
  await atomicWrite(
    file,
    serializeHlgYaml({
      ...hlg,
      halugraph: HALUGRAPH_VERSION,
      name: want.name,
      description: want.description,
      main: hlg.main || 'main',
      created: want.created,
    }),
  );
}
