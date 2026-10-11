/**
 * The dashboard's side cards (src/dashboard/AccountCards.tsx) on their own. *(OpenCode, spec §13.4)* What the operator
 * can see names OpenCode's sign-ins (`~/.local/share/opencode`) next to Claude Code's and Codex's, in both sign-in
 * kinds; the stop dialog says how each agent continues (`claude --continue`, `opencode --continue`).
 * *(halugraph AI, spec §13.17)* The **halugraph AI** card: today's use of the budget, when it resets, the problem that
 * stops it, and where to start it.
 */
import { render as rtlRender, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { AboutCard, AI_CARD_TEXT, HalugraphAiCard, WorkspaceCard } from './AccountCards';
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
