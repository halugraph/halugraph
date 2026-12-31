/**
 * The dashboard's side cards (src/dashboard/AccountCards.tsx) on their own. *(OpenCode, spec §13.4)* What the operator
 * can see names OpenCode's sign-ins (`~/.local/share/opencode`) next to Claude Code's and Codex's, in both sign-in
 * kinds; the stop dialog says how each agent continues (`claude --continue`, `opencode --continue`).
 * *(halugraph AI, spec §13.17)* The **halugraph AI** card: today's use of the budget, when it resets, the problem that
 * stops it, and where to start it. *(spec §13.3 Sign-up with a CD-Key)* The **Password** card.
 */
import { cleanup, render as rtlRender, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { SIGNUP_PASSWORD_TEXT } from '../shared/signupPassword';
import { CloudApiError } from './api';
import { AboutCard, AI_CARD_TEXT, browserName, HalugraphAiCard, PasswordCard, WorkspaceCard } from './AccountCards';
import { DOWNLOAD_LINK_TEXT } from './Downloads';
import { DOWNLOADS_BLOCK_ID } from '../shared/desktop';
import type { CloudAiInfo } from '../shared/cloudApi';
import { AI_BUDGET_TOTAL_TEXT, AI_BUDGET_USER_TEXT, AI_OFF_TEXT } from '../shared/halugraphAi';
import { DASH_LABELS } from './labels';
import { ThemeModeProvider } from './themeMode';

/** The cards inside the dashboard's theme (its palette has the dashboard's own colours). */
const render = (ui: ReactElement) => rtlRender(<ThemeModeProvider initial="dark">{ui}</ThemeModeProvider>);

describe('AboutCard', () => {
  it.each([
    ['GitHub sign-in', true],
    ['password sign-in', false],
  ] as const)('%s: the operator can read the sign-ins of Claude Code, Codex and OpenCode, each named by its folder', (_kind, github) => {
    render(<AboutCard host="halugraph.com" github={github} />);
    const about = screen.getByTestId('about');
    expect(about).toHaveTextContent(/the operator of halugraph\.com can technically read everything in it/);
    expect(about).toHaveTextContent('the sign-ins of Claude Code, Codex and OpenCode (~/.claude, ~/.codex, ~/.local/share/opencode)');
    for (const folder of ['~/.claude', '~/.codex', '~/.local/share/opencode']) expect(within(about).getByText(folder).tagName).toBe('CODE');
  });

  it('password sign-in: also the git sign-in for Push', () => {
    render(<AboutCard host="halugraph.com" github={false} />);
    expect(screen.getByTestId('about')).toHaveTextContent(/and the git sign-in you set up for Push \(~\/\.git-credentials, ~\/\.ssh\)/);
  });
});

describe('WorkspaceCard', () => {
  it('the stop dialog says the agents end, and how Claude Code and OpenCode continue later', async () => {
    const user = userEvent.setup();
    render(<WorkspaceCard workspace={{ status: 'running', since: '2026-10-01T12:00:00Z', version: '0.1.0' }} now={Date.parse('2026-10-01T12:05:00Z')} busy={false} onStop={async () => {}} onRestart={() => {}} />);
    await user.click(screen.getByRole('button', { name: DASH_LABELS.stopWorkspace }));
    const dialog = await screen.findByRole('dialog', { name: 'Stop your workspace?' });
    expect(dialog).toHaveTextContent('Its terminals and agents end');
    expect(dialog).toHaveTextContent('Claude Code continues later with claude --continue, OpenCode with opencode --continue.');
    // each command stays on one line (a narrow dialog would break it at its hyphens)
    for (const cmd of ['claude --continue', 'opencode --continue']) {
      const code = within(dialog).getByText(cmd);
      expect(code.tagName).toBe('CODE');
      expect(getComputedStyle(code).whiteSpace).toBe('nowrap');
    }
  });
});

describe('(installers) WorkspaceCard: the link to run halugraph on your computer (spec §13.14 Downloads)', () => {
  const BLOCK = { windows: { href: '/_/dl/0123456789abcdef/halugraph-0.7.0-abc1234-windows-setup.exe', size: 3_412_345 }, installSh: 'https://halugraph.com/install.sh', all: '/_/download', macosPreview: true };
  afterEach(() => document.getElementById(DOWNLOADS_BLOCK_ID)?.remove());
  const card = () => render(<WorkspaceCard workspace={{ status: 'running', since: '2026-10-01T12:00:00Z' }} now={Date.parse('2026-10-01T12:05:00Z')} busy={false} onStop={async () => {}} onRestart={() => {}} />);

  it('with the gateway\'s downloads on the page: "Run halugraph on your computer" → /_/download', () => {
    document.head.insertAdjacentHTML('beforeend', `<script type="application/json" id="${DOWNLOADS_BLOCK_ID}">${JSON.stringify(BLOCK)}</script>`);
    card();
    const link = within(screen.getByTestId('workspace')).getByRole('link', { name: DOWNLOAD_LINK_TEXT });
    expect(DOWNLOAD_LINK_TEXT).toBe('Run halugraph on your computer');
    expect(link).toHaveAttribute('href', '/_/download');
  });

  it('without them (a release without packages: /_/download is the 404 page): no link', () => {
    card();
    expect(screen.queryByRole('link', { name: DOWNLOAD_LINK_TEXT })).toBeNull();
  });
});

describe('(halugraph AI, spec §13.17) HalugraphAiCard: today\'s use, the reset, the problem, where to start it', () => {
  /** 19:00 UTC: the day's budgets reset in 5 h. */
  const NOW = Date.parse('2026-10-11T19:00:00Z');
  const ai = (extra: Partial<CloudAiInfo> = {}): CloudAiInfo => ({ model: 'gemini-3.8-flash', usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z', ...extra });
  const card = (info: CloudAiInfo, host = 'halugraph.com') => {
    render(<HalugraphAiCard ai={info} host={host} now={NOW} />);
    return screen.getByTestId('halugraph-ai');
  };
  /** The determinate bar MUI draws: its first bar is moved left by (100 − value) %. */
  const barShift = (el: HTMLElement) => (el.querySelector('.MuiLinearProgress-bar1') as HTMLElement | null)?.style.transform;

  it('"Today: $0.42 of $5.00 — resets at 00:00 UTC (in 5 h)", a bar at 8.4 %, and the spec\'s text with the restart hint', () => {
    const c = card(ai());
    expect(within(c).getByRole('heading', { name: 'halugraph AI' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'halugraph AI' })).toBe(c);
    expect(c).toHaveTextContent('Today: $0.42 of $5.00 — resets at 00:00 UTC (in 5 h)');
    expect(within(c).getByText('$0.42').tagName).toBe('STRONG');
    const bar = within(c).getByRole('progressbar', { name: AI_CARD_TEXT.barLabel });
    expect(bar).toHaveAttribute('aria-valuenow', '8.4');
    expect(bar).toHaveAttribute('aria-valuetext', '$0.42 of $5.00');
    expect(barShift(bar)).toBe('translateX(-91.6%)');
    expect(c).toHaveTextContent(
      "Gemini 3.8 Flash for OpenCode, paid for by halugraph.com. Start it from a project's Agent panel: OpenCode → halugraph AI (not there? restart your workspace). Everything OpenCode works with goes through halugraph.com to Google's Gemini API — see Privacy in the docs.",
    );
    expect(within(c).queryByRole('alert')).toBeNull();
  });

  it('names the model the site set up and the site it runs on (prose host, no port)', () => {
    const c = card(ai({ model: 'gemini-3-pro-preview', usedMicroUsd: 0, budgetMicroUsd: 7_500_000 }), 'hlg.localhost');
    expect(c).toHaveTextContent('Today: $0.00 of $7.50');
    expect(c).toHaveTextContent('Gemini 3 Pro Preview for OpenCode, paid for by hlg.localhost.');
    expect(c).toHaveTextContent("goes through hlg.localhost to Google's Gemini API");
    expect(within(c).getByRole('progressbar', { name: AI_CARD_TEXT.barLabel })).toHaveAttribute('aria-valuenow', '0');
  });

  it('several models: names each; one in a list reads as one', () => {
    const m = (model: string) => ({ model, thinking: 'medium' as const });
    const c = card(ai({ model: 'gemini-helium', models: [m('gemini-helium'), m('gemini-4-carbon')] }));
    expect(c).toHaveTextContent('Gemini Helium or Gemini 4 Carbon for OpenCode, paid for by halugraph.com. Start it');
    expect(AI_CARD_TEXT.about(['gemini-1', 'gemini-2', 'gemini-3'], 'x')).toMatch(/^Gemini 1, Gemini 2 or Gemini 3 for OpenCode/);
    expect(AI_CARD_TEXT.about(['gemini-1'], 'x')).toBe(AI_CARD_TEXT.about('gemini-1', 'x'));
  });

  it("a local model: where it runs and whether it can be reached, beside a problem of Google's; without one no word of it", () => {
    const local = { model: 'local-test-35b', name: 'Test 35B', state: 'ready' as const };
    const problem = { code: 'budget-user' as const, text: AI_BUDGET_USER_TEXT };
    const c = card(ai({ problem, local }));
    expect(within(c).getByTestId('halugraph-ai-local')).toHaveTextContent('Test 35B: ready · free, on a computer of whoever runs halugraph.com, not at Google');
    expect(c).toHaveTextContent('With Gemini, everything OpenCode works with goes through halugraph.com to Google');
    expect(within(c).getByRole('alert')).toHaveTextContent(AI_BUDGET_USER_TEXT);
    expect(AI_CARD_TEXT.local({ ...local, state: 'off' }, 'x')).toMatch(/^Test 35B: not reachable right now · /);
    expect(AI_CARD_TEXT.local({ ...local, state: 'starting' }, 'x')).toMatch(/^Test 35B: starting · /);
    cleanup();
    expect(within(card(ai())).queryByTestId('halugraph-ai-local')).toBeNull();
  });

  it('a use below half a cent reads "<$0.01"; the bar follows the use, never the remainder', () => {
    const c = card(ai({ usedMicroUsd: 3_000 }));
    expect(c).toHaveTextContent('Today: <$0.01 of $5.00');
    expect(barShift(within(c).getByRole('progressbar', { name: AI_CARD_TEXT.barLabel }))).toBe('translateX(-99.94%)');
  });

  it.each([
    ['budget-user', AI_BUDGET_USER_TEXT],
    ['budget-total', AI_BUDGET_TOTAL_TEXT],
    ['off', AI_OFF_TEXT],
  ] as const)('a problem (%s) shows its text', (code, text) => {
    const c = card(ai({ usedMicroUsd: 4_950_000, problem: { code, text } }));
    expect(within(c).getByRole('alert')).toHaveTextContent(text);
    expect(c).toHaveTextContent('Today: $4.95 of $5.00');
  });

  it('a day charged above the budget (early ends charged as reserved): the bar stops at 100 %', () => {
    const c = card(ai({ usedMicroUsd: 5_120_000, problem: { code: 'budget-user', text: AI_BUDGET_USER_TEXT } }));
    expect(c).toHaveTextContent('Today: $5.12 of $5.00');
    const bar = within(c).getByRole('progressbar', { name: AI_CARD_TEXT.barLabel });
    expect(bar).toHaveAttribute('aria-valuenow', '100');
    expect(barShift(bar)).toBe('translateX(0%)');
  });

  it('the service does not answer (the numbers are 0): only the problem, no "$0.00 of $0.00" and no bar', () => {
    const c = card(ai({ usedMicroUsd: 0, budgetMicroUsd: 0, problem: { code: 'off', text: AI_OFF_TEXT } }));
    expect(within(c).getByRole('alert')).toHaveTextContent(AI_OFF_TEXT);
    expect(c).not.toHaveTextContent('Today:');
    expect(within(c).queryByRole('progressbar')).toBeNull();
    expect(c).toHaveTextContent('Gemini 3.8 Flash for OpenCode');
  });

  it('a reset time that cannot be read says only "resets at 00:00 UTC"', () => {
    const c = card(ai({ resetsAt: 'soon' }));
    expect(c).toHaveTextContent('Today: $0.42 of $5.00 — resets at 00:00 UTC.');
    expect(c).not.toHaveTextContent('(—)');
  });

  it('"halugraph AI" stays lower-case: never "Halugraph AI", never upper-cased or capitalized by a style', () => {
    const c = card(ai({ problem: { code: 'budget-total', text: AI_BUDGET_TOTAL_TEXT } }));
    expect(c.textContent).not.toMatch(/Halugraph AI/);
    for (const el of [c, ...c.querySelectorAll<HTMLElement>('*')]) {
      if (!el.textContent?.includes('halugraph AI')) continue;
      expect(getComputedStyle(el).textTransform, el.outerHTML.slice(0, 120)).not.toMatch(/uppercase|capitalize/);
    }
  });
});

describe('PasswordCard (spec §13.3 Sign-up with a CD-Key)', () => {
  const setup = (onChange: (r: { current: string; next: string }) => Promise<void> = async () => {}) => {
    const change = vi.fn(onChange);
    render(<PasswordCard login="bob" onChange={change} />);
    const field = (name: string) => screen.getByLabelText(name, { exact: true });
    return { change, user: userEvent.setup(), current: field('Current password'), next: field('New password'), button: screen.getByRole('button', { name: 'Change password' }) };
  };

  it('has the fields a password manager knows, both hidden until asked', async () => {
    const t = setup();
    expect(screen.getByRole('region', { name: 'Password' })).toBeInTheDocument();
    expect(t.current).toHaveAttribute('type', 'password');
    expect(t.current).toHaveAttribute('autocomplete', 'current-password');
    expect(t.next).toHaveAttribute('autocomplete', 'new-password');
    expect(document.querySelector('input[autocomplete="username"]')).toHaveValue('bob');
    expect(t.next).toHaveAccessibleDescription('At least 10 characters.');
    expect(t.button).toBeDisabled();
    await t.user.click(screen.getByRole('button', { name: 'Show the new password' }));
    expect(t.next).toHaveAttribute('type', 'text');
    expect(t.current).toHaveAttribute('type', 'password');
    await t.user.click(screen.getByRole('button', { name: 'Hide the new password' }));
    expect(t.next).toHaveAttribute('type', 'password');
  });

  it('sends both with Enter, then says what happened, empty and hidden again', async () => {
    const t = setup();
    await t.user.type(t.current, 'a long password');
    await t.user.click(screen.getByRole('button', { name: 'Show the new password' }));
    await t.user.type(t.next, 'another long password{Enter}');
    expect(t.change).toHaveBeenCalledExactlyOnceWith({ current: 'a long password', next: 'another long password' });
    const done = await screen.findByRole('status');
    expect(done).toHaveTextContent('Changed. Your other browsers were signed out.');
    expect(done).toHaveFocus();
    expect(t.current).toHaveValue('');
    expect(t.next).toHaveValue('');
    expect(t.next).toHaveAttribute('type', 'password');
    await t.user.type(t.current, 'x');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a short new password costs no request: the field says so and has the focus', async () => {
    const t = setup();
    await t.user.type(t.current, 'a long password');
    await t.user.type(t.next, '123456789{Enter}');
    expect(t.change).not.toHaveBeenCalled();
    expect(t.next).toHaveFocus();
    expect(t.next).toBeInvalid();
    expect(t.next).toHaveAccessibleDescription(SIGNUP_PASSWORD_TEXT);
  });

  it('a refusal shows at its field, keeps both texts and moves the focus there; any other one shows below', async () => {
    let error = new CloudApiError(403, 'That is not your current password', undefined, 'cloud-password-wrong');
    const t = setup(async () => {
      throw error;
    });
    await t.user.type(t.current, 'wrong');
    await t.user.type(t.next, 'another long password');
    await t.user.click(t.button);
    expect(t.current).toHaveAccessibleDescription('That is not your current password');
    expect(t.current).toHaveFocus();
    expect(t.next).toHaveValue('another long password');
    expect(t.next).not.toBeInvalid();
    error = new CloudApiError(503, 'halugraph is busy', 'Try again in a moment.', 'busy');
    await t.user.click(t.button);
    expect(await screen.findByRole('alert')).toHaveTextContent('halugraph is busyTry again in a moment.');
    expect(t.current).not.toBeInvalid();
  });

  it('one request at a time', async () => {
    let finish: () => void = () => {};
    const t = setup(() => new Promise((r) => (finish = r)));
    await t.user.type(t.current, 'a long password');
    await t.user.type(t.next, 'another long password{Enter}{Enter}');
    await t.user.click(t.button);
    expect(t.change).toHaveBeenCalledTimes(1);
    expect(t.next).toHaveAttribute('readonly');
    finish();
    await screen.findByRole('status');
  });
});

describe('browserName: the browsers of phones, too', () => {
  it.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.0.0 Mobile/15E148 Safari/604.1', 'Chrome on iOS'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1', 'Safari on iOS'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/146.0 Mobile/15E148 Safari/605.1.15', 'Firefox on iOS'],
    ['Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36 EdgA/143.0.0.0', 'Edge on Android'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36', 'Chrome on Windows'],
  ])('%s', (ua, name) => expect(browserName(ua)).toBe(name));
});
