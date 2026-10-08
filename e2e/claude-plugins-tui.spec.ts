/**
 * *(plugins, spec §11.2, §2.1)* The REAL Claude Code typed by hand into a halugraph terminal of a new, untrusted
 * project — opt-in, never a model:
 *
 *   HALUGRAPH_TEST_CLAUDE=$(command -v claude) HALUGRAPH_TEST_CLAUDE_SESSION=1 \
 *     npx playwright test e2e/claude-plugins-tui.spec.ts --output <private dir>
 *
 * (`HALUGRAPH_TEST_CLAUDE_ONLINE=1` too: the online variant). Without them every test is skipped with that reason.
 *
 * The world: the two plugin marketplaces cloned once per run at the catalogue's commits (templates/claude-plugins-
 * catalog.json; `cloneMarketplaces`, the only step that reaches the network: GitHub), then per test a new scratch home
 * holding those clones with their registry, onboarding done and no plugin installed (`claudeTestHome`), and a halugraph
 * server for a new project whose environment is an allow list (`claudeTestEnv`: no `ANTHROPIC_*`, `AWS_*`, `GOOGLE_*`,
 * `CLAUDE_*` of the runner; `TMPDIR` under the test's folder; `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` in every
 * variant; its install guards — OpenCode's, a scratch npm prefix and browser folder, pip / uv offline) under
 * `worldEnv`'s guards (`withClaudeGuards`), plus the fake API's address (templates/claudeFakeApi.ts) and a dummy key.
 * On Linux the fake API, the server, its PTY and Claude Code run inside an empty network namespace (`bwrap
 * --unshare-net`, or `unshare -rn`): nothing reaches the network. The online variant runs them here, with network:
 * Claude Code reaches GitHub for its marketplaces and may reach Anthropic's non-model endpoints with the dummy key —
 * never a model, the fake API is its only model address. Elsewhere (Windows, macOS) it runs here the same way, and the
 * title says so.
 *
 * A session (e2e/claude-plugins-tui.driver.ts): `claude "Read AGENTS.md and strictly follow it."` typed into the shell
 * of a terminal tab — the launcher's line by hand; the launcher itself is tested with the fake CLIs — the trust
 * question answered, the first main-loop request read at the fake API, `/exit`, the tab closed, `ps` (Linux `/proc`)
 * proves the session's processes gone.
 *  1. halugraph's terminal (`terminalEnv`: `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1`): the first request lists every skill of
 *     both default plugins (`frontend-design:frontend-design`, the twelve `example-skills:…`) and the eight `hlg-`
 *     skills of the project — the plugins load in the first, untrusted session, offline.
 *  2. The control — a halugraph started with `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=` (the user's off switch, which the
 *     terminal keeps): no plugin skill, the eight `hlg-` skills still.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { withClaudeGuards } from '../src/cloud/testing/claudeGuards';
import { withOpencodeGuards } from '../src/cloud/testing/opencodeGuards';
import { removeTree } from '../src/server/testSpawn';
import { claudeTestEnv, claudeTestHome, cloneMarketplaces, networkNamespace, processesWithMark, tempEntriesNamed, type ClaudeMarketplaces } from '../templates/claudeTestEnv';
import { approveFakeKey, runClaudeTui, type ClaudeTuiJob, type ClaudeTuiResult } from './claude-plugins-tui.driver';
import { recordProcess } from './project';

const CLAUDE = process.env.HALUGRAPH_TEST_CLAUDE;
const SESSION = process.env.HALUGRAPH_TEST_CLAUDE_SESSION === '1';
const ONLINE = process.env.HALUGRAPH_TEST_CLAUDE_ONLINE === '1';
const SKIP_REASON = 'set HALUGRAPH_TEST_CLAUDE=<path to claude> HALUGRAPH_TEST_CLAUDE_SESSION=1 (+ HALUGRAPH_TEST_CLAUDE_ONLINE=1) to run the real Claude Code in a halugraph terminal — against the fake Messages API, never a model; the marketplace clone needs GitHub';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const DRIVER = path.join(HERE, 'claude-plugins-tui.driver.ts');
const NEEDLE = 'hlg-plugins-tui'; // no "claude" in the run's paths: the driver finds Claude Code's processes by that word

interface Catalog {
  marketplaces: Record<string, { repository: string; commit: string }>;
  plugins: Record<string, { skills: string[] }>;
}
const catalog = (): Catalog => JSON.parse(fs.readFileSync(path.join(REPO, 'templates', 'claude-plugins-catalog.json'), 'utf8')) as Catalog;
/** Every skill of the default plugins as Claude Code lists it: `<plugin>:<skill>` (13). */
const pluginSkills = (): string[] => Object.entries(catalog().plugins).flatMap(([id, p]) => p.skills.map((s) => `${id.split('@')[0]}:${s}`));
/** The project's own skills: the `hlg-` folders of the template's `.claude/skills/` (8). */
const hlgSkills = (): string[] => fs.readdirSync(path.join(REPO, 'templates', 'project', '_claude', 'skills')).filter((n) => /^hlg-[a-z0-9-]+$/.test(n)).sort();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Is `name` an entry of the skill listing the model sees (`- <name>: …` or `- <name>`)? */
const listed = (text: string, name: string) => new RegExp(`^- ${escapeRe(name)}(:|$)`, 'm').test(text);

const NS: { prefix: string[] } | { why: string } = !CLAUDE || !SESSION ? { why: 'skipped' } : ONLINE ? { why: "the online variant: no network namespace — GitHub for the marketplaces, maybe Anthropic's non-model endpoints with the dummy key, never a model" } : networkNamespace();
const WHERE = 'why' in NS ? ` (here — ${NS.why})` : ` (inside an empty network namespace: ${NS.prefix[0]})`;

test.skip(!CLAUDE || !SESSION, SKIP_REASON);
test.describe.configure({ mode: 'serial', timeout: 600_000 });

let base = '';
let markets: ClaudeMarketplaces;
let tempBefore: string[] = [];
let jobs = 0;

test.beforeAll(async () => {
  test.setTimeout(600_000);
  tempBefore = tempEntriesNamed(NEEDLE);
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${NEEDLE}-`)));
  const c = catalog();
  markets = await cloneMarketplaces({ claude: CLAUDE!, base, marketplaces: Object.values(c.marketplaces).map((m) => ({ repo: m.repository, commit: m.commit })) });
});

test.afterAll(async () => {
  if (base) await removeTree(base);
  // Claude Code keeps task files in <tmp>/claude-<uid>/<project>/: under the test's own TMPDIR, never the real one
  expect(tempEntriesNamed(NEEDLE).filter((e) => !tempBefore.includes(e)), `left in ${os.tmpdir()}`).toEqual([]);
});

/** One session (see the module header): here, or inside the network namespace (the driver as a script). */
async function session(syncOff: boolean, label: string): Promise<{ result: ClaudeTuiResult; mark: string }> {
  const home = await claudeTestHome(base, { marketplaces: markets });
  approveFakeKey(home); // as a user of an API key answered once: no key question before the first request
  fs.mkdirSync(path.join(base, 'tmp'), { recursive: true });
  // the allow list; the model's address and the key come from the driver, after the server's guards
  const baseEnv = claudeTestEnv({ base, home }); // CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 in every variant
  delete baseEnv.ANTHROPIC_BASE_URL;
  delete baseEnv.ANTHROPIC_API_KEY;
  const mark = randomBytes(8).toString('hex');
  const uiDir = process.env.HALUGRAPH_E2E_UI_DIR!;
  const ledger = process.env.HALUGRAPH_E2E_LEDGER ?? '';
  const job: ClaudeTuiJob = { claude: fs.realpathSync(CLAUDE!), uiDir, base, home, baseEnv, syncOff, mark, ledger: 'why' in NS ? ledger : '', label, timeoutMs: 240_000 };
  if ('why' in NS) return { result: await runClaudeTui(job), mark };
  const dir = path.join(base, `job-${++jobs}`);
  fs.mkdirSync(dir);
  const out = path.join(dir, 'result.json');
  const file = path.join(dir, 'job.json');
  fs.writeFileSync(file, JSON.stringify({ ...job, out }));
  const child = spawn(NS.prefix[0], [...NS.prefix.slice(1), process.execPath, '--import', 'tsx', DRIVER, file], {
    cwd: REPO,
    env: withClaudeGuards(withOpencodeGuards({ ...process.env })),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  recordProcess(ledger, { pid: child.pid!, base, label, command: NS.prefix[0] });
  let stderr = '';
  child.stdout!.on('data', () => undefined);
  child.stderr!.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), job.timeoutMs + 60_000);
    child.once('exit', (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  expect(code, `${NS.prefix[0]}: ${stderr.slice(-3000)}`).toBe(0);
  return { result: JSON.parse(fs.readFileSync(out, 'utf8')) as ClaudeTuiResult, mark };
}

/** The run ended normally; the session's processes went with the tab, and nothing of the run is left now. */
async function expectClean(r: ClaudeTuiResult, mark: string): Promise<void> {
  const why = `${r.steps.join('\n')}\n--- requests ---\n${r.requests.join('\n')}\n--- screen ---\n${r.screen}`;
  expect(r.error, why).toBeNull();
  expect(r.answered, `the fake API answered the first request (its text on the screen): no other model\n${why}`).toBe(true);
  expect(r.leftAfterClose, `processes the session left when its tab closed\n${why}`).toEqual([]);
  await expect.poll(() => processesWithMark(mark, []), { timeout: 10_000, message: 'processes of the run left behind' }).toEqual([]);
}

test(`halugraph's terminal: Claude Code typed by hand in a new, untrusted project loads both plugins from its first request${WHERE}`, async ({}, testInfo) => {
  const { result: r, mark } = await session(false, `claude-plugins-tui.spec.ts › ${testInfo.title}`);
  const why = `${r.steps.join('\n')}\n--- requests ---\n${r.requests.join('\n')}\n--- screen ---\n${r.screen}`;
  await testInfo.attach('session.txt', { body: why, contentType: 'text/plain' });
  expect(r.error, why).toBeNull();
  expect(r.version, why).toMatch(/^\d+\.\d+\.\d+$/);
  expect(r.steps.some((s) => / trust question: /.test(s)), `the folder was not trusted: the question came\n${why}`).toBe(true);
  expect(r.first, `a first main-loop request\n${why}`).not.toBeNull();
  expect(r.first!.tools).toContain('Skill');
  expect(pluginSkills()).toHaveLength(13);
  expect(hlgSkills()).toHaveLength(8);
  for (const s of [...pluginSkills(), ...hlgSkills()]) expect(listed(r.first!.text, s), `${s} in the first request's skill listing (Claude Code ${r.version})`).toBe(true);
  await expectClean(r, mark);
});

test(`the control: started with CLAUDE_CODE_SYNC_PLUGIN_INSTALL= (the user's off switch), no plugin skill — halugraph's skills still${WHERE}`, async ({}, testInfo) => {
  const { result: r, mark } = await session(true, `claude-plugins-tui.spec.ts › ${testInfo.title}`);
  const why = `${r.steps.join('\n')}\n--- requests ---\n${r.requests.join('\n')}\n--- screen ---\n${r.screen}`;
  await testInfo.attach('session.txt', { body: why, contentType: 'text/plain' });
  expect(r.error, why).toBeNull();
  expect(r.first, `a first main-loop request\n${why}`).not.toBeNull();
  for (const s of pluginSkills()) expect(listed(r.first!.text, s), `${s} must not be listed without the variable (Claude Code ${r.version})`).toBe(false);
  for (const s of hlgSkills()) expect(listed(r.first!.text, s), `${s} in the first request's skill listing`).toBe(true);
  await expectClean(r, mark);
});
