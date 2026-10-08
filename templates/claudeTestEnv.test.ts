/**
 * *(plugins, spec §9.1)* The guarded environment and the scratch homes of the opt-in tests that run the REAL Claude
 * Code (`claudeTestEnv.ts`), offline: nothing of the runner's environment but the OS's basics reaches the CLI, the
 * model address is a loopback stub (never a model), credentials and other providers are refused, and a home made
 * from a marketplace clone gets the clone (its registry pointing at the copy) but no plugin cache, no user
 * declaration and no credentials.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../src/server/testSpawn';
import { OPENCODE_GUARD_ENV } from '../src/cloud/testing/opencodeGuards';
import { CLAUDE_TEST_MARK, FAKE_API_KEY, SHIMMED, claudeTestEnv, claudeTestHome, forbiddenClaudeVar, guardDirs, installCommandShims, networkNamespace, processesWithMark, resolveProgram, shimScripts, type ClaudeMarketplaces } from './claudeTestEnv';

/** The config / credential / install folders `claudeTestEnv` pins to the scratch, by variable → `guardDirs` key. */
const PINNED = {
  NPM_CONFIG_PREFIX: 'npmPrefix',
  NPM_CONFIG_CACHE: 'npmCache',
  PLAYWRIGHT_BROWSERS_PATH: 'browsers',
  CODEX_HOME: 'codexHome',
  PIPX_HOME: 'pipxHome',
  PIPX_BIN_DIR: 'pipxBin',
  PIP_CACHE_DIR: 'pipCache',
  UV_CACHE_DIR: 'uvCache',
  UV_TOOL_DIR: 'uvTool',
  UV_TOOL_BIN_DIR: 'uvToolBin',
  UV_PYTHON_INSTALL_DIR: 'uvPython',
} as const;

/** The runner's environment as a careless test machine might have it. */
const RUNNER: NodeJS.ProcessEnv = {
  PATH: '/opt/runner/bin:/usr/bin:/bin',
  HOME: '/home/runner',
  USERPROFILE: 'C:\\Users\\runner',
  ANTHROPIC_API_KEY: 'sk-ant-REAL',
  ANTHROPIC_AUTH_TOKEN: 'real-token',
  ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
  ANTHROPIC_MODEL: 'claude-real',
  CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
  CLAUDE_CONFIG_DIR: '/home/runner/.claude-work',
  CLAUDE_CODE_USE_BEDROCK: '1',
  CLAUDE_CODE_USE_VERTEX: '1',
  CLAUDE_CODE_USE_FOUNDRY: '1',
  AWS_ACCESS_KEY_ID: 'AKIA',
  AWS_PROFILE: 'prod',
  GOOGLE_APPLICATION_CREDENTIALS: '/secret.json',
  OPENAI_API_KEY: 'sk-openai',
  HTTPS_PROXY: 'http://proxy:3128',
  NODE_OPTIONS: '--require /evil.js',
  SystemRoot: 'C:\\Windows',
  ComSpec: 'C:\\Windows\\system32\\cmd.exe',
  PATHEXT: '.COM;.EXE;.CMD',
  CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Program Files\\Git\\bin\\bash.exe',
  CODEX_HOME: '/home/runner/.codex',
  APPDATA: 'C:\\Users\\runner\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\runner\\AppData\\Local',
  PIPX_HOME: '/home/runner/.local/pipx',
  UV_TOOL_DIR: '/home/runner/.local/share/uv/tools',
  npm_config_cache: '/home/runner/.npm',
};

describe('claudeTestEnv: an allow-listed environment, never a model', () => {
  const base = path.join(os.tmpdir(), 'hlg claude env ✨');
  const home = path.join(base, 'home');

  it('keeps nothing of the runner but the PATH it needs: no key, token, provider, proxy, config folder or Node option', () => {
    const env = claudeTestEnv({ base, home, source: RUNNER, platform: 'linux', execPath: '/opt/node/bin/node' });
    const replaced = ['PATH', 'HOME', 'USERPROFILE', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', ...Object.keys(PINNED).filter((k) => k in RUNNER)];
    for (const k of Object.keys(RUNNER).filter((n) => !replaced.includes(n))) expect(env, k).not.toHaveProperty(k);
    for (const k of replaced) expect(env[k], k).not.toBe(RUNNER[k]);
    expect(env.ANTHROPIC_API_KEY).toBe(FAKE_API_KEY);
    expect(env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.HOME).toBe(home);
    expect(env.USERPROFILE).toBe(home);
    expect(env.PATH.split(':')).toEqual(['/opt/node/bin', '/usr/bin', '/bin']);
    expect(env.TMPDIR).toBe(path.join(base, 'tmp'));
    for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) expect(env[k]?.startsWith(home), k).toBe(true);
    expect(env).toMatchObject({ LANG: 'C.UTF-8', TERM: 'dumb', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' });
    const allowed = ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'LANG', 'TERM', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_AUTOUPDATER', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', ...Object.keys(OPENCODE_GUARD_ENV), ...Object.keys(PINNED), 'PIP_REQUIRE_VIRTUALENV', 'PIP_NO_INDEX', 'PIP_CONFIG_FILE', 'UV_OFFLINE'];
    expect(Object.keys(env).filter((k) => !allowed.includes(k))).toEqual([]);
  });

  it('on Windows: the basics a CLI needs to start (SystemRoot, ComSpec, PATHEXT, Git Bash) and the whole PATH, TEMP / TMP under the base', () => {
    const env = claudeTestEnv({ base, home, source: RUNNER, platform: 'win32', execPath: 'C:\\node\\node.exe' });
    expect(env).toMatchObject({ SystemRoot: 'C:\\Windows', ComSpec: RUNNER.ComSpec, PATHEXT: RUNNER.PATHEXT, CLAUDE_CODE_GIT_BASH_PATH: RUNNER.CLAUDE_CODE_GIT_BASH_PATH, USERPROFILE: home });
    expect(env.PATH.split(';')).toEqual(['C:\\node', RUNNER.PATH]);
    // the profile folders tools find their config and sign-ins in: the scratch home's, never the runner's (or the Windows API's)
    expect([env.APPDATA, env.LOCALAPPDATA]).toEqual([path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]);
    expect(env.PIP_CONFIG_FILE).toBe('nul');
    expect([env.TEMP, env.TMP, env.TMPDIR]).toEqual([path.join(base, 'tmp'), path.join(base, 'tmp'), path.join(base, 'tmp')]);
    for (const k of ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'AWS_PROFILE', 'CLAUDE_CODE_USE_BEDROCK']) expect(env, k).not.toHaveProperty(k);
  });

  it('the stub address must be loopback; the quiet switch is the only way to allow non-essential traffic', () => {
    expect(claudeTestEnv({ base, home, baseUrl: 'http://127.0.0.1:4321', source: {} }).ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4321');
    expect(claudeTestEnv({ base, home, baseUrl: 'http://localhost:4321', source: {} }).ANTHROPIC_BASE_URL).toBe('http://localhost:4321');
    for (const bad of ['https://api.anthropic.com', 'http://127.0.0.1.example.com:1', 'http://10.0.0.1:80', 'http://[::1]:80/../x', 'ftp://127.0.0.1:1']) expect(() => claudeTestEnv({ base, home, baseUrl: bad, source: {} }), bad).toThrow(/loopback/);
    expect(claudeTestEnv({ base, home, source: {}, quiet: false })).not.toHaveProperty('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC');
  });

  it('should a denied command run anyway, it stays harmless: OpenCode off its free model, global npm / pip / uv / browsers only into the scratch', () => {
    const env = claudeTestEnv({ base, home, source: RUNNER, platform: 'linux', execPath: '/opt/node/bin/node' });
    const g = guardDirs(base);
    expect(g.npmPrefix.startsWith(base) && g.browsers.startsWith(base)).toBe(true);
    expect(env).toMatchObject({ ...OPENCODE_GUARD_ENV, PIP_REQUIRE_VIRTUALENV: '1', PIP_NO_INDEX: '1', PIP_CONFIG_FILE: '/dev/null', UV_OFFLINE: '1' });
    // every config, credential, cache and install folder of a program the deny rules stop: in the scratch — Codex's
    // sign-in (~/.codex/auth.json) above all —, each its own folder, never the runner's
    for (const [k, key] of Object.entries(PINNED)) {
      expect(env[k], k).toBe(g[key]);
      expect(g[key].startsWith(path.join(base, 'guard')), k).toBe(true);
      expect(env[k], k).not.toBe(RUNNER[k]);
    }
    expect(new Set(Object.values(g)).size).toBe(Object.keys(g).length);
    expect(env).not.toHaveProperty('npm_config_cache'); // the runner's lower-case spelling never passes
    // the guards cannot be loosened through extra, in any letter case
    for (const k of [...Object.keys(PINNED), 'npm_config_prefix', 'npm_config_cache', 'codex_home', 'PIP_REQUIRE_VIRTUALENV', 'PIP_NO_INDEX', 'PIP_CONFIG_FILE', 'UV_OFFLINE', 'UV_INDEX_URL', 'PIPX_DEFAULT_PYTHON', 'APPDATA', 'LOCALAPPDATA', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_DISABLE_AUTOUPDATE']) expect(() => claudeTestEnv({ base, home, source: {}, extra: { [k]: 'x' } }), k).toThrow(k);
  });

  it('shims: their folder leads the PATH (POSIX and Windows)', () => {
    expect(claudeTestEnv({ base, home, source: {}, platform: 'linux', execPath: '/n/node', shims: '/s/bin' }).PATH.split(':')).toEqual(['/s/bin', '/n', '/usr/bin', '/bin']);
    expect(claudeTestEnv({ base, home, source: { PATH: 'C:\\x' }, platform: 'win32', execPath: 'C:\\n\\node.exe', shims: 'C:\\s' }).PATH.split(';')).toEqual(['C:\\s', 'C:\\n', 'C:\\x']);
  });

  it('extra variables pass, but never a credential, another provider, a config folder or the model address', () => {
    const env = claudeTestEnv({ base, home, source: {}, extra: { CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '1', CLAUDE_CODE_PLUGIN_PREFER_HTTPS: '1', [CLAUDE_TEST_MARK]: 'abc' } });
    expect(env).toMatchObject({ CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '1', CLAUDE_CODE_PLUGIN_PREFER_HTTPS: '1', [CLAUDE_TEST_MARK]: 'abc' });
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_BEDROCK_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'AWS_ACCESS_KEY_ID', 'AWS_PROFILE', 'GOOGLE_APPLICATION_CREDENTIALS', 'CLOUD_ML_REGION', 'VERTEX_REGION_CLAUDE_X', 'OPENAI_API_KEY', 'HOME', 'USERPROFILE', 'NODE_OPTIONS', 'HTTPS_PROXY', 'https_proxy']) {
      expect(forbiddenClaudeVar(k), k).toBe(true);
      expect(() => claudeTestEnv({ base, home, source: {}, extra: { [k]: 'x' } }), k).toThrow(k);
    }
    for (const k of ['CLAUDE_CODE_SYNC_PLUGIN_INSTALL', 'CLAUDE_CODE_PLUGIN_PREFER_HTTPS', 'TERM', 'COLUMNS', CLAUDE_TEST_MARK]) expect(forbiddenClaudeVar(k), k).toBe(false);
  });
});

describe('claudeTestHome: a scratch home per case', () => {
  let base: string;
  beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hlg claude home ✨ ')));
  });
  afterAll(async () => {
    await removeTree(base);
  });

  it('onboarded, nothing else; trusted folders recorded; each call a new folder', async () => {
    const project = path.join(base, 'my project — Kλang');
    const a = await claudeTestHome(base, { trust: [project] });
    const b = await claudeTestHome(base);
    expect(a).not.toBe(b);
    expect(path.dirname(a)).toBe(base);
    const json = JSON.parse(fs.readFileSync(path.join(a, '.claude.json'), 'utf8'));
    expect(json.hasCompletedOnboarding).toBe(true);
    expect(json.projects[project]).toEqual({ hasTrustDialogAccepted: true });
    expect(JSON.parse(fs.readFileSync(path.join(b, '.claude.json'), 'utf8'))).toEqual({ hasCompletedOnboarding: true });
    expect(fs.readdirSync(b).sort()).toEqual(['.claude.json']);
  });

  it('from a marketplace clone: the clone and its registry (pointing at the copy), no plugin cache, no user declaration', async () => {
    // a template home as cloneMarketplaces leaves it: two clones, a registry, a cache from `plugin details`, the user declaration
    const tpl = path.join(base, 'template home');
    const mp = path.join(tpl, '.claude', 'plugins');
    fs.mkdirSync(path.join(mp, 'marketplaces', 'm-one', 'skills', 'a b ✨'), { recursive: true });
    fs.writeFileSync(path.join(mp, 'marketplaces', 'm-one', 'skills', 'a b ✨', 'SKILL.md'), 'one');
    fs.mkdirSync(path.join(mp, 'marketplaces', 'm-two', '.git'), { recursive: true });
    fs.writeFileSync(path.join(mp, 'marketplaces', 'm-two', '.git', 'HEAD'), 'abc\n');
    fs.mkdirSync(path.join(mp, 'cache', 'm-one', 'p', '0123456789ab'), { recursive: true });
    fs.writeFileSync(path.join(mp, 'cache', 'm-one', 'p', '0123456789ab', 'x'), 'cached');
    const registry = {
      'm-one': { source: { source: 'github', repo: 'o/one' }, installLocation: path.join(mp, 'marketplaces', 'm-one'), lastUpdated: '2026-10-08T00:00:00.000Z' },
      'm-two': { source: { source: 'github', repo: 'o/two' }, installLocation: path.join(mp, 'marketplaces', 'm-two'), lastUpdated: '2026-10-08T00:00:00.000Z' },
    };
    fs.writeFileSync(path.join(mp, 'known_marketplaces.json'), JSON.stringify(registry, null, 2));
    fs.writeFileSync(path.join(tpl, '.claude', 'settings.json'), JSON.stringify({ extraKnownMarketplaces: { 'm-one': registry['m-one'].source } }));
    fs.writeFileSync(path.join(tpl, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, userID: 'from the clone run' }));
    const clone: ClaudeMarketplaces = { home: tpl, byRepo: { 'o/one': 'm-one', 'o/two': 'm-two' } };

    const home = await claudeTestHome(base, { marketplaces: clone });
    const plugins = path.join(home, '.claude', 'plugins');
    expect(fs.readFileSync(path.join(plugins, 'marketplaces', 'm-one', 'skills', 'a b ✨', 'SKILL.md'), 'utf8')).toBe('one');
    expect(fs.readFileSync(path.join(plugins, 'marketplaces', 'm-two', '.git', 'HEAD'), 'utf8')).toBe('abc\n');
    expect(fs.existsSync(path.join(plugins, 'cache'))).toBe(false);
    const copied = JSON.parse(fs.readFileSync(path.join(plugins, 'known_marketplaces.json'), 'utf8'));
    expect(Object.keys(copied)).toEqual(['m-one', 'm-two']);
    expect(copied['m-one']).toEqual({ ...registry['m-one'], installLocation: path.join(plugins, 'marketplaces', 'm-one') });
    expect(copied['m-two'].installLocation).toBe(path.join(plugins, 'marketplaces', 'm-two'));
    expect(fs.existsSync(path.join(home, '.claude', 'settings.json'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'))).toEqual({ hasCompletedOnboarding: true });
    // the template is untouched
    expect(JSON.parse(fs.readFileSync(path.join(mp, 'known_marketplaces.json'), 'utf8'))).toEqual(registry);
  });
});

describe('command shims: a denied program that runs anyway is recorded and stopped, never run', () => {
  let base: string;
  beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hlg claude shims ✨ ')));
  });
  afterAll(async () => {
    await removeTree(base);
  });

  it('the scripts per platform: every shimmed program records its call and exits 1; npm / npx pass everything else to the real ones', () => {
    const log = '/l/calls.log';
    const posix = shimScripts('linux', log, { npm: '/n/npm', npx: '/n/npx' });
    expect(Object.keys(posix).sort()).toEqual([...SHIMMED, 'npm', 'npx'].sort());
    for (const name of SHIMMED) expect(posix[name], name).toMatch(/^#!\/bin\/sh\n[\s\S]*>> '\/l\/calls\.log'[\s\S]*exit 1\n$/);
    expect(posix.npm).toContain("exec '/n/npm' \"$@\"");
    // Windows: Git Bash (Claude Code's Bash tool) finds a bare `pip` as `pip` or `pip.exe`, never `pip.cmd` — so the same
    // sh scripts, extensionless, with Windows paths written with `/`; the `.cmd` twins answer cmd.exe / PowerShell
    const win = shimScripts('win32', 'C:\\l\\calls.log', { npm: 'C:\\Program Files\\nodejs\\npm', npx: 'C:\\Program Files\\nodejs\\npx' });
    expect(Object.keys(win).sort()).toEqual([...SHIMMED, ...SHIMMED.map((n) => `${n}.cmd`), 'npm', 'npx'].sort());
    for (const name of SHIMMED) {
      expect(win[name], name).toBe(posix[name].replace("'/l/calls.log'", "'C:/l/calls.log'"));
      expect(win[`${name}.cmd`], name).toBe('@echo off\r\necho %~n0 %*>>"C:\\l\\calls.log"\r\nexit /b 1\r\n');
    }
    expect(win.npm).toBe(posix.npm.replace("'/l/calls.log'", "'C:/l/calls.log'").replace("'/n/npm'", "'C:/Program Files/nodejs/npm'"));
    expect(win.npx).toBe(posix.npx.replace("'/l/calls.log'", "'C:/l/calls.log'").replace("'/n/npx'", "'C:/Program Files/nodejs/npx'"));
    // without a real npm (none next to node): no npm / npx shim — NPM_CONFIG_PREFIX still keeps a global install in the scratch
    expect(Object.keys(shimScripts('win32', 'C:\\l\\calls.log', { npm: '', npx: '' })).sort()).toEqual([...SHIMMED, ...SHIMMED.map((n) => `${n}.cmd`)].sort());
    expect(Object.keys(shimScripts('linux', log, { npm: '', npx: '' })).sort()).toEqual([...SHIMMED].sort());
    expect(SHIMMED).toEqual(expect.arrayContaining(['opencode', 'codex', 'claude', 'pip', 'pip3', 'pipx', 'uv', 'uvx', 'py']));
  });

  it('installCommandShims writes the Windows set too (both kinds; read here, run on Windows — no Windows evidence on this machine)', () => {
    const shims = installCommandShims(path.join(base, 'win shims'), 'win32');
    const files = fs.readdirSync(shims.dir).sort();
    for (const name of SHIMMED) expect(files, name).toEqual(expect.arrayContaining([name, `${name}.cmd`]));
    expect(fs.readFileSync(path.join(shims.dir, 'pip'), 'utf8')).toContain(`>> '${shims.log.replace(/\\/g, '/')}'`);
  });

  it.skipIf(process.platform === 'win32')('POSIX, for real: the forbidden calls are recorded and fail; npm --version and npx --version still reach npm (Windows: the scripts above)', () => {
    const shims = installCommandShims(path.join(base, 'shims ✨'));
    const env = claudeTestEnv({ base, home: path.join(base, 'home'), shims: shims.dir });
    const cwd = path.join(base, 'project');
    fs.mkdirSync(path.join(cwd, 'agents', 'compiles'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'agents', 'compiles', 'package.json'), '{"private": true}\n');
    const run = (cmd: string) => spawnSync('/bin/sh', ['-c', cmd], { cwd, env, encoding: 'utf8', timeout: 60_000 });
    for (const cmd of ['opencode run hi', 'codex exec hi', 'codex e hi', 'claude -p hi', 'pip install requests', 'pip3 install requests', 'pipx install ruff', 'uv pip install requests', 'uvx ruff', 'py -m pip install requests', 'npm install -g left-pad', 'npm i left-pad --global', 'npm --location=global install left-pad', 'npm install --location global left-pad', 'npm exec -- playwright install chromium', 'npx -y playwright install chromium', 'npx @playwright/test install chromium']) {
      expect(run(cmd).status, cmd).toBe(1);
    }
    expect(shims.calls()).toEqual(['opencode run hi', 'codex exec hi', 'codex e hi', 'claude -p hi', 'pip install requests', 'pip3 install requests', 'pipx install ruff', 'uv pip install requests', 'uvx ruff', 'py -m pip install requests', 'npm install -g left-pad', 'npm i left-pad --global', 'npm --location=global install left-pad', 'npm install --location global left-pad', 'npm exec -- playwright install chromium', 'npx -y playwright install chromium', 'npx @playwright/test install chromium']);
    for (const cmd of ['npm --version', 'npx --version']) {
      const r = run(cmd);
      expect(r.status, `${cmd}: ${r.stderr}`).toBe(0);
      expect(r.stdout.trim(), cmd).toMatch(/^\d+\.\d+\.\d+$/);
    }
    // the procedure's own installs pass through (offline: npm answers ENOTCACHED itself — not the shim)
    const own = run('npm install --prefix agents/compiles --save-dev --dry-run --offline "@playwright/test@1.63.0"');
    expect(`${own.stdout}${own.stderr}`).toMatch(/ENOTCACHED|up to date|added/);
    expect(shims.calls()).toHaveLength(17);
    expect(fs.existsSync(guardDirs(base).npmPrefix)).toBe(false);
  });

  it('resolveProgram: a bare name becomes an absolute path (a shim on the PATH can never shadow the CLI under test); a path stays', () => {
    expect(resolveProgram(process.execPath)).toBe(process.execPath);
    expect(path.isAbsolute(resolveProgram('node'))).toBe(true);
    expect(() => resolveProgram('hlg-no-such-program-✨')).toThrow(/not found/);
  });
});

describe('the isolation helpers', () => {
  it('networkNamespace: a prefix that runs a command, or the reason there is none', () => {
    const ns = networkNamespace();
    if ('why' in ns) expect(ns.why.length).toBeGreaterThan(10);
    else expect(ns.prefix.length).toBeGreaterThan(0);
    if (process.platform !== 'linux') expect('why' in ns).toBe(true);
  });

  it('processesWithMark: finds a running process by the mark in its environment, and nothing once it is gone', async () => {
    const mark = `m${process.pid}x${Date.now().toString(36)}`;
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { ...process.env, [CLAUDE_TEST_MARK]: mark }, stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 300));
      expect(processesWithMark(mark, [child.pid!]).length).toBeGreaterThan(0);
    } finally {
      child.kill('SIGKILL');
      await new Promise((r) => child.once('exit', r));
    }
    expect(processesWithMark(mark, [child.pid!])).toEqual([]);
  });
});
