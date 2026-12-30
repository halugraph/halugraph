/**
 * deploy/workspace/Dockerfile + versions.env (spec §13.4): every version and digest comes from versions.env, nothing
 * floats, Node is checksum-verified, the agent CLIs are pinned, halugraph is the last layer, and the image has the
 * environment and the passwd / group symlinks the spec requires. `chromium` and `firefox` are on the PATH: sh
 * wrappers (deploy/workspace/chromium.sh, firefox.sh) of Playwright's own browsers, resolved when the image is built
 * (an agent once looked for a browser with `which chromium` and concluded there was none). (The image itself is built
 * on ornio only; here the files are checked, the wrappers run against a fake browser, the build's resolution runs
 * with the repository's @playwright/test, and the wrapper step itself runs under bash against fake browsers.)
 * *(OpenCode)* OpenCode is the npm package `opencode-ai` at `OPENCODE_VERSION` — a version the opt-in suite passed with
 * (`OPENCODE_CHECKED_VERSIONS`, so a pin bump needs that run first) —, installed with its install script (it puts the
 * native binary in place), checked with `opencode --version` under a throw-away HOME (the step runs here under bash
 * against fake CLIs), and the image turns its update check off (`OPENCODE_DISABLE_AUTOUPDATE=1`). Codex gets
 * deploy/workspace/codex-config.toml as /etc/codex/config.toml (no background daemon, skills with descriptions); opt-in
 * `HALUGRAPH_TEST_CODEX=<the image's codex>` asks the real one whether it knows those settings (a scratch home, no model).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPENCODE_CHECKED_VERSIONS } from '../../server/terminal/agents';
import { removeTree } from '../../server/testSpawn';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dockerfile = fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', 'Dockerfile'), 'utf8');
const versionsEnv = fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', 'versions.env'), 'utf8');
const codexConfig = fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', 'codex-config.toml'), 'utf8');
/** The browsers the image puts on the PATH as wrappers (WebKit has no CLI of its own: Playwright's pw_run.sh). */
const BROWSERS = ['chromium', 'firefox'] as const;
const wrapper = (b: string) => fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', `${b}.sh`), 'utf8');
/** The placeholder the build replaces with the browser's executable. */
const PLACEHOLDER = '@PLAYWRIGHT_EXECUTABLE@';

/** Dockerfile instructions with continuation lines joined and comments dropped. */
function instructions(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (const raw of text.split('\n')) {
    if (/^\s*#/.test(raw)) continue;
    const line = raw.replace(/\s+$/, '');
    if (line.endsWith('\\')) {
      cur += line.slice(0, -1) + ' ';
      continue;
    }
    cur += line;
    if (cur.trim() !== '') out.push(cur.trim().replace(/\s+/g, ' '));
    cur = '';
  }
  return out;
}

function pins(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (/^\s*(#|$)/.test(line)) continue;
    const kv = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!kv) throw new Error(`versions.env: not KEY=VALUE: ${line}`);
    if (m.has(kv[1])) throw new Error(`versions.env: ${kv[1]} twice`);
    m.set(kv[1], kv[2]);
  }
  return m;
}

const FORMATS: Record<string, RegExp> = {
  UBUNTU_DIGEST: /^sha256:[0-9a-f]{64}$/,
  NODE_VERSION: /^22\.\d+\.\d+$/,
  NODE_SHA256_ARM64: /^[0-9a-f]{64}$/,
  NODE_SHA256_X64: /^[0-9a-f]{64}$/,
  CLAUDE_CODE_VERSION: /^\d+\.\d+\.\d+$/,
  CODEX_VERSION: /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/,
  OPENCODE_VERSION: /^\d+\.\d+\.\d+$/,
  PLAYWRIGHT_VERSION: /^\d+\.\d+\.\d+$/,
  // *(plugins)* Claude Code's plugin seed: the catalogue's commits, or "none" for both (no seed)
  CLAUDE_PLUGINS_OFFICIAL_COMMIT: /^([0-9a-f]{40}|none)$/,
  CLAUDE_AGENT_SKILLS_COMMIT: /^([0-9a-f]{40}|none)$/,
};

/** *(plugins)* templates/claude-plugins-catalog.json: the marketplaces at the commits the seed is built from. */
interface PluginCatalog {
  marketplaces: Record<string, { repository: string; commit: string; imagePaths: string[]; imageExcludes?: string[] }>;
  plugins: Record<string, { source: string; skills: string[]; skillLicenses: Record<string, string | null> }>;
}
const pluginCatalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'claude-plugins-catalog.json'), 'utf8')) as PluginCatalog;
/** The versions.env pin of each catalogue marketplace. */
const PLUGIN_PINS: Record<string, string> = { 'claude-plugins-official': 'CLAUDE_PLUGINS_OFFICIAL_COMMIT', 'anthropic-agent-skills': 'CLAUDE_AGENT_SKILLS_COMMIT' };
const seedScript = fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', 'claude-plugins-seed.sh'), 'utf8');
const pluginsCheck = fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', 'claude-plugins-check.cjs'), 'utf8');
/** The comment lines right above the Dockerfile line starting with `start`, joined. */
function commentAbove(start: string): string {
  const raw = dockerfile.split('\n');
  const at = raw.findIndex((l) => l.startsWith(start));
  expect(at, start).toBeGreaterThan(0);
  let from = at;
  while (from > 0 && raw[from - 1].startsWith('#')) from--;
  return raw.slice(from, at).join(' ').replace(/#\s*/g, '').replace(/\s+/g, ' ');
}

describe('the workspace image (spec §13.4)', () => {
  const ins = instructions(dockerfile);
  const env = pins(versionsEnv);

  it('versions.env pins exactly the image inputs, each well-formed or still UNSET (filled in on ornio)', () => {
    expect([...env.keys()].sort()).toEqual(Object.keys(FORMATS).sort());
    for (const [k, v] of env) expect(v === 'UNSET' || FORMATS[k].test(v), `${k}=${v}`).toBe(true);
  });

  it('every ARG is a pin of versions.env without a default, and every pin is used', () => {
    const args = ins.filter((i) => i.startsWith('ARG ')).map((i) => i.slice(4));
    for (const a of args) {
      expect(a, 'an ARG with a default would float').not.toContain('=');
      expect(env.has(a), `ARG ${a} is not in versions.env`).toBe(true);
    }
    for (const k of env.keys()) {
      expect(args).toContain(k);
      expect(ins.slice(1).join('\n'), `${k} is never used`).toMatch(new RegExp(`\\$\\{?${k}\\b`));
    }
  });

  it('nothing floats: Ubuntu by digest, no tags, no moving references', () => {
    const from = ins.filter((i) => i.startsWith('FROM '));
    expect(from).toEqual(['FROM ubuntu@${UBUNTU_DIGEST}']);
    expect(dockerfile.toLowerCase()).not.toContain('latest');
    expect(versionsEnv.toLowerCase()).not.toContain('latest');
    expect(ins.join('\n')).not.toMatch(/curl[^|\n]*\|\s*(ba)?sh\b/);
    expect(ins.join('\n')).not.toMatch(/npm (i|install)\b(?![^\n]*@\$\{)/);
  });

  it('the build checks every pin against versions.env and refuses UNSET', () => {
    expect(ins).toContain('COPY deploy/workspace/versions.env /usr/local/share/halugraph/versions.env');
    const check = ins.find((i) => i.includes('/usr/local/share/halugraph/versions.env') && i.startsWith('RUN '));
    expect(check).toMatch(/UNSET/);
    expect(check).toMatch(/exit 1/);
  });

  it('Node 22 from nodejs.org, verified with the pinned sha256 per architecture', () => {
    const node = ins.find((i) => i.includes('nodejs.org'))!;
    expect(node).toContain('https://nodejs.org/dist/v${NODE_VERSION}/');
    expect(node).toContain('sha256sum -c -');
    expect(node).toContain('arm64) arch=arm64; sum="$NODE_SHA256_ARM64"');
    expect(node).toContain('amd64) arch=x64; sum="$NODE_SHA256_X64"');
    expect(ins.indexOf(node)).toBeLessThan(ins.findIndex((i) => i.includes('claude-code')));
  });

  it('claude and codex at pinned versions; git, python3 + venv, build-essential, ripgrep', () => {
    const cli = ins.find((i) => i.includes('npm install --global'))!;
    expect(cli).toContain('"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"');
    expect(cli).toContain('"@openai/codex@${CODEX_VERSION}"');
    const apt = ins.find((i) => i.includes('apt-get install'))!;
    for (const p of ['git', 'python3', 'python3-venv', 'build-essential', 'ripgrep', 'ca-certificates']) expect(apt.split(' ')).toContain(p);
  });

  /** The RUN that installs the agent CLIs. */
  const agentsRun = () => {
    const runs = ins.filter((i) => i.startsWith('RUN ') && i.includes('npm install --global') && i.includes('claude-code'));
    expect(runs).toHaveLength(1);
    return runs[0];
  };

  it('(OpenCode) opencode-ai at OPENCODE_VERSION, a version the opt-in suite passed with (OPENCODE_CHECKED_VERSIONS), with its install script, in the agents\' npm install', () => {
    const pin = env.get('OPENCODE_VERSION');
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
    // the gate on every pin bump: a version enters OPENCODE_CHECKED_VERSIONS only after a passing opt-in run (spec §6.5)
    expect(OPENCODE_CHECKED_VERSIONS, `OPENCODE_VERSION=${pin} is not in OPENCODE_CHECKED_VERSIONS (src/server/terminal/agents.ts)`).toContain(pin);
    expect(ins).toContain('ARG OPENCODE_VERSION');
    const run = agentsRun();
    expect(run).toContain('"opencode-ai@${OPENCODE_VERSION}"');
    // the same npm install as the other CLIs, into the image's own prefix (never the user's ~/.local)
    expect(run).toMatch(/^RUN npm install --global --prefix \/usr\/local --no-audit --no-fund "@anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}" "@openai\/codex@\$\{CODEX_VERSION\}" "opencode-ai@\$\{OPENCODE_VERSION\}" && /);
    // its install script picks the platform's native binary; without it `opencode` is a placeholder that cannot start
    expect(dockerfile).not.toMatch(/ignore-scripts/i);
    expect(ins.filter((i) => /^(ENV|ARG) /.test(i)).join('\n')).not.toMatch(/NPM_CONFIG_IGNORE_SCRIPTS/i);
  });

  it('(OpenCode) the build checks `opencode --version` prints exactly the pin, run with a throw-away HOME it removes afterwards', () => {
    const run = agentsRun();
    expect(run).toMatch(/&& claude --version && codex --version && probe_home="\$\(mktemp -d\)" && HOME="\$probe_home" opencode --version \| grep -qx "\$\{OPENCODE_VERSION\}" && rm -rf "\$probe_home"$/);
  });

  it('Codex\'s system settings: deploy/workspace/codex-config.toml at /etc/codex/config.toml, readable by the workspace\'s user; no daemon, skills with descriptions, nothing else', () => {
    const copy = ins.indexOf('COPY deploy/workspace/codex-config.toml /etc/codex/config.toml');
    expect(copy).toBeGreaterThan(ins.indexOf(agentsRun()));
    expect(ins[copy + 1]).toBe('RUN chmod 0755 /etc/codex && chmod 0644 /etc/codex/config.toml');
    const settings = codexConfig.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#'));
    expect(settings).toEqual(['[features]', 'daemon_auto_start = false', 'omit_skill_descriptions = false']);
  });

  const CODEX = process.env.HALUGRAPH_TEST_CODEX;
  it.skipIf(!CODEX)(`the real Codex at the pin knows both settings and turns them off${CODEX ? '' : ' (skipped: set HALUGRAPH_TEST_CODEX=<codex at CODEX_VERSION>)'}`, async () => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-image-codex-'));
    try {
      const codex = (...args: string[]) => spawnSync(CODEX!, args, { cwd: home, encoding: 'utf8', timeout: 60_000, env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, CODEX_HOME: home } });
      expect(codex('--version').stdout.trim(), 'the image\'s Codex').toBe(`codex-cli ${env.get('CODEX_VERSION')}`);
      const effective = () => new Map([...codex('features', 'list').stdout.matchAll(/^(\S+)\s.*\b(true|false)\s*$/gm)].map((m) => [m[1], m[2]]));
      const names = ['daemon_auto_start', 'omit_skill_descriptions'];
      // on by default: a setting that Codex renames or turns off by itself shows here, at the next pin bump
      const before = effective();
      expect(names.map((n) => before.get(n))).toEqual(['true', 'true']);
      await fsp.writeFile(path.join(home, 'config.toml'), codexConfig);
      const after = effective();
      expect(names.map((n) => after.get(n))).toEqual(['false', 'false']);
    } finally {
      await removeTree(home);
    }
  }, 120_000);

  it('(OpenCode) versions.env says where the pin comes from and that it must be checked first', () => {
    const header = versionsEnv
      .split('\n')
      .filter((l) => l.startsWith('#'))
      .map((l) => l.replace(/^#\s*/, ''))
      .join(' ')
      .replace(/\s+/g, ' ');
    expect(header).toContain('npm view opencode-ai version');
    expect(header).toMatch(/add it to OPENCODE_CHECKED_VERSIONS first \(a passing opt-in run\b/);
    expect(header).toContain('src/server/terminal/agents.ts');
    // the npm package of OpenCode, not the archived Go program of the same command name
    expect(header).toMatch(/opencode-ai[^.]*https:\/\/opencode\.ai[^.]*not the archived Go `opencode`/);
  });

  it('Playwright at the pinned version with Chromium, Firefox and WebKit and their libraries, shared read-only by every workspace', () => {
    const pw = ins.find((i) => i.includes('@playwright/test@'))!;
    expect(pw).toContain('"@playwright/test@${PLAYWRIGHT_VERSION}"');
    expect(pw).toMatch(/playwright install --with-deps chromium firefox webkit\b/);
    expect(pw).toMatch(/rm -rf \/var\/lib\/apt\/lists/); // install-deps runs apt-get
    expect(pw).toContain('Version ${PLAYWRIGHT_VERSION}');
    // the browsers live in the image (read-only, shared), never in a user's 50 GB volume
    const browsers = ins.find((i) => i.startsWith('ENV PLAYWRIGHT_BROWSERS_PATH='))!;
    expect(browsers).toContain('PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright');
    expect(ins.indexOf(browsers)).toBeLessThan(ins.indexOf(pw));
    // a project installs @playwright/test at this version to find the browsers already there
    expect(ins.join('\n')).toContain('HALUGRAPH_PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}');
    // after the agent CLIs (slow-changing layers first), before the account symlinks
    expect(ins.indexOf(pw)).toBeGreaterThan(ins.findIndex((i) => i.includes('claude-code')));
    expect(ins.indexOf(pw)).toBeLessThan(ins.findIndex((i) => i.includes('/run/halugraph/passwd')));
    // the browser check release.sh's smoke container runs (each browser opens a page, offline)
    expect(ins).toContain('COPY deploy/workspace/playwright-check.cjs /usr/local/share/halugraph/playwright-check.cjs');
    const check = fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', 'playwright-check.cjs'), 'utf8');
    for (const b of ['chromium', 'firefox', 'webkit']) expect(check).toContain(`['${b}', ${b}]`);
    expect(check).toContain("require('/usr/local/lib/node_modules/@playwright/test')");
  });

  /** The RUN that installs the wrappers (the one that resolves the executables). */
  const wrapperRun = () => {
    const runs = ins.filter((i) => i.startsWith('RUN ') && i.includes('executablePath()'));
    expect(runs).toHaveLength(1);
    return runs[0];
  };

  it('chromium and firefox on the PATH: wrappers of Playwright\'s own browsers, resolved when the image is built (the build fails when one is missing)', () => {
    for (const b of BROWSERS) expect(ins).toContain(`COPY deploy/workspace/${b}.sh /usr/local/bin/${b}`);
    const run = wrapperRun();
    expect(run).toMatch(/^RUN for browser in chromium firefox; do /);
    // the @playwright/test installed above (playwright-check.cjs's require) says where its browser is
    expect(run).toContain(`exe="$(node -e "process.stdout.write(require('/usr/local/lib/node_modules/@playwright/test').\${browser}.executablePath())")"`);
    // only an executable inside the shared read-only browsers (never the home), in characters sed and sh take literally
    expect(run).toContain('if [[ "$exe" != "$PLAYWRIGHT_BROWSERS_PATH"/* || ! "$exe" =~ ^[A-Za-z0-9._/-]+$ || ! -x "$exe" ]]; then');
    expect(run).toMatch(/fi; sed /);
    expect(run).toMatch(/is not an executable in \$PLAYWRIGHT_BROWSERS_PATH[^;]*>&2; exit 1; fi;/);
    // the placeholder becomes that path; the build checks it did. The chain exits by itself: the loop is the left side
    // of `&& chromium --version`, where bash ignores -e (the step is run for real below)
    expect(run).toContain(
      `sed -i "s|${PLACEHOLDER}|$exe|" "/usr/local/bin/$browser" && grep -qF "exec '$exe'" "/usr/local/bin/$browser"` +
        ` && chown root:root "/usr/local/bin/$browser" && chmod 0755 "/usr/local/bin/$browser" || {`,
    );
    expect(run).toMatch(/\|\| \{ echo "the \$browser wrapper [^"]*" >&2; exit 1; \}; done/);
    // and each wrapper starts, at build time already
    expect(run).toMatch(/; done && chromium --version && firefox --version$/);
    expect(ins.find((i) => i.startsWith('SHELL '))).toBe('SHELL ["/bin/bash", "-euo", "pipefail", "-c"]');
  });

  it('the wrappers come right after the Playwright layer: before the account symlinks and halugraph (a release-only rebuild keeps them)', () => {
    const pw = ins.findIndex((i) => i.includes('@playwright/test@'));
    const copies = BROWSERS.map((b) => ins.indexOf(`COPY deploy/workspace/${b}.sh /usr/local/bin/${b}`));
    const run = ins.indexOf(wrapperRun());
    for (const c of copies) {
      expect(c).toBeGreaterThan(pw);
      expect(c).toBeLessThan(run);
    }
    // between the Playwright layer and the wrappers only the browser check and the wrappers themselves
    expect(ins.slice(pw + 1, run).every((i) => i.startsWith('COPY deploy/workspace/'))).toBe(true);
    expect(run).toBeLessThan(ins.findIndex((i) => i.includes('/run/halugraph/passwd')));
    expect(run).toBeLessThan(ins.findIndex((i) => i.startsWith('COPY ') && i.includes('/opt/halugraph/')));
  });

  it('each wrapper is a small sh script that execs the placeholder with every argument; chromium adds --no-sandbox, firefox nothing', () => {
    const execs = (text: string) => text.split('\n').filter((l) => /^\s*exec\b/.test(l));
    for (const b of BROWSERS) {
      const text = wrapper(b);
      expect(text.startsWith('#!/bin/sh\n'), b).toBe(true);
      expect(text.endsWith('\n'), b).toBe(true);
      expect(text.split(PLACEHOLDER).length - 1, `${b}: one placeholder`).toBe(1);
      expect(execs(text), b).toHaveLength(1);
      // the code is the exec alone (comments aside): nothing reads or writes the home, nothing else runs
      expect(text.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#')), b).toEqual(execs(text));
    }
    expect(execs(wrapper('chromium'))).toEqual([`exec '${PLACEHOLDER}' --no-sandbox "$@"`]);
    expect(execs(wrapper('firefox'))).toEqual([`exec '${PLACEHOLDER}' "$@"`]);
  });

  it('the wrappers and the Dockerfile say why: no user namespaces in a workspace, the container is the sandbox; Firefox needs no flag', () => {
    const comment = (text: string) => text.split('\n').filter((l) => l.startsWith('#')).join(' ').replace(/#\s*/g, '').replace(/\s+/g, ' ');
    const chromium = comment(wrapper('chromium'));
    expect(chromium).toMatch(/--no-sandbox/);
    expect(chromium).toMatch(/no user namespaces/);
    expect(chromium).toMatch(/`unshare -U` fails/);
    expect(chromium).toMatch(/the container [^.]*is the sandbox/);
    expect(chromium).toMatch(/Playwright launches (it|Chromium) the same way/);
    const firefox = comment(wrapper('firefox'));
    expect(firefox).toMatch(/no flag/);
    expect(firefox).toMatch(/user namespaces/);
    expect(firefox).toMatch(/--screenshot/);
    expect(firefox).toMatch(/--headless/);
    for (const text of [chromium, firefox]) {
      expect(text).toMatch(/resolved when the image is built|the image build replaces/i);
      expect(text).toContain('deploy/workspace/Dockerfile');
    }
    // the Dockerfile's comment over the wrapper layer
    const raw = dockerfile.split('\n');
    const at = raw.findIndex((l) => l.startsWith('COPY deploy/workspace/chromium.sh'));
    let start = at;
    while (start > 0 && raw[start - 1].startsWith('#')) start--;
    const why = raw.slice(start, at).join(' ').replace(/#\s*/g, '').replace(/\s+/g, ' ');
    expect(why).toMatch(/at build time/);
    expect(why).toMatch(/--no-sandbox/);
    expect(why).toMatch(/`unshare -U` fails/);
    expect(why).toMatch(/~\/\.cache\/ms-playwright/);
    expect(why).toMatch(/another Playwright version/);
  });

  it('nothing writes into the home: no RUN or COPY touches /home or ~/.cache, nothing links the browsers there (another Playwright version still downloads its own)', () => {
    for (const i of ins.filter((x) => x.startsWith('RUN ') || x.startsWith('COPY '))) {
      expect(i).not.toMatch(/\/home\b|\$\{?HOME\b|~\/|\.cache\b|\.local\b/);
    }
    expect(ins.join('\n')).not.toMatch(/\bln\b[^\n]*ms-playwright/);
    for (const b of BROWSERS) {
      const code = wrapper(b).split('\n').filter((l) => !l.startsWith('#')).join('\n');
      expect(code, b).not.toMatch(/\/home\b|\$\{?HOME\b|~\/|\bln\b|\bmkdir\b|\bcp\b|>/);
    }
    // the wrappers live in the image's own prefix, behind the user's ~/.local/bin on the PATH (a browser the user installs wins)
    const envLine = ins.find((i) => i.startsWith('ENV DISABLE_AUTOUPDATER'))!;
    expect(envLine).toMatch(/PATH=\/home\/artist\/\.local\/bin:\/usr\/local\/sbin:\/usr\/local\/bin:/);
  });

  it('/etc/passwd and /etc/group are symlinks to /run/halugraph/', () => {
    const ln = ins.find((i) => i.includes('/run/halugraph/passwd'))!;
    expect(ln).toContain('ln -sf /run/halugraph/passwd /etc/passwd');
    expect(ln).toContain('ln -sf /run/halugraph/group /etc/group');
    // after every package installation (a postinst could otherwise write through them)
    expect(ins.indexOf(ln)).toBeGreaterThan(ins.findIndex((i) => i.includes('apt-get install')));
    expect(ins.indexOf(ln)).toBeGreaterThan(ins.findIndex((i) => i.includes('npm install --global')));
  });

  it('the environment of spec §13.4: no auto-updater, npm -g into the home, the home first on PATH', () => {
    const envLine = ins.find((i) => i.startsWith('ENV DISABLE_AUTOUPDATER'))!;
    expect(envLine).toContain('DISABLE_AUTOUPDATER=1');
    expect(envLine).toContain('NPM_CONFIG_PREFIX=/home/artist/.local');
    expect(envLine).toMatch(/PATH=\/home\/artist\/\.local\/bin:/);
    expect(envLine).toContain('HOME=/home/artist');
  });

  it('(OpenCode) the final ENV turns OpenCode\'s update check off, and its comment says why', () => {
    const envLine = ins.find((i) => i.startsWith('ENV DISABLE_AUTOUPDATER'))!;
    expect(envLine.split(' ')).toContain('OPENCODE_DISABLE_AUTOUPDATE=1');
    // the last ENV of the image: nothing after it sets the variable again
    const later = ins.slice(ins.indexOf(envLine) + 1).join('\n');
    expect(later).not.toContain('OPENCODE_DISABLE_AUTOUPDATE');
    const raw = dockerfile.split('\n');
    const at = raw.findIndex((l) => l.startsWith('ENV DISABLE_AUTOUPDATER'));
    let start = at;
    while (start > 0 && raw[start - 1].startsWith('#')) start--;
    const why = raw.slice(start, at).join(' ').replace(/#\s*/g, '').replace(/\s+/g, ' ');
    expect(why).toContain('OPENCODE_DISABLE_AUTOUPDATE');
    expect(why).toMatch(/update check/);
    expect(why).toMatch(/npm i -g/);
    expect(why).toContain('spec §13.4');
  });

  it('halugraph (bin/, dist/ and the project template at /opt/halugraph) is the last layer; no USER, VOLUME or EXPOSE', () => {
    // (the image's own files from deploy/workspace/ — versions.env, the browser check, the browser wrappers, the plugin
    // seed's script and check — and the plugin catalogue come earlier)
    const catalogCopy = 'COPY templates/claude-plugins-catalog.json /usr/local/share/halugraph/claude-plugins-catalog.json';
    const copies = ins.filter((i) => i.startsWith('COPY ') && !i.startsWith('COPY deploy/workspace/') && i !== catalogCopy);
    expect(ins.indexOf(catalogCopy)).toBeGreaterThan(0);
    expect(ins.indexOf(catalogCopy)).toBeLessThan(ins.indexOf(copies[0]));
    // templates/project: `halugraph init` in the workspace (the supervisor's project creation) finds it above dist/server
    // (deployed without it on ornio, every "New project" failed: "cannot find templates/project")
    expect(copies).toEqual([
      'COPY package.json /opt/halugraph/package.json',
      'COPY bin/ /opt/halugraph/bin/',
      'COPY dist/ /opt/halugraph/dist/',
      'COPY templates/project/ /opt/halugraph/templates/project/',
    ]);
    const firstCopy = ins.indexOf(copies[0]);
    expect(ins.slice(firstCopy).every((i) => i.startsWith('COPY ') || i.includes('/opt/halugraph') || i.startsWith('WORKDIR'))).toBe(true);
    expect(ins.find((i) => i.includes('halugraph-cloud.js'))).toContain('ln -sf /opt/halugraph/bin/halugraph-cloud.js /usr/local/bin/halugraph-cloud');
    expect(ins.some((i) => /^(USER|VOLUME|EXPOSE|HEALTHCHECK)\b/.test(i))).toBe(false);
  });
});

// *(plugins)* Claude Code's plugin seed (spec §13.4 (plugins)): /opt/claude-plugins holds the template's two plugin
// marketplaces at the catalogue's commits — only the allowlisted paths, every copied licence Apache-2.0 or MIT — built by
// deploy/workspace/claude-plugins-seed.sh and checked by claude-plugins-check.cjs (both run against fakes in
// claudePluginsSeed.test.ts); here the Dockerfile and versions.env.
describe('(plugins) Claude Code\'s plugin seed in the image (spec §13.4 (plugins))', () => {
  const ins = instructions(dockerfile);
  const env = pins(versionsEnv);
  const SEED_RUN =
    'RUN bash /usr/local/share/halugraph/claude-plugins-seed.sh /opt/claude-plugins /etc/skel /usr/local/share/halugraph/claude-plugins-catalog.json "$CLAUDE_PLUGINS_OFFICIAL_COMMIT" "$CLAUDE_AGENT_SKILLS_COMMIT"';
  const SEED_ENV = 'ENV CLAUDE_CODE_PLUGIN_SEED_DIR=/opt/claude-plugins CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1';
  const COPIES = [
    'COPY templates/claude-plugins-catalog.json /usr/local/share/halugraph/claude-plugins-catalog.json',
    'COPY deploy/workspace/claude-plugins-check.cjs /usr/local/share/halugraph/claude-plugins-check.cjs',
    'COPY deploy/workspace/claude-plugins-seed.sh /usr/local/share/halugraph/claude-plugins-seed.sh',
  ];
  const code = (text: string) => text.split('\n').filter((l) => !/^\s*(#|\/\/)/.test(l)).join('\n');

  it('versions.env pins both marketplaces at the catalogue\'s commits — or both "none" (no seed), never one alone', () => {
    expect(Object.keys(pluginCatalog.marketplaces)).toEqual(Object.keys(PLUGIN_PINS));
    const values = Object.entries(PLUGIN_PINS).map(([m, key]) => [m, env.get(key)] as const);
    if (values.some(([, v]) => v === 'none')) expect(values.map(([, v]) => v)).toEqual(['none', 'none']);
    else for (const [m, v] of values) expect(v, `${PLUGIN_PINS[m]}`).toBe(pluginCatalog.marketplaces[m].commit);
    // both are build arguments without a default (the generic ARG test: each pin used, none with a default)
    for (const key of Object.values(PLUGIN_PINS)) expect(ins).toContain(`ARG ${key}`);
  });

  it('versions.env says where the plugin pins come from, that a bump needs the opt-in checks first, and what "none" does', () => {
    const header = versionsEnv
      .split('\n')
      .filter((l) => l.startsWith('#'))
      .map((l) => l.replace(/^#\s*/, ''))
      .join(' ')
      .replace(/\s+/g, ' ');
    for (const key of Object.values(PLUGIN_PINS)) expect(header).toContain(key);
    expect(header).toContain('templates/claude-plugins-catalog.json');
    expect(header).toMatch(/a bump[^.]*opt-in[^.]*first/i);
    expect(header).toContain('HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_<MARKETPLACE>');
    expect(header).toContain('src/cloud/wsd/claudePluginsSeed.test.ts');
    expect(header).toMatch(/"none" for both[^.]*no seed/);
    expect(header).toMatch(/one "none" alone[^.]*stops the build/);
  });

  it('the seed step: the catalogue, the check and the script copied into /usr/local/share/halugraph/, then one RUN of the script with the seed folder, the skeleton, the catalogue and both pins', () => {
    for (const c of COPIES) expect(ins).toContain(c);
    expect(ins.filter((i) => i.startsWith('RUN ') && /claude-plugins|marketplace|claude plugin/.test(i))).toEqual([SEED_RUN]);
  });

  it('after the browser wrappers and before the account symlinks; the ENV right after the RUN (the build\'s own claude must not take the seed it is building for a seed)', () => {
    const wrappers = ins.findIndex((i) => i.startsWith('RUN ') && i.includes('executablePath()'));
    expect(wrappers).toBeGreaterThan(0);
    expect(ins.slice(wrappers + 1, wrappers + 6)).toEqual([...COPIES, SEED_RUN, SEED_ENV]);
    expect(ins.indexOf(SEED_ENV)).toBeLessThan(ins.findIndex((i) => i.includes('/run/halugraph/passwd')));
    // nothing else sets or names either variable, and no other ENV of the image comes between
    expect(ins.filter((i) => /CLAUDE_CODE_PLUGIN_SEED_DIR|CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL/.test(i))).toEqual([SEED_ENV]);
    expect(ins.indexOf(SEED_ENV)).toBeGreaterThan(ins.indexOf(SEED_RUN));
  });

  it('the Dockerfile says why, pointing at spec §13.4 (plugins): the allowlist, the licence rule, the skeleton, the escape hatch, the ENV after the RUN, the smoke', () => {
    const why = commentAbove(COPIES[0]);
    expect(why).toContain('spec §13.4 (plugins)');
    expect(why).toContain('/opt/claude-plugins');
    expect(why).toContain('templates/claude-plugins-catalog.json');
    expect(why).toMatch(/partial, sparse clones/);
    expect(why).toMatch(/licence is not Apache-2\.0 or MIT/);
    expect(why).toMatch(/\/etc\/skel[^.]*"autoUpdate": false/);
    expect(why).toMatch(/both pins "none"[^.]*no seed/i);
    expect(why).toMatch(/ENV comes after the RUN/);
    expect(why).toMatch(/release\.sh's smoke/);
  });

  it('nothing floats, and nothing but the allowlist of the pin and the manifest\'s folder and the root\'s files of the tip is downloaded (the step stops on anything more): the seed script\'s only downloads are a partial fetch of each pin (trees only, before anything else) and the two `claude plugin marketplace add … --sparse .claude-plugin` (no ref), each read back at once (what it downloaded)', () => {
    const script = code(seedScript);
    expect(script).not.toMatch(/\b(curl|wget|npm|npx|pip3?|apt-get|apt)\b/);
    expect(script.match(/claude plugin marketplace add\b[^\n]*/g)).toEqual(['claude plugin marketplace add "$repo" --sparse .claude-plugin </dev/null || fail "Claude Code could not add the marketplace $repo"']);
    const gitLines = script.split('\n').map((l) => l.trim()).filter((l) => /^git\b/.test(l));
    expect(gitLines.filter((l) => /\b(fetch|clone|pull|submodule|lfs)\b/.test(l))).toEqual(['git -C "$pinned" fetch --quiet --depth 1 --filter=blob:none origin "$pin"']);
    // the pins are checked commits before anything is fetched; the pinned trees (each imagePaths entry in them) before the adds
    expect(script.indexOf('^[0-9a-f]{40}$')).toBeGreaterThan(0);
    expect(script.indexOf('^[0-9a-f]{40}$')).toBeLessThan(script.indexOf('fetch --quiet'));
    expect(script.indexOf('fetch --quiet')).toBeLessThan(script.indexOf('claude plugin marketplace add'));
    // each add is read back right after it (its tree and object store, never a lazy fetch), before its clone is replaced
    const add = script.indexOf('claude plugin marketplace add');
    const readBack = script.indexOf('added "$seed/marketplaces/$name" "$repo" .claude-plugin');
    expect(readBack).toBeGreaterThan(add);
    expect(readBack).toBeLessThan(script.indexOf('rm -rf "$dir"'));
    expect(script).toContain("GIT_NO_LAZY_FETCH: '1'");
    // the step's own guards, exported once before any claude call (the image's ENV comes after the step)
    const guards = /export HOME="\$work\/home"(?:[^\n\\]|\\\n)*/.exec(script)?.[0] ?? '';
    for (const g of ['CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1', 'DISABLE_AUTOUPDATER=1', 'DISABLE_TELEMETRY=1', 'DISABLE_ERROR_REPORTING=1']) expect(guards, g).toContain(g);
    expect(script.indexOf('unset CLAUDE_CODE_PLUGIN_SEED_DIR')).toBeLessThan(add);
    expect(script.indexOf(guards)).toBeLessThan(add);
    // both records of the adds' sparsePaths made plain before the installs
    const unsparse = ['unsparse "$seed/known_marketplaces.json" registry', 'unsparse "$HOME/.claude/settings.json" declarations'];
    for (const u of unsparse) expect(script.split('\n')).toContain(u);
    expect(Math.max(...unsparse.map((u) => script.indexOf(u)))).toBeLessThan(script.indexOf('claude plugin install'));
    expect(Math.min(...unsparse.map((u) => script.indexOf(u)))).toBeGreaterThan(script.indexOf('claude plugin marketplace add'));
  });

  it('the seed script is bash with set -euo pipefail before any command; the check is CommonJS on node built-ins only', () => {
    expect(seedScript.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(code(seedScript).split('\n').find((l) => l.trim() !== '')).toBe('set -euo pipefail');
    expect(pluginsCheck.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(code(pluginsCheck)).toMatch(/^'use strict';$/m);
    const required = [...code(pluginsCheck).matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
    expect(required.length).toBeGreaterThan(0);
    for (const r of required) expect(r, 'a node built-in').toMatch(/^node:[a-z_/]+$/);
    expect(code(pluginsCheck)).not.toMatch(/\bimport\b\s*[({'"]|\bimport\s+\w/);
  });
});

// The image is Linux-only (cloud mode, spec §13): these run the wrappers with /bin/sh and resolve Linux paths.
describe.skipIf(process.platform === 'win32')('the browser wrappers at work (sh; the workspace image is Linux-only, spec §13)', () => {
  const tmpDirs: string[] = [];
  afterAll(async () => {
    await Promise.all(tmpDirs.map((d) => removeTree(d)));
  });

  it('after the build\'s substitution each wrapper execs the browser with every argument unchanged (spaces, quotes, empty ones)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wrappers-'));
    tmpDirs.push(dir);
    // a fake browser that prints its arguments, one per line, then its exit code test: 7
    const exe = path.join(dir, 'fake-browser');
    await fsp.writeFile(exe, '#!/bin/sh\nprintf \'<%s>\\n\' "$@"\nexit 7\n', { mode: 0o755 });
    const args = ['--headless', '--screenshot=/tmp/a b.png', 'http://localhost:5173/?q=1&x="y"', '', "it's"];
    for (const b of BROWSERS) {
      // what the Dockerfile's `sed -i "s|@PLAYWRIGHT_EXECUTABLE@|$exe|"` does
      const installed = path.join(dir, b);
      await fsp.writeFile(installed, wrapper(b).replace(PLACEHOLDER, exe), { mode: 0o755 });
      expect(wrapper(b).replace(PLACEHOLDER, exe)).toContain(`exec '${exe}'`); // the build's grep -qF
      const r = spawnSync(installed, args, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
      expect(r.status, `${b}: ${r.stderr}`).toBe(7);
      const expected = [...(b === 'chromium' ? ['--no-sandbox'] : []), ...args].map((a) => `<${a}>`).join('\n');
      expect(r.stdout.trimEnd(), b).toBe(expected);
    }
  });

  it('the build\'s resolution: @playwright/test (the repository\'s, the same API as the image\'s) names each browser inside PLAYWRIGHT_BROWSERS_PATH, in characters the build accepts', () => {
    const module = createRequire(import.meta.url).resolve('@playwright/test');
    for (const b of BROWSERS) {
      const r = spawnSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(module)}).${b}.executablePath())`], {
        encoding: 'utf8',
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: '/opt/ms-playwright' },
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout, b).toMatch(new RegExp(`^/opt/ms-playwright/${b}-\\d+/`));
      expect(r.stdout, b).toMatch(/^[A-Za-z0-9._/-]+$/); // the Dockerfile's check
    }
  });

  // The wrapper RUN itself, run by bash -euo pipefail (the Dockerfile's SHELL) with its paths moved into a temp dir
  // and fake browsers where @playwright/test says they are. (Its loop is the left side of `&& chromium --version`,
  // where bash ignores -e: a check in the loop must stop the build itself.)
  async function wrapperStep(tweak: (paths: { bin: string; exes: Record<string, string> }) => Promise<void>) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-wrapper-step-'));
    tmpDirs.push(dir);
    expect(dir, 'the temp dir must be in the characters the build accepts').toMatch(/^[A-Za-z0-9._/-]+$/);
    const browsersPath = path.join(dir, 'ms-playwright');
    const bin = path.join(dir, 'bin');
    await fsp.mkdir(bin);
    const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsersPath };
    const exes: Record<string, string> = {};
    for (const b of BROWSERS) {
      const r = spawnSync(process.execPath, ['-e', `process.stdout.write(require('@playwright/test').${b}.executablePath())`], { cwd: ROOT, encoding: 'utf8', env });
      expect(r.status, r.stderr).toBe(0);
      exes[b] = r.stdout;
      await fsp.mkdir(path.dirname(exes[b]), { recursive: true });
      await fsp.writeFile(exes[b], `#!/bin/sh\necho "fake ${b} $*"\n`, { mode: 0o755 });
      await fsp.writeFile(path.join(bin, b), wrapper(b), { mode: 0o644 }); // the COPY
    }
    await tweak({ bin, exes });
    const run = instructions(dockerfile).find((i) => i.startsWith('RUN ') && i.includes('executablePath()'))!;
    const script = run
      .slice('RUN '.length)
      .replaceAll('/usr/local/bin/', `${bin}/`)
      .replaceAll('/usr/local/lib/node_modules/@playwright/test', '@playwright/test') // node -e resolves it from cwd
      .replaceAll('chown root:root', 'true'); // not root here
    return spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', script], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...env, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` },
    });
  }

  it('the Dockerfile\'s wrapper step, run with bash -euo pipefail against fake browsers, installs both wrappers and runs them', async () => {
    let bin = '';
    let exes: Record<string, string> = {};
    const r = await wrapperStep(async (p) => {
      ({ bin, exes } = p);
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.split('\n')).toEqual(['fake chromium --no-sandbox --version', 'fake firefox --version', '']);
    for (const b of BROWSERS) {
      expect(fs.readFileSync(path.join(bin, b), 'utf8')).toContain(`exec '${exes[b]}'`);
      expect(fs.statSync(path.join(bin, b)).mode & 0o777, b).toBe(0o755);
    }
  });

  it('the wrapper step stops the build when a browser is missing, and when a wrapper does not exec the resolved path', async () => {
    const missing = await wrapperStep(async ({ exes }) => fsp.rm(exes.firefox));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/Playwright's firefox is not an executable in /);
    // a wrapper without the placeholder that still starts (it runs the other fake browser): only the grep sees it,
    // also for chromium, the loop's first round (a failure there does not even end the loop by itself)
    for (const [b, other] of [['chromium', 'firefox'], ['firefox', 'chromium']] as const) {
      const unsubstituted = await wrapperStep(async ({ bin, exes }) =>
        fsp.writeFile(path.join(bin, b), wrapper(b).replace(PLACEHOLDER, exes[other])),
      );
      expect(unsubstituted.status, `${b}: ${unsubstituted.stdout}`).toBe(1);
      expect(unsubstituted.stderr, b).toContain(`the ${b} wrapper does not exec `);
      expect(unsubstituted.stdout, b).toBe('');
    }
  });
});

// *(OpenCode)* The agents' RUN itself, run by bash -euo pipefail (the Dockerfile's SHELL) with the pins as the build
// arguments and fake npm / claude / codex / opencode first on the PATH (the image is Linux-only, spec §13): it passes
// only when `opencode --version` prints exactly the pin and exits 0, and the probe's HOME is a fresh temp folder that
// is gone afterwards (nothing lands in the build's own home).
describe.skipIf(process.platform === 'win32')('(OpenCode) the agents step at work (bash; the workspace image is Linux-only, spec §13)', () => {
  const tmpDirs: string[] = [];
  afterAll(async () => {
    await Promise.all(tmpDirs.map((d) => removeTree(d)));
  });
  const env = pins(versionsEnv);
  const pin = env.get('OPENCODE_VERSION')!;

  /** Runs the step with a fake `opencode` whose body is `opencode` (sh); it first records its HOME and writes into it. */
  async function agentsStep(opencode: string) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-agents-step-'));
    tmpDirs.push(dir);
    const [bin, home, tmp] = ['bin', 'home', 'tmp'].map((d) => path.join(dir, d));
    for (const d of [bin, home, tmp]) await fsp.mkdir(d);
    const log = path.join(dir, 'calls.log');
    const fakes: Record<string, string> = {
      npm: 'echo "npm $*" >> "$STEP_LOG"',
      claude: `echo "${env.get('CLAUDE_CODE_VERSION')} (Claude Code)"`,
      codex: `echo "codex-cli ${env.get('CODEX_VERSION')}"`,
      opencode: `echo "opencode HOME=$HOME" >> "$STEP_LOG"\nmkdir -p "$HOME/.local/share/opencode" && : > "$HOME/.local/share/opencode/opencode.db"\n${opencode}`,
    };
    for (const [name, body] of Object.entries(fakes)) await fsp.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const run = instructions(dockerfile).find((i) => i.startsWith('RUN ') && i.includes('npm install --global') && i.includes('claude-code'))!;
    const r = spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', run.slice('RUN '.length)], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: tmp, STEP_LOG: log, ...Object.fromEntries(env) },
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    return { r, calls, home, tmp };
  }

  it('installs the three CLIs at their pins in one npm install, checks each, and probes OpenCode under a fresh HOME it removes', async () => {
    const { r, calls, home, tmp } = await agentsStep(`echo "${pin}"`);
    expect(r.status, r.stderr).toBe(0);
    expect(calls[0]).toBe(`npm install --global --prefix /usr/local --no-audit --no-fund @anthropic-ai/claude-code@${env.get('CLAUDE_CODE_VERSION')} @openai/codex@${env.get('CODEX_VERSION')} opencode-ai@${pin}`);
    expect(calls[1]).toBe('npm cache clean --force');
    expect(calls[2]).toMatch(/^opencode HOME=/);
    const probeHome = calls[2].slice('opencode HOME='.length);
    expect(probeHome.startsWith(`${tmp}/`), probeHome).toBe(true);
    expect(fs.existsSync(probeHome), 'the throw-away HOME is removed').toBe(false);
    expect(fs.readdirSync(home), 'nothing in the build\'s own home').toEqual([]);
    expect(calls).toHaveLength(3);
  });

  it('stops the build for another version, a decorated one, a placeholder of an install without its script, and a failing exit', async () => {
    const cases: [string, string][] = [
      ['another version', 'echo "0.0.55"'],
      ['a decorated version', `echo "v${pin}"`],
      ['a longer version', `echo "${pin}-beta.1"`],
      ['the placeholder (installed without its install script)', 'echo "opencode-ai\'s postinstall script was not run" >&2; exit 1'],
      ['the pin, but a failing exit', `echo "${pin}"; exit 1`],
      ['nothing', 'true'],
    ];
    for (const [label, body] of cases) {
      const { r, calls } = await agentsStep(body);
      expect(r.status, label).not.toBe(0);
      // the check comes last: everything before it ran
      expect(calls.some((c) => c.startsWith('opencode HOME=')), label).toBe(true);
    }
  });
});

describe('the docs say `chromium` and `firefox` are on the PATH (spec §13.4, the user doc, the image README, DEPLOY.md)', () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
  const flat = (s: string) => s.replace(/\s+/g, ' ');
  const between = (text: string, start: string, end: string) => {
    const i = text.indexOf(start);
    expect(i, start).toBeGreaterThanOrEqual(0);
    const j = text.indexOf(end, i + start.length);
    expect(j, end).toBeGreaterThan(i);
    return flat(text.slice(i, j));
  };

  it('spec §13.4, the image bullet: the wrappers, resolved at build time, --no-sandbox and why, nothing in ~/.cache, the smoke', () => {
    const bullet = between(read('docs', 'spec.md'), '* **The image** `halugraph-workspace:<version>`', '\n  * The first start seeds');
    expect(bullet).toContain('`chromium` and `firefox` in `/usr/local/bin`');
    expect(bullet).toMatch(/resolved when the image is built/);
    expect(bullet).toMatch(/`--no-sandbox`[^;]*no user namespaces[^;]*the container is the sandbox/);
    expect(bullet).toContain('`~/.cache/ms-playwright`');
    expect(bullet).toMatch(/smoke container[^;)]*`chromium --version`[^;)]*`firefox --version`/);
  });

  it('docs/user/cloud.md, Testing sites with Playwright: `chromium` / `firefox` on the PATH, with a screenshot each', () => {
    const doc = read('docs', 'user', 'cloud.md');
    const part = between(doc, '## Testing sites with Playwright', '\n## ');
    expect(part).toMatch(/`chromium` and `firefox` are on the PATH/);
    expect(part).toContain('chromium --headless --screenshot=shot.png');
    expect(part).toContain('firefox --screenshot "$PWD/shot.png"'); // Firefox: "could not parse path" for a relative one
    expect(part).toContain('$PLAYWRIGHT_BROWSERS_PATH');
  });

  it('deploy/workspace/README.md lists the wrappers; DEPLOY.md\'s image line names them', () => {
    const readme = read('deploy', 'workspace', 'README.md');
    for (const b of BROWSERS) expect(readme).toMatch(new RegExp(`^\\| \`${b}\\.sh\` \\| `, 'm'));
    expect(flat(readme)).toMatch(/`chromium` and `firefox` in `\/usr\/local\/bin`/);
    const image = read('DEPLOY.md').split('\n* ').find((b) => b.startsWith('**The workspace image**'));
    expect(image).toBeDefined();
    expect(flat(image!)).toMatch(/`chromium` and `firefox` on the PATH/);
  });
});

describe('(OpenCode) the docs name OpenCode in the image (spec §13.4, the image README, DEPLOY.md)', () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
  const flat = (s: string) => s.replace(/\s+/g, ' ');
  const pin = pins(versionsEnv).get('OPENCODE_VERSION')!;

  it('spec §13.4, the image bullet: opencode-ai at OPENCODE_VERSION, its install script, the checked versions, the update check off', () => {
    const spec = read('docs', 'spec.md');
    const i = spec.indexOf('* **The image** `halugraph-workspace:<version>`');
    const bullet = flat(spec.slice(i, spec.indexOf('\n  * The first start seeds', i)));
    expect(bullet).toContain('`opencode`');
    expect(bullet).toContain('`opencode-ai`');
    expect(bullet).toContain('`OPENCODE_VERSION`');
    expect(bullet).toMatch(/install script must run/);
    expect(bullet).toContain('`OPENCODE_CHECKED_VERSIONS`');
    expect(bullet).toMatch(/throw-away `HOME`/);
    expect(bullet).toContain('OPENCODE_DISABLE_AUTOUPDATE=1');
  });

  it('deploy/workspace/README.md: OpenCode in the contents and the pins; DEPLOY.md\'s image line names it with its version', () => {
    const readme = flat(read('deploy', 'workspace', 'README.md'));
    expect(readme).toMatch(/`claude`, `codex` and `opencode` \(npm `opencode-ai`\) at pinned versions/);
    expect(readme).toContain('OPENCODE_DISABLE_AUTOUPDATE=1');
    expect(readme).toMatch(/`OPENCODE_VERSION`[^|]*`OPENCODE_CHECKED_VERSIONS`/);
    const image = read('DEPLOY.md').split('\n* ').find((b) => b.startsWith('**The workspace image**'))!;
    expect(flat(image)).toContain(`OpenCode ${pin}`);
  });

  it('DEPLOY.md\'s image line and agentFiles.ts name the pinned Claude Code and Codex too', () => {
    const env = pins(versionsEnv);
    const image = flat(read('DEPLOY.md').split('\n* ').find((b) => b.startsWith('**The workspace image**'))!);
    const agentFiles = flat(read('src', 'cloud', 'workspace', 'agentFiles.ts').replace(/^ \* ?/gm, ''));
    for (const [text, where] of [[image, 'DEPLOY.md'], [agentFiles, 'agentFiles.ts']] as const) {
      expect(text, where).toContain(`Claude Code ${env.get('CLAUDE_CODE_VERSION')}, Codex ${env.get('CODEX_VERSION')}, OpenCode ${pin}`);
    }
  });

  it('spec §13.4, DEPLOY.md and the image README say what the image\'s Codex settings are for', () => {
    for (const text of [read('docs', 'spec.md'), read('DEPLOY.md'), read('deploy', 'workspace', 'README.md')]) {
      expect(text).toContain('/etc/codex/config.toml');
      expect(text).toContain('daemon_auto_start = false');
    }
  });
});

// *(plugins)* What the docs say about Claude Code's plugin seed is what the image build does: spec §13.4's *Claude
// Code's plugins* (the allowlists and the image's skills = the catalogue's, the git steps = the seed script's, the four
// `claude plugins:` lines = what the seed script and the check print for the catalogue's pins, the ENV = the
// Dockerfile's, release.sh's smoke command and refusal word for word), DEPLOY.md's image line, the runbook's step 7
// (the pins, a bump with the opt-in checks first, both "none", a licence failure) and the image README.
describe('(plugins) the docs describe the plugin seed as the image builds it (spec §13.4, DEPLOY.md, the runbook, the image README)', () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
  const flat = (s: string) => s.replace(/\s+/g, ' ');
  const between = (text: string, start: string, end: string) => {
    const i = text.indexOf(start);
    expect(i, start).toBeGreaterThanOrEqual(0);
    const j = text.indexOf(end, i + start.length);
    expect(j, end).toBeGreaterThan(i);
    return text.slice(i, j);
  };
  const spec = read('docs', 'spec.md');
  const releaseSh = read('deploy', 'ornio', 'release.sh');
  const SEED_LEAD = "  * *(plugins)* **Claude Code's plugins: a pinned, read-only seed.**";
  /** spec §13.4's seed bullet, up to the next bullet of §13.4's top level. */
  const seedPart = () => between(spec, SEED_LEAD, '\n* **Network.**');
  /** One sub-bullet of it (`    * **<lead>`), flattened. */
  const sub = (lead: string) => {
    const part = seedPart();
    const i = part.indexOf(`\n    * **${lead}`);
    expect(i, lead).toBeGreaterThan(0);
    const j = part.indexOf('\n    * **', i + 1);
    return flat(j < 0 ? part.slice(i) : part.slice(i, j));
  };
  const spans = (text: string) => [...flat(text).matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const marketplaces = Object.entries(pluginCatalog.marketplaces);
  const pins7 = marketplaces.map(([, m]) => m.commit.slice(0, 7)).join(' ');
  const FREE = ['Apache-2.0', 'MIT'];
  /** The catalogue's skills the image keeps (Apache-2.0 / MIT), as Claude Code lists them. */
  const imageSkills = Object.entries(pluginCatalog.plugins).flatMap(([id, p]) => p.skills.filter((s) => FREE.includes(p.skillLicenses[s] ?? '')).map((s) => `${id.split('@')[0]}:${s}`));
  const example = pluginCatalog.plugins['example-skills@anthropic-agent-skills'];
  const exampleKept = example.skills.filter((s) => FREE.includes(example.skillLicenses[s] ?? ''));
  const exampleLeftOut = example.skills.filter((s) => !exampleKept.includes(s));
  const hlg = fs.readdirSync(path.join(ROOT, 'templates', 'project', '_claude', 'skills')).filter((n) => /^hlg-[a-z0-9-]+$/.test(n));
  const plugins = Object.keys(pluginCatalog.plugins).length;
  const LINES = {
    seedOk: `claude plugins: seed ok (${plugins} plugins, ${imageSkills.length} skills @ ${pins7}; every licence Apache-2.0 or MIT)`,
    ok: `claude plugins: ok (${plugins} plugins, ${imageSkills.length + hlg.length} skills @ ${pins7})`,
    none: `claude plugins: none (no seed), ${hlg.length} skills`,
    noneBuild: 'claude plugins: none (no seed; both pins are "none")',
  };
  const NUMBER = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
  const SEED_ENV = instructions(dockerfile).find((i) => i.startsWith('ENV CLAUDE_CODE_PLUGIN_SEED_DIR='))!;

  it('the `claude plugins:` lines the docs quote (seed ok, ok, the two none lines) are those the seed script and the check print: the check\'s templates, the script\'s echo (each add\'s downloads line: the step test below)', () => {
    // each `claude plugins: …` template of the check, its ${…} parts as wildcards, must produce one of the quoted lines
    const code = pluginsCheck.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const templates = [...code.matchAll(/`(claude plugins: [^`]*)`/g)].map((m) => m[1].replace(/\\n$/, ''));
    expect(templates.length).toBe(3);
    const fits = (line: string) => templates.some((t) => new RegExp(`^${t.split(/\$\{[^}]*\}/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+?')}$`).test(line));
    for (const k of ['seedOk', 'ok', 'none'] as const) expect(fits(LINES[k]), LINES[k]).toBe(true);
    expect(seedScript).toContain(`echo '${LINES.noneBuild}'`);
    // the counts behind them: 2 plugins, 1 + 11 image skills, 8 hlg- skills
    expect([plugins, imageSkills.length, hlg.length]).toEqual([2, 12, 8]);
  });

  it('spec §13.4: the seed bullet comes after the home\'s first start, names the pins, the scripts, the catalogue, and the Dockerfile\'s ENV word for word', () => {
    const order = [spec.indexOf('* **The image** `halugraph-workspace:<version>`'), spec.indexOf('\n  * The first start seeds an empty home'), spec.indexOf(SEED_LEAD), spec.indexOf('\n* **Network.** Each workspace')];
    expect(order.every((x) => x > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const part = flat(seedPart());
    for (const s of ['/opt/claude-plugins', 'CLAUDE_PLUGINS_OFFICIAL_COMMIT', 'CLAUDE_AGENT_SKILLS_COMMIT', 'templates/claude-plugins-catalog.json', 'deploy/workspace/claude-plugins-seed.sh', 'deploy/workspace/claude-plugins-check.cjs', ...Object.keys(pluginCatalog.plugins)]) expect(spans(part), s).toContain(s);
    expect(spans(part)).toContain(SEED_ENV);
    // the image bullet points at it
    const image = flat(between(spec, '* **The image** `halugraph-workspace:<version>`', '\n  * The first start seeds'));
    expect(image).toMatch(/Claude Code's plugin seed `\/opt\/claude-plugins`/);
  });

  it('spec §13.4: what is in it and the allowlists are the catalogue\'s; what is left out names each skill the image may not ship, with its reason', () => {
    const inIt = sub('What is in it');
    const listed = between(inIt, 'skills of `example-skills` — ', '. In a workspace').slice('skills of `example-skills` — '.length);
    expect(listed.replace(/\s*\([^)]*\)/g, '').split(/, /)).toEqual(exampleKept);
    expect(inIt).toContain(`the ${NUMBER[exampleKept.length]} Apache-2.0 skills of \`example-skills\``);
    expect(inIt).toContain(`\`example-skills\` has these ${NUMBER[exampleKept.length]} skills, not ${NUMBER[example.skills.length]}`);
    const allow = sub('The allowlists');
    for (const [name, m] of marketplaces) {
      expect(spans(allow), name).toContain(name);
      for (const p of m.imagePaths) expect(p.startsWith('skills/') ? exampleKept.includes(p.slice('skills/'.length)) : spans(allow).includes(p), `${name}: ${p}`).toBe(true);
      for (const x of m.imageExcludes ?? []) expect(spans(allow), `${name}: ${x}`).toContain(x);
    }
    expect(allow).toContain('`skills/<name>` for each of the eleven');
    for (const key of ['"imagePaths"', '"imageExcludes"']) expect(spans(allow)).toContain(key);
    const out = sub('What is left out');
    for (const s of exampleLeftOut) expect(out, s).toMatch(new RegExp(`\`${s}\`: no licence`));
    for (const s of ['plugins/claude-security', 'docx', 'pdf', 'pptx', 'xlsx', 'canvas-fonts/', 'THIRD_PARTY_NOTICES.md']) expect(out, s).toContain(`\`${s}\``);
    // each path the catalogue excludes inside an allowlisted folder is named with its reason
    for (const [, m] of marketplaces) for (const x of m.imageExcludes ?? []) expect(out, x).toContain(path.posix.basename(x));
    expect(out).toMatch(/proprietary[^;]*any third party/);
    expect(out).toMatch(/SIL Open Font License 1\.1/);
  });

  it('spec §13.4: the step\'s git commands are the seed script\'s, and its last line is the seed-ok line; the licence rule names the check\'s phrases', () => {
    const step = sub('The step');
    for (const g of ['git init --template=', 'git fetch --depth 1 --filter=blob:none origin <pin>', 'git sparse-checkout set --no-cone', 'git checkout --detach <pin>', 'git remote remove origin']) {
      expect(spans(step), g).toContain(g);
      expect(seedScript.replace(/"\$(dir|pinned)" |"\$pin"|--quiet /g, (m) => (m === '"$pin"' ? '<pin>' : '')).replace(/git -C /g, 'git '), g).toContain(g);
    }
    expect(spans(step)).toContain(LINES.seedOk);
    expect(spans(step)).toContain('"autoUpdate": false');
    expect(seedScript).toContain('entry.autoUpdate = false');
    const rule = sub('The licence rule');
    // the distinctive phrases, as the check tests them
    for (const phrase of ['Apache License', 'Version 2.0, January 2004', 'TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION', 'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files', 'THE SOFTWARE IS PROVIDED "AS IS"']) {
      expect(rule, phrase).toContain(phrase);
      expect(pluginsCheck.replace(/\\"/g, '"'), phrase).toContain(phrase);
    }
    expect(rule).toContain('GIT_NO_LAZY_FETCH=1');
    expect(pluginsCheck).toContain("GIT_NO_LAZY_FETCH: '1'");
    // the licence files' names as the check's isLicenceFile has them: its two word lists (a first word, a word
    // anywhere), `(S)` for an optional S; the spec lists both in order, the image README names every word
    const fn = /function isLicenceFile\(name\) \{[\s\S]*?\n\}/.exec(pluginsCheck)?.[0] ?? '';
    const lists = [...fn.matchAll(/\/\^\(([^)]*)\)\$\/i/g)].map((m) => m[1].split('|').flatMap((w) => (w === 'LICEN[CS]ES?' ? ['LICENSE(S)', 'LICENCE(S)'] : [w.replace(/S\?$/, '(S)')])));
    expect(lists).toHaveLength(2);
    const words = (s: string) => s.split(/, | or /).map((x) => x.replace(/^`|`$/g, ''));
    expect(words(/a name whose first word is (.*?), or that has an /.exec(rule)?.[1] ?? '')).toEqual(lists[0]);
    expect(words(/, or that has an (.*?) word \(/.exec(rule)?.[1] ?? '')).toEqual(lists[1]);
    for (const n of ['YoungSerif-OFL.txt', 'ThirdPartyNotices.txt', 'TermsOfUse.md']) expect(spans(rule), n).toContain(n);
    const readmeRule = flat(between(read('deploy', 'workspace', 'README.md'), '- **The licence rule**', '\n- **The escape hatch.**'));
    for (const w of new Set(lists.flat())) expect(spans(readmeRule), w).toContain(w);
    expect(readmeRule).toMatch(/split at CamelCase too/);
    // and any file in a licence folder, as isLicencePath has it (REUSE keeps each licence as LICENSES/<SPDX id>.txt)
    const dirFn = /function isLicencePath\(rel\) \{[\s\S]*?\n\}/.exec(pluginsCheck)?.[0] ?? '';
    const dirs = (/\/\^\(([^)]*)\)\$\/i/.exec(dirFn)?.[1] ?? '').split('|').flatMap((w) => (w === 'LICEN[CS]ES?' ? ['LICENSE(S)', 'LICENCE(S)'] : [w]));
    expect(dirs).toEqual(['LICENSE(S)', 'LICENCE(S)', 'COPYING', 'NOTICES']);
    expect(words(/or any file in a folder named (.*?) \(REUSE/.exec(rule)?.[1] ?? '')).toEqual(dirs);
    for (const d of dirs) expect(spans(readmeRule), d).toContain(d);
    for (const [where, text] of [['spec', rule], ['the image README', readmeRule]]) expect(spans(text), where).toContain('LICENSES/<SPDX id>.txt');
    // a copyright line is the notice alone: one with a condition is none (the check's own example)
    expect(pluginsCheck).toContain('`Copyright 2024 Foo. Not for resale.` is no copyright line.');
    for (const [where, text] of [['spec', rule], ['the image README', readmeRule]]) expect(text, where).toContain('`Copyright 2024 Foo. Not for resale.` is none');
  });

  it('spec §13.4: the escape hatch and the release smoke quote the lines, release.sh\'s command and its refusal word for word', () => {
    const hatch = sub('The escape hatch');
    expect(spans(hatch)).toContain(LINES.noneBuild);
    expect(hatch).toMatch(/One `none` alone stops the build/);
    const smoke = sub('The release smoke');
    const command = 'node /usr/local/share/halugraph/claude-plugins-check.cjs --project /tmp/smoke-project';
    expect(spans(smoke)).toContain(command);
    expect(releaseSh).toContain(command);
    for (const l of [LINES.ok, LINES.none]) expect(spans(smoke), l).toContain(l);
    const refusal = /die "(the image's Claude Code plugins do not load from its seed \([^"]*\))"/.exec(releaseSh)?.[1];
    expect(refusal, 'release.sh\'s refusal').toBeDefined();
    expect(smoke).toContain(`"${refusal}"`);
    // the session as the check runs it
    expect(smoke).toContain('`claude -p "Reply with the single word ok." --output-format stream-json --verbose`');
    expect(pluginsCheck).toContain("const PROMPT = 'Reply with the single word ok.';");
    expect(pluginsCheck).toContain("['-p', PROMPT, '--output-format', 'stream-json', '--verbose']");
    expect(smoke).toMatch(/60 s each/);
    expect(pluginsCheck).toMatch(/timeoutMs: 60000/);
    // two sessions: with CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1, then without it (only the skeleton makes that one list the
    // plugins' skills), as the check runs them
    expect(smoke).toMatch(/then two `claude -p "Reply with the single word ok\." --output-format stream-json --verbose` in the project, each with a fresh home/);
    expect(smoke).toMatch(/the first with `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` \(halugraph's terminals\), the second without it/);
    expect(pluginsCheck).toContain('const skills = await oneSession(o, cat, withSeed, hlg, true);');
    expect(pluginsCheck).toContain('await oneSession(o, cat, withSeed, hlg, false);');
  });

  it('spec §13.4: the step adds both marketplaces with --sparse .claude-plugin after the pinned trees (of each tip the manifest and the root\'s files, printed), makes both sparsePaths records plain, and keeps the left-out skill\'s empty folder — as the seed script does', () => {
    const step = sub('The step');
    // what the adds download is what was measured: no byte of a left-out skill or plugin; of each tip the manifest's
    // folder and the root's files (cone mode), and the step stops on anything more
    expect(step).toMatch(/\*\*No byte of a left-out skill or plugin is ever downloaded\*\*/);
    for (const f of ['.gitignore', 'README.md', 'THIRD_PARTY_NOTICES.md']) expect(spans(step), f).toContain(f);
    expect(step).toMatch(/the root files at the tip/);
    expect(step).toMatch(/The root comes from the tip, not the pin/);
    // the recorded source: the plain one a plain add records — measured end to end; a sparsePaths source was not
    // measured against the project's declaration, so the docs claim nothing about it
    expect(step).toContain('the plain GitHub source `claude plugin marketplace add <repo>` records');
    expect(step).not.toMatch(/would make online sessions clone into the home|the plain GitHub one the template declares/);
    expect(flat(read('deploy', 'workspace', 'README.md'))).not.toMatch(/the template's plain one/);
    // the adds take the manifest's folder only (of the tip: it and the root's files), as the seed script runs them, and
    // the step prints what each downloaded — the line the spec quotes for both marketplaces
    for (const [, m] of marketplaces) expect(spans(step)).toContain(`claude plugin marketplace add ${m.repository} --sparse .claude-plugin`);
    expect(seedScript).toContain('claude plugin marketplace add "$repo" --sparse .claude-plugin');
    const printed = 'downloaded these files of its tip (its clone is deleted): ';
    expect(seedScript).toContain(`claude plugins: the add of \${repo} ${printed}`);
    expect(step).toContain(`\`claude plugins: the add of ${pluginCatalog.marketplaces['claude-plugins-official'].repository} ${printed}`);
    expect(spans(step)).toContain('"sparsePaths"');
    for (const u of ['unsparse "$seed/known_marketplaces.json" registry', 'unsparse "$HOME/.claude/settings.json" declarations']) expect(seedScript).toContain(u);
    expect(step).toContain(`\`./skills/${exampleLeftOut[0]}\` of \`example-skills\``);
    expect(step).not.toMatch(/plain \(no `--sparse`|whole clone of the default branch/);
  });

  it('one seed size everywhere: spec §13.4, §13.12, DEPLOY.md, the runbook and the image README name the opt-in\'s measured size, and no other', () => {
    const size = /^const SEED_SIZE = '([^']+)';$/m.exec(fs.readFileSync(path.join(ROOT, 'src', 'cloud', 'wsd', 'claudePluginsSeed.test.ts'), 'utf8'))?.[1];
    expect(size).toMatch(/^\d+\.\d MB, \d+ files$/);
    const docs: [string, string][] = [
      ['spec §13.4', sub('The step')],
      ['spec §13.12', flat(between(spec, '| *(plugins)* The seed step of the release build', '\n'))],
      ['DEPLOY.md', flat(read('DEPLOY.md'))],
      ['the runbook', flat(between(read('deploy', 'ornio', 'README.md'), '\n## 7. ', '\n## 8. '))],
      ['the image README', flat(read('deploy', 'workspace', 'README.md'))],
    ];
    for (const [where, text] of docs) {
      expect(text, where).toContain(size);
      // earlier measurements: the first seed (plain adds), and a design that kept the official marketplace whole
      expect(text, where).not.toMatch(/\b2\.35? MB|\b199 files|\b45 MB/);
    }
  });

  it('no doc or comment claims more than was measured of the adds\' downloads: cone mode brings each repository\'s root files at the tip too', () => {
    /** The comment lines of a script (`#`), their marks dropped. */
    const comments = (text: string) => text.split('\n').filter((l) => /^\s*#/.test(l)).map((l) => l.replace(/^\s*#+/, '')).join('\n');
    const docs: [string, string][] = [
      ['spec §13.4', flat(seedPart())],
      ['DEPLOY.md', flat(read('DEPLOY.md'))],
      ['the runbook', flat(between(read('deploy', 'ornio', 'README.md'), '\n## 7. ', '\n## 8. '))],
      ['the image README', flat(read('deploy', 'workspace', 'README.md'))],
      ['the Dockerfile\'s comments', flat(comments(dockerfile))],
      ['the seed script\'s comments', flat(comments(seedScript))],
    ];
    for (const [where, text] of docs) {
      expect(text, where).not.toMatch(/No file outside the allowlist's folders is ever downloaded/i);
      expect(text, where).not.toMatch(/no blob that only left-out paths/);
    }
    for (const [where, text] of docs.slice(1)) expect(text, where).toMatch(/root files|root's files/);
  });

  it('the one file the image carries without a licence — the skills marketplace\'s manifest — is the check\'s exemption, which the owner accepted on 2026-10-09 (theirs is Apache-2.0 / MIT only); no doc says nothing unlicensed ships, and none still calls it pending', () => {
    const exempt = /^const MANIFEST = '([^']+)';$/m.exec(pluginsCheck)?.[1];
    expect(exempt, 'the check\'s exemption').toBe('.claude-plugin/marketplace.json');
    const skillsRepo = pluginCatalog.marketplaces['anthropic-agent-skills'].repository;
    const ACCEPTED = 'the owner accepted the exemption on 2026-10-09';
    // the owner decided on Apache-2.0 / MIT only (2026-10-08) and accepted the manifest as the check's exemption
    // (2026-10-09); it is the check's exemption, never theirs
    const inIt = sub('What is in it');
    expect(inIt).toContain(
      `**What is in it**: files under the Apache License 2.0 or the MIT License only (the owner's licence decision of 2026-10-08, after a check of both repositories at the pins), but for one manifest that the licence check exempts by name (below; ${ACCEPTED}).`,
    );
    expect(inIt).not.toMatch(/at the pins\): files under the Apache License 2\.0 or the MIT License only, but for one manifest/);
    expect(inIt).toContain(`**The one file without a licence** is \`${skillsRepo}\`' manifest \`${exempt}\``);
    expect(inIt).toContain(`The licence rule exempts it by name (below); ${ACCEPTED}.`);
    expect(sub('The licence rule')).toContain(`only a root's \`${exempt}\` is exempt (${ACCEPTED};`);
    const image = flat(read('DEPLOY.md').split('\n* ').find((b) => b.startsWith('**The workspace image**'))!);
    expect(image).not.toMatch(/nothing proprietary or unlicensed is shipped|nothing without a licence but/);
    expect(image).toContain(
      `(the owner's licence decision: Apache-2.0 or MIT only, nothing proprietary; the one file without a licence, \`${skillsRepo}\`' manifest \`${exempt}\`, which Claude Code needs to register the marketplace, is the check's exemption by name; ${ACCEPTED} — spec §13.4)`,
    );
    const readme = flat(read('deploy', 'workspace', 'README.md'));
    expect(readme).toContain(`the one file without a licence: \`${skillsRepo}\` has none`);
    expect(readme).toContain(`is exempt by name — the one file without a licence, above; ${ACCEPTED})`);
    const step7 = flat(between(read('deploy', 'ornio', 'README.md'), '\n## 7. ', '\n## 8. '));
    expect(step7).toContain(`the skills marketplace's manifest is the one file without a licence, which Claude Code needs to register it and the check exempts by name; ${ACCEPTED})`);
    expect(flat(read('src', 'cloud', 'wsd', 'README.md'))).toContain(`the one file without a licence (exempt by name; ${ACCEPTED})`);
    // the Dockerfile's, the seed script's and the check's comments, their marks dropped, say so too
    const comments = (text: string, mark: RegExp) => text.split('\n').filter((l) => mark.test(l)).map((l) => l.replace(mark, '')).join('\n');
    const commented: [string, string][] = [
      ['the Dockerfile\'s comments', flat(comments(dockerfile, /^\s*#+/))],
      ['the seed script\'s comments', flat(comments(seedScript, /^\s*#+/))],
      ['the check\'s comments', flat(comments(pluginsCheck, /^\s*\/\/+/))],
    ];
    for (const [where, text] of commented) expect(text, where).toContain(`the check's exemption by name; ${ACCEPTED}`);
    // the decision is made: no doc or comment still calls it pending
    const everywhere: [string, string][] = [
      ['docs/spec.md', spec],
      ['DEPLOY.md', read('DEPLOY.md')],
      ['the runbook', read('deploy', 'ornio', 'README.md')],
      ['the image README', read('deploy', 'workspace', 'README.md')],
      ['src/cloud/wsd/README.md', read('src', 'cloud', 'wsd', 'README.md')],
      ['docs/user/cloud.md', read('docs', 'user', 'cloud.md')],
      ['the Dockerfile', dockerfile],
      ['the seed script', seedScript],
      ['the check', pluginsCheck],
    ];
    for (const [where, text] of everywhere) {
      expect(flat(comments(text, /^\s*(#+|\/\/+)/) + '\n' + text), where).not.toMatch(/pending the owner's decision|the owner's decision is pending/i);
    }
  });

  it('spec §13.4, what sessions do: the measured environment had CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 (a workspace does not set it); a home made before the seed was measured', () => {
    const sessions = sub('What sessions do');
    expect(sessions).toMatch(/`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` like every measured session — a workspace does not set it/);
    expect(sessions).toMatch(/\*\*Online\*\* \(GitHub reachable; one session with 2\.1\.287 on an earlier seed, with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`/);
    expect(sessions).toContain('**A home made before the seed**');
    // measured on an earlier seed, on a home whose marketplaces `claude plugin marketplace add` had added (and declared
    // in the user's settings) — not on a home halugraph's terminals made
    expect(sessions).toMatch(/\*\*A home made before the seed\*\* \(offline, 2\.1\.287, on an earlier seed — one that still held theme-factory's `theme-showcase\.pdf`/);
    expect(sessions).toMatch(/with `claude plugin marketplace add`, which [^)]*also declares them in the home's `~\/\.claude\/settings\.json`/);
    expect(sessions).toMatch(/unlike a home made in halugraph's terminals/);
    expect(sessions).toContain('`Synced 2 marketplace(s) from seed dir(s)`');
    expect(sessions).not.toMatch(/A home made before the seed, with its own clones of the marketplaces from earlier sessions, was not measured/);
    // §13.12: what is left to see on ornio says so
    const row = (start: string) => flat(between(spec, start, '\n'));
    expect(row('| *(plugins)* A new workspace (its home from the skeleton)')).toMatch(/without `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`/);
    expect(row('| *(plugins)* A home made before the seed')).toMatch(/measured locally, offline, with 2\.1\.287/);
  });

  it('a new home gets the image\'s /etc/skel (one holding only ext4\'s lost+found is empty): spec §13.4 and §13.12, the runbook\'s checklist and cloud.md say what reaches it, and that older homes stay as they are', () => {
    // the code the docs describe: seedHome counts lost+found as no entry
    expect(read('src', 'cloud', 'workspace', 'home.ts')).toContain("const LOST_FOUND = 'lost+found';");
    const first = flat(between(spec, '\n  * The first start seeds an empty home', SEED_LEAD));
    expect(first).toMatch(/one that holds nothing but ext4's `lost\+found`, as every new volume's root does, counts as empty/);
    expect(first).toContain("`/etc/skel` holds Ubuntu's `.bashrc`, `.profile` and `.bash_logout` and the plugin registry `.claude/plugins/known_marketplaces.json`");
    // a login shell runs .profile (spec §11.2's shell: $SHELL -l, else /bin/sh -l; a workspace's SHELL is bash, docker.ts
    // and passwd.ts); only bash sources .bashrc from it
    expect(first).toContain("halugraph's terminals start a login shell (§11.2: `$SHELL -l`, else `/bin/sh -l`, or `bash -l` when bash is picked; in a workspace `SHELL` is `/bin/bash`, above), so `.profile` runs: it puts `~/.local/bin` and `~/bin` first on the PATH when they exist and, in bash, sources `.bashrc`");
    expect(spec).toContain('POSIX — the login shell `$SHELL -l` (an absolute path that exists), else `/bin/sh -l`.');
    expect(flat(spec)).toContain("`HOME` and `SHELL` in the container's environment are that entry's home and shell (`passwd.ts`), so a terminal tab starts `bash -l`");
    expect(first).toMatch(/no home on halugraph\.com got the skeleton/);
    expect(first).toMatch(/Homes made earlier are not changed/);
    const row = flat(between(spec, "| *(plugins)* A new workspace's home from `/etc/skel`", '\n'));
    expect(row).toContain('`ls -A ~` shows `.bashrc`, `.profile`, `.bash_logout` and `.claude`');
    expect(row).toMatch(/a terminal still starts, and \*\*Start agent\*\* still finds the image's `claude`/);
    expect(row).toContain('a new tab starts bash (`echo $0` prints `/bin/bash`: the container\'s `SHELL`');
    const checklist = flat(between(read('deploy', 'ornio', 'README.md'), '\n## 10. Verify', '\n## Publishing on a running install'));
    expect(checklist).toContain("- [ ] *(plugins)* In a new workspace's terminal, `ls -A ~` shows `.bashrc`, `.profile`, `.bash_logout` and `.claude`");
    expect(checklist).toMatch(/\*\*Start agent\*\* still finds the image's `claude` \(`command -v claude`: `\/usr\/local\/bin\/claude`/);
    expect(checklist).toContain('starts bash (`echo $0` prints `/bin/bash`; before this release `/bin/sh`)');
    const cloud = flat(between(read('docs', 'user', 'cloud.md'), '\n## Your workspace\n', '\n## Testing sites with Playwright'));
    expect(cloud).toContain("A new workspace's home starts with Ubuntu's usual `.bashrc`, `.profile` and `.bash_logout`; an older workspace's home is left as it was.");
  });

  it('the pins as versions.env has them: the image README and the runbook say they are UNSET in the repository only while one is', () => {
    const unset = [...pins(versionsEnv).entries()].filter(([, v]) => v === 'UNSET').map(([k]) => k);
    const texts: [string, string][] = [
      ['the image README', flat(read('deploy', 'workspace', 'README.md'))],
      ['the runbook', flat(between(read('deploy', 'ornio', 'README.md'), '\n## 7. ', '\n## 8. '))],
    ];
    for (const [where, text] of texts) {
      if (unset.length) expect(text, where).toMatch(/`UNSET` (in the repository )?until/);
      else {
        expect(text, where).not.toMatch(/(pins are|they are) `UNSET` (in the repository )?until/);
        expect(text, where).toMatch(/filled in in the repository/);
      }
    }
  });

  it('DEPLOY.md\'s image line: the seed, both pins, github.com at build time, the licence gate, the smoke\'s line, the escape hatch', () => {
    const image = flat(read('DEPLOY.md').split('\n* ').find((b) => b.startsWith('**The workspace image**'))!);
    expect(image).toContain('`/opt/claude-plugins`');
    for (const [name, m] of marketplaces) {
      expect(image, name).toContain(`\`${PLUGIN_PINS[name]}\` (\`${m.repository}\`, \`${m.commit.slice(0, 7)}\`)`);
    }
    expect(image).toMatch(/needs \*\*github\.com\*\*/);
    expect(image).toMatch(/fails on any copied file whose licence is not Apache-2\.0 or MIT/);
    for (const l of [LINES.ok, LINES.none]) expect(image, l).toContain(`\`${l}\``);
    expect(image).toMatch(/both pins `none` \(never empty; one alone stops the build\)/);
  });

  it('the runbook, step 7: both pins filled in, a bump (the opt-in checks first, then the catalogue and versions.env together), both "none", a licence failure', () => {
    const runbook = read('deploy', 'ornio', 'README.md');
    const step7 = between(runbook, '\n## 7. ', '\n## 8. ');
    const text = flat(step7);
    for (const key of Object.values(PLUGIN_PINS)) expect(text, key).toContain(`\`${key}\``);
    for (const l of [LINES.seedOk, LINES.ok, LINES.none, LINES.noneBuild]) expect(text, l).toContain(`\`${l}\``);
    // the bump: an sh block with both opt-in suites and a marketplace's commit variable; each marketplace's name spelt out
    const bump = between(step7, '**Bump a plugin marketplace pin**', '- **Ship without the seed**');
    const block = /```sh\n([\s\S]*?)```/.exec(bump)?.[1] ?? '';
    for (const s of ['HALUGRAPH_TEST_CLAUDE=', 'HALUGRAPH_TEST_CLAUDE_PLUGINS=1', 'HALUGRAPH_TEST_CLAUDE_SESSION=1', 'templates/claude-plugins.test.ts', 'src/cloud/wsd/claudePluginsSeed.test.ts']) expect(block, s).toContain(s);
    const commitVar = (name: string) => `HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_${name.toUpperCase().replace(/-/g, '_')}`;
    for (const [name] of marketplaces) expect(flat(bump), name).toContain(commitVar(name));
    expect(fs.readFileSync(path.join(ROOT, 'src', 'cloud', 'wsd', 'claudePluginsSeed.test.ts'), 'utf8')).toContain('`HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_${name.toUpperCase().replace(/-/g, \'_\')}`');
    expect(flat(bump)).toMatch(/first/);
    expect(flat(bump)).toMatch(/\*\*together\*\*/);
    // both none, never one; a licence failure quotes the check and never loosens it
    expect(text).toMatch(/\*\*Ship without the seed\*\*: set \*\*both\*\* pins to `none`/);
    const licence = flat(between(step7, '**The build fails on a licence**', '\n\n'));
    for (const phrase of ['a licence file that is not Apache-2.0 or MIT', 'no Apache-2.0 or MIT licence file in its folder or above']) {
      expect(licence, phrase).toContain(phrase);
      expect(pluginsCheck, phrase).toContain(phrase);
    }
    expect(licence).toMatch(/Never loosen the check or widen an allowlist/);
  });

  it('the image README quotes the `claude plugins:` lines and the allowlists\' licence reasons', () => {
    const readme = flat(read('deploy', 'workspace', 'README.md'));
    for (const l of Object.values(LINES)) expect(readme, l).toContain(l);
    expect(readme).toContain('`claude plugins: the add of <repo> downloaded these files of its tip (its clone is deleted): …`');
    for (const s of exampleKept) expect(readme, s).toContain(s);
  });

  it('spec §9.1 and the wsd README say which `claude plugins:` lines this test holds to the scripts: seed ok, ok, the two none lines and each add\'s downloads line', () => {
    const texts: [string, string][] = [
      ['spec §9.1', flat(between(spec, '* *(plugins)* `src/cloud/wsd/workspaceImage.test.ts` — §13.4', '\n### 9.2'))],
      ['the wsd README', flat(between(read('src', 'cloud', 'wsd', 'README.md'), "*(plugins)* Claude Code's plugin seed of the image", '`claudePluginsSeed.test.ts`'))],
    ];
    for (const [where, text] of texts) {
      expect(text, where).not.toMatch(/the four `claude plugins:` lines/);
      expect(text, where).toContain("the `claude plugins:` lines (seed ok, ok, the two none lines, each add's downloads line)");
    }
    // the seed script prints the fifth kind: one per add
    expect(seedScript).toContain('claude plugins: the add of ${repo} downloaded these files of its tip (its clone is deleted): ');
  });

  it('templates/README.md\'s claude-plugins.test.ts row names each path the catalogue keeps out of the image', () => {
    const row = flat(read('templates', 'README.md').split('\n').find((l) => l.startsWith('| `claude-plugins.test.ts` / `claude-plugins-catalog.json` |')) ?? '');
    expect(marketplaces.flatMap(([, m]) => m.imageExcludes ?? [])).toEqual([
      'skills/canvas-design/canvas-fonts',
      'skills/theme-factory/theme-showcase.pdf',
      'skills/web-artifacts-builder/scripts/shadcn-components.tar.gz',
    ]);
    expect(row).toContain("without canvas-design's fonts, theme-factory's showcase PDF and web-artifacts-builder's shadcn archive)");
  });
});
