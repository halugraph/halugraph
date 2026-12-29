/** *(M7, zip; spec §13.15 Download .zip)* The dialog's words: numbers, sizes, the lines and the refusals. */
import { ZIP_DOWNLOAD_LIMITS } from '../../../shared/zipRules';
import {
  andMore,
  asSentence,
  groupDigits,
  shownPaths,
  ZIP_HISTORY_PROBLEM_TEXT,
  ZIP_SKIP_TEXT,
  ZIP_TEXT,
  zipAgentFilesText,
  zipBytesText,
  zipCheckOf,
  zipCountText,
  zipDashboardTitle,
  zipDownloadingText,
  zipFailure,
  zipFits,
  zipSizeText,
  zipSkippedHead,
  zipTooLargeText,
  zipWindowsNamesText,
} from './text';

const LIMITS = { ...ZIP_DOWNLOAD_LIMITS };

describe('numbers and sizes (spec: "143 files · 12.3 MB", "2 274 files", decimal MB / GB)', () => {
  it('groups digits by three with a plain space', () => {
    expect(groupDigits(0)).toBe('0');
    expect(groupDigits(143)).toBe('143');
    expect(groupDigits(2274)).toBe('2 274');
    expect(groupDigits(200000)).toBe('200 000');
    expect(groupDigits(1234567)).toBe('1 234 567');
  });

  it('sizes in decimal MB and GB with one decimal, never "0.0" for a non-empty part', () => {
    expect(zipBytesText(12_300_000)).toBe('12.3 MB');
    expect(zipBytesText(35_740_000)).toBe('35.7 MB');
    expect(zipBytesText(2_400_000_000)).toBe('2.4 GB');
    expect(zipBytesText(1_000_000_000)).toBe('1.0 GB');
    expect(zipBytesText(0)).toBe('0.0 MB');
    expect(zipBytesText(1)).toBe('0.1 MB');
    expect(zipBytesText(Number.NaN)).toBe('0.0 MB');
  });

  it('counts: singular, plural, and "more than" past the limit', () => {
    expect(zipCountText(1, 200_000)).toBe('1 file');
    expect(zipCountText(143, 200_000)).toBe('143 files');
    expect(zipCountText(200_000, 200_000)).toBe('200 000 files');
    expect(zipCountText(200_001, 200_000)).toBe('more than 200 000 files');
  });

  it('the size line, with and without history', () => {
    const check = { tree: { entries: 143, bytes: 12_300_000 }, history: { entries: 2274, bytes: 35_700_000 }, limits: LIMITS };
    expect(zipSizeText(check, false)).toBe('143 files · 12.3 MB');
    expect(zipSizeText(check, true)).toBe('143 files · 12.3 MB + history 2 274 files · 35.7 MB');
    expect(zipSizeText({ ...check, history: null }, true)).toBe('143 files · 12.3 MB');
  });

  it('fits: entries and bytes of the files plus the history when chosen', () => {
    const check = { tree: { entries: 100, bytes: 1_500_000_000 }, history: { entries: 10, bytes: 900_000_000 }, limits: LIMITS };
    expect(zipFits(check, false)).toBe(true);
    expect(zipFits(check, true)).toBe(false);
    expect(zipFits({ ...check, tree: { entries: 200_001, bytes: 1 } }, false)).toBe(false);
    expect(zipFits({ ...check, tree: { entries: 200_000, bytes: 2_000_000_000 }, history: null }, true)).toBe(true);
    expect(zipTooLargeText(LIMITS)).toBe('Too large: a download holds at most 200 000 files and 2 GB.');
  });
});

describe('the lines of the dialog', () => {
  it('titles, the toast and the fixed sentences of the spec', () => {
    expect(zipDashboardTitle('my-synth')).toBe('Download my-synth as .zip');
    expect(ZIP_TEXT.projectTitle).toBe('Download project as .zip');
    expect(ZIP_TEXT.command).toBe('Download project as .zip…');
    expect(zipDownloadingText('my-synth-20261002-1200.zip')).toBe('Downloading my-synth-20261002-1200.zip — your browser saves it.');
    expect(ZIP_TEXT.intro).toBe("The .zip holds your project's files except what git ignores (node_modules, builds, runtime files).");
    expect(ZIP_TEXT.conversation).toBe('If the conversation with the agent is stored in the project, the .zip holds it too, except files git ignores. The history can also hold messages you deleted.');
    expect(ZIP_TEXT.historyHelp).toContain('without hooks and with only its remotes and branch settings (passwords and tokens in remote addresses are removed)');
    expect(ZIP_TEXT.windowsUnpack).toBe('To unpack it on Windows, extract it into a short folder such as C:\\p — Windows refuses paths over 260 characters.');
    // no blanket "Unblock" advice anywhere (spec §13.15 Unpacking on Windows)
    for (const v of Object.values(ZIP_TEXT)) expect(v).not.toMatch(/unblock/i);
  });

  it('a sentence for every history problem and every skip reason', () => {
    expect(Object.keys(ZIP_HISTORY_PROBLEM_TEXT).sort()).toEqual(['alternates', 'git-metadata', 'gitfile', 'nested', 'no-git', 'outside', 'reftable']);
    expect(ZIP_HISTORY_PROBLEM_TEXT['no-git']).toBe('This project has no git repository.');
    expect(ZIP_HISTORY_PROBLEM_TEXT.reftable).toBe("This project's repository uses the reftable format, which halugraph cannot pack yet.");
    expect(ZIP_SKIP_TEXT['nested-repository']).toBe('a git repository of its own — push it separately');
    expect(zipSkippedHead(23)).toBe('Not in the .zip (23):');
  });

  it('Windows names, singular and plural', () => {
    expect(zipWindowsNamesText(3)).toBe('3 files have names Windows cannot store (such as `a:b` or `con.txt`). Unpacked on Windows, they are skipped or refused.');
    expect(zipWindowsNamesText(1)).toBe('1 file has a name Windows cannot store (such as `a:b` or `con.txt`). Unpacked on Windows, it is skipped or refused.');
  });

  it('paths are escaped and cut to five, then "and N more" (the count may exceed the list)', () => {
    const info = { changed: ['.claude/settings.json', 'a\u202eb', 'c\nd', 'e', 'f', 'g', 'h'], count: 9 };
    expect(zipAgentFilesText(info)).toBe(
      "9 agent files differ from halugraph's own: `.claude/settings.json`, `a\\u{202E}b`, `c\\u{000A}d`, `e`, `f`, and 4 more. They decide what an agent may run without asking — on your computer too, once you trust the unpacked folder.",
    );
    expect(zipAgentFilesText({ changed: ['opencode.json'], count: 1 })).toBe(
      "1 agent file differs from halugraph's own: `opencode.json`. They decide what an agent may run without asking — on your computer too, once you trust the unpacked folder.",
    );
    expect(shownPaths(['a', 'b'], 0, 5)).toEqual({ paths: ['a', 'b'], more: 0 });
    expect(andMore(0)).toBe('');
    expect(andMore(1234)).toBe(', and 1 234 more');
  });
});

describe('zipFailure: the refusals stay in the dialog in the gateway’s words (spec §13.15 step 3)', () => {
  it("the gateway's phrases become sentences with their hint", () => {
    expect(zipFailure({ status: 409, message: 'another download is still running', code: 'busy' })).toEqual({ message: 'Another download is still running.' });
    expect(zipFailure({ status: 409, message: 'the project with its history is 2.4 GB; a download holds at most 2 GB', code: 'zip-too-large', hint: 'download it without history' })).toEqual({
      message: 'The project with its history is 2.4 GB; a download holds at most 2 GB.',
      hint: 'Download it without history.',
    });
    expect(zipFailure({ status: 429, message: 'your downloads for today are used up (10 GB a day) — try again in 3 hours', retryAfterSec: 10_000 })).toEqual({
      message: 'Your downloads for today are used up (10 GB a day) — try again in 3 hours.',
    });
    expect(zipFailure({ status: 503, message: 'your workspace is starting — try again in a moment' })).toEqual({ message: 'Your workspace is starting — try again in a moment.' });
    expect(zipFailure({ status: 503, message: 'your workspace runs an older halugraph that cannot pack a .zip', hint: 'Restart your workspace in the dashboard, then try again.', code: 'outdated' })).toEqual({
      message: 'Your workspace runs an older halugraph that cannot pack a .zip.',
      hint: 'Restart your workspace in the dashboard, then try again.',
    });
  });

  it('a 504 is the check that took too long; a wordless 429 / 503 gets the spec’s sentence', () => {
    expect(zipFailure({ status: 504, message: 'gateway timeout' })).toEqual({ message: 'Counting the files took too long — try again.' });
    expect(zipFailure({ status: 429, message: '', retryAfterSec: 125 })).toEqual({ message: 'Too many downloads — try again in 3 minutes.' });
    expect(zipFailure({ status: 429, message: 'HTTP 429' })).toEqual({ message: 'Too many downloads — try again in 1 minute.' });
    expect(zipFailure({ status: 503, message: 'halugraph answered 503' })).toEqual({ message: 'Your workspace is starting — try again in a moment.' });
  });

  it('a network failure keeps the client’s words; anything else is generic', () => {
    expect(zipFailure({ status: 0, message: 'Could not reach halugraph — check your connection and try again.' })).toEqual({ message: 'Could not reach halugraph — check your connection and try again.' });
    expect(zipFailure(new Error('boom'))).toEqual({ message: 'Boom.' });
    expect(zipFailure(null)).toEqual({ message: 'The download could not be prepared — try again.' });
    expect(zipFailure({ status: 500, message: 'HTTP 500' })).toEqual({ message: 'The download could not be prepared (halugraph answered 500) — try again.' });
    expect(asSentence('done!')).toBe('Done!');
    expect(asSentence('')).toBe('');
  });
});

describe('zipCheckOf: only known fields of the right types', () => {
  const good = { file: 'a-20261002-1200.zip', tree: { entries: 3, bytes: 10 }, history: { entries: 2, bytes: 5 }, limits: LIMITS };

  it('keeps a well-formed answer and its optional fields', () => {
    expect(zipCheckOf(good)).toEqual(good);
    const full = {
      ...good,
      history: null,
      historyProblem: 'nested',
      reflogsOmitted: true,
      skipped: [{ path: 'sub', why: 'nested-repository' }],
      skippedCount: 4,
      windowsNames: 2,
      agentFiles: { changed: ['.mcp.json'], count: 3 },
    };
    expect(zipCheckOf(full)).toEqual(full);
  });

  it('refuses a malformed answer and drops malformed fields', () => {
    expect(zipCheckOf(null)).toBeNull();
    expect(zipCheckOf({ ...good, file: 1 })).toBeNull();
    expect(zipCheckOf({ ...good, tree: { entries: -1, bytes: 0 } })).toBeNull();
    expect(zipCheckOf({ ...good, history: { entries: 'x' } })).toBeNull();
    expect(zipCheckOf({ ...good, limits: undefined })).toBeNull();
    const odd = zipCheckOf({
      ...good,
      historyProblem: 'evil',
      reflogsOmitted: 'yes',
      skipped: [{ path: 'a', why: 'other' }, { path: 2, why: 'special-file' }, ...Array.from({ length: 30 }, (_, i) => ({ path: `p${i}`, why: 'special-file' }))],
      skippedCount: 1.5,
      windowsNames: -2,
      agentFiles: { changed: 'x', count: 1 },
      configSecrets: true,
    });
    expect(odd).not.toBeNull();
    expect(odd!.historyProblem).toBeUndefined();
    expect(odd!.reflogsOmitted).toBeUndefined();
    expect(odd!.skipped).toHaveLength(20);
    expect(odd!.skippedCount).toBeUndefined();
    expect(odd!.windowsNames).toBeUndefined();
    expect(odd!.agentFiles).toBeUndefined();
    expect(odd).not.toHaveProperty('configSecrets');
    // a zero count is no warning
    expect(zipCheckOf({ ...good, agentFiles: { changed: [], count: 0 } })!.agentFiles).toBeUndefined();
  });
});
