/**
 * deploy/workspace/Dockerfile + versions.env (spec §13.4): every version and digest comes from versions.env, nothing
 * floats, Node is checksum-verified, the agent CLIs are pinned, halugraph is the last layer, and the image has the
 * environment and the passwd / group symlinks the spec requires. (The image itself is built on ornio only.)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dockerfile = fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', 'Dockerfile'), 'utf8');
const versionsEnv = fs.readFileSync(path.join(ROOT, 'deploy', 'workspace', 'versions.env'), 'utf8');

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
    const copies = ins.filter((i) => i.startsWith('COPY ') && !i.includes('versions.env') && !i.includes('playwright-check.cjs'));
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
