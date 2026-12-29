/**
 * *(M7, zip; spec §13.15 Download .zip)* The words of the Download .zip dialog, shared by the hosted project page
 * (File → Download project as .zip…) and the dashboard (⋮ → Download .zip…). Pure: no React, no store, no API client
 * (`src/dashboard/dashboardImports.test.ts` checks it). docs/user/cloud.md quotes them (`src/ui/panels/docs/cloud.test.ts`).
 *
 * Numbers: counts grouped by thousands with a space ("2 274"), sizes in decimal MB / GB with one decimal, as the
 * spec writes them. Paths from the workspace are untrusted: every one is escaped (`escapeSitePath`) and shown as one
 * code span by the dialog.
 */
import type { AgentFilesInfo } from '../../../shared/api';
import type { CloudZipCheckResponse, CloudZipPartSize } from '../../../shared/cloudApi';
import { escapeSitePath } from '../../../shared/sitePaths';
import { AGENT_FILES_LIMITS, asAgentFilesInfo, ZIP_HISTORY_PROBLEMS, ZIP_SKIP_REASONS, type ZipHistoryProblem, type ZipSkipReason } from '../../../shared/zipRules';
import { say } from '../../brand';

/** What the API client says when an answer had no words of its own; the status follows. */
const ANSWERED = say('halugraph answered ');

export const ZIP_TEXT = {
  /** The File menu's command (`cloud.downloadZip`). */
  command: 'Download project as .zip…',
  /** The dialog's title on the project page. */
  projectTitle: 'Download project as .zip',
  /** The unsaved-changes question on the project page (Push's `saveFirst`). */
  unsaved: 'You have unsaved changes. The .zip holds what is saved.',
  cancel: 'Cancel',
  downloadSaved: 'Download saved files',
  saveAndDownload: 'Save and download',
  /** While the check runs. */
  counting: 'Counting files…',
  /** The dashboard, while `GET /_/api/me` says the workspace is not running (the check starts it). */
  starting: 'Starting your workspace…',
  intro: "The .zip holds your project's files except what git ignores (node_modules, builds, runtime files).",
  /** *(tracked prompts, spec §6.7)* The gateway does not know whether the project stores it. */
  conversation: 'If the conversation with the agent is stored in the project, the .zip holds it too, except files git ignores. The history can also hold messages you deleted.',
  history: 'Include history (.git)',
  historyHelp:
    'Every commit, branch and tag — also commits you undid (amend, reset). The .zip is a complete git repository, without hooks and with only its remotes and branch settings (passwords and tokens in remote addresses are removed).',
  reflogsOmitted: 'The undo log of branch moves (reflog) is too large and is left out; commits, branches and tags are complete.',
  withoutHistoryFits: 'Without history it fits.',
  windowsUnpack: 'To unpack it on Windows, extract it into a short folder such as C:\\p — Windows refuses paths over 260 characters.',
  download: 'Download',
  tryAgain: 'Try again',
  /** The check answered something the dialog cannot read. */
  badCheck: say('halugraph sent an unexpected answer about this project — try again.'),
  /** The mint answered an address that is not a download link (never followed). */
  badLink: say('halugraph sent an unexpected download address — try again.'),
  /** A 504 from the gateway (the check takes at most 95 s). */
  timeout: 'Counting the files took too long — try again.',
  /** A 503 without the gateway's words. */
  starting503: 'Your workspace is starting — try again in a moment.',
  /** The command off a project page (should not happen: the command is hosted-only). */
  noProject: say('This page is not a project of yours on halugraph.com.'),
} as const;

/** The dashboard's title: "Download <slug> as .zip". */
export function zipDashboardTitle(slug: string): string {
  return `Download ${slug} as .zip`;
}

/** The info toast once the browser download started. */
export function zipDownloadingText(file: string): string {
  return `Downloading ${escapeSitePath(file)} — your browser saves it.`;
}

/** Why the history cannot go into the `.zip` (`historyProblem`), as the checkbox's helper says it. */
export const ZIP_HISTORY_PROBLEM_TEXT: Readonly<Record<ZipHistoryProblem, string>> = {
  'no-git': 'This project has no git repository.',
  nested: 'This project is part of a larger repository; its history cannot be taken on its own.',
  gitfile: "This project's history is stored outside its folder (a worktree or a submodule).",
  alternates: "This project's repository borrows objects from another repository.",
  outside: "This project's .git folder is a link.",
  reftable: say("This project's repository uses the reftable format, which halugraph cannot pack yet."),
  'git-metadata': "This project's git metadata (references, index and logs) is too large to download with its history.",
};

/** Why a listed path is left out (`skipped[].why`). */
export const ZIP_SKIP_TEXT: Readonly<Record<ZipSkipReason, string>> = {
  'nested-repository': 'a git repository of its own — push it separately',
  'special-file': 'not a regular file',
  'unsafe-name': 'its name cannot be unpacked safely on other systems',
};

/** 2274 → "2 274" (a plain space between groups of three, as the spec writes counts). */
export function groupDigits(n: number): string {
  const s = String(Math.max(0, Math.trunc(n)));
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

/** Decimal MB / GB with one decimal ("12.3 MB", "2.4 GB"); a non-zero size under 0.05 MB reads "0.1 MB" (never "0.0"). */
export function zipBytesText(bytes: number): string {
  const b = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (b >= 1e9) return `${(Math.round(b / 1e8) / 10).toFixed(1)} GB`;
  const mb = Math.round(b / 1e5) / 10;
  return `${(b > 0 && mb === 0 ? 0.1 : mb).toFixed(1)} MB`;
}

/** A limit as the too-large sentence says it: "2 GB", "500 MB" (no ".0"). */
function limitBytesText(bytes: number): string {
  const t = zipBytesText(bytes);
  return t.replace(/\.0 /, ' ');
}

/** "143 files", "1 file"; past the limit (the check stops one past it) "more than 200 000 files". */
export function zipCountText(entries: number, limit: number): string {
  if (entries > limit) return `more than ${groupDigits(limit)} files`;
  return `${groupDigits(entries)} ${entries === 1 ? 'file' : 'files'}`;
}

/** "143 files · 12.3 MB" of one part (`limits.entries` decides "more than …"). */
export function zipPartText(part: CloudZipPartSize, limits: CloudZipPartSize): string {
  return `${zipCountText(part.entries, limits.entries)} · ${zipBytesText(part.bytes)}`;
}

/** The size line: the files, and with history "+ history 2 274 files · 35.7 MB". */
export function zipSizeText(check: Pick<CloudZipCheckResponse, 'tree' | 'history' | 'limits'>, history: boolean): string {
  const tree = zipPartText(check.tree, check.limits);
  return history && check.history ? `${tree} + history ${zipPartText(check.history, check.limits)}` : tree;
}

/** Whether a download with (or without) history stays within the limits. */
export function zipFits(check: Pick<CloudZipCheckResponse, 'tree' | 'history' | 'limits'>, history: boolean): boolean {
  const h = history && check.history ? check.history : { entries: 0, bytes: 0 };
  return check.tree.entries + h.entries <= check.limits.entries && check.tree.bytes + h.bytes <= check.limits.bytes;
}

/** "Too large: a download holds at most 200 000 files and 2 GB." */
export function zipTooLargeText(limits: CloudZipPartSize): string {
  return `Too large: a download holds at most ${groupDigits(limits.entries)} files and ${limitBytesText(limits.bytes)}.`;
}

/** "Not in the .zip (<n>):" */
export function zipSkippedHead(count: number): string {
  return `Not in the .zip (${groupDigits(count)}):`;
}

/** "<n> files have names Windows cannot store (such as `a:b` or `con.txt`). Unpacked on Windows, they are skipped or refused." */
export function zipWindowsNamesText(n: number): string {
  const lead = n === 1 ? '1 file has a name' : `${groupDigits(n)} files have names`;
  return `${lead} Windows cannot store (such as \`a:b\` or \`con.txt\`). Unpacked on Windows, ${n === 1 ? 'it is' : 'they are'} skipped or refused.`;
}

/** Up to `max` paths, each escaped, and how many more there are (`count` may exceed the list: the rest were not listed). */
export function shownPaths(paths: readonly string[], count: number, max: number): { paths: string[]; more: number } {
  const shown = paths.slice(0, max).map((p) => escapeSitePath(p));
  return { paths: shown, more: Math.max(0, Math.max(count, paths.length) - shown.length) };
}

/** ", and N more" after a path list (empty when none). */
export function andMore(more: number): string {
  return more > 0 ? `, and ${groupDigits(more)} more` : '';
}

/**
 * The dialog's agent-files warning, in parts: `lead` (before the paths), the escaped `paths` (each one code span),
 * `more` and `tail` — "<n> agent files differ from halugraph's own: <paths>[, and N more]. They decide what an agent
 * may run without asking — on your computer too, once you trust the unpacked folder."
 */
export function zipAgentFilesParts(info: AgentFilesInfo): { lead: string; paths: string[]; more: number; tail: string } {
  const count = Math.max(info.count, info.changed.length);
  const { paths, more } = shownPaths(info.changed, count, AGENT_FILES_LIMITS.notePaths);
  return {
    lead: say`${groupDigits(count)} agent ${count === 1 ? 'file differs' : 'files differ'} from halugraph's own: `,
    paths,
    more,
    tail: '. They decide what an agent may run without asking — on your computer too, once you trust the unpacked folder.',
  };
}

/** The warning as one string, paths in backticks (tests, docs). */
export function zipAgentFilesText(info: AgentFilesInfo): string {
  const p = zipAgentFilesParts(info);
  return `${p.lead}${p.paths.map((x) => `\`${x}\``).join(', ')}${andMore(p.more)}${p.tail}`;
}

/** A refusal as the dialog shows it. */
export interface ZipFailure {
  message: string;
  hint?: string;
}

/** The gateway's lower-case phrase as a sentence: the first letter upper-cased, a final period when it has none. */
export function asSentence(text: string): string {
  const t = text.trim();
  if (t === '') return t;
  const first = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?…]$/.test(first) ? first : `${first}.`;
}

/**
 * What the dialog says about a failed check or mint. `e` is the client's error (the dashboard's `CloudApiError`, the
 * project page's `ApiRequestError`: both carry `status`, `message`, `hint`, `code`; the dashboard's also
 * `retryAfterSec`), read by shape so this module needs neither client. The gateway words its refusals (`zip-too-large`,
 * `history-unavailable`, `busy`, both 429s, 503 starting, `outdated`); they are shown as sentences with their hint. A
 * 504 is the check's timeout. Anything without words gets a generic sentence.
 */
export function zipFailure(e: unknown): ZipFailure {
  const r = (typeof e === 'object' && e !== null ? e : {}) as { status?: unknown; message?: unknown; hint?: unknown; retryAfterSec?: unknown };
  const status = typeof r.status === 'number' ? r.status : -1;
  const message = typeof r.message === 'string' ? r.message.trim() : '';
  const hint = typeof r.hint === 'string' && r.hint.trim() !== '' ? asSentence(r.hint) : undefined;
  const withHint = (m: string): ZipFailure => (hint ? { message: m, hint } : { message: m });
  if (status === 504) return { message: ZIP_TEXT.timeout };
  if (status === 0 && message !== '') return withHint(asSentence(message));
  if (message !== '' && !/^HTTP \d+$/.test(message) && !(message.startsWith(ANSWERED) && /^\d+$/.test(message.slice(ANSWERED.length)))) return withHint(asSentence(message));
  if (status === 429) {
    const sec = typeof r.retryAfterSec === 'number' && r.retryAfterSec > 0 ? r.retryAfterSec : 60;
    const min = Math.max(1, Math.ceil(sec / 60));
    return { message: `Too many downloads — try again in ${min} ${min === 1 ? 'minute' : 'minutes'}.` };
  }
  if (status === 503) return withHint(ZIP_TEXT.starting503);
  return withHint(status > 0 ? say`The download could not be prepared (halugraph answered ${status}) — try again.` : 'The download could not be prepared — try again.');
}

/** A shape check of the check's answer (the gateway's, already checked there): known fields of the right types, or null. */
export function zipCheckOf(v: unknown): CloudZipCheckResponse | null {
  const rec = (x: unknown): Record<string, unknown> | null => (typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : null);
  const num = (x: unknown): number | null => (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : null);
  const part = (x: unknown): CloudZipPartSize | null => {
    const r = rec(x);
    const entries = num(r?.entries);
    const bytes = num(r?.bytes);
    return r && entries !== null && bytes !== null ? { entries, bytes } : null;
  };
  const r = rec(v);
  if (!r || typeof r.file !== 'string') return null;
  const tree = part(r.tree);
  const limits = part(r.limits);
  if (!tree || !limits) return null;
  const history = r.history === null || r.history === undefined ? null : part(r.history);
  if (r.history !== null && r.history !== undefined && !history) return null;
  const out: CloudZipCheckResponse = { file: r.file, tree, history, limits };
  if (typeof r.historyProblem === 'string' && (ZIP_HISTORY_PROBLEMS as readonly string[]).includes(r.historyProblem)) out.historyProblem = r.historyProblem as ZipHistoryProblem;
  if (r.reflogsOmitted === true) out.reflogsOmitted = true;
  if (Array.isArray(r.skipped)) {
    out.skipped = r.skipped
      .map(rec)
      .filter((s): s is Record<string, unknown> => s !== null && typeof s.path === 'string' && typeof s.why === 'string' && (ZIP_SKIP_REASONS as readonly string[]).includes(s.why))
      .slice(0, AGENT_FILES_LIMITS.listed)
      .map((s) => ({ path: s.path as string, why: s.why as ZipSkipReason }));
  }
  const skippedCount = num(r.skippedCount);
  if (skippedCount !== null) out.skippedCount = skippedCount;
  const windowsNames = num(r.windowsNames);
  if (windowsNames !== null) out.windowsNames = windowsNames;
  const agentFiles = asAgentFilesInfo(r.agentFiles);
  if (agentFiles && agentFiles.count > 0) out.agentFiles = { changed: agentFiles.changed, count: agentFiles.count };
  return out;
}
