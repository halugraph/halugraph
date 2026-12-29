/**
 * *(M7, zip; spec §13.15 Download .zip)* The dialog both pages share: every state — counting, the sizes, the history
 * choice and why it can be off, what is left out, Windows names, the reflogs, too large, the agent-files line, the
 * Windows unpack line —, the mint and the detached link (never `fetch` + Blob), the refusals that keep the choice, and
 * the keyboard.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { CloudZipCheckResponse } from '../../../shared/cloudApi';
import { ZIP_DOWNLOAD_LIMITS, ZIP_HISTORY_PROBLEMS } from '../../../shared/zipRules';
import { createAppTheme } from '../../theme';
import { ZIP_HISTORY_PROBLEM_TEXT, ZIP_TEXT } from './text';
import { clickDownloadLink, downloadHref, ZipDownloadDialog, type ZipDownloadDialogProps } from './ZipDownloadDialog';

const ORIGIN = 'https://halugraph.com';
const URL_OK = '/_/api/downloads/AbC-_0123456789abcdefghijABCDEFGHIJ0123456';

function check(extra: Partial<CloudZipCheckResponse> = {}): CloudZipCheckResponse {
  return { file: 'my-synth-20261002-1200.zip', tree: { entries: 143, bytes: 12_300_000 }, history: { entries: 2274, bytes: 35_700_000 }, limits: { ...ZIP_DOWNLOAD_LIMITS }, ...extra };
}

function setup(props: Partial<ZipDownloadDialogProps> = {}) {
  const calls = { follow: [] as string[], started: [] as string[], closed: 0 };
  const p: ZipDownloadDialogProps = {
    open: true,
    title: ZIP_TEXT.projectTitle,
    check: vi.fn(async () => check()),
    mint: vi.fn(async () => ({ url: URL_OK, file: 'my-synth-20261002-1200.zip' })),
    onClose: () => void calls.closed++,
    onStarted: (file) => void calls.started.push(file),
    origin: ORIGIN,
    follow: (href) => void calls.follow.push(href),
    ...props,
  };
  const user = userEvent.setup();
  const utils = render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <ZipDownloadDialog {...p} />
    </ThemeProvider>,
  );
  return { user, calls, props: p, ...utils };
}

const dialog = () => screen.getByTestId('zip-download-dialog');
const ready = () => waitFor(() => expect(dialog()).toHaveAttribute('data-state', 'ready'));
const historyBox = () => within(dialog()).getByRole('checkbox', { name: ZIP_TEXT.history });
const downloadButton = () => within(dialog()).getByTestId('zip-download-button');

describe('ZipDownloadDialog — counting, then what the .zip holds', () => {
  it('counts first (an indeterminate bar with "Counting files…"), then shows the sizes with history checked by default', async () => {
    let answer!: (c: CloudZipCheckResponse) => void;
    const { user } = setup({ check: () => new Promise((r) => (answer = r)) });
    expect(within(dialog()).getByRole('dialog', { name: ZIP_TEXT.projectTitle })).toBeInTheDocument();
    expect(dialog()).toHaveAttribute('data-state', 'checking');
    expect(within(dialog()).getByText(ZIP_TEXT.counting)).toBeInTheDocument();
    expect(within(dialog()).getByRole('progressbar')).toBeInTheDocument();
    expect(within(dialog()).queryByTestId('zip-download-button')).toBeNull();
    await act(async () => answer(check()));
    await ready();
    expect(within(dialog()).getByText(`${ZIP_TEXT.intro} ${ZIP_TEXT.conversation}`)).toBeInTheDocument();
    expect(historyBox()).toBeChecked();
    expect(historyBox()).toBeEnabled();
    expect(within(dialog()).getByText(ZIP_TEXT.historyHelp)).toBeInTheDocument();
    expect(within(dialog()).getByTestId('zip-size')).toHaveTextContent('143 files · 12.3 MB + history 2 274 files · 35.7 MB');
    expect(within(dialog()).getByText(ZIP_TEXT.windowsUnpack)).toBeInTheDocument();
    expect(dialog().textContent).not.toMatch(/unblock/i);
    await user.click(historyBox());
    expect(historyBox()).not.toBeChecked();
    expect(within(dialog()).getByTestId('zip-size')).toHaveTextContent(/^143 files · 12\.3 MB$/);
  });

  it('the dashboard shows "Starting your workspace…" while the check starts it', () => {
    setup({ checkingText: ZIP_TEXT.starting, check: () => new Promise(() => {}) });
    expect(within(dialog()).getByText(ZIP_TEXT.starting)).toBeInTheDocument();
    expect(within(dialog()).queryByText(ZIP_TEXT.counting)).toBeNull();
  });

  it.each(ZIP_HISTORY_PROBLEMS)('history unavailable (%s): unchecked, disabled, the helper says why', async (problem) => {
    setup({ check: async () => check({ history: null, historyProblem: problem }) });
    await ready();
    expect(historyBox()).not.toBeChecked();
    expect(historyBox()).toBeDisabled();
    expect(within(dialog()).getByText(ZIP_HISTORY_PROBLEM_TEXT[problem])).toBeInTheDocument();
    expect(within(dialog()).queryByText(ZIP_TEXT.historyHelp)).toBeNull();
    expect(downloadButton()).toBeEnabled();
  });

  it('too large either way: the sentence, Download disabled', async () => {
    setup({ check: async () => check({ tree: { entries: 200_001, bytes: 1 } }) });
    await ready();
    expect(within(dialog()).getByTestId('zip-size')).toHaveTextContent(/^more than 200 000 files/);
    expect(within(dialog()).getByTestId('zip-too-large')).toHaveTextContent('Too large: a download holds at most 200 000 files and 2 GB.');
    expect(within(dialog()).queryByText(ZIP_TEXT.withoutHistoryFits)).toBeNull();
    expect(downloadButton()).toBeDisabled();
  });

  it('too large only with history: "Without history it fits."; unchecking it enables Download', async () => {
    const { user } = setup({ check: async () => check({ tree: { entries: 10, bytes: 1_500_000_000 }, history: { entries: 10, bytes: 700_000_000 } }) });
    await ready();
    expect(downloadButton()).toBeDisabled();
    expect(within(dialog()).getByTestId('zip-too-large')).toHaveTextContent(`Too large: a download holds at most 200 000 files and 2 GB. ${ZIP_TEXT.withoutHistoryFits}`);
    // the keyboard lands on what can act: the checkbox (Download is off)
    await waitFor(() => expect(historyBox()).toHaveFocus());
    await user.click(historyBox());
    expect(within(dialog()).queryByTestId('zip-too-large')).toBeNull();
    expect(downloadButton()).toBeEnabled();
  });

  it('the reflogs line shows only with history', async () => {
    const { user } = setup({ check: async () => check({ reflogsOmitted: true }) });
    await ready();
    expect(within(dialog()).getByText(ZIP_TEXT.reflogsOmitted)).toBeInTheDocument();
    await user.click(historyBox());
    expect(within(dialog()).queryByText(ZIP_TEXT.reflogsOmitted)).toBeNull();
  });

  it('"Not in the .zip": each path escaped in its own code span with its reason, then "and N more"', async () => {
    setup({
      check: async () =>
        check({
          skipped: [
            { path: 'agents/compiles/app', why: 'nested-repository' },
            { path: 'run/fifo', why: 'special-file' },
            { path: 'bad\\name‮', why: 'unsafe-name' },
          ],
          skippedCount: 25,
        }),
    });
    await ready();
    const box = within(dialog()).getByTestId('zip-skipped');
    expect(box).toHaveTextContent('Not in the .zip (25):');
    const codes = [...box.querySelectorAll('code')].map((c) => c.textContent);
    expect(codes).toEqual(['agents/compiles/app', 'run/fifo', 'bad\\name\\u{202E}']);
    expect(box).toHaveTextContent('agents/compiles/app — a git repository of its own — push it separately');
    expect(box).toHaveTextContent('run/fifo — not a regular file');
    expect(box).toHaveTextContent('— its name cannot be unpacked safely on other systems');
    expect(box).toHaveTextContent('and 22 more');
  });

  it('Windows names: the count line', async () => {
    setup({ check: async () => check({ windowsNames: 3 }) });
    await ready();
    expect(within(dialog()).getByTestId('zip-windows-names')).toHaveTextContent('3 files have names Windows cannot store (such as a:b or con.txt). Unpacked on Windows, they are skipped or refused.');
  });

  it('agent files: a warning with up to five escaped paths, each a code span, and "and N more"', async () => {
    setup({ check: async () => check({ agentFiles: { changed: ['.claude/settings.json', '.mcp.json', 'AGENTS.md', 'tools/cmd/x', 'opencode.json', 'process/a.md'], count: 8 } }) });
    await ready();
    const line = within(dialog()).getByTestId('zip-agent-files');
    expect([...line.querySelectorAll('code')].map((c) => c.textContent)).toEqual(['.claude/settings.json', '.mcp.json', 'AGENTS.md', 'tools/cmd/x', 'opencode.json']);
    expect(line).toHaveTextContent(
      "8 agent files differ from halugraph's own: .claude/settings.json, .mcp.json, AGENTS.md, tools/cmd/x, opencode.json, and 3 more. They decide what an agent may run without asking — on your computer too, once you trust the unpacked folder.",
    );
  });

  it('nothing optional without the fields', async () => {
    setup();
    await ready();
    for (const id of ['zip-skipped', 'zip-windows-names', 'zip-agent-files', 'zip-too-large', 'zip-error']) expect(within(dialog()).queryByTestId(id), id).toBeNull();
    expect(within(dialog()).queryByText(ZIP_TEXT.reflogsOmitted)).toBeNull();
  });
});

describe('ZipDownloadDialog — Download', () => {
  it('mints with the choice, follows the link on the page’s origin, and reports the file', async () => {
    const { user, calls, props } = setup();
    await ready();
    await waitFor(() => expect(downloadButton()).toHaveFocus());
    await user.click(historyBox());
    await user.click(downloadButton());
    await waitFor(() => expect(calls.started).toEqual(['my-synth-20261002-1200.zip']));
    expect(props.mint).toHaveBeenCalledWith(false);
    expect(calls.follow).toEqual([`${ORIGIN}${URL_OK}`]);
  });

  it.each([
    ['another path of the gateway', '/_/api/me'],
    ['another origin', 'https://evil.example/_/api/downloads/abc'],
    ['a protocol-relative URL', '//evil.example/_/api/downloads/abc'],
    ['a token that is not base64url', '/_/api/downloads/../me'],
    ['javascript:', 'javascript:alert(1)'],
    ['not a string', 42],
  ])('an answer with %s is never followed', async (_what, url) => {
    const { user, calls } = setup({ mint: async () => ({ url: url as string, file: 'x.zip' }) });
    await ready();
    await user.click(downloadButton());
    await waitFor(() => expect(within(dialog()).getByTestId('zip-error')).toHaveTextContent(ZIP_TEXT.badLink));
    expect(calls.follow).toEqual([]);
    expect(calls.started).toEqual([]);
  });

  it.each([
    ['busy', { status: 409, message: 'another download is still running', code: 'busy' }, 'Another download is still running.'],
    ['too many downloads', { status: 429, message: 'too many downloads — try again in 12 minutes', code: 'cloud-rate-limited' }, 'Too many downloads — try again in 12 minutes.'],
    ['the day’s budget', { status: 429, message: 'your downloads for today are used up (10 GB a day) — try again in 5 hours', code: 'cloud-rate-limited' }, 'Your downloads for today are used up (10 GB a day) — try again in 5 hours.'],
    ['outdated', { status: 503, message: 'your workspace runs an older halugraph', hint: 'Restart your workspace in the dashboard, then try again.', code: 'outdated' }, 'Your workspace runs an older halugraph.'],
    ['starting', { status: 503, message: 'your workspace is starting — try again in a moment' }, 'Your workspace is starting — try again in a moment.'],
    ['the check’s timeout', { status: 504, message: 'x' }, 'Counting the files took too long — try again.'],
  ])('a refusal (%s) stays in the dialog and the choice is kept', async (_what, err, text) => {
    const mint = vi.fn(async () => {
      throw Object.assign(new Error(err.message), err);
    });
    const { user, calls } = setup({ mint });
    await ready();
    await user.click(historyBox());
    await user.click(downloadButton());
    await waitFor(() => expect(within(dialog()).getByTestId('zip-error')).toHaveTextContent(text));
    if ('hint' in err) expect(within(dialog()).getByTestId('zip-error')).toHaveTextContent(err.hint as string);
    expect(historyBox()).not.toBeChecked();
    expect(downloadButton()).toBeEnabled();
    expect(calls.follow).toEqual([]);
    expect(calls.closed).toBe(0);
    // again: the choice is still what is sent
    await user.click(downloadButton());
    expect(mint).toHaveBeenLastCalledWith(false);
  });

  it('Download is off while the mint runs (one click, one mint)', async () => {
    let answer!: (v: { url: string; file: string }) => void;
    const mint = vi.fn(() => new Promise<{ url: string; file: string }>((r) => (answer = r)));
    const { user, calls } = setup({ mint });
    await ready();
    await user.click(downloadButton());
    expect(downloadButton()).toBeDisabled();
    act(() => downloadButton().click());
    expect(mint).toHaveBeenCalledTimes(1);
    await act(async () => answer({ url: URL_OK, file: 'f.zip' }));
    expect(calls.started).toEqual(['f.zip']);
  });

  it('a failed check says why and offers Try again', async () => {
    const answers: (() => Promise<CloudZipCheckResponse>)[] = [
      async () => {
        throw Object.assign(new Error('x'), { status: 504 });
      },
      async () => check(),
    ];
    const checkFn = vi.fn(() => answers.shift()!());
    const { user } = setup({ check: checkFn });
    await waitFor(() => expect(dialog()).toHaveAttribute('data-state', 'failed'));
    expect(within(dialog()).getByTestId('zip-error')).toHaveTextContent(ZIP_TEXT.timeout);
    const again = within(dialog()).getByRole('button', { name: ZIP_TEXT.tryAgain });
    await waitFor(() => expect(again).toHaveFocus());
    await user.click(again);
    await ready();
    expect(checkFn).toHaveBeenCalledTimes(2);
  });

  it('an unreadable check is a failure, not a dialog of zeros', async () => {
    setup({ check: async () => ({ file: 'x.zip', tree: { entries: 'a' } }) });
    await waitFor(() => expect(within(dialog()).getByTestId('zip-error')).toHaveTextContent(ZIP_TEXT.badCheck));
  });

  it('Cancel and Escape close it', async () => {
    const { user, calls } = setup();
    await ready();
    await user.click(within(dialog()).getByRole('button', { name: ZIP_TEXT.cancel }));
    expect(calls.closed).toBe(1);
    await user.keyboard('{Escape}');
    expect(calls.closed).toBe(2);
  });
});

describe('the link', () => {
  it('downloadHref takes only /_/api/downloads/<base64url token> and resolves it on the origin', () => {
    expect(downloadHref(URL_OK, ORIGIN)).toBe(`${ORIGIN}${URL_OK}`);
    expect(downloadHref('/_/api/downloads/', ORIGIN)).toBeNull();
    expect(downloadHref('/_/api/downloads/a/b', ORIGIN)).toBeNull();
    expect(downloadHref('/_/api/downloads/a?x=1', ORIGIN)).toBeNull();
    expect(downloadHref(' /_/api/downloads/abc', ORIGIN)).toBeNull();
    expect(downloadHref(`/_/api/downloads/${'a'.repeat(200)}`, ORIGIN)).toBeNull();
  });

  it('clickDownloadLink clicks a detached <a download> (no fetch, no Blob URL)', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const blobSpy = vi.fn();
    const created = URL.createObjectURL;
    URL.createObjectURL = blobSpy;
    const clicks: HTMLAnchorElement[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(this);
    });
    try {
      clickDownloadLink(`${ORIGIN}${URL_OK}`, document);
      expect(clicks).toHaveLength(1);
      expect(clicks[0].getAttribute('href')).toBe(`${ORIGIN}${URL_OK}`);
      expect(clicks[0].hasAttribute('download')).toBe(true);
      expect(clicks[0].isConnected).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(blobSpy).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      fetchSpy.mockRestore();
      URL.createObjectURL = created;
    }
  });
});
