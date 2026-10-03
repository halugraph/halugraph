/**
 * The Linux and macOS scripts as text and as sh functions (spec §14.4, §14.9 Templates; installers WP7): syntax under
 * dash, bash and busybox sh, the placeholders, the shared functions, the size budget, and each sh rule against its
 * Node twin in `src/shared/desktop.ts` — byte for byte, with hostile values.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DESKTOP_DEPENDENCIES,
  DESKTOP_TEXT,
  DOWNLOAD_ORIGIN,
  INSTALL_TIME_PLACEHOLDERS,
  NODE_MIN_MAJOR,
  PACKAGE_BUDGETS,
  dependencyLink,
  desktopEntryExec,
  installTimeValues,
  isLoopbackHttpUrl,
  renderTemplate,
  shQuote,
} from '../src/shared/desktop';
import { TRICKY_STRINGS, makeRng } from '../src/shared/testHelpers';
import { removeTree } from '../src/server/testSpawn';
import {
  APP_SH_IN,
  DESKTOP_FILE_VALIDATE,
  DESKTOP_IN,
  INFO_PLIST_IN,
  INSTALL_SH,
  LAUNCHER,
  PYTHON3,
  R1,
  REPO,
  SHELLCHECK,
  SHELLS,
  UNINSTALL_SH,
  buildRender,
  placeholders,
  installShValues,
  renderInstallShStub,
  runProgram,
  shEval,
  shFunction,
  shFunctionNames,
} from './posixTestKit';

const read = (p: string) => fs.readFileSync(p, 'utf8');
const SCRIPTS = { 'install.sh': INSTALL_SH, halugraph: LAUNCHER, 'uninstall.sh': UNINSTALL_SH, 'app.sh.in': APP_SH_IN };
const TEMPLATES = { ...SCRIPTS, 'halugraph.desktop.in': DESKTOP_IN, 'Info.plist.in': INFO_PLIST_IN };

/** Hostile path pieces (spec §14.9: spaces, ', $, `, ", \, %, unicode) and placeholder look-alikes. */
const HOSTILE = [
  '/home/ada lovelace/.local/share/halugraph',
  "/home/o'brien/x",
  '/home/$HOME/`id`/$(id)/x',
  '/home/"quoted"/x',
  '/home/back\\slash\\\\/x',
  '/home/100%/%f %u %%/x',
  '/home/ünïcödé 日本 🎉/x',
  '/home/@@B@@/@@H@@x@@EXEC@@/x',
  '/home/*/?/[a]/x',
  '/home/-x/~/x',
  '/home/a b\tc/x',
  "/home/'\\''/x",
];

const sampleArchive = { name: `halugraph-${R1}-linux.tar.gz`, size: 2_098_765, sha256: 'a'.repeat(64) };
const renderedInstallSh = () =>
  renderInstallShStub({ release: R1, linux: sampleArchive, macos: { ...sampleArchive, name: `halugraph-${R1}-macos.tar.gz` } });

describe('the templates', () => {
  it.each(Object.entries(TEMPLATES))('%s is LF-only text ending in one LF', (_name, file) => {
    const text = read(file);
    expect(text.includes('\r')).toBe(false);
    expect(text.endsWith('\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
  });

  it('use only the placeholders of spec §14.9 Templates, every text a DESKTOP_TEXT key', () => {
    const install = placeholders(read(INSTALL_SH));
    // (+ MACOS_PREVIEW, which WP8's renderInstallSh offers beyond the spec's table: '1' while MACOS_PREVIEW, else '')
    const fixed = ['RELEASE', 'ORIGIN', 'LINUX_NAME', 'LINUX_SIZE', 'LINUX_SHA256', 'MACOS_NAME', 'MACOS_SIZE', 'MACOS_SHA256', 'NODE_MIN', 'PYTHON_MIN', 'MACOS_PREVIEW'];
    const rows = ['node', 'git', 'python', 'agent'].flatMap((id) => [
      `ROW_${id}_LABEL`,
      ...['linux', 'macos'].flatMap((os) => [`ROW_${id}_MISSING_${os}`, ...(id === 'node' || id === 'python' ? [`ROW_${id}_OLD_${os}`] : [])]),
    ]);
    for (const name of install) expect(fixed.includes(name) || rows.includes(name) || name.startsWith('TEXT_'), name).toBe(true);
    for (const name of [...fixed, ...rows]) expect(install, name).toContain(name);
    for (const file of [LAUNCHER, UNINSTALL_SH, APP_SH_IN]) {
      for (const name of placeholders(read(file))) expect(name === 'B' || name === 'H' || name.startsWith('TEXT_'), `${file}: ${name}`).toBe(true);
    }
    expect(placeholders(read(DESKTOP_IN)).sort()).toEqual(['EXEC', 'TRYEXEC']);
    expect(placeholders(read(INFO_PLIST_IN))).toEqual([]);
    expect(placeholders(read(APP_SH_IN))).toEqual(['B']);
    for (const file of Object.values(SCRIPTS)) {
      for (const name of placeholders(read(file))) if (name.startsWith('TEXT_')) expect(Object.keys(DESKTOP_TEXT), name).toContain(name.slice(5));
    }
  });

  it('the build leaves exactly the install-time placeholders in the payload scripts', () => {
    for (const file of [LAUNCHER, UNINSTALL_SH, APP_SH_IN, DESKTOP_IN]) {
      for (const name of placeholders(buildRender(read(file)))) expect(INSTALL_TIME_PLACEHOLDERS, `${file}: ${name}`).toContain(name);
    }
  });

  it('install.sh: everything runs from main(), called on the last line (a cut-off download runs nothing)', () => {
    const text = read(INSTALL_SH);
    let rest = text;
    for (const name of shFunctionNames(text)) rest = rest.replace(shFunction(text, name), '');
    const left = rest.split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#'));
    expect(left).toEqual(['main "$@"']);
    expect(text.trimEnd().split('\n').pop()).toBe('main "$@"');
    expect(read(UNINSTALL_SH).trimEnd().split('\n').pop()).toBe('main "$@"');
    expect(read(LAUNCHER).trimEnd().split('\n').pop()).toBe('main "$@"');
  });

  it(`the rendered install.sh is within its budget (${PACKAGE_BUDGETS['install-sh']} bytes)`, () => {
    // the longest values a release can have: a 64-character release name in every name
    const long = 'v'.repeat(57) + '-1a4dd61';
    const text = renderInstallShStub({
      release: long,
      linux: { name: `halugraph-${long}-linux.tar.gz`, size: 16 * 1024 * 1024, sha256: 'f'.repeat(64) },
      macos: { name: `halugraph-${long}-macos.tar.gz`, size: 16 * 1024 * 1024, sha256: 'f'.repeat(64) },
    });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PACKAGE_BUDGETS['install-sh']);
  });

  it('the launcher names the official Node.js page, the download origin and the Node minimum of src/shared/desktop.ts', () => {
    const text = read(LAUNCHER);
    const node = DESKTOP_DEPENDENCIES.find((d) => d.id === 'node')!;
    expect(text).toContain(`hlg_node_url='${dependencyLink(node, 'linux')}'`);
    expect(dependencyLink(node, 'macos')).toBe(dependencyLink(node, 'linux'));
    expect(DESKTOP_TEXT.nodeNeededCli).toContain(dependencyLink(node, 'linux'));
    expect(text).toContain(`hlg_origin='${DOWNLOAD_ORIGIN}'`);
    const mins = [...text.matchAll(/-ge (\d+) \]/g)].map((m) => Number(m[1]));
    expect(mins).toEqual([NODE_MIN_MAJOR]);
    expect(shFunction(read(UNINSTALL_SH), 'hlg_find_node')).toContain(`-ge ${NODE_MIN_MAJOR} ]`);
  });

  it("the launcher's Node search follows spec §14.4's order", () => {
    const all = shFunction(read(LAUNCHER), 'hlg_find_node');
    const fn = all.slice(all.indexOf('for _c in "${HALUGRAPH_NODE-}"'));
    const order = [
      '"${HALUGRAPH_NODE-}"',
      '"$(command -v node 2>/dev/null)"',
      '"$(cat "$hlg_B/node-path" 2>/dev/null)"',
      '/opt/homebrew/bin/node',
      '/usr/local/bin/node',
      '"$HOME/.volta/bin/node"',
      '"$_nvm"',
      '"$HOME/.local/share/fnm/aliases/default/bin/node"',
      '"$HOME/.asdf/shims/node"',
      '"$HOME/.local/bin/node"',
      '/usr/bin/node',
    ];
    const at = order.map((s) => fn.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(all).toContain('"$HOME"/.nvm/versions/node/v*/bin/node');
  });

  it('install.sh and uninstall.sh share their helpers word for word; uninstall.sh and the launcher their Node search', () => {
    const install = read(INSTALL_SH);
    const uninstall = read(UNINSTALL_SH);
    const launcher = read(LAUNCHER);
    for (const name of ['hlg_init', 'hlg_err', 'hlg_subst', 'hlg_shquote', 'hlg_fill', 'hlg_entry_exec', 'hlg_list_has', 'hlg_json_unstr', 'hlg_json_read']) {
      expect(shFunction(uninstall, name), name).toBe(shFunction(install, name));
    }
    for (const name of ['hlg_newer', 'hlg_find_node']) expect(shFunction(uninstall, name), name).toBe(shFunction(launcher, name));
  });
});

const PACKAGE_MJS = path.join(REPO, 'scripts', 'package.mjs');
describe.skipIf(!fs.existsSync(PACKAGE_MJS))(
  fs.existsSync(PACKAGE_MJS) ? "scripts/package.mjs's renderInstallSh (WP8)" : "scripts/package.mjs's renderInstallSh — skipped: scripts/package.mjs is not there yet (WP8)",
  () => {
    it('renders install.sh exactly as this kit’s own table of the §14.9 placeholders says (with and without the macOS preview)', async () => {
      const mod = (await import(/* @vite-ignore */ pathToFileURL(PACKAGE_MJS).href)) as { renderInstallSh: (template: string, info: unknown) => string };
      const info = { release: R1, origin: 'https://halugraph.com', linux: sampleArchive, macos: { ...sampleArchive, name: `halugraph-${R1}-macos.tar.gz` } };
      const template = read(INSTALL_SH);
      expect(mod.renderInstallSh(template, info)).toBe(renderTemplate(template, installShValues(template, info)));
      expect(mod.renderInstallSh(template, { ...info, macosPreview: false })).toBe(renderTemplate(template, installShValues(template, { ...info, macosPreview: false })));
      expect(renderedInstallSh()).toBe(mod.renderInstallSh(template, info));
    });
  },
);

describe.each(SHELLS)('syntax under $name', (shell) => {
  it.each(Object.entries(SCRIPTS))('%s: sh -n (the template and its renderings)', async (name, file) => {
    const texts =
      name === 'install.sh'
        ? [read(file), renderedInstallSh()]
        : [read(file), buildRender(read(file)), renderTemplate(buildRender(read(file)), installTimeValues(HOSTILE[2], HOSTILE[1]))];
    for (const text of texts) {
      const r = await runProgram(shell.binary, [...shell.argv, '-n', '-c', text], { env: { PATH: process.env.PATH ?? '' } });
      expect(r.stderr).toBe('');
      expect(r.code).toBe(0);
    }
  });
});

describe.skipIf(!SHELLCHECK)(SHELLCHECK ? 'shellcheck' : 'shellcheck — skipped: shellcheck is not installed on this machine', () => {
  it.each(Object.entries(SCRIPTS))('%s passes shellcheck -s sh', (_name, file) => {
    const r = spawnSync(SHELLCHECK!, ['-s', 'sh', '-S', 'warning', '-e', 'SC2034,SC2016,SC2086', '-'], { input: buildRender(read(file)), encoding: 'utf8' });
    expect(r.stdout).toBe('');
    expect(r.status).toBe(0);
  });
});

describe('the app entry and the macOS bundle', () => {
  it('halugraph.desktop.in renders to the Desktop Entry of spec §14.4', () => {
    const spec = read(path.join(REPO, 'docs', 'spec.md'));
    const block = `${/```ini\n( {2}\[Desktop Entry\][\s\S]*?)\n {2}```/.exec(spec)![1].replace(/^ {2}/gm, '')}\n`;
    expect(renderTemplate(read(DESKTOP_IN), installTimeValues('/home/ada/.local/share/halugraph', '/home/ada/.halugraph'))).toBe(block);
    expect(read(DESKTOP_IN)).toContain('\nStartupNotify=true\n');
  });

  it.skipIf(!DESKTOP_FILE_VALIDATE)(
    DESKTOP_FILE_VALIDATE ? 'desktop-file-validate passes for hostile install folders' : 'desktop-file-validate — skipped: not installed on this machine',
    async () => {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-entry '));
      try {
        for (const base of HOSTILE.filter((b) => !/[\t%]/.test(b))) {
          const file = path.join(dir, 'halugraph.desktop');
          await fsp.writeFile(file, renderTemplate(read(DESKTOP_IN), installTimeValues(base, '/h')));
          const r = spawnSync(DESKTOP_FILE_VALIDATE!, [file], { encoding: 'utf8' });
          expect(`${r.stdout}${r.stderr}`, base).toBe('');
          expect(r.status, base).toBe(0);
        }
      } finally {
        await removeTree(dir);
      }
    },
  );

  it.skipIf(!PYTHON3)(PYTHON3 ? 'Info.plist parses with the keys of spec §14.4 and no release version' : 'Info.plist — skipped: python3 (plistlib) not found', () => {
    const r = spawnSync(PYTHON3!, ['-c', 'import json, plistlib, sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())))'], { input: read(INFO_PLIST_IN), encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      CFBundleInfoDictionaryVersion: '6.0',
      CFBundleName: 'halugraph',
      CFBundleDisplayName: 'halugraph',
      CFBundleIdentifier: 'com.halugraph.desktop',
      CFBundleExecutable: 'halugraph',
      CFBundleIconFile: 'halugraph',
      CFBundlePackageType: 'APPL',
      CFBundleShortVersionString: '1',
      CFBundleVersion: '1',
      LSMinimumSystemVersion: '11.0',
      LSUIElement: true,
    });
  });

  it.each(SHELLS)('app.sh.in runs "<B>/halugraph" --desktop with the quoted base (Application Support) under $name', async (shell) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-app '));
    try {
      const base = path.join(dir, "Library/Application Support/o'k $x/halugraph");
      await fsp.mkdir(base, { recursive: true });
      await fsp.writeFile(path.join(base, 'halugraph'), `#!/bin/sh\nprintf '%s|' "$0" "$@"\n`, { mode: 0o755 });
      const app = renderTemplate(read(APP_SH_IN), installTimeValues(base, '/h'));
      expect(app).toBe(`#!/bin/sh\nexec ${shQuote(base)}/halugraph --desktop\n`);
      const r = await runProgram(shell.binary, [...shell.argv, '-c', app], { env: { PATH: '/usr/bin:/bin' } });
      expect(r.stdout).toBe(`${base}/halugraph|--desktop|`);
    } finally {
      await removeTree(dir);
    }
  });
});

/** URLs for the loopback rule: the spec's examples, near misses, and seeded mutations of both. */
function loopbackCorpus(): string[] {
  const base = [
    'http://localhost', 'http://localhost/', 'http://localhost:4747', 'http://127.0.0.1:1/_/x', 'http://[::1]', 'http://[::1]:80/a/b',
    'http://hlg.localhost:5173', 'http://a-b.c.localhost/p_~.-/', 'http://0.localhost', 'http://a..localhost', 'http://localhost.localhost',
    'http://localhost:', 'http://localhost:123456', 'http://localhost:12a', 'http://LOCALHOST/', 'HTTP://localhost', 'http://localhost.evil.com',
    'http://127.0.0.1.nip.io', 'http://127.1', 'http://0x7f000001', 'http://user@localhost', 'http://localhost/a?b', 'http://localhost/#x',
    'http://localhost/%2e', 'http://localhost/a b', 'http://localhost\\x', 'http://.localhost', 'http://-a.localhost', 'http://_a.localhost',
    'http://a_b.localhost', 'http://[::1', 'http://[::1]x', 'http://[::2]', 'https://localhost', 'http:/localhost', 'http://', '',
    'http://localhost:/x', 'http://localhostx', 'http://xlocalhost', 'http://a.LOCALHOST', 'http://Hlg.localhost', 'http://localhost/a/../b',
    'http://localhost:80:80', 'http://127.0.0.1:65535', 'http://127.0.0.1:99999', 'http://localhost//', 'http://localhost/ä',
  ];
  const rng = makeRng(14_04);
  const alphabet = 'abc019.-_:/[]@%?#~ ALh\\';
  const out = [...base];
  for (let i = 0; i < 300; i++) {
    const s = base[rng.int(base.length)];
    const at = rng.int(s.length + 1);
    const op = rng.int(3);
    const ch = alphabet[rng.int(alphabet.length)];
    out.push(op === 0 ? s.slice(0, at) + ch + s.slice(at) : op === 1 ? s.slice(0, at) + s.slice(at + 1) : s.slice(0, at) + ch + s.slice(at + 1));
  }
  return [...new Set(out)];
}

describe.each(SHELLS)('the sh rules equal their Node twins under $name', (shell) => {
  const install = read(INSTALL_SH);

  it('hlg_loopback = isLoopbackHttpUrl (LOOPBACK_HTTP_URL_RE), seed 1404', async () => {
    const corpus = loopbackCorpus();
    const r = await shEval(shell, install, 'for u do if hlg_loopback "$u"; then printf 1; else printf 0; fi; done', corpus);
    const got = r.stdout.split('').map((c) => c === '1');
    expect(got.length).toBe(corpus.length);
    const wrong = corpus.filter((u, i) => got[i] !== isLoopbackHttpUrl(u));
    expect(wrong).toEqual([]);
    expect(got.filter(Boolean).length).toBeGreaterThan(5);
  });

  const values = [...HOSTILE, ...TRICKY_STRINGS.filter((s) => !s.includes('\0'))];

  it('hlg_shquote = shQuote, and the word reads back as the value', async () => {
    const r = await shEval(shell, install, `for v do hlg_shquote "$v"; printf '%s\\0' "$hlg_r"; eval "printf '%s\\0' $hlg_r"; done`, values);
    const parts = r.stdout.split('\0');
    values.forEach((v, i) => {
      expect(parts[2 * i], JSON.stringify(v)).toBe(shQuote(v));
      expect(parts[2 * i + 1], JSON.stringify(v)).toBe(v);
    });
  });

  it('hlg_entry_exec = desktopEntryExec (a control character: no entry)', async () => {
    const r = await shEval(shell, install, `for v do if hlg_entry_exec "$v"; then printf '%s\\0' "$hlg_r"; else printf 'REFUSED\\0'; fi; done`, values);
    const parts = r.stdout.split('\0');
    values.forEach((v, i) => {
      let want: string;
      try {
        want = desktopEntryExec(v);
      } catch {
        want = 'REFUSED';
      }
      expect(parts[i], JSON.stringify(v)).toBe(want);
    });
  });

  it('hlg_render = renderTemplate(text, installTimeValues(<B>, <H>)) for tricky lines and hostile folders', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-render '));
    try {
      const template = [
        'b=@@B@@ h=@@H@@',
        '@@@B@@ @@@@H@@@@ @@B@@@@H@@',
        '@@FOO@@B@@ @@FOO@@ @@ @@B @@b@@ @@B_@@ @@1@@',
        '@@-x:@@B@@ @@ :@@H@@ @@:@@ @@B:@@ :@@@@',
        'Exec=@@EXEC@@ --desktop',
        'TryExec=@@TRYEXEC@@',
        '  \\ backslash \\n $x `y` \'q\' "d" %f',
        '',
        '\t@@H@@\t',
        'no newline at the end @@B@@',
      ].join('\n');
      const tpl = path.join(dir, 'tpl');
      const out = path.join(dir, 'out');
      for (const withLf of [true, false]) {
        await fsp.writeFile(tpl, withLf ? `${template}\n` : template);
        for (const base of [...HOSTILE, '/'].filter((b) => !/[\t\n]/.test(b))) {
          const home = `${base}/.halugraph`;
          const body = [
            'hlg_shquote "$1"; hlg_v_B=$hlg_r',
            'hlg_shquote "$2"; hlg_v_H=$hlg_r',
            // as install.sh does: no Exec / TryExec value when <B> cannot be in a Desktop Entry (a control character, a %)
            'if hlg_entry_exec "${1%/}/halugraph"; then hlg_v_EXEC=$hlg_r',
            '  hlg_subst "${1%/}/halugraph" \'\\\' \'\\\\\'; hlg_v_TRYEXEC=$hlg_r',
            'else unset hlg_v_EXEC hlg_v_TRYEXEC; fi',
            'hlg_render "$3" "$4"',
          ].join('\n');
          const r = await shEval(shell, install, body, [base, home, tpl, out]);
          expect(r.stderr).toBe('');
          const values = installTimeValues(base, home);
          const unknown = placeholders(read(tpl)).filter((n) => !INSTALL_TIME_PLACEHOLDERS.includes(n) || !(n in values));
          expect(read(out), `${base} (final LF: ${withLf})`).toBe(renderTemplate(read(tpl), values, unknown));
        }
      }
    } finally {
      await removeTree(dir);
    }
  });

  it('hlg_json_str = JSON.stringify, and hlg_json_unstr reads it back', async () => {
    const vals = values.filter((v) => v !== '');
    const r = await shEval(shell, install, `for v do hlg_json_str "$v"; printf '%s\\0' "$hlg_r"; _b=\${hlg_r#?}; if hlg_json_unstr "\${_b%?}"; then printf '%s\\0' "$hlg_r"; else printf 'UNREADABLE\\0'; fi; done`, vals);
    const parts = r.stdout.split('\0');
    vals.forEach((v, i) => {
      expect(parts[2 * i], JSON.stringify(v)).toBe(JSON.stringify(v));
      expect(parts[2 * i + 1], JSON.stringify(v)).toBe(v);
    });
  });

  it('hlg_json_read reads install.json as Node writes it: created, autoUpdate and the other keys kept', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-json '));
    try {
      const created = ['/home/a b/.local', "/home/o'k/\"q\"/x\\y", '/home/ctl\u0001\n/x', '/home/日本/🎉'];
      const value = {
        schema: 1,
        source: 'https://halugraph.com',
        autoUpdate: false,
        installer: 'install.sh',
        home: '/home/x/.halugraph',
        desktopIcon: true,
        created,
        future: { nested: [1, { a: 'b,' }], empty: {} },
        list: ['x', 'y'],
        later: 'z,',
        emptyList: [],
      };
      const file = path.join(dir, 'install.json');
      for (const bom of ['', '\uFEFF']) {
        await fsp.writeFile(file, `${bom}${JSON.stringify(value, null, 2)}\n`);
        const r = await shEval(shell, install, 'hlg_json_read "$1"; printf "%s\\n" "$hlg_auto"; eval "set -- $hlg_old"; for c do printf "%s\\0" "$c"; done; printf "\\n%s" "$hlg_extra"', [file]);
        const [auto, rest] = [r.stdout.slice(0, r.stdout.indexOf('\n')), r.stdout.slice(r.stdout.indexOf('\n') + 1)];
        expect(auto).toBe('false');
        const nl = rest.lastIndexOf('\0\n');
        expect(rest.slice(0, nl).split('\0')).toEqual(created);
        const extra = rest.slice(nl + 2);
        expect(JSON.parse(`{\n${extra}\n}`)).toEqual({ future: value.future, list: value.list, later: value.later, emptyList: [] });
      }
    } finally {
      await removeTree(dir);
    }
  });

  it('hlg_newer compares versions numerically', async () => {
    const pairs: [string, string, boolean][] = [
      ['22.10.0', '22.9.0', true], ['22.9.0', '22.10.0', false], ['22.1.0', '22.1.0', false], ['23.0.0', '22.99.99', true],
      ['22.1', '22.1.0', false], ['22.1.1', '22.1', true], ['20.0.0', '22.0.0', false],
    ];
    const r = await shEval(shell, read(LAUNCHER), 'while [ $# -gt 0 ]; do if hlg_newer "$1" "$2"; then printf 1; else printf 0; fi; shift 2; done', pairs.flatMap(([a, b]) => [a, b]));
    expect(r.stdout).toBe(pairs.map(([, , w]) => (w ? '1' : '0')).join(''));
  });
});
