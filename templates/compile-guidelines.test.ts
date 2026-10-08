/**
 * Two compile guidelines the user asked for (spec §6.2 "Fan-out and test speed"):
 *
 *  1. **Fan-out to subagents** — "ask the user for fan out to subagents if the graph is big", and "also if the graph
 *     is dense but the work is complex enough and can be broken down to subagents in an effective way". After the plan
 *     (process/compile.md Step 4) the agent judges the WORK, proposes a split and asks the artist once, with the
 *     client's `ask` (MCP: `ask_user`); the answer lives in agents/memory.md (User preferences). Subagents write
 *     disjoint module files only; the lead writes the wiring and keeps posting the updates.
 *  2. **Test rendering speed** — "use lower resolution proxys and be mindful of rendering speed during tests".
 *     halugraph.com workspaces render WebGL in software (no GPU, about 4 CPUs): tests use a small viewport at device
 *     scale 1 and the cheap test mode `?hlg-quality=low` that heavy visual nodes implement (the vite-app README); the
 *     App picture and the shipped app never use it.
 *
 * Every command these parts name is pre-approved by the seeded `.claude/settings.json` (a local Claude Code never
 * stalls on a permission prompt) and *(OpenCode)* allowed by the seeded `opencode.json` (checked with a copy of
 * OpenCode's matcher, opencodeRules.ts); the documented client line also parses with the real client
 * (docs-client.test.ts runs every documented line; the test here pins this one).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS_MD_BUDGET } from './agentsMdBudget';
import { bashVerdict, fileRules, type OpencodeConfigRules } from './opencodeRules';
import { findPython } from './testPlatform';

vi.setConfig({ testTimeout: 60000 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '..');
const PROJECT = path.join(HERE, 'project');
const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const COMPILE_MD = read(PROJECT, 'process', 'compile.md');
const AGENTS_MD = read(PROJECT, 'AGENTS.md');
const VITE_README = read(PROJECT, 'process', 'templates', 'vite-app', 'README.md');
const MEMORY_MD = read(PROJECT, 'agents', 'memory.md');
const CLIENT_DOC = read(PROJECT, 'tools', 'doc', 'halugraph-client.md');
const MCP_DOC = read(PROJECT, 'tools', 'doc', 'halugraph-mcp.md');
const SETTINGS = JSON.parse(read(PROJECT, '_claude', 'settings.json')) as { permissions: { allow: string[] } };
const OPENCODE = JSON.parse(read(PROJECT, 'opencode.json')) as OpencodeConfigRules;
const SPEC = read(REPO, 'docs', 'spec.md');
const USER_COMPILING = read(REPO, 'docs', 'user', 'compiling-and-preview.md');
const USER_AGENT = read(REPO, 'docs', 'user', 'agent.md');

const flat = (s: string) => s.replace(/\s+/g, ' ');
/** The text from `start` up to (not including) `end`. */
function between(text: string, start: string, end: string): string {
  const i = text.indexOf(start);
  expect(i, start).toBeGreaterThanOrEqual(0);
  const j = text.indexOf(end, i + start.length);
  expect(j, end).toBeGreaterThan(i);
  return text.slice(i, j);
}
/** The lines of a markdown text's ```<lang> blocks. */
const blockLines = (text: string, lang = 'bash') => [...text.matchAll(new RegExp('```' + lang + '\\n([\\s\\S]*?)```', 'g'))].flatMap((m) => m[1].split('\n')).filter((l) => l.trim());

/** Step 4's fan-out part: from its heading to Step 5. */
const fanOut = () => between(COMPILE_MD, '#### Big or heavy work: offer subagents', '### Step 5');
/** *(OpenCode)* The subagent rules' line for OpenCode (its subagents run in the foreground only). */
const opencodeLine = () => {
  const part = fanOut();
  const at = part.indexOf('- OpenCode: ');
  expect(at, 'the OpenCode line of the subagent rules').toBeGreaterThan(0);
  return part.slice(at); // the last rule: up to Step 5
};
/** Step 7's paragraph for a compile with subagents. */
const step7Subagents = () => between(between(COMPILE_MD, '### Step 7', '### Step 8'), '**With subagents**', '\n\n');
/** Step 11's browser-test part: from its paragraph to Step 12 (it closes Step 11). */
const testing = () => between(COMPILE_MD, '**Testing in a browser.**', '### Step 12');
/** §7 (the last section): its bullet about the cheap test mode. */
const qualityBullet = () => between(COMPILE_MD.slice(COMPILE_MD.indexOf('## 7. Browser realities')), '- **A cheap test mode.**', '\n- **');
/** The vite-app README's section about the cheap test mode. */
const readmeQuality = () => between(VITE_README, '## The cheap test mode (`?hlg-quality=low`)', '\n---');

/** How a node module reads the parameter — the same expression everywhere. */
const LOW_EXPR = "new URLSearchParams(location.search).get('hlg-quality') === 'low'";
/**
 * The documented question (Step 4): the user's own example of a split and why, with the two answers — and a 100 s wait,
 * not the default 540 s: an artist who walked away must not hold the compile for 9 minutes (review finding 4).
 */
const ASK_LINE =
  'tools/cmd/halugraph-client ask "4 worlds as separate subgraphs plus 3 shaders: 4 subagents in parallel (faster, uses more of your plan\'s usage) or one by one?" --title "Split the work?" --choice "In parallel" --choice "One by one" --timeout 100';

/** Minimal shell-like splitting (double/single quotes). */
function splitArgs(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

describe('fan-out to subagents (process/compile.md Step 4)', () => {
  // Claude Code subagents load CLAUDE.md, which imports AGENTS.md and its startup loop: a subagent that ran `wait`
  // could take the lead's events, so the lead says so in each subagent's prompt (verifier's note)
  it('tells each subagent in its prompt that it skips AGENTS.md’s startup and wait loop', () => {
    const step = COMPILE_MD.slice(COMPILE_MD.indexOf('It **writes only its listed files**'));
    expect(step.slice(0, 1600)).toMatch(/[Tt]ell each one in its prompt[^.]*skips? AGENTS\.md[’']s startup and (its )?wait loop/);
  });

  it('comes right after the plan is written, inside Step 4 — its progress / update line still opens the step', () => {
    const step4 = between(COMPILE_MD, '### Step 4', '### Step 5');
    expect(step4.indexOf('Write `agents/compiles/<id>/plan.md`')).toBeLessThan(step4.indexOf('#### Big or heavy work: offer subagents'));
    expect(blockLines(step4)[0]).toMatch(/^tools\/cmd\/halugraph-client compile progress <id> "Planning" --progress 0\.25 && /);
    expect(COMPILE_MD.split('#### Big or heavy work: offer subagents')).toHaveLength(2);
  });

  it('judges the WORK: about 15 or more new or changed modules, or a small or dense graph with 3 or more new or changed heavy nodes', () => {
    const text = flat(fanOut());
    for (const needle of [
      'judge the **work**',
      'about **15 or more new or changed modules**',
      'a small or dense graph with **several heavy nodes** — 3 or more new or changed shaders, 3D scenes, audio engines, drum machines or state-machine directors.',
      // counted from the reuse decisions: a one-label recompile of a graph with 5 shaders is small work (review finding 7)
      "Count only new or changed ones, from your reuse decisions (Step 6's diff when `previous` is set): a recompile that changes one label is small work, however heavy the graph.",
    ]) {
      expect(text, needle).toContain(needle);
    }
  });

  it('splits by subgraph first, then by groups of heavy nodes of a similar kind; coupled nodes stay together; dense wiring is no obstacle', () => {
    const text = flat(fanOut());
    for (const needle of [
      'by **subgraph** first (one subgraph per subagent), then by **groups of heavy nodes of a similar kind**',
      'Nodes coupled through shared state or a hand-made protocol (a director and what it drives) stay together: with you, or in one subagent.',
      '**Dense wiring is no obstacle**: modules meet only at their ports, and you write every wiring file, `src/main.ts` and `app/package.json` yourself.',
      // the plan template (§3) has no port types and §4.4 types every input `unknown`: what crosses between pieces is
      // written down before the pieces are handed out (review finding 8)
      'Before you start them, write in `plan.md` what every port that crosses between pieces carries (its §6 kind and `Outputs` type, §4.4).',
    ]) {
      expect(text, needle).toContain(needle);
    }
    expect(text).not.toContain('whose types the plan fixes');
  });

  it('is not offered when the pieces need constant coordination, the work is small, or the agent cannot start subagents (Codex: one by one, no question)', () => {
    expect(flat(fanOut())).toContain(
      '**Not** when the pieces would need constant coordination, when the work is small, or when you cannot start subagents (Codex): then write the modules one by one, without asking.',
    );
  });

  it('asks the artist with the client’s `ask` — the split and why, two answers — exactly once in the procedure', () => {
    const lines = blockLines(fanOut());
    expect(lines).toEqual([ASK_LINE]);
    expect(COMPILE_MD.split(ASK_LINE)).toHaveLength(2);
    const args = splitArgs(ASK_LINE.slice('tools/cmd/halugraph-client '.length));
    expect(args[0]).toBe('ask');
    expect(args[1]).toMatch(/^4 worlds as separate subgraphs plus 3 shaders: 4 subagents in parallel \(faster, uses more of your plan's usage\) or one by one\?$/);
    expect(args.slice(2)).toEqual(['--title', 'Split the work?', '--choice', 'In parallel', '--choice', 'One by one', '--timeout', '100']);
    // the client reference documents exactly these flags for ask, and the MCP tool takes the same as arguments
    // (*(Agent says)* + `--say` / `kind?`, which the split question does not use)
    expect(CLIENT_DOC).toContain('tools/cmd/halugraph-client ask QUESTION [--title T] [--choice C]… [--input | --no-input] [--say] [--timeout S]');
    expect(MCP_DOC).toContain('| `ask_user` | `{question, title?, choices?, input?, kind?, timeout_s?}` | `ask` |');
    // the line is not skipped as a synopsis by docs-client.test.ts (no NAME-like word), so it is run there too
    expect(ASK_LINE).not.toMatch(/\b[A-Z]{2,}\b|…\]|\[--|\(--/);
  });

  it('the answer is remembered in agents/memory.md (User preferences), so it is not asked every compile; the artist can change it', () => {
    const text = flat(fanOut());
    expect(text).toContain('unless `agents/memory.md` (User preferences) already holds their answer');
    expect(text).toMatch(/Write the answer into `agents\/memory\.md` under User preferences \(e\.g\. \*[^*]+\*\), so you do not ask again every compile; the artist can change it any time/);
    // a short wait, then the fallback; a late answer is not lost: it is the preference for next time (review finding 4)
    expect(text).toContain('The question waits 100 s (`--timeout 100`), not the default 9 minutes: the compile must not stall.');
    expect(text).toContain('No answer in time (`pending`): go one by one this time; when its `answer` event comes later, write that answer into `agents/memory.md` for next time.');
    expect(MEMORY_MD).toContain('\n## User preferences\n');
  });

  it('subagent rules: disjoint module files, plan.md, node specs, the module conventions and the runtime README; only its own files — never a shared one, npm, the build or halugraph', () => {
    const part = fanOut();
    const rules = flat(part.slice(part.indexOf('**Subagent rules**')));
    expect(rules.startsWith('**Subagent rules** (Step 7):')).toBe(true);
    for (const needle of [
      'Each subagent gets a **disjoint list of module files**',
      '`plan.md`, the **node specs**',
      // the module contract is in this file, not in the runtime README: without it modules miss the lead's wiring (finding 1)
      "the module conventions — this file's §4.1, §4.3–§4.4, §6 and §7 —",
      'the runtime README `process/templates/vite-app/README.md`',
      // an allowlist: two subagents installing into the shared node_modules at once can corrupt it (finding 2)
      'It **writes only its listed files** and never runs `npm` or the build',
      "never the wiring files (`app/src/graphs/`), `src/main.ts`, `app/package.json`, `index.html`, `src/style.css`, `public/assets/`, another subagent's files or halugraph's API (no client command, no halugraph tool)",
      'You install every library first (Step 5) and write the helpers several pieces share (e.g. the one `hlg-quality` check, §7) before you start them.',
      // in the foreground the lead could neither post nor see a cancel (finding 3)
      'Start them **in the background**, so you keep posting the updates for the artist (§2) while they work — one as each reports back — and peek at `events`; on a `cancel`, stop them before you go idle (§5).',
      'When all have reported back, type-check (Step 8) and build (Step 9) as usual.',
      // *(OpenCode)* its `task` tool has no background mode without an experimental flag (spec §6.2, §11.10)
      '- OpenCode: its subagents run in the foreground only — start them all in one message, and post your update before you start them and when they are back.',
    ]) {
      expect(rules, needle).toContain(needle);
    }
    expect(rules).not.toContain('It never touches');
  });

  it('Step 7 with subagents: the lead hands out the lists, writes the wiring itself, checks every module is there, and posts updates meanwhile', () => {
    const text = flat(step7Subagents());
    // after the template, the stale-file sweep and the embeds (items 1–3), in the background (review findings 3, 9)
    for (const needle of ['(the artist agreed, Step 4): after items 1–3, start them in the background', 'the wiring files, `src/main.ts` and `index.html` yourself', '`ls agents/compiles/<id>/app/src/nodes/<graph>/`', 'then go on to Step 8']) {
      expect(text, needle).toContain(needle);
    }
    const example = /\*\*Update\*\*[^*]*?e\.g\. \*([^*]+)\*/.exec(text);
    expect(example, text).not.toBeNull();
    expect(example![1].length).toBeLessThanOrEqual(200);
    expect(example![1]).not.toMatch(/[`$]/);
  });

  it('a cancel stops the subagents too (Step 7 and §5)', () => {
    expect(flat(between(COMPILE_MD, '### Step 7', '### Step 8'))).toContain('a queued `cancel` for this compile means stop immediately (§5), your subagents too.');
    expect(flat(between(COMPILE_MD, '## 5. Cancellation', '## 6.'))).toContain('stop immediately (the subagents you started too, Step 4)');
  });

  it('"Updates for the artist": only the lead posts them — never the subagents', () => {
    const updates = flat(between(COMPILE_MD, '### Updates for the artist', '### Step 1'));
    expect(updates).toContain('**Who**: only you post updates — not the subagents (Step 4) or other helper agents you start');
  });

  it('AGENTS.md points at Step 4 in one line, within its size budget', () => {
    const row = AGENTS_MD.split('\n').find((l) => l.startsWith('| `compile` |'))!;
    expect(row).toContain('Big or heavy work: offer subagents (its Step 4).');
    expect(AGENTS_MD.match(/subagent/g)).toHaveLength(1);
    expect(Buffer.byteLength(AGENTS_MD, 'utf8')).toBeLessThan(AGENTS_MD_BUDGET);
  });

  it('(manual split) process/client.md §2: the toast example still reminds the user that Ctrl+S saves an edit (agents copy examples literally; review finding 11)', () => {
    const client = read(PROJECT, 'process', 'client.md');
    const needs = between(client, '## 2. What you need', '| report a problem');
    const row = needs.split('\n').find((l) => l.startsWith('| short result / alert (toast) |'))!;
    expect(row).toContain('notify "Added a reverb — Ctrl+S saves it" --level success');
    // AGENTS.md §4 names the toast and sends the agent to the examples
    expect(between(AGENTS_MD, '## 4. Talking to the user', '**Status discipline**')).toMatch(/`notify` \(a toast\)[\s\S]*examples in `process\/client\.md`/);
  });
});

describe('test rendering speed (process/compile.md Step 11 and §7, the vite-app README)', () => {
  it('Step 11 tests light: a small viewport at device scale 1 — only the App picture is 1200 × 630', () => {
    expect(between(COMPILE_MD, '### Step 11', '### Step 12')).toContain('**Testing in a browser.**');
    expect(COMPILE_MD.split('**Testing in a browser.**')).toHaveLength(2);
    const text = flat(testing());
    expect(text).toContain('halugraph.com workspaces have no GPU — WebGL renders in software on about 4 CPUs');
    expect(text).toContain('**A small viewport**: about **640 × 360** (or the smallest size the layout supports) at **device scale 1**. Only the App picture (`halugraph-picture.mjs`) is 1200 × 630.');
  });

  it('Step 11 opens the build in the cheap test mode, which the App picture and the shipped app never use', () => {
    const text = flat(testing());
    expect(text).toContain('**The cheap test mode**: open the build with **`?hlg-quality=low`**');
    expect(text).toContain('The App picture and the shipped app never use it.');
  });

  it('Step 11 minds the clock: a few frames or a state, short timeouts, DOM / state over pixels, no recordings, Chromium, the browser always closed', () => {
    const text = flat(testing());
    for (const needle of [
      'wait for a few frames or a specific state, never a whole animation',
      'short timeouts',
      'assert on the DOM or the app\'s state (`window.__hlg`) rather than on pixels',
      'no video or trace recording unless you are debugging a failure',
      'Chromium by default — Firefox and WebKit only to check compatibility',
      'always close the browser, also when a check fails',
    ]) {
      expect(text, needle).toContain(needle);
    }
  });

  it('the Step 11 example has exactly those settings, and closes the browser in finally', () => {
    const code = blockLines(testing(), 'js').join('\n');
    for (const needle of ['chromium.launch()', 'viewport: { width: 640, height: 360 }, deviceScaleFactor: 1', 'page.setDefaultTimeout(5000)', '?hlg-quality=low', 'window.__hlg', '} finally {', 'await browser.close();']) {
      expect(code, needle).toContain(needle);
    }
    expect(code.indexOf('} finally {')).toBeLessThan(code.indexOf('await browser.close();'));
    expect(code).not.toMatch(/recordVideo|tracing\.start|waitForTimeout|firefox|webkit\.launch|screenshot/);
  });

  // review finding 10: the example is a whole script — its import, where it lives, how it runs, a two-frame wait
  it('the Step 11 example is a whole script: the import, where it lives and how it runs, a two-frame wait', () => {
    const text = flat(testing());
    const code = blockLines(testing(), 'js');
    expect(code[0]).toBe('// agents/compiles/<id>/check.mjs — run: node agents/compiles/<id>/check.mjs <the build address>');
    expect(code[1]).toBe("import { chromium } from '@playwright/test';");
    expect(code.join('\n')).toContain('const buildUrl = process.argv[2];');
    expect(code.join('\n')).toContain('await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));');
    // under agents/compiles/ the import resolves from the shared toolchain (Node walks up; the workspace's global
    // @playwright/test is not visible to an ES module), installed once at the workspace's version — never browsers
    expect(text).toContain('Save a check like the one below as `agents/compiles/<id>/check.mjs` and run it with `node agents/compiles/<id>/check.mjs <the build address>`');
    expect(text).toContain('`npm install --prefix agents/compiles --save-dev "@playwright/test@$HALUGRAPH_PLAYWRIGHT_VERSION"`');
  });

  it('the Step 11 example runs as written: against a stand-in @playwright/test in the shared toolchain it opens the cheap test mode and closes the browser — also when a check fails', () => {
    const code = blockLines(testing(), 'js').join('\n') + '\n';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg check ✨ '));
    try {
      const pkg = path.join(root, 'agents', 'compiles', 'node_modules', '@playwright', 'test');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@playwright/test', type: 'module', exports: './index.js' }));
      // records every call; HLG_FAIL makes goto throw (a failed check)
      fs.writeFileSync(
        path.join(pkg, 'index.js'),
        [
          "import fs from 'node:fs';",
          'const log = (s) => fs.appendFileSync(process.env.HLG_LOG, s + "\\n");',
          'export const chromium = {',
          '  async launch(o) { log("launch " + JSON.stringify(o ?? {}));',
          '    return {',
          '      async newPage(o) { log("newPage " + JSON.stringify(o));',
          '        return {',
          '          setDefaultTimeout(ms) { log("timeout " + ms); },',
          '          on(event) { log("on " + event); },',
          '          async goto(url) { log("goto " + url); if (process.env.HLG_FAIL) throw new Error("the check failed"); },',
          '          async waitForFunction(fn) { globalThis.window = { __hlg: {} }; if (!fn()) throw new Error("no graph"); log("graph runs"); },',
          '          async evaluate(fn) { let n = 0; globalThis.requestAnimationFrame = (cb) => setTimeout(() => { n++; cb(); }, 0); await fn(); log("frames " + n); },',
          '        };',
          '      },',
          '      async close() { log("close"); },',
          '    };',
          '  },',
          '};',
        ].join('\n'),
      );
      const dir = path.join(root, 'agents', 'compiles', '20260928-180000');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'check.mjs'), code);
      const url = 'http://127.0.0.1:41234/preview/20260928-180000/';
      for (const fail of [false, true]) {
        const logFile = path.join(root, `log-${fail}.txt`);
        const r = spawnSync(process.execPath, [path.join(dir, 'check.mjs'), url], { cwd: root, encoding: 'utf8', timeout: 20000, env: { ...process.env, HLG_LOG: logFile, HLG_FAIL: fail ? '1' : '' } });
        const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n');
        if (fail) {
          expect(r.status, r.stderr).not.toBe(0);
          expect(r.stderr).toContain('the check failed');
          expect(calls.at(-1)).toBe('close');
        } else {
          expect(r.status, r.stderr).toBe(0);
          expect(calls).toEqual(['launch {}', 'newPage {"viewport":{"width":640,"height":360},"deviceScaleFactor":1}', 'timeout 5000', 'on request', `goto ${url}?hlg-quality=low`, 'graph runs', 'frames 2', 'close']);
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('§7: heavy visual nodes support the cheap test mode, read with one expression; full quality without it', () => {
    const text = flat(qualityBullet());
    expect(text).toContain(`\`${LOW_EXPR}\``);
    for (const needle of ['A heavy visual node (a shader, a 3D scene, particles, video effects)', 'about half the internal resolution, fewer particles and instances, simpler post-processing, a capped frame rate', 'Without the parameter it renders at full quality', '`process/templates/vite-app/README.md`', '(Step 11)']) {
      expect(text, needle).toContain(needle);
    }
  });

  it('the vite-app README documents the convention: the same expression, what low means, never in the shipped app or the App picture', () => {
    const section = readmeQuality();
    const text = flat(section);
    expect(text).toContain(`\`${LOW_EXPR}\``);
    for (const needle of ['half the internal resolution', 'fewer particles and instances', 'simpler post-processing', 'a capped frame rate', 'Without the parameter it renders at full quality', 'the shipped app and the App picture never set it', '`process/compile.md` Step 11']) {
      expect(text, needle).toContain(needle);
    }
    // one shared helper, written once — by the lead, before any subagent starts (review finding 2)
    expect(text).toContain('several heavy nodes may share the check in one `src/lib/` helper (with subagents, you write it before you start them)');
    // its example (type-checked with the other README blocks by vite-app.test.ts) reads it the same way
    const code = blockLines(section, 'ts').join('\n');
    expect(code).toMatch(/^\/\/ src\/nodes\/main\/stars\.ts/);
    expect(code).toContain(`const LOW = ${LOW_EXPR};`);
    for (const needle of ['LOW ? 0.5 : 1', 'LOW ? 300 : 3000', '1000 / 30']) expect(code, needle).toContain(needle);
  });

  it('the README section sits between the styles and the attachments (an exact insertion; the rest of the README is untouched)', () => {
    expect(VITE_README.indexOf('## Styles (`src/style.css`)')).toBeLessThan(VITE_README.indexOf('## The cheap test mode'));
    expect(VITE_README.indexOf('## The cheap test mode')).toBeLessThan(VITE_README.indexOf('## Attachments (embedded files)'));
  });

  it('the App picture never uses the test mode (the helper and its reference never name it)', () => {
    for (const f of [path.join(PROJECT, 'tools', 'cmd', 'halugraph-picture.mjs'), path.join(PROJECT, 'tools', 'doc', 'halugraph-picture.md')]) {
      expect(fs.readFileSync(f, 'utf8'), f).not.toContain('hlg-quality');
    }
  });
});

describe('every command the new parts name is pre-approved by .claude/settings.json', () => {
  const rules = SETTINGS.permissions.allow.filter((r) => r.startsWith('Bash(')).map((r) => r.slice(5, -1));
  const matches = (cmd: string) => rules.some((rule) => new RegExp(`^${rule.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's').test(cmd));
  const COMMAND = /^(node|npm|npx|tools\/cmd\/|\.\/tools\/|python3?|playwright|chromium|firefox|command|cp|mkdir|ls|grep|tail|head|cat|diff|find|rm|mv|curl|wget|git|tee|sleep|kill) /;
  /** Fenced bash lines and inline spans that are commands. */
  const commands = (text: string): string[] => [
    ...blockLines(text).map((l) => l.replace(/\s+#.*$/, '').trim()),
    ...[...text.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`]+)`/g)].map((m) => flat(m[1])).filter((s) => COMMAND.test(s)),
  ];

  it.each([
    ['Step 4 (fan-out)', () => fanOut()],
    ['Step 7 (with subagents)', () => step7Subagents()],
    ['Step 11 (testing in a browser)', () => testing()],
    ['§7 (the cheap test mode)', () => qualityBullet()],
    ['the vite-app README (the cheap test mode)', () => readmeQuality()],
  ])('%s', (_name, part) => {
    const text = part();
    const found = commands(text);
    const unapproved = found.filter((c) => !matches(c));
    expect(unapproved).toEqual([]);
    // never a test runner or browser command a local Claude Code would have to ask for
    expect(text).not.toMatch(/`(npx playwright|playwright test|playwright screenshot|chromium --headless)[^`]*`/);
  });

  it('the fan-out question is among them, and it is pre-approved', () => {
    expect(commands(fanOut())).toContain(ASK_LINE);
    expect(matches(ASK_LINE)).toBe(true);
  });

  // *(OpenCode)* the same commands run without a question under the seeded opencode.json (its build agent: the root
  // rules; a question in OpenCode's terminal would stall the compile like a Claude Code prompt)
  const opencodeRules = fileRules(OPENCODE, 'build');
  it.each([
    ['Step 4 (fan-out)', () => fanOut()],
    ['Step 7 (with subagents)', () => step7Subagents()],
    ['Step 11 (testing in a browser)', () => testing()],
    ['§7 (the cheap test mode)', () => qualityBullet()],
    ['the vite-app README (the cheap test mode)', () => readmeQuality()],
  ])('%s — also allowed by opencode.json', (_name, part) => {
    const found = commands(part());
    expect(found.filter((c) => bashVerdict(c, opencodeRules) !== 'allow')).toEqual([]);
    expect(found.filter((c) => bashVerdict(c, opencodeRules, 'win32') !== 'allow')).toEqual([]);
  });

  it('the OpenCode subagent line names no command outside both files', () => {
    const line = opencodeLine();
    expect(line).toMatch(/^- OpenCode: /);
    expect(commands(line).filter((c) => !matches(c) || bashVerdict(c, opencodeRules) !== 'allow')).toEqual([]);
    expect(bashVerdict(ASK_LINE, opencodeRules)).toBe('allow');
  });
});

const python = findPython();

describe.skipIf(python === null)('the documented question parses with the real client', () => {
  it('ends with exit 3 (parsed; halugraph not running) — not a usage error', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg fan-out ✨ '));
    try {
      fs.mkdirSync(path.join(root, 'util'));
      fs.writeFileSync(path.join(root, '.hlg'), 'halugraph: 0.1.0\nname: fan-out\ndescription: ""\nmain: main\n');
      const args = splitArgs(ASK_LINE.slice('tools/cmd/halugraph-client '.length));
      const r = spawnSync(python![0], [...python!.slice(1), path.join(PROJECT, 'tools', 'cmd', 'halugraph-client'), '--root', root, ...args], { encoding: 'utf8', timeout: 20000 });
      expect(r.status, r.stderr).toBe(3);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the user docs and the spec say both', () => {
  it('docs/user/agent.md: the question about subagents, asked once and remembered', () => {
    const part = flat(between(USER_AGENT, '## Questions and dialogs', '\n## Problems'));
    expect(part).toContain('**Splitting a big compile.**');
    expect(part).toMatch(/subagents/);
    expect(part).toMatch(/In parallel.*One by one/);
    expect(part).toContain('`agents/memory.md`');
    expect(part).toContain('It waits 100 seconds for your answer');
  });

  it('docs/user/compiling-and-preview.md: the agent may offer subagents, and tests in the cheap test mode you can open too', () => {
    const steps = flat(between(USER_COMPILING, '## What happens when you press Compile', '\n## Where everything goes'));
    expect(steps).toMatch(/subagents/);
    expect(steps).toContain('(agent.md#questions-and-dialogs)');
    const preview = flat(between(USER_COMPILING, '## The Preview', '\n## Trying the build elsewhere'));
    expect(preview).toContain('`?hlg-quality=low`');
    expect(preview).toMatch(/640 × 360/);
  });

  it('spec §6.2: the compile text’s fan-out lines and the hosted test-light line', () => {
    const s62 = flat(between(SPEC, '### 6.2 Events delivered by `wait`', '### 6.3 Dialogs'));
    const part = s62.slice(s62.indexOf('*(Fan-out and test speed)*'));
    expect(part.length).toBeGreaterThan(100);
    for (const needle of ['15 or more new or changed modules', '3 or more new or changed heavy nodes', 'agents/memory.md', '--choice "In parallel" --choice "One by one" --timeout 100', '"choices": ["In parallel", "One by one"], "timeout_s": 100', 'no answer in time', 'disjoint list of module files', '§4.1, §4.3–§4.4, §6 and §7', 'writes only its listed files', 'never runs npm or the build', 'in the background', 'Codex', 'OpenCode: its subagents run in the foreground only', '`hosted.localPreviewBaseUrl`', 'gives heavy visual nodes a cheap test mode', '640×360', 'device scale 1', '`?hlg-quality=low`', 'byte for byte']) {
      expect(part, needle).toContain(needle);
    }
  });
});
