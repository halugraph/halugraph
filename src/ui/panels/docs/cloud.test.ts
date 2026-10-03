/**
 * *(M7)* The cloud and push parts of the user documentation quote the product word for word:
 * `docs/user/cloud.md` (halugraph.com), `git-and-history.md` › Push and `troubleshooting.md` › A preview does not
 * open (halugraph.com). The sentences, button labels and limits below come from the modules that show them; reword
 * one there and this test fails until the docs follow. *(OpenCode)* The workspace's three agents, OpenCode's sign-in
 * (spec §13.4) and where it keeps it.
 *
 * Test-only (reads the repository with node:fs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PASSWORD_FAILURE_LOGIN_RULE, PASSWORD_FAILURE_RULE, PASSWORD_SUCCESS_RULE } from '../../../cloud/auth/rateLimit';
import { PREVIEW_PAGE_TEXT } from '../../../cloud/gateway/pages';
import { LANDING_TEXT } from '../../../cloud/gateway/site';
import { WRONG_PASSWORD_TEXT } from '../../../dashboard/api';
import { DASH_LABELS, ONLY_SELECT, TARGET_STEPS } from '../../../dashboard/labels';
import { EMPTY_PROJECTS_TEXT } from '../../../dashboard/ProjectsCard';
import { SIGN_IN_TEXT } from '../../../dashboard/SignInPage';
import { PUBLISH_PROBLEM_TEXT } from '../../../shared/cloudApi';
import { newBranchName, publishLoginProblem, usageLevel } from '../../../shared/cloudNames';
import { siteRefusalText } from '../../../shared/sitePaths';
import { HOSTED_NETWORK_HINT } from '../../api/client';
import { OUTDATED_TEXT } from '../../cloud/CloudBanner';
import { PUBLISH_TEXT } from '../../cloud/publish';
import { HOSTED_CODEX_LINE } from '../../cloud/hosted';
import { RESTART_TIMEOUT_TEXT } from '../../cloud/restart';
import { SESSION_END_TEXT } from '../../cloud/session';
import { hostedTerminalStep } from '../../components/AgentConnectCard';
import { REMOTE_SIGN_IN_TEXT } from '../../git/flows';
import { aheadItem, pushResultText, remoteUrlProblem, uncommittedNote } from '../../git/model';
import { makeGitRemoteInfo } from '../../test/fixtures';
import { COPY_TIP } from '../PreviewPanel';
import { HOSTED_FRAME_TEXT } from '../preview/hostedFrame';
import { PAGE_ORDER } from './pages';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (page: string) => fs.readFileSync(path.join(REPO, 'docs/user', `${page}.md`), 'utf8');
/** Markdown without emphasis and line breaks, so a quote may wrap and be bold or italic. */
const flat = (md: string) => md.replace(/\*\*|(?<![`\w])\*(?!\*)|(?<!\w)_(?!\w)/g, '').replace(/\s*\n\s*/g, ' ');
/** Markdown without line breaks (emphasis kept), so a bold quote may wrap. */
const oneLine = (md: string) => md.replace(/\s*\n\s*/g, ' ');
/** The project's field for the workspace-local preview address, spelled at runtime (src/ui never names it: hostedFrame.test.ts). */
const LOCAL_FIELD = ['hosted.local', 'Preview', 'BaseUrl'].join('');
/** The section under heading `## <title>`, up to the next `## ` heading. */
function section(md: string, title: string): string {
  const start = md.indexOf(`\n## ${title}\n`);
  expect(start, `the section "## ${title}"`).toBeGreaterThanOrEqual(0);
  const end = md.indexOf('\n## ', start + 1);
  return end < 0 ? md.slice(start) : md.slice(start, end);
}

describe('docs/user/cloud.md quotes halugraph.com as it is', () => {
  const doc = flat(read('cloud'));

  it('is a page of the docs panel', () => {
    expect(PAGE_ORDER).toContain('cloud');
  });

  it('the session dialogs', () => {
    expect(doc).toContain(SESSION_END_TEXT['signed-out'].title);
    expect(doc).toContain(SESSION_END_TEXT['access-removed'].title);
    expect(doc).toContain(SESSION_END_TEXT['workspace-stopped'].title);
    expect(doc).toContain('Sign in again');
  });

  // *(spec §13.14)* the landing page's one sign-in link, as each sign-in kind labels it
  it("the landing page's sign-in link, in both sign-in kinds (spec §13.14)", () => {
    expect(oneLine(section(read('cloud'), 'Signing in'))).toContain(`Choose **${LANDING_TEXT.github.signIn}**`);
    expect(oneLine(section(read('cloud'), 'Password sign-in (demos)'))).toContain(`choose **${LANDING_TEXT.password.signIn}**`);
  });

  it('the update offer, the lost connection and the connect card', () => {
    expect(doc).toContain(OUTDATED_TEXT);
    expect(doc).toContain(RESTART_TIMEOUT_TEXT);
    expect(doc).toContain(HOSTED_NETWORK_HINT);
    expect(doc).toContain(hostedTerminalStep());
    expect(doc).toContain('File → Restart workspace…');
    expect(doc).toContain('File → Dashboard');
  });

  it('the usage levels (spec §13.5)', () => {
    expect(usageLevel(0.79)).toBe('ok');
    expect(usageLevel(0.8)).toBe('warn');
    expect(usageLevel(0.95)).toBe('critical');
    expect(usageLevel(0.98)).toBe('full');
    for (const pct of ['80 %', '95 %', '98 %']) expect(doc).toContain(pct);
  });

  it('the dashboard: every button, menu item and card it shows, in bold (src/dashboard/labels.ts)', () => {
    const md = oneLine(read('cloud'));
    for (const [key, label] of Object.entries(DASH_LABELS)) expect(md, key).toContain(`**${label}**`);
  });

  it("the push target picker's steps, in order and numbered as on the dashboard", () => {
    const md = oneLine(read('cloud'));
    let at = -1;
    TARGET_STEPS.forEach((step, i) => {
      const next = md.indexOf(`${i + 1}. **${step}**`);
      expect(next, step).toBeGreaterThan(at);
      at = next;
    });
    expect(doc).toContain(ONLY_SELECT);
  });

  // *(M7, auth: password, spec §13.3, §13.8)* the demo sign-in and Push with your own git sign-in in the workspace
  it('password sign-in (demos): the sign-in page as it is', () => {
    expect(doc).toContain(SIGN_IN_TEXT.title);
    expect(doc).toContain(SIGN_IN_TEXT.onlyHere("<the site's address>")); // spec §13.13: published sites are elsewhere
    expect(doc).toContain(WRONG_PASSWORD_TEXT);
    expect(doc).toContain('Too many sign-in attempts');
    // the empty project list's way to bring a project without GitHub: clone it into ~/projects/<name>
    expect(EMPTY_PROJECTS_TEXT.password).toContain('~/projects/<name>');
    expect(doc).toContain('`~/projects/<name>`');
  });

  it('password sign-in (demos): the lockout and the success limit as the gateway counts them, and a new password signs you out everywhere (spec §13.3 Limits)', () => {
    const minutes = (r: { capacity: number; refillPerSec: number }) => Math.round(r.capacity / r.refillPerSec / 60);
    for (const r of [PASSWORD_FAILURE_RULE, PASSWORD_FAILURE_LOGIN_RULE, PASSWORD_SUCCESS_RULE]) expect(minutes(r)).toBe(10);
    // per login and network (one network locks only itself out), and per login from everywhere
    expect(doc).toContain(`After ${PASSWORD_FAILURE_RULE.capacity} failed attempts at your login from one network`);
    expect(doc).toMatch(/that network cannot try your login for a while \(others still can\)/);
    expect(doc).toContain(`after ${PASSWORD_FAILURE_LOGIN_RULE.capacity} failed attempts from everywhere together, nobody can for a while`);
    expect(doc).toContain(`More than ${PASSWORD_SUCCESS_RULE.capacity} sign-ins to one login within 10 minutes`);
    expect(doc).toContain('a new password, it signs you out everywhere');
    // the old wording (any 10 failures lock the login for everyone) is gone
    expect(doc).not.toMatch(/your login is locked/);
  });

  it('Push from the workspace (password sign-in): the dialog and the git sign-in it asks for', () => {
    for (const q of ['credential.helper store', 'ssh-keygen -t ed25519', 'ssh -T git@github.com']) expect(REMOTE_SIGN_IN_TEXT.workspace).toContain(q);
    for (const q of ['`git config --global credential.helper store`', '`ssh-keygen -t ed25519`', '`~/.ssh/id_ed25519.pub`', '`ssh -T git@github.com`', 'Where should Push send this project?', 'Add and push']) {
      expect(doc, q).toContain(q);
    }
  });

  // *(spec §13.7 Preview access)*
  describe('Previews are private', () => {
    const sec = flat(section(read('cloud'), 'Previews are private'));

    it("the hosted Copy tooltip, the preview pages it names and the agent's local address", () => {
      expect(sec).toContain(COPY_TIP.hosted);
      expect(sec).toContain(PREVIEW_PAGE_TEXT.signInTitle);
      expect(sec).toContain(PREVIEW_PAGE_TEXT.deniedTitle);
      expect(sec).toContain(PREVIEW_PAGE_TEXT.newTab);
      expect(sec).toContain(`\`${LOCAL_FIELD}\``);
      // the 401 page names the field, never an address of its own
      expect(sec).not.toMatch(/which names the local one/);
      // its way out for an agent of an older workspace is the dashboard's own button
      expect(PREVIEW_PAGE_TEXT.agentRestart).toContain(`(${DASH_LABELS.restartWorkspace})`);
    });

    it('who gets what: a signed-out browser is asked to sign in; any other signed-in account, administrators included, gets the 404', () => {
      expect(sec).toContain('is not signed in to halugraph is asked to sign in');
      expect(sec).toContain(`Any other signed-in account — an administrator’s included — gets ${PREVIEW_PAGE_TEXT.notFound}`);
      expect(sec).not.toMatch(/someone you send the link to: they get/);
    });

    // *(spec §13.14 Preview hosts)* robots.txt keeps crawlers out; a link card shows at most the 401 page; rotate to retire
    it('search engines and link cards: no build in a card, a posted link retired by rotating', () => {
      expect(sec).toContain('Search engines are asked to stay away from previews');
      expect(sec).toContain(`a card of the notice ${PREVIEW_PAGE_TEXT.signInTitle}`);
      expect(sec).toContain(`${DASH_LABELS.rotateLink} retires it for good`);
    });

    it("previews on halugraph.com are the site's own subdomains, not a separate site", () => {
      expect(sec).toContain('`https://k3x7p2q5m4w7z6t2.halugraph.com/preview/latest/`');
      expect(sec).not.toMatch(/never touch your halugraph\.com account/);
    });
  });

  // *(spec §13.13)* the problem texts, the login sentence and the preview-address refusal, as the product writes them
  describe('Publishing', () => {
    const sec = flat(section(read('cloud'), 'Publishing'));

    it('the three problem texts, the login sentence and its reasons', () => {
      expect(sec).toContain(PUBLISH_PROBLEM_TEXT['not-allowed']);
      expect(sec).toContain(PUBLISH_PROBLEM_TEXT.blocked);
      // the login sentence with its placeholders, as publishLoginProblem writes it
      const login = publishLoginProblem('a_b', 'halugraph.cc')!.replace('“a_b”', '“<login>”').replace(/ — .*$/, ' — <why>.');
      expect(sec).toContain(login);
      for (const why of ['contains “_” (which a web address cannot hold)', 'ends with a hyphen', 'has hyphens in the third and fourth places']) expect(sec).toContain(flat(why));
      expect(publishLoginProblem('admin', 'halugraph.cc')).toContain('reserved');
      expect(publishLoginProblem('my-halugraph-x', 'halugraph.cc')).toContain('reserved');
    });

    it("the preview-address refusal, and the project dialog's Rotate preview link", () => {
      const text = siteRefusalText({ code: 'preview-link', rule: 'preview-address', path: 'PATH', other: 'ID.DOMAIN' });
      expect(sec).toContain(text.replace('PATH', '<file>').replace('ID.DOMAIN', '<id>.<preview domain>'));
      expect(sec).toContain(PUBLISH_TEXT.rotatePreview);
      expect(sec).toContain(`${DASH_LABELS.rotateLink} under ${DASH_LABELS.previewLink}`);
    });

    it("the project page's labels", () => {
      for (const q of [PUBLISH_TEXT.buttonLabel, PUBLISH_TEXT.makeDefault, PUBLISH_TEXT.statusLabel, PUBLISH_TEXT.unpublish, PUBLISH_TEXT.republishLatest]) expect(sec, q).toContain(q);
    });
  });

  // *(OpenCode, spec §13.4)* the third agent of the workspace: how it signs in, where it keeps that, how it continues
  describe('the agents in your workspace (OpenCode)', () => {
    it('the workspace has all three agents; Claude Code and OpenCode continue after a stop', () => {
      const ws = oneLine(section(read('cloud'), 'Your workspace'));
      expect(ws).toContain('the agents (`claude`, `codex`, `opencode`)');
      expect(ws).toContain('Claude Code picks up where it was with `claude --continue`, OpenCode with `opencode --continue`');
    });

    it("OpenCode's sign-in: opencode auth login, a device code (ChatGPT's setting first) or an API key, no browser sign-in, the first prompt withheld until a model is set up", () => {
      const sec = flat(section(read('cloud'), 'The agent in your workspace'));
      expect(sec).toContain('For OpenCode run `opencode`');
      expect(sec).toContain('run `opencode auth login` in a terminal tab');
      expect(sec).toContain('“ChatGPT Pro/Plus (headless)”');
      expect(sec).toMatch(/sign in with a device code \(for ChatGPT, turn on device-code login in ChatGPT's settings first/);
      expect(sec).toMatch(/other providers take an API key/);
      expect(sec).toMatch(/A sign-in in the browser cannot work here: its page calls back to your own computer/);
      expect(sec).toMatch(/starts it without the first prompt/);
      expect(sec).toMatch(/free trial model of OpenCode Zen/);
      expect(sec).toContain('Sign-ins are kept in your workspace (`~/.claude`, `~/.codex`, `~/.local/share/opencode`)');
    });
  });

  it('push in the cloud', () => {
    expect(doc).toContain('Authorize on GitHub');
    expect(doc).toContain('Only select repositories');
    expect(doc).toContain('codex login --device-auth');
    expect(doc).toContain(`\`${HOSTED_CODEX_LINE}\``); // (finding 45) the manual Codex line of the connect card and the tutorial
    expect(doc).toContain('halugraph.com keeps no backups — Push is your backup.');
  });
});

// *(spec §13.7 Preview access)*
describe('docs/user/troubleshooting.md › A preview does not open (halugraph.com) quotes the pages and messages', () => {
  const sec = flat(section(read('troubleshooting'), 'A preview does not open (halugraph.com)'));

  it("the preview host's pages, their links and the Preview panel's messages", () => {
    for (const q of [
      PREVIEW_PAGE_TEXT.deniedTitle,
      PREVIEW_PAGE_TEXT.tryAgain,
      PREVIEW_PAGE_TEXT.newTab,
      PREVIEW_PAGE_TEXT.signInTitle,
      PREVIEW_PAGE_TEXT.signInLink,
      PREVIEW_PAGE_TEXT.notFound,
      PREVIEW_PAGE_TEXT.asleep,
      HOSTED_FRAME_TEXT.moved,
      HOSTED_FRAME_TEXT['rate-limited'],
    ]) {
      expect(sec, q).toContain(q);
    }
  });

  it("the agent's way: the local address, or a restart of an older workspace", () => {
    expect(sec).toContain(`\`${LOCAL_FIELD}\``);
    expect(sec).toContain('File → Restart workspace…');
  });
});

describe('docs/user/git-and-history.md › Push quotes the push flow', () => {
  const doc = flat(read('git-and-history'));

  it('the dialogs and their buttons', () => {
    for (const label of ['Where should Push send this project?', 'Add and push', 'Save and push', 'Push saved commits', 'Pull and merge', 'Push as a new branch']) {
      expect(doc).toContain(label);
    }
  });

  it('the uncommitted files, the result, ↑N and the History mark', () => {
    expect(doc).toContain(uncommittedNote(3)!);
    const result = pushResultText({ pushed: true, remote: 'origin', branch: 'main', from: 'a1b2c3d9', to: 'e4f5a6b9' }, makeGitRemoteInfo());
    expect(doc).toContain(result);
    expect(doc).toContain(aheadItem(makeGitRemoteInfo({ ahead: 2 }))!.text);
    expect(doc).toContain('PUSHED');
  });

  it('the new branch name has the documented shape', () => {
    expect(newBranchName(new Date(Date.UTC(2026, 9, 1, 14, 30)))).toBe('halugraph/20261001-1430');
    expect(doc).toContain('halugraph/20261001-1430');
  });

  it('the refused remote addresses', () => {
    expect(remoteUrlProblem('ext::x')).not.toBeNull();
    expect(remoteUrlProblem('fd::3')).not.toBeNull();
    expect(remoteUrlProblem('-x')).not.toBeNull();
    for (const q of ['`ext::…`', '`fd::…`', 'starting with `-`']) expect(doc).toContain(q);
  });
});
