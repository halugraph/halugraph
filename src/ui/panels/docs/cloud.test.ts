/**
 * *(M7)* The cloud and push parts of the user documentation quote the product word for word:
 * `docs/user/cloud.md` (halugraph.com), `git-and-history.md` › Push and `troubleshooting.md` › A preview does not
 * open (halugraph.com). The sentences, button labels and limits below come from the modules that show them; reword
 * one there and this test fails until the docs follow. *(OpenCode)* The workspace's three agents, OpenCode's sign-in
 * (spec §13.4) and where it keeps it. *(halugraph AI, spec §13.17)* The section "halugraph AI": the refusal texts of
 * `src/shared/halugraphAi.ts` verbatim, the launcher's labels and the facts of its note (`src/ui/launcher/model.ts`),
 * the launcher's `--continue` line, what goes where, and "halugraph AI" never capitalised.
 *
 * Test-only (reads the repository with node:fs).
 */
import { USE_MY_OWN_AI } from '../../launcher/AutoStartNotice';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_CONNECTIONS } from '../../../cloud/assistants/service';
import { CONNECTION_MAX_MS, REFRESH_IDLE_MS } from '../../../cloud/assistants/store';
import { RATE_RULES, PASSWORD_FAILURE_LOGIN_RULE, PASSWORD_FAILURE_RULE, PASSWORD_SUCCESS_RULE } from '../../../cloud/auth/rateLimit';
import { PREVIEW_PAGE_TEXT } from '../../../cloud/gateway/pages';
import { LANDING_TEXT } from '../../../cloud/gateway/site';
import { WRONG_PASSWORD_TEXT } from '../../../dashboard/api';
import { DASH_LABELS, ONLY_SELECT, TARGET_STEPS } from '../../../dashboard/labels';
import { EMPTY_PROJECTS_TEXT } from '../../../dashboard/ProjectsCard';
import { HIDE_AFTER_UPLOAD_TEXT, UPLOAD_ZIP_TEXT, ZIP_KEEP_HELP, zipFileProblem } from '../../../dashboard/ProjectDialogs';
import { UPLOAD_BROKE_OFF_TEXT } from '../../../dashboard/uploadZip';
import { zipErrorText } from '../../../shared/zipText';
import { DEFAULT_DOWNLOAD_GB_PER_DAY, MAX_ZIP_UPLOAD_MB, ZIP_DOWNLOAD_LIMITS, ZIP_STREAM_LIMITS, ZIP_UPLOAD_LIMITS } from '../../../shared/zipRules';
import { AGENT_FILES_HIDE, AGENT_FILES_TUTORIAL, agentFilesNote, agentFilesNoteText } from '../../launcher/model';
import { AI_STOPPED_TITLE, AI_SUBCHOICE_LABEL, HALUGRAPH_AI_LABEL, HALUGRAPH_AI_NOTE, OWN_AI_LABEL, GEMINI_MODEL_LABEL, AI_MODEL_LABEL, HALUGRAPH_AI_LOCAL_NOTE, HALUGRAPH_AI_MODELS_RESTART } from '../../launcher/model';
import { AI_BUDGET_TOTAL_TEXT, AI_BUDGET_USER_TEXT, AI_DIR_IN_CONTAINER, AI_REFUSALS, HALUGRAPH_AI } from '../../../shared/halugraphAi';
import { ZIP_SKIP_TEXT, ZIP_TEXT, zipTooLargeText } from '../../cloud/zip/text';
import { ADD_STEPS, ASSISTANTS_TEXT, CONNECT_TEXT, CONNECTION_DAYS, PRIVACY_TEXT } from '../../../dashboard/assistantsText';
import { SIGN_IN_TEXT } from '../../../dashboard/SignInPage';
import { SIGN_UP_TEXT } from '../../../dashboard/SignUpPage';
import { SIGNUP_LINK } from '../../../shared/cloudApi';
import { PUBLISH_PROBLEM_TEXT } from '../../../shared/cloudApi';
import { newBranchName, publishLoginProblem, usageLevel } from '../../../shared/cloudNames';
import { siteRefusalText } from '../../../shared/sitePaths';
import { HOSTED_NETWORK_HINT } from '../../api/client';
import { OUTDATED_TEXT } from '../../cloud/CloudBanner';
import { PUBLISH_TEXT } from '../../cloud/publish';
import { FEATURED_TEXT, featuredLabel, featuredWaitingLabel } from '../../../shared/featured';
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
/** *(halugraph AI)* The launcher script the supervisor writes in the workspace (spec §13.17 The workspace's side). */
const AI_LAUNCHER = `${AI_DIR_IN_CONTAINER}/opencode`;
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

  // *(spec §13.3 Already signed in, §13.14)* signed in, the front page stays; its Sign in leads to the dashboard
  it('signed in: the front page stays the front page, and its Sign in goes to the dashboard (both sign-in kinds)', () => {
    const github = oneLine(section(read('cloud'), 'Signing in'));
    expect(github).toContain('The front page stays the front page when you are signed in');
    expect(github).toContain(`**${LANDING_TEXT.github.signIn}** there then takes you straight to your dashboard`);
    expect(github).toContain('chooses **Sign out** on your dashboard first');
    const password = oneLine(section(read('cloud'), 'Password sign-in (demos)'));
    expect(password).toContain(`When you are already signed in, **${LANDING_TEXT.password.signIn}** on the front page takes you straight to your dashboard`);
    // the sign-in page shows only the sign-in: the downloads are the front page's
    expect(password).not.toContain('Run it on your computer');
    // the anti-phishing hint names its page, whatever sentence comes before it
    expect(password).toContain('The sign-in page names the only address that ever asks for your password');
    expect(oneLine(read('cloud'))).not.toMatch(/landing page is the dashboard|lands? you on your dashboard when you open/);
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

  // *(assistants, spec §13.19)* the card, the page of agreement, the steps, and what it cannot do
  it('your own assistant: the steps, the texts of the page and the card, the limits', () => {
    const sec = flat(section(read('cloud'), 'Your own assistant'));
    for (const s of Object.values(ADD_STEPS)) {
      expect(sec).toContain(ASSISTANTS_TEXT.add(s.name));
      expect(sec).toContain(s.href);
      for (const step of s.steps.slice(1)) expect(sec).toContain(step);
      expect(sec).toContain(s.note);
      expect(sec).toContain(ASSISTANTS_TEXT.phone(s.name, s.link));
    }
    for (const t of [CONNECT_TEXT.cannot, CONNECT_TEXT.work, CONNECT_TEXT.ended, ASSISTANTS_TEXT.address, PRIVACY_TEXT.passed, PRIVACY_TEXT.notes(), PRIVACY_TEXT.secrets]) expect(sec).toContain(t);
    expect(sec).toContain(`${RATE_RULES['assistant-send'].capacity} messages a minute or ${RATE_RULES['assistant-send-day'].capacity} a day, or open more than ${RATE_RULES['assistant-open'].capacity} projects a day`);
    expect(sec).toContain(`at most ${MAX_CONNECTIONS}`);
    expect([CONNECTION_DAYS.most * 86_400_000, CONNECTION_DAYS.unused * 86_400_000]).toEqual([CONNECTION_MAX_MS, REFRESH_IDLE_MS]);
    expect(sec).toContain(`after ${CONNECTION_DAYS.unused} days without use and after ${CONNECTION_DAYS.most} days at the latest`);
    expect(read('agent')).toContain('cloud.md#your-own-assistant');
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
  it('(spec §13.3 Sign-up with a CD-Key) "Create an account" quotes the sign-up page', () => {
    const md = oneLine(section(read('cloud'), 'Create an account'));
    for (const label of [SIGN_UP_TEXT.key, SIGN_UP_TEXT.login, SIGN_UP_TEXT.password, SIGN_UP_TEXT.show, SIGN_UP_TEXT.submit, SIGNUP_LINK.link]) expect(md).toContain(`**${label}**`);
    for (const text of [SIGNUP_LINK.question, SIGN_UP_TEXT.closed, 'BCDFG-HJKMN-…', 'That login name is not available', 'This CD-Key has already been used']) expect(md).toContain(`*${text}`);
    expect(SIGN_UP_TEXT.keyHelp).toContain('BCDFG-HJKMN-…');
  });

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

    // *(featured, spec §13.16)* the chips, the artist profile, the opt-out and the admin's buttons, as the product says them
    it('Featured on halugraph.cc: the chips as featuredLabel and featuredWaitingLabel write them', () => {
      expect(featuredLabel('halugraph.cc')).toBe('Featured at halugraph.cc');
      expect(featuredWaitingLabel('halugraph.cc')).toBe('Awaiting review at halugraph.cc');
      const md = oneLine(section(read('cloud'), 'Publishing'));
      expect(md).toContain(`**${featuredLabel('halugraph.cc')}**`);
      expect(md).toContain(`**${featuredWaitingLabel('halugraph.cc')}**`);
    });

    it('Featured on halugraph.cc: the artist profile, the opt-out and the admin card, in bold where the dashboard has them', () => {
      const md = oneLine(section(read('cloud'), 'Publishing'));
      for (const label of [DASH_LABELS.artistProfile, DASH_LABELS.artistName, DASH_LABELS.homepage, DASH_LABELS.noFeature, DASH_LABELS.featuredWorks, DASH_LABELS.pin, DASH_LABELS.unpin, DASH_LABELS.approve, DASH_LABELS.moveUp, DASH_LABELS.moveDown, DASH_LABELS.moveTo, DASH_LABELS.makeHero]) {
        expect(md, label).toContain(`**${label}**`);
      }
      // what the dashboard and the editor say, in their words
      expect(sec).toContain(`always shown with your login`);
      expect(FEATURED_TEXT.artistNameHelp('halugraph.cc')).toBe('Shown with your works on halugraph.cc, with your login.');
      expect(FEATURED_TEXT.noFeatureHelp('halugraph.cc')).toContain('Works featured now are taken off.');
      expect(sec).toContain('turning it on takes off any that are pinned now');
      expect(FEATURED_TEXT.unpublish('halugraph.cc')).toContain("publishing again doesn't bring it back");
      expect(sec).toContain("publishing again doesn't bring it back");
      expect(FEATURED_TEXT.siteTextCard).toContain('PNG, JPEG or WebP, still, at most 4 MiB, 100–4096 px');
      expect(sec).toContain('a still PNG, JPEG or WebP of at most 4 MB and 100–4096 pixels');
    });

    it('Featured on halugraph.cc: the chip shows while the work is shown (or awaits review), not for every pin; what does not work inside the page (R4-7)', () => {
      // the chip follows cloudSiteFeaturedOf: shown, or a pin waiting for approval — nothing in any other state
      const md = oneLine(section(read('cloud'), 'Publishing'));
      expect(md).toContain(`While one of your works is shown there, its row on the dashboard and the project page's Publish dialog say **${featuredLabel('halugraph.cc')}**`);
      expect(md).not.toContain('When one of your works is pinned, its row');
      // the artists get the admins' sentence: the frame on halugraph.cc allows less than the work's own address
      const inside = "use the camera, microphone, MIDI or motion sensors, offer downloads, or navigate away don't work";
      expect(FEATURED_TEXT.adminPinHelp('halugraph.cc')).toContain(inside);
      expect(sec).toContain(`On halugraph.cc your work runs inside the page: works that ${inside} there`);
    });

    it('Featured on halugraph.cc: Approve also for a work whose artist profile changed since it was approved (lead decision D1)', () => {
      const md = oneLine(section(read('cloud'), 'Publishing'));
      expect(md).toContain(`**${DASH_LABELS.approve}** (for a work republished since: it puts the new build you looked at on the page; and for one whose artist profile changed since you approved it: approving it again says you have looked)`);
    });
  });

  // *(OpenCode, spec §13.4)* the third agent of the workspace: how it signs in, where it keeps that, how it continues
  describe('the agents in your workspace (OpenCode)', () => {
    it('the workspace has all three agents; Claude Code and OpenCode continue after a stop — (halugraph AI) through its launcher, else with your own AI', () => {
      const ws = oneLine(section(read('cloud'), 'Your workspace'));
      expect(ws).toContain('the agents (`claude`, `codex`, `opencode`)');
      expect(ws).toContain(
        `Claude Code picks up where it was with \`claude --continue\`, OpenCode with \`${AI_LAUNCHER} --continue\` if you used halugraph AI (where your site also has a model outside Google, [name the model](#halugraph-ai)), else \`opencode --continue\` (with your own AI — without a model of your own, that is OpenCode Zen's free trial model)`,
      );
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
      // *(halugraph AI)* no key of a model provider in the workspace; OpenCode may use halugraph AI instead
      expect(sec).toContain("For Claude Code and Codex, sign in to your own account — halugraph.com never puts a model provider's key into your workspace.");
      expect(sec).toContain('For OpenCode you can also use halugraph AI');
      expect(flat(read('cloud'))).not.toContain('never puts any key of its own into your workspace');
    });
  });

  it('push in the cloud', () => {
    expect(doc).toContain('Authorize on GitHub');
    expect(doc).toContain('Only select repositories');
    expect(doc).toContain('codex login --device-auth');
    expect(doc).toContain(`\`${HOSTED_CODEX_LINE}\``); // (finding 45) the manual Codex line of the connect card and the tutorial
    // *(M7, zip)* the owner's sentence (spec §13.9 Backups), as the dashboard says it
    expect(doc).toContain('halugraph.com keeps no backups — Push or Download .zip is your backup.');
    expect(doc).not.toContain('Push is your backup');
  });
});

// *(halugraph AI, spec §13.17)* OpenCode with Gemini paid for by the site: how to start it, what goes where, the texts
describe('docs/user/cloud.md › halugraph AI', () => {
  const sec = () => flat(section(read('cloud'), 'halugraph AI'));

  it('has its own section, and "halugraph AI" is never capitalised on any page', () => {
    expect(HALUGRAPH_AI).toBe('halugraph AI');
    expect(read('cloud')).toContain('\n## halugraph AI\n');
    for (const page of PAGE_ORDER) expect(read(page), page).not.toMatch(/Halugraph AI/);
  });

  it("it starts by itself, and the way back in the notice's own words; by hand: OpenCode, then halugraph AI under Model for OpenCode, then Start; not there: restart", () => {
    const s = sec();
    expect(s).toContain('Nothing to sign in to: it starts by itself when you open a project');
    expect(s).toContain(`Press ${USE_MY_OWN_AI} there to stop it`);
    expect(s).toContain("To start it by hand, in a project's Agent panel choose OpenCode, then halugraph AI under Model for OpenCode, then Start.");
    expect(s).toContain('Not there? Restart your workspace (File → Restart workspace…).');
    // the launcher's own labels
    for (const label of [HALUGRAPH_AI_LABEL, OWN_AI_LABEL, AI_SUBCHOICE_LABEL]) expect(s, label).toContain(label);
  });

  it('what goes where: everything OpenCode works with goes to Google; abuse logging; the pseudonymous id; amounts, not contents', () => {
    const s = sec();
    expect(s).toContain(
      "Everything OpenCode works with — your messages, the project files it reads, the output of the commands it runs — goes through halugraph.com to Google's Gemini API.",
    );
    expect(s).toContain('Google does not use it to improve its products, but keeps it for a limited time to detect abuse.');
    expect(s).toContain('halugraph.com records how much you used per day, not what you sent');
    expect(s).toContain('a pseudonymous id for your account (not your name)');
    expect(s).toContain('OpenCode keeps its own sessions in your workspace, as always.');
    // Privacy and backups points there
    const privacy = flat(section(read('cloud'), 'Privacy and backups'));
    expect(privacy).toContain('halugraph AI requests pass through halugraph.com to Google, or to a computer of whoever runs the site if you chose the model there');
    expect(privacy).toContain('halugraph.com keeps only how much each request used and how it ended (its size, cost, status and time, and for a day the last error you got) — not what you sent');
  });

  it("the launcher's note (HALUGRAPH_AI_NOTE) and this section say the same facts", () => {
    const text = flat(HALUGRAPH_AI_NOTE('halugraph.com', 'gemini-3.8-flash', 5_000_000));
    for (const fact of ['Gemini 3.8 Flash', "Google's Gemini API", 'paid for by halugraph.com', '00:00 UTC', 'to detect abuse', 'does not use it to improve its products', 'not what you sent']) {
      expect(text, fact).toContain(fact);
      expect(sec(), fact).toContain(fact);
    }
  });

  it('several models: where to choose, what it costs, /models, the line to continue with one, the restart, the 12 hours', () => {
    const s = sec();
    expect(s).toContain(`choose one under ${GEMINI_MODEL_LABEL} before you press Start`);
    expect(s).toContain('Gemini 4 Carbon about 2.7 times as fast as Gemini Helium');
    expect(s).toContain('type `/models`');
    expect(s).toContain(`\`${AI_LAUNCHER} --halugraph-model=gemini-4-carbon --continue\``);
    expect(HALUGRAPH_AI_MODELS_RESTART.toLowerCase()).toContain('restart your workspace to get its current models');
    expect(s).toContain('"Restart your workspace to get its current models"');
    const kept = 'may also keep parts of a session for up to 12 hours, so that repeated steps cost less';
    for (const text of [s, flat(HALUGRAPH_AI_NOTE('halugraph.com', 'gemini-4-carbon', 5_000_000, 'yours'))]) expect(text).toContain(kept);
  });

  it("a model that is not at Google: where it stands, where everything goes, titles, and that a session is continued by the model's name", () => {
    const s = sec();
    const note = flat(HALUGRAPH_AI_LOCAL_NOTE('halugraph.com', 'Test 35B'));
    expect(s).toContain(`It then stands last under ${AI_MODEL_LABEL}`);
    for (const fact of ['uses none of your budget', 'a computer of whoever runs', 'in memory for a while', 'a smaller model', 'minutes before the first word', 'computer may be off']) {
      expect(note, fact).toContain(fact);
      expect(s, fact).toContain(fact);
    }
    expect(s).toContain('it never starts by itself');
    expect(s).toContain('A session started with it stays with it, so nothing of it goes to Google');
    expect(s).toContain('the whole session so far goes along, and the titles go on to Google');
    expect(s).toContain('An older session you open there with `/sessions` goes on with the model it used last');
    expect(s).toContain('without a name the command stops and lists them');
  });

  it('the budget texts verbatim, and what to do when it stops OpenCode mid-compile', () => {
    const s = sec();
    expect(s).toContain(AI_BUDGET_USER_TEXT);
    expect(s).toContain(AI_BUDGET_TOTAL_TEXT);
    expect(s).toContain(`halugraph shows a notice ("${AI_STOPPED_TITLE}: …") with Use your own AI`);
    expect(s).toMatch(/cancel it \(the notice's Cancel compile\), start your own AI, and compile again/);
    expect(s).toContain('continue the session with your own AI through `opencode --continue`');
    // a step bigger than what is left (spec §13.17 The bound and admission: not "used up" while the dashboard shows money left)
    expect(s).toContain(AI_REFUSALS['budget-request'].text);
  });

  it('pictures and PDFs are sent again with every step; sound and video are not heard or seen', () => {
    const s = sec();
    expect(s).toContain('Pictures and PDFs OpenCode reads are sent again with every later step');
    expect(s).toContain('Sound and video files are not heard or seen through OpenCode.');
  });

  it("continuing a session: the launcher's --continue line; a plain opencode --continue uses your own AI", () => {
    const s = sec();
    expect(s).toContain(`Continuing a session after your workspace stopped: \`${AI_LAUNCHER} --continue\` in a terminal tab.`);
    expect(s).toContain('A plain `opencode --continue` uses your own AI.');
  });

  it('the key works only inside the workspace and changes at every start; the model and thinking are fixed; no Google tools', () => {
    const s = sec();
    expect(s).toContain(`its key (in \`${AI_DIR_IN_CONTAINER}/\`) is useless anywhere else and changes at every start`);
    expect(s).toContain('Anything in your workspace can use it within your budget');
    expect(s).toContain('Your site chooses the models and how much they think; your own OpenCode config cannot change that');
    expect(s).toContain('nor add Google Search or other Google tools');
  });
});

// *(M7, zip; spec §13.15 Project archives)* the dialogs' words, the hosted launcher's note and the limits
describe('docs/user/cloud.md › Download .zip and New project from a .zip', () => {
  const projects = flat(section(read('cloud'), 'Projects'));
  const agent = flat(section(read('cloud'), 'The agent in your workspace'));
  const MiB = 2 ** 20;

  it('where they are: the dashboard’s ⋮ item, the File menu, Start from → Upload a .zip', () => {
    expect(ZIP_TEXT.command).toBe('Download project as .zip…');
    expect(projects).toContain(`File → ${ZIP_TEXT.command}`);
    expect(projects).toContain(`⋮ → ${DASH_LABELS.downloadZip}`);
    expect(projects).toContain(`New project → ${DASH_LABELS.startFrom} → ${DASH_LABELS.uploadZip}`);
    expect(projects).not.toMatch(/\bTemplate\b choice/);
  });

  it("the download dialog's words: unsaved changes, counting, what it holds, the history, what is left out, Windows — and no Unblock advice", () => {
    for (const q of [ZIP_TEXT.unsaved, ZIP_TEXT.downloadSaved, ZIP_TEXT.saveAndDownload, ZIP_TEXT.counting, ZIP_TEXT.starting, ZIP_TEXT.intro, ZIP_TEXT.history, ZIP_TEXT.historyHelp, ZIP_TEXT.windowsUnpack, ZIP_SKIP_TEXT['nested-repository'], ZIP_SKIP_TEXT['special-file']]) {
      expect(projects, q).toContain(q);
    }
    expect(projects).toContain('`git config core.fileMode false`');
    // (Unblock is the admin page's button for publishing, elsewhere on the page)
    expect(projects).not.toMatch(/unblock/i);
  });

  it('the download limits are the code’s', () => {
    expect(zipTooLargeText(ZIP_DOWNLOAD_LIMITS)).toBe('Too large: a download holds at most 200 000 files and 2 GB.');
    expect(projects).toContain('at most 2 GB and 200 000 files');
    expect(ZIP_STREAM_LIMITS.downloadsPerHour).toBe(20);
    expect(DEFAULT_DOWNLOAD_GB_PER_DAY).toBe(10);
    expect(projects).toContain('20 downloads an hour and download 10 GB a day');
    // the throughput floor: 32 MiB per 10 minutes ≈ 56 KB/s
    expect(ZIP_STREAM_LIMITS.floorBytes / MiB).toBe(32);
    expect(ZIP_STREAM_LIMITS.floorWindowMs).toBe(10 * 60_000);
    expect(Math.round(ZIP_STREAM_LIMITS.floorBytes / (ZIP_STREAM_LIMITS.floorWindowMs / 1000) / 1000)).toBe(56);
    expect(projects).toContain('at least 32 MB every 10 minutes (about 56 KB/s)');
  });

  it("the upload's words: the trust sentence, the phases, Hide, the limit's refusal, the empty fields", () => {
    expect(UPLOAD_ZIP_TEXT).toContain('upload only a .zip you trust');
    expect(projects).toContain('Upload only a .zip you trust.');
    expect(projects).toContain('Its scripts and agent settings run when you or your agent use it.');
    for (const q of ['Starting your workspace…', 'Uploading <file>… 42 %', 'Unpacking and checking <file>…', HIDE_AFTER_UPLOAD_TEXT]) expect(projects, q).toContain(q);
    expect(MAX_ZIP_UPLOAD_MB).toBe(95);
    expect(zipFileProblem({ name: 'a.zip', size: 96 * MiB }, MAX_ZIP_UPLOAD_MB * MiB)).toBe('This file is 96 MB; an upload can be at most 95 MB.');
    expect(projects).toContain('at most 95 MB');
    expect(ZIP_UPLOAD_LIMITS.records).toBe(50_000);
    expect(projects).toContain('50 000 files and folders');
    expect(ZIP_KEEP_HELP).toBe("Leave it empty to keep the .zip's.");
    expect(projects).toContain("description empty to keep the `.zip`'s");
    // what it keeps and drops (spec §13.15: no ignored files, no node_modules)
    expect(projects).toContain("files the `.zip`'s own `.gitignore` ignores and anything under `node_modules`");
    // the agent-files check is a hint (R4-4 d)
    expect(projects).toContain('That check is only a hint: a `.zip` whose agent files all match can still run code');
  });

  it("the hosted launcher's note, its Hide this note and tutorial step 10", () => {
    const n = agentFilesNote('claude', { changed: ['x'], count: 1, source: 'upload' });
    expect(agent).toContain(n.lead.trim());
    expect(agent).toContain(`${n.text.trimStart()}${n.option}${n.end}`);
    expect(agentFilesNoteText('claude', { changed: ['x'], count: 1, source: 'upload' })).toContain(`${n.lead}\`x\`.`);
    expect(agent).toContain(AGENT_FILES_HIDE);
    expect(AGENT_FILES_TUTORIAL).toContain("read the Agent panel's note");
    expect(agent).toContain('Tutorial step 10 sends you to that note too');
    expect(agent).toContain('files that match halugraph\'s own do not make a project safe either');
  });
});

describe('docs/user/troubleshooting.md › A download or an upload fails (halugraph.com)', () => {
  const sec = flat(section(read('troubleshooting'), 'A download or an upload fails (halugraph.com)'));

  it("quotes the dialogs' own sentences", () => {
    for (const q of [zipTooLargeText(ZIP_DOWNLOAD_LIMITS), ZIP_TEXT.withoutHistoryFits, ZIP_TEXT.timeout, ZIP_TEXT.starting503, 'Choose a .zip file.', 'This file is <n> MB; an upload can be at most 95 MB.']) {
      expect(sec, q).toContain(q);
    }
    expect(zipFileProblem({ name: 'a.txt', size: 1 }, 2 ** 20)).toBe('Choose a .zip file.');
  });

  it("quotes an upload that broke off exactly: the gateway's lower-case sentences and the dashboard's own", () => {
    const quotes = [zipErrorText('upload-failed', {}).message, zipErrorText('upload-missing', {}).message, UPLOAD_BROKE_OFF_TEXT];
    expect(quotes).toEqual(['the upload broke off (or ended before the size the dashboard announced)', 'the .zip did not arrive', 'The upload broke off — check your connection and try again.']);
    for (const q of quotes) expect(sec, q).toContain(`"${q}"`);
    // no other spelling of it (a capital where the gateway writes none, a cut quote)
    let rest = sec;
    for (const q of quotes) rest = rest.split(`"${q}"`).join('');
    expect(rest).not.toMatch(/upload broke off|did not arrive/i);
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
