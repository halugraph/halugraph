/**
 * Test kit of the desktop packages' build (installers WP8): temp worlds, a fake `dist/` as `npm run build` makes it,
 * a fixture `packaging/` folder in the shapes of spec §14.3 / §14.4 / §14.9, an unencrypted ed25519 test key, a
 * synthetic PE, and archive readers (GNU tar). Used by scripts/package.test.ts and scripts/make-wip.test.ts; the
 * integration (INT) may use it too. Never writes outside os.tmpdir().
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { keyIdOf } from '../src/shared/desktop';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LOCK = JSON.parse(fs.readFileSync(path.join(REPO, 'package-lock.json'), 'utf8'));
export const VERSION: string = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;

// ---- temp worlds ---------------------------------------------------------------------------------------------

const tmpDirs: string[] = [];
/** A temp folder, removed by `removeTmpDirs` (call it in the test file's afterAll). */
export async function tmp(prefix = 'hlg-pkg-'): Promise<string> {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
export async function removeTmpDirs(): Promise<void> {
  for (const d of tmpDirs.splice(0)) await fsp.rm(d, { recursive: true, force: true });
}

export async function put(file: string, content: string | Buffer, mode?: number): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
  if (mode !== undefined) await fsp.chmod(file, mode);
}

const PTY = '@lydell/node-pty';
export const PTY_PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'];

/** A `dist/` as `npm run build` makes it, tiny: the bundle, the UI, the dashboard, cloud.mjs, the six PTY packages. */
export async function fakeDist(o: { dirty?: boolean; extra?: Record<string, string | Buffer> } = {}): Promise<string> {
  const dist = path.join(await tmp('hlg-pkg-dist-'), 'dist');
  await put(path.join(dist, 'build-info.json'), `${JSON.stringify({ version: VERSION, commit: 'abc1234', dirty: o.dirty ?? false }, null, 2)}\n`);
  await put(path.join(dist, 'server', 'cli.mjs'), '#!/usr/bin/env node\nconsole.log("cli");\n');
  await put(path.join(dist, 'server', 'cloud.mjs'), 'console.log("cloud");\n');
  await put(path.join(dist, 'dashboard', 'index.html'), '<!doctype html><title>dash</title>\n');
  await put(path.join(dist, 'ui', 'index.html'), '<!doctype html><title>halugraph</title>\n');
  await put(path.join(dist, 'ui', 'assets', 'index-abc.js'), 'console.log(1);\n');
  await put(path.join(dist, 'ui', 'assets', 'index-abc.js.map'), '{"version":3}\n');
  const nm = path.join(dist, 'server', 'node_modules', '@lydell');
  const version = (name: string) => LOCK.packages[`node_modules/${name}`].version as string;
  await put(path.join(nm, 'node-pty', 'package.json'), JSON.stringify({ name: PTY, version: version(PTY) }));
  await put(path.join(nm, 'node-pty', 'index.js'), 'module.exports = {};\n');
  await put(path.join(nm, 'node-pty', 'LICENSE'), 'MIT License (node-pty, fake)\n');
  for (const p of PTY_PLATFORMS) {
    const dir = path.join(nm, `node-pty-${p}`);
    await put(path.join(dir, 'package.json'), JSON.stringify({ name: `${PTY}-${p}`, version: version(`${PTY}-${p}`) }));
    await put(path.join(dir, 'LICENSE'), `MIT License (node-pty-${p}, fake)\n`);
    await put(path.join(dir, 'prebuilds', p, 'pty.node'), `fake ${p}\n`);
    if (p.startsWith('darwin')) await put(path.join(dir, 'prebuilds', p, 'spawn-helper'), '#!/bin/sh\n', 0o755);
    if (p.startsWith('win32')) await put(path.join(dir, 'prebuilds', p, 'conpty', 'conpty.dll'), `fake conpty ${p}\n`);
  }
  for (const [rel, content] of Object.entries(o.extra ?? {})) await put(path.join(dist, ...rel.split('/')), content);
  return dist;
}

/** Every placeholder of spec §14.9's install.sh row. */
export function installShPlaceholders(): string[] {
  const names = ['RELEASE', 'ORIGIN', 'LINUX_NAME', 'LINUX_SIZE', 'LINUX_SHA256', 'MACOS_NAME', 'MACOS_SIZE', 'MACOS_SHA256', 'NODE_MIN', 'PYTHON_MIN'];
  for (const id of ['node', 'git', 'python', 'agent']) {
    names.push(`ROW_${id}_LABEL`, `ROW_${id}_MISSING_linux`, `ROW_${id}_MISSING_macos`);
    if (id === 'node' || id === 'python') names.push(`ROW_${id}_OLD_linux`, `ROW_${id}_OLD_macos`);
  }
  for (const key of ['installRoot', 'installChecksum', 'installSummary', 'installNeedsHeading', 'installOpen', 'installMacosPreview']) names.push(`TEXT_${key}`);
  return names;
}

/** A packaging/ folder with minimal desktop sources in the shapes of spec §14.3 / §14.4 / §14.9 Templates. */
export async function fixturePackaging(o: { installSh?: string; launcherC?: string } = {}): Promise<string> {
  const dir = path.join(await tmp('hlg-pkg-src-'), 'packaging');
  const vars = installShPlaceholders()
    .map((n, i) => `  v${i}=@@${n}@@`)
    .join('\n');
  await put(
    path.join(dir, 'posix', 'install.sh'),
    o.installSh ?? `#!/bin/sh\n# fixture install.sh\nmain() {\n${vars}\n  sed "s|@@B@@|x|" /dev/null\n  printf '%s\\n' "$v0"\n}\nmain "$@"\n`,
  );
  await put(path.join(dir, 'posix', 'halugraph'), '#!/bin/sh\nB=@@B@@\nH=@@H@@\nmsg=@@TEXT_nodeNeededCli@@\nexec node "$B/x.js" "$@"\n');
  await put(path.join(dir, 'posix', 'uninstall.sh'), '#!/bin/sh\nB=@@B@@\nH=@@H@@\nask=@@TEXT_uninstallConfirmPosix@@\nline=\'Exec=@@EXEC@@ --desktop\'\n');
  await put(path.join(dir, 'posix', 'halugraph.desktop.in'), '[Desktop Entry]\nType=Application\nName=halugraph\nExec=@@EXEC@@ --desktop\nTryExec=@@TRYEXEC@@\nIcon=halugraph\n');
  await put(path.join(dir, 'macos', 'Info.plist.in'), '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleName</key><string>halugraph</string></dict></plist>\n');
  await put(path.join(dir, 'macos', 'app.sh.in'), '#!/bin/sh\nexec @@B@@/halugraph --desktop\n');
  // the renderer of requirements.nsh (packaging/windows/render.mjs's interface), minimal
  await put(
    path.join(dir, 'windows', 'render.mjs'),
    [
      `import { DESKTOP_TEXT, nsisString } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'src', 'shared', 'desktop.ts')).href)};`,
      'export function renderRequirementsNsh({ release, origin }) {',
      "  const d = (k, v) => `!define ${k} ${nsisString(v)}`;",
      "  return [d('HLG_RELEASE', release), d('HLG_ORIGIN', origin), d('HLG_TEXT_installWelcome', DESKTOP_TEXT.installWelcome), d('HLG_TEXT_uninstallInTerminal', DESKTOP_TEXT.uninstallInTerminal), d('HLG_ROW_node_LABEL', 'Node.js 22 or newer'), d('HLG_LINK_git', 'https://git-scm.com/downloads/win'), ''].join('\\n');",
      '}',
      '',
    ].join('\n'),
  );
  await put(path.join(dir, 'windows', 'halugraph.cmd'), '@echo off\r\nsetlocal\r\nnode "%~dp0..\\x.js" %* & exit /b\r\n');
  await put(path.join(dir, 'windows', 'halugraph'), '#!/bin/sh\nmsg=@@TEXT_nodeNeededCli@@\nexec node "$0/../x.js" "$@"\n');
  await put(
    path.join(dir, 'windows', 'launcher.c'),
    o.launcherC ??
      '#include <windows.h>\n#include <commctrl.h>\nint WINAPI wWinMain(HINSTANCE h, HINSTANCE p, PWSTR c, int n) { int b = 0; (void)p; (void)c; (void)n; TaskDialog(NULL, h, L"t", L"m", L"c", TDCBF_OK_BUTTON, NULL, &b); return 0; }\n',
  );
  await put(
    path.join(dir, 'windows', 'launcher.manifest'),
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/></requestedPrivileges></security></trustInfo><dependency><dependentAssembly><assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/></dependentAssembly></dependency></assembly>\n',
  );
  await put(path.join(dir, 'windows', 'launcher.rc'), '#include <windows.h>\n1 ICON "halugraph.ico"\n1 RT_MANIFEST "launcher.manifest"\n');
  await put(
    path.join(dir, 'windows', 'installer.nsi'),
    [
      'Unicode true',
      '!include "${HLG_REQUIREMENTS}"',
      'Name "halugraph"',
      'OutFile "${HLG_OUTFILE}"',
      'RequestExecutionLevel user',
      'SetCompressor /SOLID lzma',
      'Icon "${HLG_PAYLOAD}\\desktop\\halugraph.ico"',
      'InstallDir "$LOCALAPPDATA\\Programs\\halugraph"',
      'Section',
      '  SetOutPath "$INSTDIR\\versions\\${HLG_RELEASE}"',
      '  File /r "${HLG_PAYLOAD}\\*"',
      '  DetailPrint "${HLG_TEXT_installWelcome}"',
      '  DetailPrint "${HLG_TEXT_uninstallInTerminal}"',
      '  DetailPrint "${HLG_ROW_node_LABEL}"',
      '  DetailPrint "${HLG_LINK_git}"',
      'SectionEnd',
      '',
    ].join('\n'),
  );
  return dir;
}

/** An unencrypted ed25519 test key (PKCS#8 PEM) in a temp folder. */
export async function testKey(): Promise<{ file: string; publicKey: string; id: string }> {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const file = path.join(await tmp('hlg-pkg-key-'), 'test signing.key');
  await put(file, privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
  return { file, publicKey: raw.toString('base64'), id: keyIdOf(raw) };
}

/**
 * A minimal PE32+ (x86-64, GUI) with one section holding an import table for `dlls` and no resources: enough for
 * inspectPe / launcherProblems to read the imports of a file no linker made.
 */
export function syntheticPe(dlls: string[]): Buffer {
  const fileAlign = 0x200;
  const secRva = 0x1000;
  const peOff = 0x80;
  const optSize = 240;
  const headers = peOff + 4 + 20 + optSize + 40;
  const rawOff = Math.ceil(headers / fileAlign) * fileAlign;
  // the section: descriptors (20 bytes each + a zero one), then the names
  const descSize = 20 * (dlls.length + 1);
  const names: number[] = [];
  let at = descSize;
  for (const d of dlls) {
    names.push(at);
    at += d.length + 1;
  }
  const sec = Buffer.alloc(Math.ceil(at / fileAlign) * fileAlign);
  dlls.forEach((d, i) => {
    sec.writeUInt32LE(secRva + names[i], 20 * i + 12); // Name RVA
    sec.write(d, names[i], 'latin1');
  });
  const b = Buffer.alloc(rawOff + sec.length);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(peOff, 0x3c);
  b.write('PE\0\0', peOff, 'latin1');
  const coff = peOff + 4;
  b.writeUInt16LE(0x8664, coff);
  b.writeUInt16LE(1, coff + 2); // sections
  b.writeUInt16LE(optSize, coff + 16);
  const opt = coff + 20;
  b.writeUInt16LE(0x20b, opt); // PE32+
  b.writeUInt16LE(2, opt + 68); // GUI
  b.writeUInt32LE(16, opt + 108); // NumberOfRvaAndSizes
  b.writeUInt32LE(secRva, opt + 112 + 8); // import directory
  b.writeUInt32LE(descSize, opt + 112 + 12);
  const sh = opt + optSize;
  b.write('.idata', sh, 'latin1');
  b.writeUInt32LE(sec.length, sh + 8);
  b.writeUInt32LE(secRva, sh + 12);
  b.writeUInt32LE(sec.length, sh + 16);
  b.writeUInt32LE(rawOff, sh + 20);
  sec.copy(b, rawOff);
  return b;
}

export interface TarEntry {
  mode: string;
  owner: string;
  size: number;
  date: string;
  name: string;
}
export function listTar(file: string): TarEntry[] {
  const r = spawnSync('tar', ['--numeric-owner', '-tvzf', file], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const m = /^(\S+) (\d+\/\d+)\s+(\d+) (\S+ \S+) (.*)$/.exec(line);
      expect(m, line).not.toBeNull();
      return { mode: m![1], owner: m![2], size: Number(m![3]), date: m![4], name: m![5].replace(/\/$/, '') };
    });
}
export function tarFile(file: string, member: string): string {
  const r = spawnSync('tar', ['-xzOf', file, member], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}
