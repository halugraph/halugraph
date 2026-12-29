/**
 * *(M7, zip; spec §13.15 What the user reads, Warnings, Download .zip)* The gateway's sentences for project archives:
 * a structured refusal of the workspace (`ZipRefusalInfo`, checked by `asZipRefusal`) or one of the gateway's own
 * codes → `{message, hint?}`; a structured warning (`ZipWarning`) → one sentence; the download dialog's texts for a
 * history that cannot go in and for a path left out.
 *
 * The sentence is chosen by `code` + `rule` only. What a workspace sends besides — paths, targets, a reason — is
 * untrusted: a path, target or name is escaped (`escapeSitePath`: control, format, bidi and separator characters as
 * `\u{…}`, cut at 200) and set between the isolates U+2068 … U+2069 (`zipSpan`), which an escaped text can never hold
 * (they are format characters), so the dashboard can set each as one monospace span (`zipTextParts`) and a plain-text
 * reader sees it isolated from the sentence's direction. A `reason` is shown only when it is one of a fixed list (the
 * history-size keys, `ZIP_HISTORY_SIZE_REASONS`; the sentences `checkTreeLinks` gives, `zipKnownLinkReason`); anything
 * else is left out. An unknown rule reads "the .zip did not pass halugraph's checks".
 *
 * Pure: no Node or DOM dependencies, no clock. Not exported from index.ts (like zipRules.ts).
 */
import { escapeSitePath } from './sitePaths';
import { MAX_LINK_HOPS, MAX_LINK_TARGET_BYTES, MAX_NAME_BYTES } from './treeLinks';
import { ZIP_DOWNLOAD_LIMITS, MAX_ZIP_UPLOAD_MB, zipMiB, type ZipHistoryProblem, type ZipRefusalInfo, type ZipSkipReason, type ZipWarning } from './zipRules';

/** FIRST STRONG ISOLATE: opens a path in a sentence. */
export const ZIP_SPAN_OPEN = '\u2068';
/** POP DIRECTIONAL ISOLATE: closes it. */
export const ZIP_SPAN_CLOSE = '\u2069';

/** A path, target or name as a sentence holds it: escaped (`escapeSitePath`, ≤ 200 characters) and isolated. */
export function zipSpan(raw: string): string {
  return `${ZIP_SPAN_OPEN}${escapeSitePath(raw)}${ZIP_SPAN_CLOSE}`;
}

/** A sentence in plain parts and span parts (`code: true`: show monospace); the isolates themselves are dropped. */
export function zipTextParts(s: string): { text: string; code: boolean }[] {
  const out: { text: string; code: boolean }[] = [];
  let cur = '';
  let inSpan = false;
  const flush = () => {
    if (cur !== '') out.push({ text: cur, code: inSpan });
    cur = '';
  };
  for (const ch of s) {
    if (ch === ZIP_SPAN_OPEN) {
      flush();
      inSpan = true;
    } else if (ch === ZIP_SPAN_CLOSE) {
      flush();
      inSpan = false;
    } else cur += ch;
  }
  flush();
  return out;
}

export interface ZipSentence {
  message: string;
  hint?: string;
}

/** *(brands, spec §13.18)* A sentence of this file in a site's words (`say`), what stands between the isolates left alone. */
export function sayZip(say: (text: string) => string, sentence: string): string {
  return sentence.replace(/\u2068[^\u2069]*\u2069|[^\u2068]+/g, (part) => (part.startsWith(ZIP_SPAN_OPEN) ? part : say(part)));
}

/** What every refusal without a sentence of its own reads. */
export const ZIP_GENERIC_REFUSAL = "the .zip did not pass halugraph's checks";

/** `1234567` → `"1 234 567"` (the spec writes "200 000"). */
function grouped(n: number): string {
  return String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

const TOO_LARGE_HINT = 'Leave out node_modules, builds and other generated folders — Download .zip does. Larger projects: push them to GitHub and use New project from GitHub.';
const HISTORY_HINT = 'Remove the .git folder from the .zip to import the files without their history.';
const HISTORY_INVALID_HINT = 'Remove the .git folder from the .zip to import the files without their history, or push the repository to GitHub and use New project from GitHub.';
const DAMAGED_HINT = 'Make the .zip again.';

/**
 * The parenthesis of `zip-too-large` · `history-size` / `history-tree`, by the workspace's `reason` key (spec §13.15:
 * `object`, `total`, `objects`, `packed`, `packs`, `memory`, `tree`). Any other reason: no parenthesis.
 */
export const ZIP_HISTORY_SIZE_REASONS = Object.freeze({
  object: 'an object over 1 GB',
  total: 'over 4 GB of objects',
  objects: 'more than 200 000 objects',
  packed: 'over 512 MB packed',
  packs: 'more than 256 packs',
  memory: 'more memory than an import may use',
  tree: 'its last commit has more than 50 000 files or 1 GB',
});

/** The sentences `checkTreeLinks` (src/shared/treeLinks.ts) gives a refused link: the only reasons a link sentence shows. */
const LINK_REASONS: ReadonlySet<string> = new Set([
  'its target is empty',
  'its target is not a path (it holds a NUL byte)',
  `its target is longer than ${MAX_LINK_TARGET_BYTES} bytes`,
  `its target has a part longer than ${MAX_NAME_BYTES} bytes, which Linux and macOS cannot look up`,
  `its name has a part longer than ${MAX_NAME_BYTES} bytes, which Linux and macOS cannot create`,
  'its target is an absolute path',
  'its target holds a backslash (a folder separator on Windows, part of a name elsewhere)',
  'its name holds a backslash (a folder separator on Windows)',
  'its target names a stream or a drive (":"), which Windows reads as another file',
  'its target names a Windows short name (8.3, like GIT~1), which may be another file',
  'another link has the same name apart from letter case or Unicode form, and a case-insensitive file system keeps only one of them',
  'the project folder, or a folder above it, is this link',
  'it points outside the project',
  'it leads through a link that is refused',
  'it is part of a loop of links',
  `it leads through more than ${MAX_LINK_HOPS} links`,
]);
/** Why a whole tree's links are refused (`TreeLinkCheck.refused`). */
const LINKS_REFUSED = [/^the tree has more than \d{1,9} symbolic links$/, /^checking where the tree's symbolic links lead takes more than \d{1,12} steps$/];

/** Whether a link refusal's `reason` is one `checkTreeLinks` gives (else the sentence leaves it out). */
export function zipKnownLinkReason(reason: string | undefined): boolean {
  if (typeof reason !== 'string') return false;
  return LINK_REASONS.has(reason) || LINKS_REFUSED.some((re) => re.test(reason));
}

const NAME_WHY: Record<string, string> = {
  'name-absolute': 'an absolute path',
  'name-dots': 'it leaves its folder',
  'name-backslash': 'a backslash',
  'name-control': 'a control character',
  'name-empty': 'an empty part',
  'name-long': 'too long',
  'name-git': "it names git's own folder",
  'name-encoding': 'not valid UTF-8',
};

const DAMAGE_WHY: Record<string, string> = {
  'header-mismatch': 'its sizes do not match',
  overlap: 'its entries overlap',
  'size-mismatch': 'its sizes do not match',
  crc: 'its checksum does not match',
  truncated: 'it ends too early',
};

/** `history-*` of `zip-invalid`: what follows "the history in the .zip cannot be used: ". */
function historyWhy(rule: string, info: ZipRefusalInfo): string | null {
  switch (rule) {
    case 'history-head':
      return 'HEAD names no branch or commit';
    case 'history-ref':
      return info.path !== undefined ? `${zipSpan(info.path)} is not a valid reference` : 'a reference is not valid';
    case 'history-shallow':
      return 'it is a shallow clone';
    case 'history-alternates':
      return 'it borrows objects from another repository';
    case 'history-sha256':
      return 'it uses SHA-256 object names';
    case 'history-reftable':
      return 'it uses the reftable format';
    case 'history-partial':
      return 'it is a partial clone';
    case 'history-objects':
      return 'objects are missing or damaged';
    case 'history-worktree':
      return 'it belongs to a worktree or a submodule';
    case 'history-link':
      return 'its last commit has a symbolic link that leaves the project';
    case 'history-path':
      return 'its last commit has a path git refuses';
    default:
      return null;
  }
}

const path = (info: ZipRefusalInfo, fallback: string) => (info.path !== undefined ? zipSpan(info.path) : fallback);

/**
 * A structured refusal → the gateway's sentence and hint (spec §13.15 What the user reads). `o.file` / `o.slug`: the
 * upload's file name and the project name (for the sentences shared with a template).
 */
export function zipRefusalText(info: ZipRefusalInfo, o: { file?: string; slug?: string }): ZipSentence {
  const rule: string = info.rule;
  switch (info.code) {
    case 'zip-too-large':
      switch (rule) {
        case 'upload-bytes': {
          const limit = isCount(info.limit) ? zipMiB(info.limit) : String(MAX_ZIP_UPLOAD_MB);
          const size = isCount(info.count) ? `is ${zipMiB(info.count)} MB` : 'is too large';
          return { message: `the file ${size}; an upload can be at most ${limit} MB`, hint: TOO_LARGE_HINT };
        }
        case 'entries':
          return { message: `the .zip holds more than ${grouped(isCount(info.limit) ? info.limit : 50_000)} files and folders`, hint: TOO_LARGE_HINT };
        case 'uncompressed-bytes':
          return { message: 'the .zip unpacks to more than 1 GB', hint: TOO_LARGE_HINT };
        case 'central-directory':
          return { message: "the .zip's table of contents is too large", hint: TOO_LARGE_HINT };
        case 'history-size':
        case 'history-tree': {
          const key = info.reason ?? (rule === 'history-tree' ? 'tree' : '');
          const why = Object.prototype.hasOwnProperty.call(ZIP_HISTORY_SIZE_REASONS, key) ? ZIP_HISTORY_SIZE_REASONS[key as keyof typeof ZIP_HISTORY_SIZE_REASONS] : null;
          return { message: `the history in the .zip is larger than halugraph accepts${why ? ` (${why})` : ''}`, hint: HISTORY_HINT };
        }
        case 'download-entries':
        case 'download-bytes':
          return { message: `the project is larger than a download holds (at most ${grouped(ZIP_DOWNLOAD_LIMITS.entries)} files and 2 GB)` };
        case 'git-metadata':
          return { message: "the project's git metadata (references, index and logs) is too large to download with its history", hint: 'Download it without history.' };
        default:
          return { message: ZIP_GENERIC_REFUSAL };
      }
    case 'zip-invalid': {
      if (rule === 'not-a-zip' || rule === 'structure') return { message: 'the file is not a .zip halugraph can read', hint: 'Make the .zip again (Download .zip, or your system\'s "Compress").' };
      if (rule === 'encrypted') return { message: `the .zip is password-protected${info.path !== undefined ? ` (${zipSpan(info.path)})` : ''}`, hint: 'Make it again without a password.' };
      if (rule === 'method') return { message: `${path(info, 'a file')} is compressed in a way halugraph does not read`, hint: 'Use ordinary (deflate) compression.' };
      if (rule in DAMAGE_WHY) return { message: `the .zip is damaged${info.path !== undefined ? ` at ${zipSpan(info.path)}` : ''} (${DAMAGE_WHY[rule]})`, hint: DAMAGED_HINT };
      if (rule in NAME_WHY) return { message: `the .zip holds a path halugraph does not unpack: ${path(info, 'a path')} (${NAME_WHY[rule]})` };
      if (rule === 'duplicate') return { message: `the .zip holds ${path(info, 'a path')} twice` };
      if (rule === 'unicode-duplicate') return { message: `${path(info, 'a name')} and ${info.path2 !== undefined ? zipSpan(info.path2) : 'another'} are the same name in two Unicode forms` };
      if (rule === 'type-conflict') return { message: `${path(info, 'a path')} is both a file and a folder` };
      if (rule === 'entry-type') return { message: `${path(info, 'a path')} is marked as a folder and a file` };
      if (rule === 'special-file') return { message: `${path(info, 'a file')} is a device, pipe or socket` };
      if (rule === 'link' || rule === 'links') {
        const reason = zipKnownLinkReason(info.reason) ? ` (${info.reason})` : '';
        if (rule === 'links') return { message: `the .zip has a symbolic link halugraph does not unpack: its symbolic links cannot be checked${reason}`, hint: 'Links in a project must point to files inside it.' };
        const target = info.target !== undefined ? ` → ${zipSpan(info.target)}` : '';
        const more = isCount(info.count) && info.count > 1 ? ` and ${grouped(info.count - 1)} more` : '';
        return { message: `the .zip has a symbolic link halugraph does not unpack: ${path(info, 'a link')}${target}${reason}${more}`, hint: 'Links in a project must point to files inside it.' };
      }
      if (rule === 'nested-git') return { message: `the .zip holds a git repository inside the project: ${path(info, 'a folder')}`, hint: 'Remove that .git folder from the .zip.' };
      const why = historyWhy(rule, info);
      if (why !== null) return { message: `the history in the .zip cannot be used: ${why}`, hint: HISTORY_INVALID_HINT };
      return { message: ZIP_GENERIC_REFUSAL };
    }
    case 'not-a-project':
      if (rule === 'no-hlg' || rule === 'several-roots') {
        return { message: 'the .zip holds no halugraph project (there is no .hlg file at its top or in its one top-level folder)', hint: 'A halugraph project has a .hlg file at its top.' };
      }
      if (rule === 'hlg-invalid') return { message: "the .zip's .hlg file cannot be read", hint: 'Open the project with halugraph on your computer to see why.' };
      return { message: ZIP_GENERIC_REFUSAL };
    case 'history-unavailable':
      return rule in ZIP_HISTORY_PROBLEM_TEXT ? { message: ZIP_HISTORY_PROBLEM_TEXT[rule as ZipHistoryProblem], hint: 'Download it without history.' } : { message: ZIP_GENERIC_REFUSAL };
    default:
      void o;
      return { message: ZIP_GENERIC_REFUSAL };
  }
}

/**
 * A failure that is not a structured refusal (spec §13.15 What the user reads: `upload-missing`, `upload-failed`,
 * `timeout`, `outdated`; `exists`, `full`, `busy`, `cancelled`, `failed` as for a template). Any other code reads as
 * `failed`.
 */
export function zipErrorText(code: string, o: { file?: string; slug?: string }): ZipSentence {
  switch (code) {
    case 'upload-missing':
      return { message: 'the .zip did not arrive', hint: 'Try again, and keep the page open until the upload is done.' };
    case 'upload-failed':
      return {
        message: 'the upload broke off (or ended before the size the dashboard announced)',
        hint: 'Try again. An upload must finish within 15 minutes: on a slow connection, make the .zip smaller (without node_modules or builds).',
      };
    case 'timeout':
      return { message: 'unpacking the .zip took too long', hint: 'Try again later, or with a smaller .zip.' };
    case 'outdated':
      return { message: 'your workspace runs an older halugraph that cannot unpack a .zip', hint: 'Restart your workspace in the dashboard, then try again.' };
    case 'exists':
      return { message: o.slug !== undefined ? `a project named ${o.slug} already exists` : 'a project with that name already exists' };
    case 'full':
      return { message: 'your workspace is full' };
    case 'busy':
      return { message: 'another new project from a template or a .zip is still being made — wait for it to finish' };
    case 'cancelled':
      return { message: 'the new project was cancelled: your workspace was stopped' };
    default:
      return { message: 'the project could not be created' };
  }
}

const WINDOWS_WHY: Record<string, string> = {
  reserved: 'a reserved device name',
  trailing: 'it ends with a dot or a space',
  character: 'it holds a character Windows does not allow',
};

const AGENT_NOTE_PATHS = 5;

/** A warning of an upload → the gateway's sentence (spec §13.15 Warnings). */
export function zipWarningText(w: ZipWarning): string {
  const n = isCount(w.count) ? w.count : null;
  switch (w.rule) {
    case 'agent-files': {
      const paths = (w.paths ?? []).slice(0, AGENT_NOTE_PATHS);
      const total = Math.max(n ?? 0, (w.paths ?? []).length);
      const more = total > paths.length ? `, and ${grouped(total - paths.length)} more` : '';
      const list = paths.length > 0 ? `: ${paths.map(zipSpan).join(', ')}${more}` : '';
      return `${grouped(total)} agent ${total === 1 ? 'file differs' : 'files differ'} from halugraph's own${list}. They decide what your agent may run without asking. Start an agent in this project only if you trust where the .zip came from.`;
    }
    case 'case-collision':
      return `${w.path !== undefined ? zipSpan(w.path) : 'Two names'}${w.path2 !== undefined ? ` and ${zipSpan(w.path2)}` : ''} differ only in letter case: on Windows and macOS only one of them can exist.`;
    case 'windows-name': {
      const why = w.why !== undefined ? WINDOWS_WHY[w.why] : undefined;
      return `${w.path !== undefined ? zipSpan(w.path) : 'A name'} cannot be stored on Windows${why ? ` (${why})` : ''}.`;
    }
    case 'name-codepage':
      return `${grouped(n ?? 1)} names in the .zip are not UTF-8 and were read as the old DOS code page: names with non-Latin letters may be garbled. Make the .zip with 7-Zip or halugraph's Download .zip to keep them.`;
    case 'refs-dropped':
      return `${grouped(n ?? 1)} references were left out: remote-tracking branches, notes and other references that are not branches or tags.`;
    case 'ignored-skipped':
      return `${grouped(n ?? 1)} files the .zip's .gitignore ignores (or under node_modules) were not unpacked: halugraph never unpacks ignored files — reinstall dependencies with npm.`;
    case 'history-empty':
      return "The .zip's .git folder holds no commit: the files were imported as a new history.";
    default:
      return 'The .zip has a warning halugraph cannot describe.';
  }
}

/** Lines the operation's `warnings` holds at most. */
const MAX_WARNING_LINES = 20;

/**
 * An upload's warnings → the operation's `warnings` (spec §13.15: `agent-files` first, the rest in the workspace's
 * order; at most 20 lines, the 20th "and N more warnings." when there are more). `total`: how many valid warnings the
 * workspace sent, when more than the list (it sends at most 20).
 */
export function zipWarningsText(ws: readonly ZipWarning[], total = ws.length): string[] {
  const ordered = [...ws.filter((w) => w.rule === 'agent-files'), ...ws.filter((w) => w.rule !== 'agent-files')];
  const all = Math.max(total, ordered.length);
  if (all <= MAX_WARNING_LINES) return ordered.map(zipWarningText);
  const shown = ordered.slice(0, MAX_WARNING_LINES - 1).map(zipWarningText);
  return [...shown, `and ${grouped(all - shown.length)} more warnings.`];
}

/** The download dialog's helper when the history cannot go in (spec §13.15 Download .zip; `historyProblem`). */
export const ZIP_HISTORY_PROBLEM_TEXT: Readonly<Record<ZipHistoryProblem, string>> = Object.freeze({
  'no-git': 'This project has no git repository.',
  nested: 'This project is part of a larger repository; its history cannot be taken on its own.',
  gitfile: "This project's history is stored outside its folder (a worktree or a submodule).",
  alternates: "This project's repository borrows objects from another repository.",
  outside: "This project's .git folder is a link.",
  reftable: "This project's repository uses the reftable format, which halugraph cannot pack yet.",
  'git-metadata': "This project's git metadata (references, index and logs) is too large to download with its history.",
});

/** Why a path is not in a download (the dialog's "Not in the .zip" list). */
export const ZIP_SKIP_REASON_TEXT: Readonly<Record<ZipSkipReason, string>> = Object.freeze({
  'nested-repository': 'a git repository of its own — push it separately',
  'special-file': 'not a regular file',
  'unsafe-name': 'its name cannot be unpacked safely on other systems',
});

/** Bytes as the download sentences show them: decimal GB with one decimal, rounded up (never reads as within). */
function gbUp(bytes: number): string {
  const tenths = Math.ceil(bytes / 1e8);
  return tenths % 10 === 0 ? String(tenths / 10) : (tenths / 10).toFixed(1);
}

/**
 * The mint's 409 `zip-too-large` (spec §13.15 Order, limits): the gateway's words from the check's numbers. `history`:
 * the history was asked for; `fitsWithout`: without it the download fits.
 */
export function zipDownloadTooLargeText(o: { entries: number; bytes: number; history: boolean; fitsWithout: boolean }): ZipSentence {
  const what = o.history ? 'the project with its history' : 'the project';
  const message =
    o.entries > ZIP_DOWNLOAD_LIMITS.entries
      ? `${what} has more than ${grouped(ZIP_DOWNLOAD_LIMITS.entries)} files; a download holds at most ${grouped(ZIP_DOWNLOAD_LIMITS.entries)}`
      : `${what} is ${gbUp(o.bytes)} GB; a download holds at most 2 GB`;
  return o.history && o.fitsWithout ? { message, hint: 'Without history it fits.' } : { message };
}
