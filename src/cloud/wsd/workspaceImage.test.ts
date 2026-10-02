/**
 * deploy/workspace/Dockerfile + versions.env (spec §13.4): every version and digest comes from versions.env, nothing
 * floats, Node is checksum-verified, the agent CLIs are pinned, halugraph is the last layer, and the image has the
 * environment and the passwd / group symlinks the spec requires. `chromium` and `firefox` are on the PATH: sh
 * wrappers (deploy/workspace/chromium.sh, firefox.sh) of Playwright's own browsers, resolved when the image is built
 * (an agent once looked for a browser with `which chromium` and concluded there was none). (The image itself is built
 * on ornio only; here the files are checked, the wrappers run against a fake browser, the build's resolution runs
 * with the repository's @playwright/test, and the wrapper step itself runs under bash against fake browsers.)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTree } from '../../server/testSpawn';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dockerfile = fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', 'Dockerfile'), 'utf8');
const versionsEnv = fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', 'versions.env'), 'utf8');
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
  PLAYWRIGHT_VERSION: /^\d+\.\d+\.\d+$/,
};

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

  it('halugraph (bin/, dist/ and the project template at /opt/halugraph) is the last layer; no USER, VOLUME or EXPOSE', () => {
    // (the image's own files from deploy/workspace/ — versions.env, the browser check, the browser wrappers — come earlier)
    const copies = ins.filter((i) => i.startsWith('COPY ') && !i.startsWith('COPY deploy/workspace/'));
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
