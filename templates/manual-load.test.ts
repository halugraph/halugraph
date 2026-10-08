/**
 * *(manual split, spec §2.3 "The load check")* Opt-in, offline, fake models only: what each REAL agent CLI puts in front
 * of its model from a project seeded by the real `materializeTemplate` (placeholders filled, the real loader files:
 * `CLAUDE.md`, `opencode.json`, `.claude/`, `.codex/`, `tools/`). Every asserted request carries `AGENTS.md`
 * (`## 2. THE LOOP`, `## 13. MCP tools`) and the agent's own notes — heading and Lead line — and no other agent's notes.
 * One block per agent, so the Antigravity build adds its own.
 *
 * | agent | gate | harness | requests |
 * |---|---|---|---|
 * | Claude Code | `HALUGRAPH_TEST_CLAUDE=<claude>` | `claudeFakeApi.ts` (one scripted `Agent` call); `-p --permission-mode default --allowedTools Agent` — never a permission-bypass flag; Linux: inside an empty network namespace (`unshare -rn`, else `bwrap --unshare-net`), the fake API next to the CLI; elsewhere (Windows) a scratch home, no credentials and a loopback base URL, and the title says why | main; the general-purpose subagent; after it; after `/compact` + `--resume` |
 * | Codex | `HALUGRAPH_TEST_CODEX=<codex>` | `codex debug prompt-input` (no model call), untrusted scratch `CODEX_HOME` | AGENTS.md, and no notes: §12 names them |
 * | OpenCode | `HALUGRAPH_TEST_OPENCODE=<opencode>` | `opencodeFakeModel.ts` + `withOpencodeGuards`, the seeded `opencode.json` unchanged, the provider in `OPENCODE_CONFIG_CONTENT`; one scripted `task` → `general` | main; the `general` subagent; after the task |
 *
 * Each CLI gets a scratch home, a temp folder under the test's own (`TMPDIR`; Windows `TEMP` / `TMP`) and an
 * allowlisted environment (never the user's `~/.claude`, `~/.codex` or a model sign-in); no process outlives its test
 * (checked by a mark in the environment: Linux `/proc`, macOS `ps -E`, Windows the descendants of the CLI in
 * `Win32_Process`), and nothing is left in the real temp folder (Claude Code keeps task files in
 * `<tmp>/claude-<uid>/<project>/`).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withOpencodeGuards } from '../src/cloud/testing/opencodeGuards';
import { materializeTemplate } from '../src/server/templates';
import { forceKill, removeTree } from '../src/server/testSpawn';
import { AGENT_NOTES } from './agentsMdBudget';
import { contentText, runClaude, type ClaudeFakeRequest, type ClaudeJob, type ClaudeRun } from './claudeFakeApi';
import { FakeModel, messageText, toolResults, type FakeModelRequest, type FakeStep } from './opencodeFakeModel';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.join(HERE, 'project');
const FAKE_API = path.join(HERE, 'claudeFakeApi.ts');
const IS_WINDOWS = process.platform === 'win32';
const CLAUDE = process.env.HALUGRAPH_TEST_CLAUDE;
const CODEX = process.env.HALUGRAPH_TEST_CODEX;
const OPENCODE = process.env.HALUGRAPH_TEST_OPENCODE;
/** The variable every process a CLI starts inherits, so the test finds what it left behind. */
const MARK_VAR = 'HLG_MANUAL_LOAD_MARK';
/** The scripted subagent's prompt carries this, so its requests can be told apart. */
const SUB_MARK = 'MANUAL-LOAD-SUBAGENT';
const PROMPT = 'Read AGENTS.md and strictly follow it.';
const LEAD = 'Lead agent only — a subagent ignores this file.';
const notesHeading = (agent: string) => `# ${agent} — notes for this project`;

/** A request carries AGENTS.md and `agent`'s own notes (null: none), and no other agent's notes. */
function expectManual(text: string, agent: string | null, what: string): void {
  expect(text, `${what}: AGENTS.md`).toContain('## 2. THE LOOP');
  expect(text, `${what}: AGENTS.md`).toContain('## 13. MCP tools');
  for (const n of AGENT_NOTES) {
    if (n.agent === agent) expect(text, `${what}: ${n.file}`).toContain(notesHeading(n.agent));
    else expect(text, `${what}: not ${n.file}`).not.toContain(notesHeading(n.agent));
  }
  if (agent) expect(text, `${what}: the Lead line`).toContain(LEAD);
  else expect(text, `${what}: no notes`).not.toContain(LEAD);
}

/** A seeded project in a fresh temp folder (a space and unicode in its path), as `halugraph init` makes it. */
async function seeded(): Promise<{ base: string; project: string }> {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-manual-load-')));
  const project = path.join(base, 'load check ✨');
  await materializeTemplate(TEMPLATE, project, { PROJECT_NAME: 'load check', PROJECT_DESCRIPTION: 'the manual-load check', HALUGRAPH_VERSION: '0.1.0', CREATED: '2026-10-08T00:00:00.000Z' });
  return { base, project };
}

/** The `PATH` a CLI needs: node and the system's tools (Windows: the whole PATH — Claude Code looks for Git Bash). */
const cliPath = () => (IS_WINDOWS ? [path.dirname(process.execPath), process.env.PATH ?? process.env.Path ?? ''] : [path.dirname(process.execPath), '/usr/bin', '/bin']).join(path.delimiter);

/** Windows needs these to start anything. */
function windowsBasics(env: Record<string, string>): Record<string, string> {
  if (IS_WINDOWS) for (const k of ['SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC', 'PATHEXT', 'CLAUDE_CODE_GIT_BASH_PATH']) if (process.env[k]) env[k] = process.env[k]!;
  return env;
}

/** A temp folder for the CLI under the test's own `base` (`TMPDIR`; Windows: `TEMP`, `TMP`), removed with it. */
function tempEnv(base: string): Record<string, string> {
  const tmp = path.join(base, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return IS_WINDOWS ? { TMPDIR: tmp, TEMP: tmp, TMP: tmp } : { TMPDIR: tmp };
}

/** Processes still running that carry `mark` (Linux: /proc; macOS: ps -E; Windows: descendants of `rootPids`). */
function survivors(mark: string, rootPids: number[]): string[] {
  if (process.platform === 'linux') {
    const out: string[] = [];
    for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
      try {
        if (!fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`${MARK_VAR}=${mark}`)) continue;
        if (/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'latin1'))) continue; // a zombie is gone
        out.push(`${pid}: ${fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0').join(' ')}`);
      } catch {
        // gone meanwhile, or not ours to read
      }
    }
    return out;
  }
  if (IS_WINDOWS) {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'], { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    const all = JSON.parse(r.stdout) as { ProcessId: number; ParentProcessId: number; CommandLine: string | null }[];
    const found: string[] = [];
    const parents = new Set(rootPids);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of all) {
        if (parents.has(p.ParentProcessId) && !parents.has(p.ProcessId)) {
          parents.add(p.ProcessId);
          found.push(`${p.ProcessId}: ${p.CommandLine ?? ''}`);
          grew = true;
        }
      }
    }
    return found;
  }
  return spawnSync('ps', ['-E', '-ww', '-A', '-o', 'pid=,command='], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(`${MARK_VAR}=${mark}`));
}

/**
 * Entries of the real temp folder, and of each folder in it, named like this test's folders: a CLI that keeps its
 * own temp files under the system temp folder (Claude Code: `<tmp>/claude-<uid>/<project path as a name>/`) leaves
 * them there.
 */
function tempEntries(): string[] {
  const root = os.tmpdir();
  const out: string[] = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (e.name.includes('hlg-manual-load')) out.push(e.name);
    if (!e.isDirectory()) continue;
    let children: string[] = [];
    try {
      children = fs.readdirSync(path.join(root, e.name));
    } catch {
      continue; // not ours to read
    }
    for (const c of children) if (c.includes('hlg-manual-load')) out.push(`${e.name}/${c}`);
  }
  return out.sort();
}

/** Nothing named like this test's folders appeared in the real temp folder since `before` (the test's own base aside). */
function expectNoTempLeft(before: string[], base: string): void {
  const own = path.basename(base);
  expect(tempEntries().filter((e) => !before.includes(e) && e !== own), `left in ${os.tmpdir()}`).toEqual([]);
}

async function expectNoSurvivors(mark: string, rootPids: number[]): Promise<void> {
  const until = Date.now() + 10_000;
  let left = survivors(mark, rootPids);
  while (left.length && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 200));
    left = survivors(mark, rootPids);
  }
  expect(left, 'processes the CLI left behind').toEqual([]);
}

/** An empty network namespace for a CLI and the fake API next to it (Linux), or why there is none. */
function networkNamespace(): { prefix: string[] } | { why: string } {
  if (process.platform !== 'linux') return { why: `${process.platform} has no network namespace: a scratch home, no credentials and a loopback base URL` };
  for (const prefix of [
    ['unshare', '-rn', '--fork', '--pid', '--kill-child'],
    ['bwrap', '--unshare-net', '--unshare-pid', '--die-with-parent', '--dev-bind', '/', '/', '--proc', '/proc'],
  ]) {
    if (spawnSync(prefix[0], [...prefix.slice(1), 'true'], { timeout: 20_000 }).status === 0) return { prefix };
  }
  return { why: 'neither unshare -rn nor bwrap --unshare-net works here: a scratch home, no credentials and a loopback base URL' };
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

const NS = CLAUDE || CODEX ? networkNamespace() : { why: '' };
const CLAUDE_TITLE = !CLAUDE
  ? ' (skipped: set HALUGRAPH_TEST_CLAUDE=<path to claude> — a scratch home and the fake Messages API, never a model)'
  : 'why' in NS
    ? ` (no network namespace — ${NS.why})`
    : ` (inside an empty network namespace: ${NS.prefix[0]})`;

describe.skipIf(!CLAUDE)(`Claude Code: CLAUDE.md loads AGENTS.md and its notes into every request${CLAUDE_TITLE}`, () => {
  let base: string;
  let project: string;
  let home: string;
  const mark = randomBytes(8).toString('hex');
  const pids: number[] = [];
  let version = '';
  let main: ClaudeRun;
  let compact: ClaudeRun;
  let resumed: ClaudeRun;
  let jobs = 0;
  let tempBefore: string[];

  /** One CLI run against a fresh fake API: in the namespace (the API runs there too), else in-process on loopback. */
  async function claude(args: string[], steps: ClaudeJob['steps'] = []): Promise<ClaudeRun> {
    const env = windowsBasics({
      ...tempEnv(base),
      PATH: cliPath(),
      HOME: home,
      USERPROFILE: home,
      TERM: 'dumb',
      LANG: 'C.UTF-8',
      ANTHROPIC_API_KEY: 'sk-ant-fake-manual-load', // not a key: the base URL is the fake API
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      [MARK_VAR]: mark,
    });
    const job: ClaudeJob = { claude: CLAUDE!, args, cwd: project, env, steps, timeoutMs: 120_000 };
    if ('why' in NS) return runClaude(job);
    const out = path.join(base, `run-${++jobs}.json`);
    const file = path.join(base, `job-${jobs}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...job, out }));
    const strip = (process.features as { typescript?: unknown }).typescript ? [] : ['--experimental-strip-types'];
    const r = spawnSync(NS.prefix[0], [...NS.prefix.slice(1), process.execPath, ...strip, FAKE_API, 'run', file], { encoding: 'utf8', timeout: 180_000 });
    expect(r.status, `${NS.prefix[0]}: ${r.stderr}`).toBe(0);
    return JSON.parse(fs.readFileSync(out, 'utf8')) as ClaudeRun;
  }

  const messagesRequests = (run: ClaudeRun) => run.requests.filter((q) => q.path === '/v1/messages' && q.tools.length > 0);
  const isSub = (q: ClaudeFakeRequest) => q.messages.length > 0 && contentText(q.messages[0].content).includes(SUB_MARK);

  beforeAll(async () => {
    ({ base, project } = await seeded());
    home = path.join(base, 'home');
    fs.mkdirSync(home);
    // onboarded, the folder not trusted (as a first start: the trust question comes later)
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
    version = spawnSync(CLAUDE!, ['--version'], { encoding: 'utf8', env: windowsBasics({ ...tempEnv(base), PATH: cliPath(), HOME: home, USERPROFILE: home }), shell: IS_WINDOWS && !/\.exe$/i.test(CLAUDE!) }).stdout.trim();
    const session = randomUUID();
    tempBefore = tempEntries();
    main = await claude(['-p', '--permission-mode', 'default', '--allowedTools', 'Agent', '--session-id', session, '--output-format', 'json', PROMPT], [{ tool: 'Agent', input: { description: 'Load check', prompt: `${SUB_MARK}: reply ok`, subagent_type: 'general-purpose' } }]);
    compact = await claude(['-p', '--resume', session, '--output-format', 'json', '/compact']);
    resumed = await claude(['-p', '--resume', session, '--permission-mode', 'default', '--output-format', 'json', PROMPT]);
    for (const r of [main, compact, resumed]) pids.push(r.pid);
  });

  afterAll(async () => {
    if (base) await removeTree(base);
  });

  it('each run ends normally', () => {
    expect(version).toMatch(/\d+\.\d+\.\d+/);
    for (const [name, r] of [['main', main], ['/compact', compact], ['--resume', resumed]] as const) expect(r.status, `${name} (${version}): ${r.stderr.slice(-2000)}`).toBe(0);
  });

  it('the main request: AGENTS.md and Claude Code\'s notes, no other agent\'s', () => {
    const first = messagesRequests(main).find((q) => q.step === 0);
    expect(first, 'the main request took the scripted Agent call').toBeDefined();
    expect(first!.tools).toContain('Agent');
    expectManual(first!.text, 'Claude Code', 'main');
  });

  it("the general-purpose subagent's request: the same two files (the notes' Lead line keeps it out of the loop)", () => {
    const sub = messagesRequests(main).filter(isSub);
    expect(sub.length, 'the subagent asked the fake API').toBeGreaterThan(0);
    for (const q of sub) expectManual(q.text, 'Claude Code', 'subagent');
  });

  it('the main request after the subagent returned', () => {
    const all = messagesRequests(main);
    const after = all.slice(all.findIndex(isSub) + 1).filter((q) => !isSub(q));
    expect(after.length).toBeGreaterThan(0);
    for (const q of after) expectManual(q.text, 'Claude Code', 'after the subagent');
  });

  it('after /compact and --resume: the first request carries the summary, AGENTS.md and the notes again', () => {
    expect(compact.requests.length, 'the compaction asked the fake API for a summary').toBeGreaterThan(0);
    const first = messagesRequests(resumed)[0];
    expect(first).toBeDefined();
    expect(first.text).toContain('This session is being continued from a previous conversation');
    expect(first.text, 'compacted: the earlier Agent call is gone').not.toContain(SUB_MARK);
    expectManual(first.text, 'Claude Code', 'after --resume');
  });

  it('leaves no process behind', async () => {
    await expectNoSurvivors(mark, pids);
  });

  it("leaves nothing in the real temp folder (Claude Code's temp files go under the test's own folder)", () => {
    expectNoTempLeft(tempBefore, base);
  });
});

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

describe.skipIf(!CODEX)(`Codex: AGENTS.md natively, no notes file (§12 names it)${CODEX ? '' : ' (skipped: set HALUGRAPH_TEST_CODEX=<path to codex> — debug prompt-input makes no model call)'}`, () => {
  let base: string;
  let project: string;
  const mark = randomBytes(8).toString('hex');

  beforeAll(async () => {
    ({ base, project } = await seeded());
  });
  afterAll(async () => {
    if (base) await removeTree(base);
  });

  it('codex debug prompt-input in an untrusted folder', async () => {
    const home = path.join(base, 'codex-home');
    fs.mkdirSync(home); // CODEX_HOME must exist
    const env = windowsBasics({ ...tempEnv(base), PATH: cliPath(), HOME: home, USERPROFILE: home, CODEX_HOME: home, TERM: 'dumb', [MARK_VAR]: mark });
    const prefix = 'why' in NS ? [] : NS.prefix;
    const argv = [...prefix, CODEX!, 'debug', 'prompt-input', 'hi'];
    const tempBefore = tempEntries();
    const r = spawnSync(argv[0], argv.slice(1), { cwd: project, env, encoding: 'utf8', timeout: 120_000, shell: IS_WINDOWS && !/\.exe$/i.test(CODEX!) });
    expect(r.status, r.stderr.slice(-2000)).toBe(0);
    expectManual(r.stdout, null, 'codex');
    expect(r.stdout).toContain('`process/agent-codex.md`');
    await expectNoSurvivors(mark, r.pid ? [r.pid] : []);
    expectNoTempLeft(tempBefore, base);
  });
});

// ---------------------------------------------------------------------------
// OpenCode
// ---------------------------------------------------------------------------

/** npm's `opencode.cmd` on Windows → the native executable next to it (so arguments need no cmd.exe quoting). */
function opencodeProgram(p: string): { file: string; shell: boolean } {
  if (IS_WINDOWS && /\.cmd$/i.test(p)) {
    const exe = path.join(path.dirname(p), 'node_modules', 'opencode-ai', 'bin', 'opencode.exe');
    if (fs.existsSync(exe)) return { file: exe, shell: false };
    return { file: p, shell: true };
  }
  return { file: p, shell: false };
}

describe.skipIf(!OPENCODE)(`OpenCode: opencode.json's instructions load its notes into every request${OPENCODE ? '' : ' (skipped: set HALUGRAPH_TEST_OPENCODE=<path to opencode> — a scratch home and a scripted fake model, never a real one)'}`, () => {
  let base: string;
  let project: string;
  let model: FakeModel;
  let run: { status: number | null; stdout: string; stderr: string; pid: number };
  let tempBefore: string[];
  const mark = randomBytes(8).toString('hex');
  const isSub = (req: FakeModelRequest) => req.messages.some((m) => m.role === 'user' && messageText(m.content).includes(SUB_MARK));
  const main = () => model.requests.filter((q) => q.tools.length && !isSub(q));
  const sub = () => model.requests.filter((q) => q.tools.length && isSub(q));

  beforeAll(async () => {
    ({ base, project } = await seeded());
    const home = path.join(base, 'home');
    fs.mkdirSync(home);
    const MAIN: FakeStep[] = [{ tool: 'task', args: { description: 'Load check', prompt: `${SUB_MARK}: reply ok`, subagent_type: 'general' } }, { text: 'done' }];
    model = await new FakeModel((req) => {
      if (!req.tools.length) return { text: 'A title' }; // titles and summaries
      if (isSub(req)) return { text: 'Subagent finished.' };
      return MAIN[toolResults(req).length] ?? { text: 'done' };
    }).start();
    // the allowlisted environment of spec §6.5 Tests: a scratch home + the XDG folders, the guards, the fake model
    const env = {
      ...withOpencodeGuards(
        windowsBasics({
          ...tempEnv(base),
          PATH: cliPath(),
          TERM: 'dumb',
          LANG: 'C.UTF-8',
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: path.join(home, '.config'),
          XDG_DATA_HOME: path.join(home, '.local', 'share'),
          XDG_CACHE_HOME: path.join(home, '.cache'),
          XDG_STATE_HOME: path.join(home, '.local', 'state'),
          [MARK_VAR]: mark,
        }),
      ),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        enabled_providers: ['fake'],
        disabled_providers: ['opencode'],
        model: 'fake/m',
        small_model: 'fake/m',
        provider: { fake: { npm: '@ai-sdk/openai-compatible', name: 'Fake', options: { baseURL: model.url, apiKey: 'x' }, models: { m: { name: 'm', tool_call: true } } } },
      }),
    };
    const prog = opencodeProgram(OPENCODE!);
    const args = ['run', '--format', 'json', PROMPT];
    tempBefore = tempEntries();
    run = await new Promise((resolve) => {
      const child: ChildProcess = spawn(prog.file, prog.shell ? args.map((a) => `"${a}"`) : args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'], shell: prog.shell, windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
      child.stderr!.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
      const timer = setTimeout(() => forceKill(child), 240_000);
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr, pid: child.pid ?? -1 });
      });
    });
  });

  afterAll(async () => {
    await model?.stop();
    if (base) await removeTree(base);
  });

  it('ends the run normally', () => {
    expect(run.status, `${run.stderr.slice(-3000)}\n${run.stdout.slice(-3000)}`).toBe(0);
  });

  it("the main request: AGENTS.md and OpenCode's notes, no other agent's", () => {
    expectManual(main()[0].system, 'OpenCode', 'main');
  });

  it("the general subagent's requests: the same", () => {
    expect(sub().length).toBeGreaterThan(0);
    for (const q of sub()) expectManual(q.system, 'OpenCode', 'general');
  });

  it('the main request after the task', () => {
    const after = main().filter((q) => toolResults(q).some((t) => t.tool === 'task'));
    expect(after.length).toBeGreaterThan(0);
    for (const q of after) expectManual(q.system, 'OpenCode', 'after the task');
  });

  it('leaves no process behind', async () => {
    await expectNoSurvivors(mark, [run.pid]);
  });

  it('leaves nothing in the real temp folder', () => {
    expectNoTempLeft(tempBefore, base);
  });
});
