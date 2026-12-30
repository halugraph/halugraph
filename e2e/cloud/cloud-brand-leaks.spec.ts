/**
 * The leak test of a whole site (spec §13.18): the gateway wears the sample pack with several lists of AIs, on a laptop and on a phone,
 * and every screen is opened and read: words, tooltips, accessible names, titles. None may name halugraph, nor an AI that is not on the
 * list, but for `REVIEWED`. (Every sentence of the guide, the tour and the notes: `src/ui/siteLeaks.test.tsx`; the servers' strings:
 * `src/server/siteWords.test.ts`.)
 */
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { packCopy } from '../../src/cloud/testing/samplePack';
import { noAutoStart } from './preview-steps';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, type CloudFixtures } from '../cloud';

const SLOW = { timeout: 60_000 };
/** Where the program's own name, or an agent's, is right on every site. */
const REVIEWED: [RegExp, string][] = [
  [/Runs on halugraph \S+/g, 'the line about the program'],
  [/Sample Studio runs on halugraph\. Commands, file names and what this guide says about halugraph on your own computer keep that name\./g, 'the line above the guide'],
  [/\binstall(ing)? halugraph\b/gi, 'the guide on the program itself'],
  [/\bhalugraph\/\d{8}-\d{4}\b/g, 'the branch of "Push as a new branch", as it is called in the repository'],
  [/[\w./~-]*halugraph[-/][\w./-]+|\.halugraph\b/g, 'commands, folders and the client in projects'],
  [/\bhalugraph (init|stop|<folder>|--[\w-]+)/g, 'commands'],
  [/[\w.]*halugraph(pub|pv)?\.localhost\S*/g, 'the hosts of this test'],
  [/runs in OpenCode/g, 'what the site’s own AI runs in, said once'],
];

const test = base.extend<CloudFixtures<BrowserContext>>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

/** All a visitor can read; not what runs in a terminal, whose words are the program's there. The guide only when asked for, without its code. */
const said = (page: Page, guide: boolean) =>
  page.evaluate((withGuide) => {
    const out = [document.title];
    const walk = (el: Element) => {
      if (/^(SCRIPT|STYLE|NOSCRIPT)$/.test(el.tagName) || el.classList.contains('xterm')) return;
      const inGuide = el.closest('[data-testid="docs-scroll"]') !== null;
      if (inGuide && (!withGuide || /^(PRE|CODE)$/.test(el.tagName))) return;
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden') return;
      for (const a of ['aria-label', 'title', 'placeholder', 'alt', 'aria-description']) out.push(el.getAttribute(a) ?? '');
      // a paragraph is one text, whatever is bold in it
      if (/^(P|LI|TD|TH|H[1-6]|BUTTON|LABEL)$/.test(el.tagName)) {
        const copy = el.cloneNode(true) as Element;
        if (inGuide) copy.querySelectorAll('pre, code').forEach((c) => c.remove());
        out.push(copy.textContent ?? '');
      }
      else for (const n of el.childNodes) if (n.nodeType === 3) out.push(n.textContent ?? '');
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) out.push(el.value);
      for (const c of el.children) walk(c);
    };
    walk(document.body);
    return out.filter((t) => t.trim()).join('\n');
  }, guide);

const AIS = { claude: /\bClaude\b/, codex: /\bCodex\b/, opencode: /\bOpenCode\b/ } as const;
const LISTS = [['site', 'claude', 'codex', 'opencode'], ['claude'], ['site']] as const;

for (const list of LISTS)
  for (const phone of [false, true])
    test.describe(`${list.join(', ')} on a ${phone ? 'phone' : 'laptop'}`, () => {
      test.use({
        ...(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } }),
        cloudOptions: async ({}, use) => {
          const pack = await packCopy((yaml) => `${yaml}\nagents: [${list.join(', ')}]\n`);
          await use({ auth: 'password', ai: true, config: { brandDir: pack.dir, signup: { open: true, limits: { quotaGb: 5 }, reservedLogins: [] } } as never });
          await pack.close();
        },
      });

      test('no screen names halugraph or another AI', async ({ page, context, cloud }, info) => {
        test.setTimeout(300_000);
        const leaks: string[] = [];
        const read = async (what: string, more = '', guide = false) => {
          await page.waitForTimeout(250);
          let text = `${await said(page, guide)}\n${more}`;
          for (const [re] of REVIEWED) text = text.replace(re, '');
          const bad = [/halugraph/i, ...(guide ? [] : Object.entries(AIS).flatMap(([id, re]) => ((list as readonly string[]).includes(id) ? [] : [re])))];
          if (!(list as readonly string[]).includes('site')) bad.push(/Sample AI/);
          for (const re of bad) for (const line of new Set(text.split('\n').filter((l) => re.test(l)))) leaks.push(`${what}: ${line.trim().slice(0, 200)}`);
          await page.screenshot({ path: info.outputPath(`${what.replace(/\W+/g, '-')}.png`) });
        };
        const alice = await cloud.api('alice');
        await alice.createProject('tones');
        await noAutoStart(alice, 'tones');

        for (const path of ['/', '/_/signin', '/_/signup', '/_/nothing-here', '/alice/tones/']) {
          await page.goto(`${cloud.origin}${path}`);
          await read(`signed out ${path}`, (await page.locator('meta[name="description"], meta[property^="og:"]').evaluateAll((m) => m.map((x) => x.getAttribute('content')))).join('\n'));
        }
        await cloud.signIn(page, 'alice', { returnPath: '/alice/' });
        await expect(page.getByTestId('project-row')).toBeVisible(SLOW);
        await read('dashboard');
        const screens = page.getByRole('navigation', { name: 'Screens' });
        if (phone)
          for (const s of ['Workspace', 'Settings']) {
            await screens.getByRole('button', { name: new RegExp(`^${s}`) }).tap();
            await read(`dashboard ${s}`);
          }
        await page.goto(`${cloud.origin}/alice/`);
        await page.getByRole('button', { name: 'New project', exact: true }).click();
        await expect(page.getByRole('dialog', { name: 'New project' })).toBeVisible();
        await read('new project');
        await page.goto(`${cloud.origin}/alice/`);
        if (phone) await screens.getByRole('button', { name: /^Workspace/ }).tap();
        await page.getByRole('button', { name: 'Stop workspace' }).click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await read('stop the workspace');
        await page.goto(`${cloud.origin}/_/admin/`);
        await expect(page.getByRole('heading').first()).toBeVisible();
        await read('admin');
        if (phone)
          for (const s of await screens.getByRole('button').allTextContents()) {
            await screens.getByRole('button', { name: new RegExp(`^${s.trim()}`) }).tap();
            await read(`admin ${s.trim()}`);
          }

        await page.goto(`${cloud.origin}/alice/tones/`);
        await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, SLOW);
        const cmd = (id: string) => page.evaluate((c) => void window.__halugraph!.runCommand(c), id);
        const panel = (id: string) => page.evaluate((p) => window.__halugraph!.workbench.showPanel(p as never), id);
        const escape = async () => {
          await page.keyboard.press('Escape');
          await page.waitForTimeout(150);
        };
        await panel('agent');
        if (phone) {
          await read('the empty chat');
          await page.getByText('Choose one').click();
        }
        const agents = (phone ? page : page.locator('[data-tour="agent"]')).getByRole('radiogroup', { name: 'Agent' }).filter({ visible: true }).first();
        await expect(agents.getByRole('radio').first()).toHaveAttribute('data-status', 'ready', SLOW);
        await expect(agents.getByRole('radio')).toHaveText([
          ...(list.length === 4 ? [/^OpenCode/, /^Claude Code/, /^Codex/] : list[0] === 'claude' ? [/^Claude Code/] : [/^Sample AI/]),
          ...(list[0] === 'site' && list.length === 1 ? [] : [/^Manual instructions/]),
        ]);
        await read('launcher');
        for (const radio of await agents.getByRole('radio').all()) {
          const id = await radio.getAttribute('data-choice');
          await radio.click();
          await read(`launcher ${id}`);
        }
        if (phone) await escape();
        for (const id of ['welcome', 'explorer', 'library', 'preview', 'compiles', 'history', 'problems']) {
          await panel(id);
          await read(`panel ${id}`);
          if (phone) await escape();
        }
        await cmd('help.docs');
        await expect(page.getByTestId('docs-site-note')).toContainText('Sample Studio runs on halugraph.');
        await read('guide', '', true);
        for (const id of ['cloud', 'agent']) {
          await page.evaluate((x) => window.__halugraph!.workbench.openDocs(x), id);
          await read(`guide ${id}`, '', true);
        }
        await panel('agent');
        for (const id of ['help.about', 'edit.commandPalette', 'help.shortcuts', 'cloud.publish']) {
          await cmd(id);
          await read(id);
          await escape();
        }
        if (!phone) {
          for (const menu of ['file', 'view', 'help']) {
            await page.locator(`[data-tour="menubar"] [data-menu="${menu}"]`).click();
            await read(`menu ${menu}`);
            await escape();
          }
          await page.getByTestId('status-start-agent').click();
          await read('start agent menu');
          await escape();
        }
        await cmd('help.tour');
        await read('tour');
        await escape();
        await cmd('view.simple');
        await read('simple view');
        // F5 with nobody there: the server's words
        await cmd('run.compile');
        await read('a compile without an agent');

        // what the servers answer
        const api = await page.evaluate(
          async (forbidden) => {
            const token = document.querySelector('meta[name*="terminal-token"]')?.getAttribute('content') ?? '';
            const { terminalToken: _unused, ...state } = await fetch('api/state').then((r) => r.json());
            const say = (x: { error?: string; hint?: string }) => `${x.error} ${x.hint ?? ''}`;
            const launch = await fetch('api/agents/launch', { method: 'POST', headers: { 'content-type': 'application/json', 'x-halugraph-terminal-token': token }, body: JSON.stringify({ agent: forbidden, cols: 80, rows: 24 }) }).then((r) => r.json());
            const agentsNow = await fetch('api/agents/available').then((r) => r.json());
            return [...(state.log ?? []).map((l: { text: string }) => l.text), ...(state.notifications ?? []).map((n: object) => JSON.stringify(n)), forbidden ? say(launch) : '', ...(agentsNow.agents ?? []).flatMap((a: { hint?: string; modelHint?: string }) => [a.hint ?? '', a.modelHint ?? ''])].join('\n');
          },
          list.length === 4 ? null : 'codex',
        );
        expect(api).toMatch(/Sample Studio started at/);
        await read('what the project server says', api.replace(/^Codex is not offered on this site/m, ''));
        expect([...new Set(leaks)]).toEqual([]);
        void context;
      });
    });
