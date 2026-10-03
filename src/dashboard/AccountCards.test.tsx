/**
 * The dashboard's side cards (src/dashboard/AccountCards.tsx) on their own. *(OpenCode, spec §13.4)* What the operator
 * can see names OpenCode's sign-ins (`~/.local/share/opencode`) next to Claude Code's and Codex's, in both sign-in
 * kinds; the stop dialog says how each agent continues (`claude --continue`, `opencode --continue`).
 */
import { render as rtlRender, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { AboutCard, WorkspaceCard } from './AccountCards';
import { DOWNLOAD_LINK_TEXT } from './Downloads';
import { DOWNLOADS_BLOCK_ID } from '../shared/desktop';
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
