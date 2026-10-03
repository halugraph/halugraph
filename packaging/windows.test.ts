/**
 * The Windows package (spec §14.3, §14.9): halugraph.exe and its generated words, bin\halugraph.cmd and
 * bin/halugraph, the installer, the toolchain pin.
 *
 * On Linux (this machine has no Windows): the static checks of the built halugraph.exe (zig: PE32+, the GUI subsystem,
 * Windows' own DLLs only — COMCTL32.dll among them —, RT_MANIFEST with Common-Controls 6.0 and asInvoker, the size,
 * two builds byte for byte the same), the installer compiled by makensis from a tiny fake payload (its size, its
 * words), the generated files kept equal to DESKTOP_TEXT, the .cmd against the spec's block line for line, and the
 * Git Bash launcher run under dash, bash and busybox sh. A missing zig or makensis skips its tests and names the tool.
 * The portable C (JSON, PATH entries, quoting) is tested natively in windows/core.test.ts.
 *
 * On real Windows (`scripts/win-test.mjs --key installers-wp6`) the last block runs: every mode of halugraph.exe, the
 * dialogs answered by probe.exe, a desktop start with no window, a silent install and uninstall into a test root —
 * with the real uninstall key, PATH, RunOnce and %USERPROFILE%\.halugraph compared before and after. Elsewhere it is
 * skipped and its title says why (AGENTS.md: never a silent skip).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DESKTOP_DEPENDENCIES,
  DESKTOP_TEXT,
  DOWNLOAD_ORIGIN,
  NODE_MIN_MAJOR,
  PACKAGE_BUDGETS,
  cmdEchoText,
  dependencyLabel,
  dependencyLink,
  desktopLogName,
  fillText,
  nsisString,
} from '../src/shared/desktop';
import { currentShellSystem, findGitBash } from '../src/server/terminal/shells';
import { checkLauncher, isSystemDll, manifestOf, readPe, versionStrings } from './windows/pe.mjs';
import {
  INSTALLER_TEXT_KEYS,
  LAUNCHER_TEXT_KEYS,
  REQUIREMENTS_TEMPLATE,
  TEXTS_H,
  cWideString,
  launcherTextsHeader,
  renderRequirementsNsh,
  requirementsNshValues,
} from './windows/render.mjs';
import { nsisDefines, runNsisFunction } from './windows/nsisSubset';
import { REPO, TOOLCHAIN, WINDOWS_DIR, findMakensis, findZig, launcherBuildArgs, prepareLauncherBuild, runZig, tinyIco } from './windows/testTools';

const zig = findZig();
const makensis = findMakensis();
const zigTitle = zig.zig ? '' : ` (skipped: ${zig.why})`;
const nsisTitle = makensis.makensis ? '' : ` (skipped: ${makensis.why})`;
const isWindows = process.platform === 'win32';
const RELEASE = '0.1.0-abc1234';

const temps: string[] = [];
function tempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}
afterAll(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** UTF-16LE bytes of a JS string. */
const u16 = (s: string) => Buffer.from(s, 'utf16le');

/** Decodes a C wide-string literal body as written by cWideString (\\ \" \? \uXXXX \UXXXXXXXX). */
function decodeCWide(lit: string): string {
  expect(lit.startsWith('L"') && lit.endsWith('"')).toBe(true);
  return lit.slice(2, -1).replace(/\\(u[0-9A-F]{4}|U[0-9A-F]{8}|["\\?])/g, (_m, e: string) => (e.length > 1 ? String.fromCodePoint(Number.parseInt(e.slice(1), 16)) : e));
}

/** Decodes an NSIS double-quoted string as nsisString writes it. */
function decodeNsis(s: string): string {
  expect(s.startsWith('"') && s.endsWith('"')).toBe(true);
  return s.slice(1, -1).replace(/\$\$|\$\\"|\$\\n|\$\\r|\$\\t/g, (e) => ({ $$: '$', '$\\"': '"', '$\\n': '\n', '$\\r': '\r', '$\\t': '\t' })[e]!);
}

// ================================================================================================ generated files

describe('texts.h: halugraph.exe’s words, generated from DESKTOP_TEXT (spec §14.9 Templates)', () => {
  it('equals render.mjs’s output (regenerate: node packaging/windows/render.mjs --write-texts-h)', () => {
    expect(fs.readFileSync(TEXTS_H, 'utf8')).toBe(launcherTextsHeader());
  });

  it('decodes back to the very texts, the Node.js link, the origin and the minimum major', () => {
    const defines = new Map<string, string>();
    for (const line of fs.readFileSync(TEXTS_H, 'utf8').split('\n')) {
      const m = /^#define (HLG_\w+) (.+)$/.exec(line);
      if (m) defines.set(m[1], m[2]);
    }
    expect(LAUNCHER_TEXT_KEYS).toEqual(['nodeMissingTitle', 'nodeMissingText', 'nodeTooOldText', 'nodeLink', 'installDamaged']);
    for (const key of LAUNCHER_TEXT_KEYS) expect(decodeCWide(defines.get(`HLG_TEXT_${key}`)!), key).toBe(DESKTOP_TEXT[key as keyof typeof DESKTOP_TEXT]);
    const node = DESKTOP_DEPENDENCIES.find((d) => d.id === 'node')!;
    expect(decodeCWide(defines.get('HLG_NODE_URL')!)).toBe(dependencyLink(node, 'windows'));
    expect(decodeCWide(defines.get('HLG_DOWNLOAD_ORIGIN')!)).toBe(DOWNLOAD_ORIGIN);
    expect(defines.get('HLG_NODE_MIN_MAJOR')).toBe(String(NODE_MIN_MAJOR));
    // the file itself is ASCII: the compiler never meets a source code page question
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(fs.readFileSync(TEXTS_H, 'latin1'))).toBe(true);
  });

  it('cWideString: ASCII as it is, \\ " and ?? escaped, the rest as universal character names; control characters refused', () => {
    expect(cWideString('a "b" \\ ??= —→ 😀')).toBe('L"a \\"b\\" \\\\ ?\\?= \\u2014\\u2192 \\U0001F600"');
    expect(decodeCWide(cWideString('a "b" \\ ??= —→ 😀'))).toBe('a "b" \\ ??= —→ 😀');
    expect(() => cWideString('a\nb')).toThrow(/control character/);
    expect(() => cWideString('\ud800')).toThrow(/surrogate/);
  });

  it('render.mjs --check-texts-h exits 0 (plain node imports desktop.ts through type stripping)', () => {
    const r = spawnSync(process.execPath, [path.join(WINDOWS_DIR, 'render.mjs'), '--check-texts-h'], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});

describe('requirements.nsh: the installer’s defines (spec §14.9 Templates)', () => {
  const template = fs.readFileSync(REQUIREMENTS_TEMPLATE, 'utf8');
  const defines = (text: string) => {
    const out = new Map<string, string>();
    for (const line of text.split('\n')) {
      const m = /^!define (\w+) (.*)$/.exec(line);
      if (m) out.set(m[1], m[2]);
    }
    return out;
  };

  it('every placeholder gets a value and every value has a placeholder; each line defines the name it fills', () => {
    const placeholders = [...template.matchAll(/@@(\w+)@@/g)].map((m) => m[1]);
    const values = requirementsNshValues({ release: RELEASE, origin: 'https://halugraph.com' });
    expect(new Set(placeholders)).toEqual(new Set(Object.keys(values)));
    for (const [name, value] of defines(template)) expect(value, name).toBe(`@@${name}@@`);
  });

  it('the release, <P>, the minimum, the installer’s texts, the rows’ labels, the names and Windows links — each an nsisString', () => {
    const d = defines(renderRequirementsNsh({ release: RELEASE, origin: 'https://halugraph.com/' }));
    expect(decodeNsis(d.get('HLG_RELEASE')!)).toBe(RELEASE);
    expect(decodeNsis(d.get('HLG_ORIGIN')!)).toBe('https://halugraph.com');
    expect(decodeNsis(d.get('HLG_NODE_MIN')!)).toBe(String(NODE_MIN_MAJOR));
    for (const key of INSTALLER_TEXT_KEYS) expect(d.get(`HLG_TEXT_${key}`), key).toBe(nsisString(DESKTOP_TEXT[key as keyof typeof DESKTOP_TEXT]));
    for (const id of ['node', 'git', 'python'] as const) expect(decodeNsis(d.get(`HLG_ROW_${id}_LABEL`)!)).toBe(dependencyLabel(DESKTOP_DEPENDENCIES.find((x) => x.id === id)!));
    expect(decodeNsis(d.get('HLG_ROW_agent_LABEL')!)).toBe(DESKTOP_TEXT.agentRowLabel);
    for (const dep of DESKTOP_DEPENDENCIES) {
      expect(decodeNsis(d.get(`HLG_NAME_${dep.id}`)!)).toBe(dep.name);
      expect(decodeNsis(d.get(`HLG_LINK_${dep.id}`)!)).toBe(dependencyLink(dep, 'windows'));
    }
    expect(decodeNsis(d.get('HLG_LINK_git')!)).toBe('https://git-scm.com/downloads/win');
  });

  it('the texts of §14.4 the installer shows are all there, the POSIX-only ones are not', () => {
    for (const key of ['installWelcome', 'installNeedsNote', 'installDesktopIcon', 'installOpenNow', 'installPathNote', 'installForeign', 'uninstallConfirmWindows', 'uninstallInTerminal', 'uninstallKeptProject', 'uninstallInUse', 'uninstallLeftovers', 'uninstallDone']) {
      expect(INSTALLER_TEXT_KEYS, key).toContain(key);
    }
    for (const key of ['installRoot', 'installChecksum', 'uninstallConfirmPosix', 'uninstallDetached', 'installSummary']) expect(INSTALLER_TEXT_KEYS).not.toContain(key);
  });

  it('hostile values are encoded (a $ or " in a release or origin cannot change the script)', () => {
    const d = defines(renderRequirementsNsh({ release: 'x$y"z', origin: 'https://a$b"c' }));
    expect(d.get('HLG_RELEASE')).toBe('"x$$y$\\"z"');
    expect(d.get('HLG_ORIGIN')).toBe('"https://a$$b$\\"c"');
  });

  it('a template placeholder without a value stops the render, naming it', () => {
    expect(() => renderRequirementsNsh({ release: RELEASE, origin: DOWNLOAD_ORIGIN, template: '!define X @@HLG_NOPE@@\n' })).toThrow(/@@HLG_NOPE@@/);
    expect(() => requirementsNshValues({ release: '', origin: DOWNLOAD_ORIGIN })).toThrow(/release/);
  });

  it('every $name in installer.nsi starts with a declared variable or one of NSIS’s own (makensis takes the longest such prefix and keeps the rest as text — a typo would be text silently)', () => {
    const nsi = fs.readFileSync(path.join(WINDOWS_DIR, 'installer.nsi'), 'utf8').replace(/^\s*;.*$/gm, '');
    const known = new Set([...nsi.matchAll(/^Var (\w+)/gm)].map((m) => m[1]));
    for (const b of ['INSTDIR', 'PLUGINSDIR', 'PROFILE', 'TEMP', 'WINDIR', 'SYSDIR', 'SMPROGRAMS', 'DESKTOP', 'LOCALAPPDATA', 'mui.FinishPage.Run']) known.add(b);
    for (let i = 0; i <= 9; i++) known.add(String(i)).add(`R${i}`);
    const runs = [...nsi.matchAll(/\$(?![{\\$])([A-Za-z0-9_.]+)/g)].map((m) => m[1]);
    expect(runs.length).toBeGreaterThan(100);
    const prefix = (run: string) => {
      for (let n = run.length; n > 0; n--) if (known.has(run.slice(0, n))) return run.slice(0, n);
      return null;
    };
    for (const run of new Set(runs)) expect(prefix(run), `$${run}`).not.toBeNull();
    // the variables the build relies on are declared, not typed into text
    for (const v of ['TestRoot', 'Source', 'Home', 'UninstallSub', 'PathSub', 'RunOnceSub', 'UnHome', 'UnCleanup', 'UnSummary', 'UnExeWorks']) expect(known.has(v), v).toBe(true);
  });

  it('the placeholders installer.nsi fills at run time are in their texts; it lists the stop command’s stopAllLeft lines', () => {
    const nsi = fs.readFileSync(path.join(WINDOWS_DIR, 'installer.nsi'), 'utf8');
    const fills = [...nsi.matchAll(/!insertmacro Fill \$\w+ "\$\{HLG_TEXT_(\w+)\}" "(<\w+>)"/g)].map((m) => [m[1], m[2]]);
    expect(fills.map(([k]) => k).sort()).toEqual(['getLink', 'installBaseRefused', 'installForeign', 'uninstallInUse', 'uninstallKeptProject']);
    for (const [key, placeholder] of fills) expect(DESKTOP_TEXT[key as keyof typeof DESKTOP_TEXT], key).toContain(placeholder);
    const prefix = DESKTOP_TEXT.stopAllLeft.slice(0, DESKTOP_TEXT.stopAllLeft.indexOf('<root>'));
    expect(nsi).toContain(`StrCpy $R4 $R3 ${prefix.length}\n            \${If} $R4 == "${prefix}"`);
  });

  it('installer.nsi uses only defines that requirements.nsh.in or the build command give', () => {
    const nsi = fs.readFileSync(path.join(WINDOWS_DIR, 'installer.nsi'), 'utf8');
    const given = new Set([...defines(template).keys(), 'HLG_REQUIREMENTS', 'HLG_PAYLOAD', 'HLG_OUTFILE', 'HLG_NO_COMPRESS']);
    const used = new Set([...nsi.matchAll(/\$\{(HLG_\w+)\}/g)].map((m) => m[1]));
    for (const name of used) expect(given, name).toContain(name);
    for (const key of INSTALLER_TEXT_KEYS) expect(used, `HLG_TEXT_${key} is shown`).toContain(`HLG_TEXT_${key}`);
  });
});

// ================================================================================================ bin\halugraph.cmd

// ================================================================================================ installer.nsi, statically

/**
 * What the installer and the uninstaller do, read from installer.nsi (no Windows here: the real-Windows suite below runs
 * them; these keep the rules that protect user files and registry keys from being edited away unnoticed).
 */
describe('installer.nsi: the rules that protect what halugraph did not make (static; spec §14.3)', () => {
  const nsi = fs.readFileSync(path.join(WINDOWS_DIR, 'installer.nsi'), 'utf8');
  const block = (start: string, end: string) => {
    const a = nsi.indexOf(start);
    expect(a, start).toBeGreaterThan(-1);
    return nsi.slice(a, nsi.indexOf(end, a));
  };
  const fn = (name: string) => block(`Function ${name}\n`, 'FunctionEnd');
  const section = (name: string) => block(`Section "${name}"\n`, 'SectionEnd');

  it('versions\\ that is a junction or symlink (moved to another disk): nothing in it is removed, nor the link (S-SEC-2)', () => {
    const f = fn('un.RemoveVersionFolders');
    const check = f.indexOf(`GetFileAttributesW(t "$INSTDIR\\versions")`);
    expect(check).toBeGreaterThan(-1);
    expect(f.indexOf('0x400', check)).toBeGreaterThan(check);
    expect(check).toBeLessThan(f.indexOf('FindFirst'));
    const u = section('Uninstall');
    expect(u).toMatch(/\$\{If\} \$UnVersionsLink == 0\s+RMDir "\$INSTDIR\\versions"/);
  });

  it('a release-like folder is removed only when halugraph made it (bin\\halugraph.js and dist\\server\\cli.mjs), never through a link (S-SEC-2)', () => {
    const f = fn('un.RemoveVersionFolders');
    const rm = f.indexOf('RMDir /r "$R2"');
    expect(rm).toBeGreaterThan(-1);
    for (const needle of ['${FileExists} "$R2\\bin\\halugraph.js"', '${FileExists} "$R2\\dist\\server\\cli.mjs"', 'GetFileAttributesW(t "$R2")']) {
      const at = f.indexOf(needle);
      expect(at, needle).toBeGreaterThan(-1);
      expect(at, needle).toBeLessThan(rm);
    }
    expect(f).toContain(`it is not halugraph's`);
  });

  it('the uninstall key is deleted only when it is this install’s entry (DisplayName halugraph, InstallLocation <B>); an empty subkey is never used (S-SEC-10)', () => {
    const u = section('Uninstall');
    const del = u.indexOf('DeleteRegKey HKCU "$UnUninstallSub"');
    expect(del).toBeGreaterThan(-1);
    const before = u.slice(0, del);
    expect(before).toMatch(/ReadRegStr \$R\d HKCU "\$UnUninstallSub" "DisplayName"/);
    expect(before).toMatch(/ReadRegStr \$R\d HKCU "\$UnUninstallSub" "InstallLocation"/);
    expect(before).toMatch(/== "halugraph"/);
    expect(before).toMatch(/== "\$INSTDIR"/);
    expect(block('!macro UnSubkey', '!macroend')).toMatch(/\$\{VAR\} == ""/);
  });

  it('both renames of the install retry while a scanner holds a new file, and a failed `current` stops the install (C-F4)', () => {
    const inst = section('halugraph');
    expect(inst).not.toMatch(/^\s*Rename /m);
    expect(inst.match(/!insertmacro RenameRetrying /g)?.length).toBe(2);
    const macro = block('!macro RenameRetrying', '!macroend');
    expect(macro).toMatch(/Sleep 250/);
    expect(macro).toMatch(/>= 120/);
    // giving up must leave the error flag set for the caller's ${If} ${Errors}: the loop's own ${Errors} test
    // (IfErrors) checks AND clears it, so without a SetErrors the last failure would read as success
    expect(macro).toMatch(/\$\{If\} \$R9 >= 120\s+SetErrors\s+\$\{Break\}/);
    expect(macro.slice(macro.indexOf('SetErrors'))).not.toMatch(/ClearErrors|\$\{Errors\}/);
    for (const target of ['$INSTDIR\\versions\\${HLG_RELEASE}"', '$INSTDIR\\current"']) {
      const after = inst.slice(inst.indexOf(`!insertmacro RenameRetrying "`, inst.indexOf(target) - 200));
      expect(after.slice(after.indexOf('\n') + 1).trimStart().startsWith('${If} ${Errors}'), target).toBe(true);
    }
    const cur = inst.slice(inst.indexOf('.current.partial" "$INSTDIR\\current"'));
    expect(cur.slice(0, 400)).toMatch(/\$\{If\} \$\{Errors\}[\s\S]*cannot write \$INSTDIR\\current[\s\S]*Abort/);
  });

  it('without a working halugraph.exe the last page names what was left, and the RunOnce value is not written (C-F7)', () => {
    const u = section('Uninstall');
    expect(u).toMatch(/\$\{Else\}\s+!insertmacro UnSay "Left in place/);
    const w = fn('un.WriteCleanup');
    expect(w).toMatch(/\$\{If\} \$UnExeWorks == 1[\s\S]*WriteRegStr HKCU "\$UnRunOnceSub"/);
  });

  it('a drive root, %USERPROFILE% or a folder inside <H> as /D= gets installBaseRefused, a non-empty foreign folder installForeign (C-F8)', () => {
    const f = fn('CheckBase');
    expect(f).toContain('${HLG_TEXT_installBaseRefused}');
    expect(f).toContain('${HLG_TEXT_installForeign}');
    expect(INSTALLER_TEXT_KEYS).toContain('installBaseRefused');
  });
});

/**
 * `CheckBase` run, not read: the real function of installer.nsi (with its macros and the rendered requirements.nsh's
 * texts) in windows/nsisSubset.ts's simulation of NSIS, against a fake disk — what `setup.exe /S /D=<dir>` decides
 * before anything is written (spec §14.3 step 3, C-F8). NTFS ignores letter case, and so do NSIS's string compares.
 */
describe('installer.nsi CheckBase, simulated: /D= decides installBaseRefused, installForeign or go on (C-F8)', () => {
  const nsi = fs.readFileSync(path.join(WINDOWS_DIR, 'installer.nsi'), 'utf8');
  const defines = nsisDefines(renderRequirementsNsh({ release: RELEASE, origin: DOWNLOAD_ORIGIN }));
  const PROFILE = 'C:\\Users\\Zoë Ann';
  const HOME = `${PROFILE}\\.halugraph`;
  const PROGRAMS = `${PROFILE}\\AppData\\Local\\Programs`;
  /** Paths on the fake disk; a folder ends with \\. Every ancestor is a folder. */
  const DISK = [
    `${PROFILE}\\NTUSER.DAT`,
    `${PROFILE}\\Documents\\notes.txt`,
    `${PROFILE}\\Empty\\`,
    `${HOME}\\apps\\`,
    `${PROGRAMS}\\Other App\\other.exe`,
    `${PROGRAMS}\\halugraph old\\install.json`,
    `${PROGRAMS}\\halugraph old\\versions\\`,
    'C:\\Windows\\notepad.exe',
    'D:\\',
  ];
  const disk = (() => {
    const key = (p: string) => p.replace(/\\+$/, '').toLowerCase();
    const folders = new Map<string, Set<string>>();
    const files = new Set<string>();
    for (const raw of DISK) {
      const parts = raw.replace(/\\$/, '').split('\\');
      for (let i = 1; i <= parts.length; i++) {
        const here = parts.slice(0, i).join('\\');
        if (i < parts.length || raw.endsWith('\\')) {
          if (!folders.has(key(here))) folders.set(key(here), new Set());
        } else files.add(key(here));
        if (i > 1) folders.get(key(parts.slice(0, i - 1).join('\\')))!.add(parts[i - 1]);
      }
    }
    return {
      exists: (p: string) => folders.has(key(p)) || files.has(key(p)),
      list: (d: string) => (folders.has(key(d)) ? [...folders.get(key(d))!] : null),
    };
  })();
  const check = (instdir: string) => runNsisFunction(nsi, 'CheckBase', { vars: { INSTDIR: instdir, PROFILE, Home: HOME }, defines, ...disk });
  const refused = (b: string) => ({ quit: true, errorLevel: 2, messages: [{ options: 'MB_ICONSTOP|MB_OK', text: fillText(DESKTOP_TEXT.installBaseRefused, { B: b }) }] });
  const foreign = (b: string) => ({ quit: true, errorLevel: 2, messages: [{ options: 'MB_ICONSTOP|MB_OK', text: fillText(DESKTOP_TEXT.installForeign, { B: b }) }] });

  it.each([
    [`${PROFILE}`, PROFILE],
    [`${PROFILE}\\`, PROFILE],
    [`c:\\USERS\\Zoë Ann`, 'c:\\USERS\\Zoë Ann'],
    [`${PROFILE}/`, PROFILE],
  ])('the user folder itself (USERPROFILE as %j) is refused as a base, not called another program’s folder', (d, b) => {
    const r = check(d);
    expect({ quit: r.quit, errorLevel: r.errorLevel, messages: r.messages }).toEqual(refused(b));
    expect(r.vars.R5).toBe('2');
  });

  it.each([
    ['C:\\', 'C:'],
    ['C:', 'C:'],
    ['c:/', 'c:'],
    ['D:\\', 'D:'],
    ['\\\\server\\share', '\\\\server\\share'],
    ['\\\\server\\share\\', '\\\\server\\share'],
    ['\\\\server', '\\\\server'],
    [HOME, HOME],
    [`${HOME}\\apps`, `${HOME}\\apps`],
    [`${HOME}\\new`, `${HOME}\\new`],
    [`C:\\users\\zoë ann\\.HALUGRAPH\\x\\`, `C:\\users\\zoë ann\\.HALUGRAPH\\x`],
  ])('%j (a drive root — also an empty one —, a share without a folder, <H> or inside it) gets installBaseRefused', (d, b) => {
    const r = check(d);
    expect({ quit: r.quit, errorLevel: r.errorLevel, messages: r.messages }).toEqual(refused(b));
  });

  it.each([
    [`${PROGRAMS}\\Other App`, `${PROGRAMS}\\Other App`],
    [`${PROFILE}\\Documents\\`, `${PROFILE}\\Documents`],
    ['C:\\Windows', 'C:\\Windows'],
  ])('%j (not empty, no install.json) gets installForeign', (d, b) => {
    const r = check(d);
    expect({ quit: r.quit, errorLevel: r.errorLevel, messages: r.messages }).toEqual(foreign(b));
  });

  it.each([`${PROGRAMS}\\halugraph`, `${PROFILE}\\Empty`, `${PROGRAMS}\\halugraph old`, `${PROFILE}\\.halugraph-other`, '\\\\server\\share\\apps\\halugraph'])(
    '%j (missing, empty, an earlier install, a name that only starts like <H>, a folder on a share) goes on',
    (d) => {
      const r = check(d);
      expect({ quit: r.quit, messages: r.messages, R5: r.vars.R5 }).toEqual({ quit: false, messages: [], R5: '0' });
    },
  );
});

describe('bin\\halugraph.cmd (spec §14.3)', () => {
  const file = fs.readFileSync(path.join(WINDOWS_DIR, 'halugraph.cmd'));
  const specBlock = (() => {
    const spec = fs.readFileSync(path.join(REPO, 'docs', 'spec.md'), 'utf8');
    const at = spec.indexOf('**`bin\\halugraph.cmd`**');
    expect(at, 'the spec names bin\\halugraph.cmd').toBeGreaterThan(0);
    const start = spec.indexOf('```bat\n', at) + '```bat\n'.length;
    return spec.slice(start, spec.indexOf('\n```', start)).split('\n');
  })();

  it('is the spec’s block, line for line, every line ended by CRLF', () => {
    const text = file.toString('latin1');
    expect(text.endsWith('\r\n')).toBe(true);
    expect(text.replace(/\r\n/g, '').includes('\n')).toBe(false);
    expect(text.slice(0, -2).split('\r\n')).toEqual(specBlock);
  });

  it('is ASCII; its three texts are cmdEchoText of nodeNeededCli, uninstallInTerminal and uninstallBackground', () => {
    expect(/^[\x0d\x0a\x20-\x7e]*$/.test(file.toString('latin1'))).toBe(true);
    const lines = file.toString('latin1').split('\r\n');
    expect(lines.find((l) => l.startsWith('where node'))).toContain(`(echo ${cmdEchoText(DESKTOP_TEXT.nodeNeededCli)} 1>&2& exit /b 1)`);
    expect(lines.find((l) => l.includes('TERM_PROGRAM'))).toContain(`(echo ${cmdEchoText(DESKTOP_TEXT.uninstallInTerminal)} 1>&2& exit /b 1)`);
    expect(lines.find((l) => l.includes('"--yes"'))).toContain(`(echo ${cmdEchoText(DESKTOP_TEXT.uninstallBackground)}& "%HLG_B%\\uninstall.exe" /S& exit /b)`);
  });

  it('every path that runs Node ends on the line that runs it, and uninstall --yes is uninstall.exe /S (after saying it goes on in the background, C-F9)', () => {
    const lines = file.toString('latin1').split('\r\n');
    const nodeLine = lines.find((l) => /^node /.test(l))!;
    expect(nodeLine.endsWith('%* & exit /b')).toBe(true);
    expect(lines.find((l) => l.includes('"--yes"'))).toContain('"%HLG_B%\\uninstall.exe" /S& exit /b)');
  });

  it('cmd.exe never looks for where / node in the current folder (S-SEC-7: a node.cmd in a project folder must not run)', () => {
    const lines = file.toString('latin1').split('\r\n');
    const at = lines.indexOf('set "NoDefaultCurrentDirectoryInExePath=1"');
    expect(at).toBeGreaterThan(lines.indexOf('setlocal'));
    expect(at).toBeLessThan(lines.findIndex((l) => l.startsWith('where node')));
    expect(lines.indexOf('setlocal')).toBeGreaterThan(-1);
  });
});

// ================================================================================================ bin/halugraph (Git Bash)

/** dash, bash --posix and busybox sh where present, by absolute path (the tests run them with a PATH of fakes). */
function shells(): { name: string; argv: string[] }[] {
  const out: { name: string; argv: string[] }[] = [];
  const where = (cmd: string) => {
    const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const dash = where('dash');
  const bash = where('bash');
  const busybox = where('busybox');
  if (dash) out.push({ name: 'dash', argv: [dash] });
  if (bash) out.push({ name: 'bash --posix', argv: [bash, '--posix'] });
  if (busybox) out.push({ name: 'busybox sh', argv: [busybox, 'sh'] });
  return out;
}

describe.skipIf(isWindows)('bin/halugraph, the Git Bash command (spec §14.3; run here under POSIX shells — Git Bash itself on real Windows below)', () => {
  const script = path.join(WINDOWS_DIR, 'halugraph');
  const text = fs.readFileSync(script, 'utf8');
  const found = shells();
  let root = '';
  let base = '';
  let tools = '';
  let fake = '';
  const record = () => path.join(root, 'record');

  beforeAll(() => {
    root = fs.realpathSync(tempDir('hlg-gitbash-'));
    base = path.join(root, 'Local Ü $x', 'halugraph');
    fs.mkdirSync(path.join(base, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(base, 'versions', RELEASE, 'bin'), { recursive: true });
    fs.copyFileSync(script, path.join(base, 'bin', 'halugraph'));
    fs.chmodSync(path.join(base, 'bin', 'halugraph'), 0o755);
    fs.writeFileSync(path.join(base, 'versions', RELEASE, 'bin', 'halugraph.js'), '');
    fs.writeFileSync(path.join(base, 'current'), `${RELEASE}\n`);
    // the uninstaller and node: record their arguments (NUL-separated) and two variables
    const recorder = `#!/bin/sh\n{ printf '%s\\0' "$(basename "$0")" "$@"; printf 'NOCONV=%s\\0EXCL=%s\\0' "\${MSYS_NO_PATHCONV-unset}" "\${MSYS2_ARG_CONV_EXCL-unset}"; } > "${root}/record"\nexit "\${FAKE_EXIT:-0}"\n`;
    fs.writeFileSync(path.join(base, 'uninstall.exe'), recorder, { mode: 0o755 });
    tools = path.join(root, 'tools');
    fake = path.join(root, 'fake');
    fs.mkdirSync(tools);
    fs.mkdirSync(fake);
    for (const t of ['tr', 'dirname', 'basename', 'cat']) {
      const real = spawnSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim();
      fs.symlinkSync(real, path.join(tools, t));
    }
    fs.writeFileSync(path.join(fake, 'node'), recorder, { mode: 0o755 });
  });

  const run = (shell: string[], args: string[], env: Record<string, string> = {}, withNode = true) => {
    fs.rmSync(record(), { force: true });
    const r = spawnSync(shell[0], [...shell.slice(1), path.join(base, 'bin', 'halugraph'), ...args], {
      encoding: 'utf8',
      env: { PATH: withNode ? `${fake}:${tools}` : tools, HOME: root, ...env },
    });
    const rec = fs.existsSync(record()) ? fs.readFileSync(record(), 'utf8').split('\0').slice(0, -1) : null;
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, rec };
  };

  it('is sh with LF line ends, executable, and passes sh -n (and shellcheck when present)', () => {
    expect(text.startsWith('#!/bin/sh\n')).toBe(true);
    expect(text.includes('\r')).toBe(false);
    expect(fs.statSync(script).mode & 0o111).not.toBe(0);
    for (const s of found) expect(spawnSync(s.argv[0], [...s.argv.slice(1), '-n', script]).status, s.name).toBe(0);
    if (spawnSync('sh', ['-c', 'command -v shellcheck']).status === 0) expect(spawnSync('shellcheck', ['-s', 'sh', script], { encoding: 'utf8' }).stdout).toBe('');
  });

  it('its texts are DESKTOP_TEXT’s nodeNeededCli, uninstallInTerminal and uninstallBackground (UTF-8: Git Bash prints them as they are)', () => {
    expect(text).toContain(`'${DESKTOP_TEXT.nodeNeededCli}'`);
    expect(text).toContain(`'${DESKTOP_TEXT.uninstallInTerminal}'`);
    expect(text).toContain(`'${DESKTOP_TEXT.uninstallBackground}'`);
  });

  for (const s of shells()) {
    describe(s.name, () => {
      it('runs node on versions/<current>/bin/halugraph.js with every argument as it is, and exits with node’s code', () => {
        const args = ['plain', 'with space', '', `qu'o"te`, '$HOME', '`x`', 'ü日本', '--desktop'];
        const r = run(s.argv, args, { FAKE_EXIT: '7' });
        expect(r.status).toBe(7);
        expect(r.rec).toEqual(['node', path.join(base, 'versions', RELEASE, 'bin', 'halugraph.js'), ...args, 'NOCONV=unset', 'EXCL=unset']);
      });

      it('reads current with or without a CR before its LF', () => {
        fs.writeFileSync(path.join(base, 'current'), `${RELEASE}\r\n`);
        try {
          expect(run(s.argv, ['x']).rec?.[1]).toBe(path.join(base, 'versions', RELEASE, 'bin', 'halugraph.js'));
        } finally {
          fs.writeFileSync(path.join(base, 'current'), `${RELEASE}\n`);
        }
      });

      it('without Node: nodeNeededCli on stderr, exit 1', () => {
        const r = run(s.argv, ['x'], {}, false);
        expect(r.status).toBe(1);
        expect(r.stderr).toBe(`${DESKTOP_TEXT.nodeNeededCli}\n`);
        expect(r.rec).toBeNull();
      });

      it('uninstall works without Node: uninstall.exe with no argument conversion; --yes is /S', () => {
        const ask = run(s.argv, ['uninstall'], {}, false);
        expect(ask.status).toBe(0);
        expect(ask.rec).toEqual(['uninstall.exe', 'NOCONV=1', 'EXCL=*']);
        expect(ask.stdout).toBe('');
        const yes = run(s.argv, ['uninstall', '--yes'], {}, false);
        expect(yes.rec).toEqual(['uninstall.exe', '/S', 'NOCONV=1', 'EXCL=*']);
        expect(yes.stdout).toBe(`${DESKTOP_TEXT.uninstallBackground}\n`);
      });

      it('inside halugraph’s own terminal uninstall is refused (uninstallInTerminal, exit 1) and nothing runs', () => {
        const r = run(s.argv, ['uninstall', '--yes'], { TERM_PROGRAM: 'halugraph' });
        expect(r.status).toBe(1);
        expect(r.stderr).toBe(`${DESKTOP_TEXT.uninstallInTerminal}\n`);
        expect(r.rec).toBeNull();
        expect(run(s.argv, ['x'], { TERM_PROGRAM: 'halugraph' }).rec?.[0]).toBe('node');
      });
    });
  }
});

// ================================================================================================ toolchain.json

describe('packaging/toolchain.json (spec §14.9 Tools)', () => {
  it('pins zig 0.17.0 with its tarball’s name, URL and SHA-256, and makensis 3.08 or newer', () => {
    expect(TOOLCHAIN.zig.version).toBe('0.17.0');
    expect(TOOLCHAIN.zig.tarball).toBe(`zig-x86_64-linux-${TOOLCHAIN.zig.version}.tar.xz`);
    expect(TOOLCHAIN.zig.url).toBe(`https://ziglang.org/download/${TOOLCHAIN.zig.version}/${TOOLCHAIN.zig.tarball}`);
    expect(TOOLCHAIN.zig.sha256).toBe('1cbe9df9f27e6b78d14ccbca43b6703a404ef79ef1c463de901d7f088d4e2026');
    expect(TOOLCHAIN.makensis.minimum).toBe('3.08');
  });

  it('the spec names the same URL', () => {
    expect(fs.readFileSync(path.join(REPO, 'docs', 'spec.md'), 'utf8')).toContain(TOOLCHAIN.zig.url);
  });
});

// ================================================================================================ halugraph.exe (zig)

/** Builds halugraph.exe with the spec's command in a fresh folder (the icon and the .rc copy side by side). */
function buildLauncher(extra: string[] = [], rcText?: string, ico: Buffer = tinyIco()): { exe: string; bytes: Buffer; dir: string } {
  const dir = tempDir('hlg-launcher-');
  const rc = prepareLauncherBuild(dir, ico);
  if (rcText !== undefined) fs.writeFileSync(rc, rcText);
  const exe = path.join(dir, 'halugraph.exe');
  const args = launcherBuildArgs(rc, exe);
  runZig(zig.zig as string, [...args.slice(0, -2), ...extra, ...args.slice(-2)], dir);
  return { exe, bytes: fs.readFileSync(exe), dir };
}

describe.skipIf(!zig.zig)(`halugraph.exe built with zig (spec §14.9 step 5)${zigTitle}`, () => {
  let built: { exe: string; bytes: Buffer; dir: string };
  beforeAll(() => {
    built = buildLauncher();
  }, 600_000);

  it(`passes checkLauncher: PE32+ x86-64, the GUI subsystem, Windows’ DLLs only, COMCTL32 TaskDialogIndirect, one RT_MANIFEST (Common-Controls 6.0, asInvoker, PerMonitorV2), icon, version, ≤ ${PACKAGE_BUDGETS.launcher} bytes`, () => {
    expect(checkLauncher(built.bytes, { budget: PACKAGE_BUDGETS.launcher })).toEqual([]);
    expect(built.bytes.length).toBeLessThanOrEqual(128 * 1024);
  });

  it('imports what each mode needs, from Windows’ own DLLs (the Universal CRT is part of Windows 10)', () => {
    const pe = readPe(built.bytes);
    const dlls = pe.imports.map((i) => i.dll.toLowerCase());
    for (const dll of ['kernel32.dll', 'user32.dll', 'advapi32.dll', 'shell32.dll', 'ole32.dll', 'comctl32.dll', 'version.dll']) expect(dlls, dll).toContain(dll);
    for (const dll of dlls) expect(isSystemDll(dll), dll).toBe(true);
    const fns = new Set(pe.imports.flatMap((i) => i.functions));
    for (const fn of ['CreateProcessW', 'RegGetValueW', 'RegSetValueExW', 'SendMessageTimeoutW', 'CompareStringOrdinal', 'GetFileVersionInfoW', 'VerQueryValueW', 'CoCreateInstance', 'SHCreateItemFromParsingName', 'CommandLineToArgvW', 'AllowSetForegroundWindow', 'AssignProcessToJobObject', 'MoveFileExW']) {
      expect(fns, fn).toContain(fn);
    }
  });

  it('two builds are byte for byte the same (no timestamp: zig writes a fixed TimeDateStamp)', () => {
    const again = buildLauncher();
    expect(again.bytes.equals(built.bytes)).toBe(true);
  }, 600_000);

  it('builds without a warning (-Wall -Wextra -Werror)', () => {
    expect(() => buildLauncher(['-Wall', '-Wextra', '-Werror'])).not.toThrow();
  }, 600_000);

  it('carries the manifest as plain ASCII XML without a comment, and its version strings', () => {
    const pe = readPe(built.bytes);
    const manifest = manifestOf(pe)!;
    expect(manifest).toBe(fs.readFileSync(path.join(WINDOWS_DIR, 'launcher.manifest'), 'utf8'));
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(manifest)).toBe(true);
    expect(manifest).not.toContain('<!--');
    expect(manifest).toContain('publicKeyToken="6595b64144ccf1df"');
    expect(versionStrings(pe)).toMatchObject({ ProductName: 'halugraph', OriginalFilename: 'halugraph.exe', FileDescription: 'halugraph' });
  });

  it('holds texts.h’s words as UTF-16 (the dialogs show them)', () => {
    for (const key of ['nodeMissingTitle', 'nodeMissingText', 'nodeTooOldText', 'nodeLink', 'installDamaged'] as const) {
      expect(built.bytes.includes(u16(DESKTOP_TEXT[key])), key).toBe(true);
    }
    expect(built.bytes.includes(u16('https://nodejs.org/en/download'))).toBe(true);
  });

  it('needs halugraph.ico beside the .rc: without it the build fails naming it', () => {
    const dir = tempDir('hlg-noicon-');
    const rc = prepareLauncherBuild(dir, tinyIco());
    fs.rmSync(path.join(dir, 'halugraph.ico'));
    const r = spawnSync(zig.zig as string, launcherBuildArgs(rc, path.join(dir, 'x.exe')), { cwd: dir, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toContain('halugraph.ico');
  });

  it('takes the icon beside the .rc, also when an earlier build in another folder used another icon (zig’s cache tracks it there)', () => {
    const icon = (argb: number) => {
      const ico = tinyIco();
      for (let at = 22 + 40; at < 22 + 40 + 16 * 16 * 4; at += 4) ico.writeUInt32LE(argb, at);
      return ico;
    };
    const pixels = (argb: number) => {
      const b = Buffer.alloc(16 * 4);
      for (let i = 0; i < 16; i++) b.writeUInt32LE(argb, i * 4);
      return b;
    };
    const red = buildLauncher([], undefined, icon(0xffff0000)).bytes;
    const green = buildLauncher([], undefined, icon(0xff00ff00)).bytes;
    expect(red.includes(pixels(0xffff0000))).toBe(true);
    expect(green.includes(pixels(0xff00ff00))).toBe(true);
    expect(green.includes(pixels(0xffff0000))).toBe(false);
  }, 600_000);

  it('checkLauncher notices what is wrong: no manifest, the console subsystem, over budget, not a PE', () => {
    const bare = buildLauncher([], '1 ICON "halugraph.ico"\n');
    expect(checkLauncher(bare.bytes)).toEqual(expect.arrayContaining(['0 RT_MANIFEST resources, not 1', 'the manifest does not depend on Microsoft.Windows.Common-Controls 6.0.0.0', 'the manifest does not request asInvoker', 'no version resource']));
    const console = Buffer.from(built.bytes);
    const pe = console.readUInt32LE(0x3c);
    console.writeUInt16LE(3, pe + 24 + 68);
    expect(checkLauncher(console)).toEqual(['subsystem 3, not the GUI subsystem (2)']);
    expect(checkLauncher(built.bytes, { budget: 1000 })[0]).toMatch(/over its budget of 1000/);
    expect(checkLauncher(Buffer.from('MZ not really'))[0]).toMatch(/not a PE file/);
  }, 600_000);

  it('probe.c (test-only) builds as a console program importing Windows’ DLLs only', () => {
    const out = path.join(tempDir('hlg-probe-'), 'probe.exe');
    runZig(zig.zig as string, ['cc', '-target', 'x86_64-windows-gnu', '-Os', '-s', '-municode', '-Wall', '-Wextra', '-Werror', path.join(WINDOWS_DIR, 'probe.c'), '-o', out], path.dirname(out));
    const pe = readPe(fs.readFileSync(out));
    expect(pe.subsystem).toBe(3);
    for (const i of pe.imports) expect(isSystemDll(i.dll), i.dll).toBe(true);
  }, 600_000);
});

// ================================================================================================ the installer (makensis)

/** A tiny fake Windows payload (spec §14.1) with the desktop files. */
function fakePayload(exe: Buffer): string {
  const p = tempDir('hlg-payload-');
  const files: Record<string, string | Buffer> = {
    'bin/halugraph.js': "if (process.argv.includes('--version')) console.log('0.0.0-test');\n",
    'bin/halugraph.cmd': '@echo off\r\n',
    'dist/server/cli.mjs': '',
    'dist/ui/index.html': '<!doctype html>',
    'dist/build-info.json': '{"version":"0.1.0","commit":"abc1234","dirty":false}',
    'templates/project/AGENTS.md': '# AGENTS\n',
    'templates/project/tools/cmd/halugraph-client': '#!/bin/sh\n',
    'package.json': '{"name":"halugraph","version":"0.1.0","type":"module","private":true,"license":"MIT"}',
    LICENSE: 'MIT\n',
    'THIRD_PARTY_NOTICES.txt': 'none\n',
    'desktop/release.json': JSON.stringify({ release: RELEASE, seq: 1, channel: 'test' }),
    'desktop/halugraph.exe': exe,
    'desktop/halugraph.ico': tinyIco(),
    'desktop/halugraph.cmd': fs.readFileSync(path.join(WINDOWS_DIR, 'halugraph.cmd')),
    'desktop/halugraph': fs.readFileSync(path.join(WINDOWS_DIR, 'halugraph')),
  };
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.join(p, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(p, rel), body);
  }
  return p;
}

function compileInstaller(payload: string, opts: { plain?: boolean; release?: string } = {}) {
  const dir = tempDir('hlg-nsis-');
  const requirements = path.join(dir, 'requirements.nsh');
  fs.writeFileSync(requirements, renderRequirementsNsh({ release: opts.release ?? RELEASE, origin: DOWNLOAD_ORIGIN }));
  const out = path.join(dir, `halugraph-${opts.release ?? RELEASE}-windows-setup.exe`);
  const args = ['-V2', '-INPUTCHARSET', 'UTF8', `-DHLG_REQUIREMENTS=${requirements}`, `-DHLG_PAYLOAD=${payload}`, `-DHLG_OUTFILE=${out}`];
  if (opts.plain) args.push('-DHLG_NO_COMPRESS');
  const r = spawnSync(makensis.makensis as string, [...args, path.join(WINDOWS_DIR, 'installer.nsi')], { encoding: 'utf8', timeout: 300_000 });
  return { status: r.status, output: `${r.stdout}${r.stderr}`, out };
}

describe.skipIf(!makensis.makensis)(`the installer, compiled by makensis from a tiny fake payload (spec §14.9 step 7)${nsisTitle}`, () => {
  let exe: Buffer;
  let payload = '';
  beforeAll(() => {
    exe = zig.zig ? buildLauncher().bytes : Buffer.from('MZ fake launcher: zig is not here');
    payload = fakePayload(exe);
  }, 600_000);

  it(`compiles, is a GUI program, and stays within ${PACKAGE_BUDGETS['windows-setup']} bytes; the only warning is NSIS’s about a name ending in setup.exe`, () => {
    const r = compileInstaller(payload);
    expect(r.status, r.output).toBe(0);
    const bytes = fs.readFileSync(r.out);
    expect(bytes.length).toBeLessThanOrEqual(PACKAGE_BUDGETS['windows-setup']);
    expect(readPe(bytes).subsystem).toBe(2);
    const warnings = [...r.output.matchAll(/^\s*(\d+): (.*)$/gm)].map((m) => m[1]);
    expect(warnings.filter((w) => w !== '9000')).toEqual([]);
  });

  it('holds the words of §14.4, the rows, the links, the release and its keys (a stored build, so the strings can be read)', () => {
    const r = compileInstaller(payload, { plain: true });
    expect(r.status, r.output).toBe(0);
    const bytes = fs.readFileSync(r.out);
    const has = (s: string) => bytes.includes(u16(s));
    for (const key of INSTALLER_TEXT_KEYS) expect(has(DESKTOP_TEXT[key as keyof typeof DESKTOP_TEXT]), key).toBe(true);
    for (const dep of DESKTOP_DEPENDENCIES) expect(has(dependencyLink(dep, 'windows')), dep.id).toBe(true);
    for (const s of ['Node.js 22 or newer', 'Python 3.8 or newer', 'an AI agent', `halugraph ${RELEASE}`, 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\halugraph', 'Software\\halugraph-test\\', '/TEST-ROOT=', '/CHECKS=', '/SOURCE=', '--check-deps', '--install-json', '--lnk-target', '--run-node', 'halugraph-cleanup', 'QuietUninstallString', 'URLInfoAbout', 'halugraph: left running ']) {
      expect(has(s), s).toBe(true);
    }
    // the payload went in whole, files without an extension too
    expect(r.output).not.toMatch(/error/i);
  });

  it('takes the whole payload (makensis lists every file, extensionless ones too)', () => {
    const dir = tempDir('hlg-nsis-v4-');
    const requirements = path.join(dir, 'requirements.nsh');
    fs.writeFileSync(requirements, renderRequirementsNsh({ release: RELEASE, origin: DOWNLOAD_ORIGIN }));
    const r = spawnSync(makensis.makensis as string, ['-V4', '-INPUTCHARSET', 'UTF8', `-DHLG_REQUIREMENTS=${requirements}`, `-DHLG_PAYLOAD=${payload}`, `-DHLG_OUTFILE=${path.join(dir, 'x-setup.exe')}`, '-DHLG_NO_COMPRESS', path.join(WINDOWS_DIR, 'installer.nsi')], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    for (const name of ['halugraph.js', 'cli.mjs', 'index.html', 'AGENTS.md', 'halugraph-client', 'release.json', 'halugraph.exe', 'halugraph.ico', 'halugraph.cmd', '"halugraph"', 'LICENSE', 'THIRD_PARTY_NOTICES.txt', 'package.json', 'build-info.json']) {
      expect(r.stdout, name).toMatch(new RegExp(`File: "?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/^\\?"|\\?"$/g, '')}"? `));
    }
  });

  it('stops with the missing define named when the build command lacks one', () => {
    const r = spawnSync(makensis.makensis as string, ['-V2', '-INPUTCHARSET', 'UTF8', path.join(WINDOWS_DIR, 'installer.nsi')], { encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toContain('pass -DHLG_REQUIREMENTS=');
  });
});

// ================================================================================================ real Windows

/**
 * Real Windows only: `node scripts/win-test.mjs --key installers-wp6 -- npx vitest run packaging/windows.test.ts`.
 * Needs zig 0.17.0 and makensis on that machine (HALUGRAPH_ZIG / HALUGRAPH_MAKENSIS), or skips naming them.
 * Every system change goes to HKCU\Software\halugraph-test\<run key>\… and temp folders; the real uninstall key, PATH,
 * RunOnce and %USERPROFILE%\.halugraph are read before and compared after.
 */
const WINDOWS_REASON = 'real Windows only — skipped here: no Windows machine is reachable from this one (spec §14.10); the owner’s manual check of a wip build covers it';
const runKey = `wp6-${process.pid}-${Date.now().toString(36)}`;

function reg(args: string[]): { status: number | null; stdout: string } {
  const r = spawnSync('reg.exe', args, { encoding: 'utf8', windowsHide: true });
  return { status: r.status, stdout: r.stdout };
}
function realKeysSnapshot(): string {
  const parts = [
    reg(['query', 'HKCU\\Environment', '/v', 'Path']).stdout,
    reg(['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\halugraph', '/s']).stdout,
    reg(['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce']).stdout,
  ];
  const home = path.join(os.homedir(), '.halugraph');
  parts.push(fs.existsSync(home) ? JSON.stringify(fs.readdirSync(home, { recursive: true }).sort()) : 'no .halugraph');
  return parts.join('\n---\n');
}

describe.runIf(isWindows)(`real Windows: halugraph.exe and the installer (${WINDOWS_REASON})`, () => {
  let dir = '';
  let launcher = '';
  let probe = '';
  let snapshot = '';
  const testKey = `HKCU\\Software\\halugraph-test\\${runKey}`;

  beforeAll(() => {
    if (!zig.zig) throw new Error(`these tests need ${zig.why}`);
    snapshot = realKeysSnapshot();
    const built = buildLauncher();
    dir = built.dir;
    launcher = built.exe;
    probe = path.join(dir, 'probe.exe');
    runZig(zig.zig, ['cc', '-target', 'x86_64-windows-gnu', '-Os', '-s', '-municode', path.join(WINDOWS_DIR, 'probe.c'), '-o', probe], dir);
  }, 600_000);

  afterAll(() => {
    reg(['delete', testKey, '/f']);
    if (snapshot) expect(realKeysSnapshot()).toBe(snapshot);
  });

  const hlg = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(launcher, args, { encoding: 'utf8', windowsHide: true, env: { ...process.env, HALUGRAPH_NO_UPDATE: '1', ...env } });

  it('--install-json set / get on a unicode path: UTF-8 without BOM, UTF-16LE answers, the exit codes', () => {
    const file = path.join(tempDir('hlg-ij-'), 'ü 日本', 'install.json');
    fs.mkdirSync(path.dirname(file));
    expect(hlg(['--install-json', file, 'set', 'schema', '1', 'home', 'C:\\Users\\Jürgen\\.halugraph', 'autoUpdate', 'true']).status).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(`${JSON.stringify({ schema: 1, home: 'C:\\Users\\Jürgen\\.halugraph', autoUpdate: true }, null, 2)}\n`);
    const out = path.join(path.dirname(file), 'v.txt');
    expect(hlg(['--install-json', file, 'get', 'home', out]).status).toBe(0);
    expect(fs.readFileSync(out).equals(u16('C:\\Users\\Jürgen\\.halugraph'))).toBe(true);
    expect(hlg(['--install-json', file, 'get', 'nope', out]).status).toBe(1);
    fs.writeFileSync(file, '[1]');
    expect(hlg(['--install-json', file, 'get', 'home', out]).status).toBe(2);
    expect(hlg(['--install-json', file, 'set', 'autoUpdate', 'maybe']).status).toBe(2);
  });

  it('--path add / remove on a test key: REG_EXPAND_SZ kept, idempotent, ignores case and a trailing \\, a 4000-character PATH survives, remove takes only ours', () => {
    const key = `${testKey}\\Environment`;
    const long = Array.from({ length: 200 }, (_, i) => `%USERPROFILE%\\tools\\folder-${String(i).padStart(4, '0')}`).join(';');
    expect(reg(['add', key, '/v', 'Path', '/t', 'REG_EXPAND_SZ', '/d', long, '/f']).status).toBe(0);
    const bin = path.join(tempDir('hlg-path-'), 'Prögrams', 'halugraph', 'bin');
    expect(hlg(['--path', 'add', bin, '--key', key]).status).toBe(0);
    const q = reg(['query', key, '/v', 'Path']).stdout;
    expect(q).toContain('REG_EXPAND_SZ');
    expect(q).toContain(`${long};${bin}`);
    expect(hlg(['--path', 'add', `${bin.toUpperCase()}\\`, '--key', key]).status).toBe(0);
    expect(reg(['query', key, '/v', 'Path']).stdout).toBe(q);
    expect(hlg(['--path', 'remove', bin, '--key', key]).status).toBe(0);
    expect(reg(['query', key, '/v', 'Path']).stdout).toContain(`${long}\r\n`);
  });

  it('--lnk-target reads a shortcut made by WScript.Shell (UTF-8 + LF; --out as UTF-16LE); not a shortcut → 1', () => {
    const d = tempDir('hlg-lnk-');
    const target = path.join(d, 'tärget ü', 'halugraph.exe');
    fs.mkdirSync(path.dirname(target));
    fs.copyFileSync(launcher, target);
    const lnk = path.join(d, 'halugraph.lnk');
    const ps = `$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:HLG_LNK); $s.TargetPath = $env:HLG_TARGET; $s.Save()`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { env: { ...process.env, HLG_LNK: lnk, HLG_TARGET: target }, windowsHide: true });
    expect(hlg(['--lnk-target', lnk]).stdout).toBe(`${target}\n`);
    const out = path.join(d, 'out.txt');
    expect(hlg(['--lnk-target', lnk, '--out', out]).status).toBe(0);
    expect(fs.readFileSync(out).equals(u16(target))).toBe(true);
    expect(hlg(['--lnk-target', target]).status).toBe(1);
  });

  it('--check-deps with a 4000-character PATH in a test key and fake node.cmd / git.cmd / py.cmd / claude.cmd', () => {
    const fakes = tempDir('hlg-deps-');
    fs.writeFileSync(path.join(fakes, 'node.cmd'), '@echo v22.20.0\r\n');
    fs.writeFileSync(path.join(fakes, 'git.cmd'), '@echo git version 2.44.0.windows.1\r\n');
    fs.writeFileSync(path.join(fakes, 'py.cmd'), '@echo 3.12.3\r\n@exit /b 0\r\n');
    fs.writeFileSync(path.join(fakes, 'claude.cmd'), '@echo 2.1.0\r\n');
    const key = `${testKey}\\Deps`;
    const long = Array.from({ length: 200 }, (_, i) => `C:\\nowhere\\folder-${String(i).padStart(4, '0')}`).join(';');
    reg(['add', key, '/v', 'MachinePath', '/t', 'REG_SZ', '/d', '', '/f']);
    reg(['add', key, '/v', 'Path', '/t', 'REG_EXPAND_SZ', '/d', `${long};${fakes}`, '/f']);
    const file = path.join(fakes, 'checks.txt');
    expect(hlg(['--check-deps', file], { HALUGRAPH_TEST_PATH_KEY: key }).status).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe('node ok 22.20.0\ngit ok 2.44.0\npython ok 3.12.3\nagent ok claude\n');
    fs.writeFileSync(path.join(fakes, 'node.cmd'), '@echo v20.11.1\r\n');
    expect(hlg(['--check-deps', file], { HALUGRAPH_TEST_PATH_KEY: key }).status).toBe(0);
    expect(fs.readFileSync(file, 'utf8').split('\n')[0]).toBe('node old 20.11.1');
    reg(['add', key, '/v', 'Path', '/t', 'REG_SZ', '/d', long, '/f']);
    expect(hlg(['--check-deps', file], { HALUGRAPH_TEST_PATH_KEY: key }).status).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe('node missing\ngit missing\npython missing\nagent missing\n');
  });

  /** Starts halugraph.exe in a mode, answers its dialog with probe.exe (scoped to its process tree), returns its result. */
  async function dialog(args: string[], title: string, action: string): Promise<{ code: number | null; stdout: string }> {
    const child = spawn(launcher, args, { windowsHide: false, env: { ...process.env, HALUGRAPH_NO_UPDATE: '1' } });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    const pressed = spawnSync(probe, ['press', String(child.pid), title, action, '30000'], { encoding: 'utf8' });
    expect(pressed.status, `probe press ${title}`).toBe(0);
    const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
    return { code, stdout };
  }

  it('--confirm: yes 0, no 1; --message: OK 0, the link 3 (titles carry the run key)', async () => {
    const t = `confirm ${runKey}`;
    expect((await dialog(['--confirm', '--title', t, '--text', 'x', '--yes', 'Y', '--no', 'N'], t, 'task:6')).code).toBe(0);
    expect((await dialog(['--confirm', '--title', t, '--text', 'x', '--yes', 'Y', '--no', 'N'], t, 'task:7')).code).toBe(1);
    expect((await dialog(['--message', '--title', t, '--text', 'x', '--link', 'L'], t, 'task:1')).code).toBe(0);
    expect((await dialog(['--message', '--title', t, '--text', 'x', '--link', 'L'], t, 'task:1003')).code).toBe(3);
  });

  it('--pick-folder with a unicode start folder: OK prints it as UTF-8 + LF (read before the exit); Cancel → 1, nothing printed', async () => {
    const start = path.join(tempDir('hlg-pick-'), 'pick ü日本');
    fs.mkdirSync(start);
    const t = `pick ${runKey}`;
    const ok = await dialog(['--pick-folder', '--title', t, '--start', start], t, 'command:1');
    expect(ok).toEqual({ code: 0, stdout: `${start}\n` });
    const cancel = await dialog(['--pick-folder', '--title', t, '--start', start], t, 'command:2');
    expect(cancel).toEqual({ code: 1, stdout: '' });
  });

  it('a start without Node: the message (answered by its title within the started tree), exit 1', async () => {
    const empty = tempDir('hlg-nonode-');
    const key = `${testKey}\\NoNode`;
    reg(['add', key, '/v', 'Path', '/t', 'REG_SZ', '/d', empty, '/f']);
    const child = spawn(launcher, [], { env: { ...process.env, PATH: `${process.env.SystemRoot}\\System32`, ProgramFiles: empty, HALUGRAPH_TEST_PATH_KEY: key, HALUGRAPH_HOME: path.join(empty, 'home'), HALUGRAPH_NO_UPDATE: '1' } });
    expect(spawnSync(probe, ['press', String(child.pid), DESKTOP_TEXT.nodeMissingTitle, 'task:1', '30000']).status).toBe(0);
    expect(await new Promise((resolve) => child.on('exit', resolve))).toBe(1);
  });

  it('a desktop start: node <B>\\versions\\<R>\\bin\\halugraph.js --desktop <args>, hidden, from %USERPROFILE%, logged; no window in the tree; exits at once', async () => {
    const world = tempDir('hlg-start-');
    const base = path.join(world, 'B ü');
    const home = path.join(world, 'home');
    const profile = path.join(world, 'profile');
    fs.mkdirSync(profile);
    fs.mkdirSync(path.join(base, 'versions', RELEASE, 'bin'), { recursive: true });
    fs.copyFileSync(launcher, path.join(base, 'halugraph.exe'));
    fs.writeFileSync(path.join(base, 'current'), `${RELEASE}\n`);
    const seen = path.join(world, 'seen.json');
    const release = path.join(world, 'release');
    fs.writeFileSync(
      path.join(base, 'versions', RELEASE, 'bin', 'halugraph.js'),
      `const fs = require('fs');\nfs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), launcher: process.env.HALUGRAPH_LAUNCHER, pid: process.pid }));\nconsole.log('hello from node');\nconst t = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(t); } }, 50);\n`,
    );
    const r = spawnSync(path.join(base, 'halugraph.exe'), ['C:\\a b', 'ü'], { env: { ...process.env, USERPROFILE: profile, HALUGRAPH_HOME: home, HALUGRAPH_NO_UPDATE: '1', PATH: `${path.dirname(process.execPath)};${process.env.SystemRoot}\\System32` } });
    expect(r.status).toBe(0);
    while (!fs.existsSync(seen)) await new Promise((res) => setTimeout(res, 50));
    const s = JSON.parse(fs.readFileSync(seen, 'utf8'));
    expect(s.argv).toEqual(['--desktop', 'C:\\a b', 'ü']);
    expect(fs.realpathSync(s.cwd)).toBe(fs.realpathSync(profile));
    expect(s.launcher).toBe(path.join(base, 'halugraph.exe'));
    expect(spawnSync(probe, ['windows', String(s.pid)], { encoding: 'utf8' }).stdout).toBe('');
    fs.writeFileSync(release, '');
    const log = path.join(home, 'desktop', 'logs', desktopLogName(new Date()));
    while (!fs.existsSync(log) || !fs.readFileSync(log, 'utf8').includes('hello from node')) await new Promise((res) => setTimeout(res, 50));
  });

  it('Node only in %ProgramFiles%\\nodejs (the PATH and the registry PATH have none): found there, and its folder appended to the child’s PATH', async () => {
    const world = tempDir('hlg-pf-');
    const pf = path.join(world, 'Program Files');
    fs.mkdirSync(path.join(pf, 'nodejs'), { recursive: true });
    fs.linkSync(process.execPath, path.join(pf, 'nodejs', 'node.exe'));
    const base = path.join(world, 'B');
    fs.mkdirSync(path.join(base, 'versions', RELEASE, 'bin'), { recursive: true });
    fs.copyFileSync(launcher, path.join(base, 'halugraph.exe'));
    fs.writeFileSync(path.join(base, 'current'), `${RELEASE}\n`);
    const seen = path.join(world, 'seen.json');
    fs.writeFileSync(path.join(base, 'versions', RELEASE, 'bin', 'halugraph.js'), `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ node: process.execPath, path: process.env.PATH }));\n`);
    const key = `${testKey}\\NoNodePf`;
    reg(['add', key, '/v', 'Path', '/t', 'REG_SZ', '/d', world, '/f']);
    const sys32 = `${process.env.SystemRoot}\\System32`;
    const r = spawnSync(path.join(base, 'halugraph.exe'), [], { env: { ...process.env, PATH: sys32, ProgramFiles: pf, HALUGRAPH_TEST_PATH_KEY: key, USERPROFILE: world, HALUGRAPH_HOME: path.join(world, 'home'), HALUGRAPH_NO_UPDATE: '1' } });
    expect(r.status).toBe(0);
    while (!fs.existsSync(seen)) await new Promise((res) => setTimeout(res, 50));
    const s = JSON.parse(fs.readFileSync(seen, 'utf8'));
    expect(s.node.toLowerCase()).toBe(path.join(pf, 'nodejs', 'node.exe').toLowerCase());
    expect(s.path).toBe(`${sys32};${path.join(pf, 'nodejs')}`);
  });

  it('Git Bash: bin/halugraph --version runs the installed Node line (MSYS turns the POSIX paths back)', () => {
    const bash = findGitBash(currentShellSystem());
    if (!bash) throw new Error('Git Bash is not installed on this Windows machine (spec §10 needs it)');
    const world = tempDir('hlg-gb-');
    const base = path.join(world, 'B');
    fs.mkdirSync(path.join(base, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(base, 'versions', RELEASE, 'bin'), { recursive: true });
    fs.copyFileSync(path.join(WINDOWS_DIR, 'halugraph'), path.join(base, 'bin', 'halugraph'));
    fs.writeFileSync(path.join(base, 'current'), `${RELEASE}\n`);
    fs.writeFileSync(path.join(base, 'versions', RELEASE, 'bin', 'halugraph.js'), "console.log(process.argv.slice(2).join('|'))\n");
    const r = spawnSync(bash, ['-c', `"$0" --version 'a b'`, path.join(base, 'bin', 'halugraph').replace(/\\/g, '/')], { encoding: 'utf8', env: { ...process.env, PATH: `${path.dirname(process.execPath)};${process.env.PATH}` } });
    expect(r.stdout.trim()).toBe('--version|a b');
  });

  it('bin\\halugraph.cmd replaced while it runs (as the updater does: renamed aside, a new file) still exits with node’s code', async () => {
    const world = tempDir('hlg-cmdswap-');
    const base = path.join(world, 'B');
    fs.mkdirSync(path.join(base, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(base, 'versions', RELEASE, 'bin'), { recursive: true });
    const cmd = path.join(base, 'bin', 'halugraph.cmd');
    fs.copyFileSync(path.join(WINDOWS_DIR, 'halugraph.cmd'), cmd);
    fs.writeFileSync(path.join(base, 'current'), `${RELEASE}\n`);
    const started = path.join(world, 'started');
    const go = path.join(world, 'go');
    fs.writeFileSync(path.join(base, 'versions', RELEASE, 'bin', 'halugraph.js'), `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(started)}, ''); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) { clearInterval(t); process.exit(42); } }, 50);\n`);
    const child = spawn('cmd.exe', ['/d', '/c', cmd], { env: { ...process.env, PATH: `${path.dirname(process.execPath)};${process.env.PATH}` } });
    while (!fs.existsSync(started)) await new Promise((res) => setTimeout(res, 50));
    fs.renameSync(cmd, `${cmd}.old-1`);
    fs.writeFileSync(cmd, `@echo off\r\nrem ${'a much longer replacement line '.repeat(20)}\r\necho WRONG\r\nexit /b 7\r\n`);
    fs.writeFileSync(go, '');
    expect(await new Promise((resolve) => child.on('exit', resolve))).toBe(42);
  });

  describe.skipIf(!makensis.makensis)(`the installer, silent, into a test root${nsisTitle}`, () => {
    let setup = '';
    beforeAll(() => {
      const c = compileInstaller(fakePayload(fs.readFileSync(launcher)));
      expect(c.status, c.output).toBe(0);
      setup = c.out;
    }, 600_000);

    it('installs: files, current, install.json, the shortcuts, the test keys; the commands answer; uninstall /S removes the allow list and keeps a project', () => {
      const root = path.join(tempDir('hlg-root-'), runKey);
      fs.mkdirSync(root);
      const base = path.join(root, 'B');
      const env = { ...process.env, HALUGRAPH_NO_UPDATE: '1', HALUGRAPH_HOME: path.join(root, 'home') };
      // NSIS's own parsing: an option's value quoted after the =, /D= and _?= last and unquoted (verbatim arguments)
      const r = spawnSync(setup, [`/S /TEST-ROOT="${root}" /D=${base}`], { env, windowsVerbatimArguments: true });
      expect(r.status).toBe(0);
      for (const f of ['halugraph.exe', 'halugraph.ico', 'uninstall.exe', 'bin\\halugraph.cmd', 'bin\\halugraph', `versions\\${RELEASE}\\bin\\halugraph.js`]) expect(fs.existsSync(path.join(base, f)), f).toBe(true);
      expect(fs.readFileSync(path.join(base, 'current'), 'utf8')).toBe(`${RELEASE}\n`);
      const leaf = path.basename(root);
      expect(JSON.parse(fs.readFileSync(path.join(base, 'install.json'), 'utf8'))).toEqual({
        schema: 1,
        source: DOWNLOAD_ORIGIN,
        autoUpdate: true,
        installer: 'setup.exe',
        home: path.join(root, 'home'),
        desktopIcon: true,
        uninstallKey: `HKCU\\Software\\halugraph-test\\${leaf}\\Uninstall\\halugraph`,
        pathKey: `HKCU\\Software\\halugraph-test\\${leaf}\\Environment`,
        runOnceKey: `HKCU\\Software\\halugraph-test\\${leaf}\\RunOnce`,
      });
      for (const lnk of [path.join(root, 'StartMenu', 'halugraph.lnk'), path.join(root, 'Desktop', 'halugraph.lnk')]) expect(hlg(['--lnk-target', lnk]).stdout.toLowerCase()).toBe(`${path.join(base, 'halugraph.exe')}\n`.toLowerCase());
      expect(reg(['query', `HKCU\\Software\\halugraph-test\\${leaf}\\Uninstall\\halugraph`, '/v', 'DisplayVersion']).stdout).toContain(RELEASE);
      expect(reg(['query', `HKCU\\Software\\halugraph-test\\${leaf}\\Environment`, '/v', 'Path']).stdout).toContain(path.join(base, 'bin'));
      const cmd = spawnSync('cmd.exe', ['/d', '/c', path.join(base, 'bin', 'halugraph.cmd'), '--version'], { encoding: 'utf8', env });
      expect(cmd.stdout.trim()).toBe('0.0.0-test');
      const ps = spawnSync('powershell.exe', ['-NoProfile', '-Command', `& '${path.join(base, 'bin', 'halugraph.cmd')}' --version`], { encoding: 'utf8', env });
      expect(ps.stdout.trim()).toBe('0.0.0-test');
      // a project saved under versions\ is kept; the rest goes (uninstall in place: _?= runs it without the temp copy)
      fs.mkdirSync(path.join(base, 'versions', RELEASE, 'proj', '.hlg'), { recursive: true });
      const u = spawnSync(path.join(base, 'uninstall.exe'), [`/S /TEST-ROOT="${root}" _?=${base}`], { env, windowsVerbatimArguments: true });
      expect(u.status).toBe(0);
      expect(fs.existsSync(path.join(base, 'versions', RELEASE, 'proj', '.hlg'))).toBe(true);
      for (const f of ['halugraph.exe', 'halugraph.ico', 'current', 'install.json', 'bin']) expect(fs.existsSync(path.join(base, f)), f).toBe(false);
      for (const lnk of ['StartMenu', 'Desktop']) expect(fs.existsSync(path.join(root, lnk, 'halugraph.lnk')), lnk).toBe(false);
      expect(reg(['query', `HKCU\\Software\\halugraph-test\\${leaf}\\Uninstall\\halugraph`]).status).not.toBe(0);
      expect(reg(['query', `HKCU\\Software\\halugraph-test\\${leaf}\\Environment`, '/v', 'Path']).stdout).not.toContain(path.join(base, 'bin'));
      reg(['delete', `HKCU\\Software\\halugraph-test\\${leaf}`, '/f']);
    });

    it('a re-install while halugraph.exe runs renames it aside (halugraph.exe.old-1) and puts the new one in place; a file in use at uninstall → the test RunOnce value and a cleanup script that removes only the allow list', async () => {
      const root = path.join(tempDir('hlg-again-'), `${runKey}-r`);
      fs.mkdirSync(root);
      const base = path.join(root, 'B');
      const leaf = path.basename(root);
      const env = { ...process.env, HALUGRAPH_NO_UPDATE: '1' };
      expect(spawnSync(setup, [`/S /TEST-ROOT="${root}" /D=${base}`], { env, windowsVerbatimArguments: true }).status).toBe(0);
      const title = `running ${runKey}`;
      const running = spawn(path.join(base, 'halugraph.exe'), ['--message', '--title', title, '--text', 'x'], { env });
      expect(spawnSync(probe, ['press', String(running.pid), title, 'wait', '30000']).status).toBe(0); // the dialog is up
      expect(spawnSync(setup, [`/S /TEST-ROOT="${root}" /D=${base}`], { env, windowsVerbatimArguments: true }).status).toBe(0);
      expect(fs.existsSync(path.join(base, 'halugraph.exe.old-1'))).toBe(true);
      expect(fs.readFileSync(path.join(base, 'halugraph.exe')).equals(fs.readFileSync(launcher))).toBe(true);
      // still running at uninstall: halugraph.exe.old-1 is in use
      const u = spawnSync(path.join(base, 'uninstall.exe'), [`/S /TEST-ROOT="${root}" _?=${base}`], { env, windowsVerbatimArguments: true });
      expect(u.status).toBe(0);
      const value = reg(['query', `HKCU\\Software\\halugraph-test\\${leaf}\\RunOnce`, '/v', 'halugraph-cleanup']).stdout;
      const script = /""([^"]+halugraph-cleanup-\d+\.cmd)"/.exec(value)?.[1];
      expect(script, value).toBeTruthy();
      expect(fs.readFileSync(script!, 'latin1')).toContain('del /f /q "halugraph.exe.old-1"');
      spawnSync(probe, ['press', String(running.pid), title, 'task:1', '30000']);
      await new Promise((resolve) => running.on('exit', resolve));
      fs.writeFileSync(path.join(root, 'not ours.txt'), 'kept');
      expect(spawnSync('cmd.exe', ['/d', '/c', script!, base]).status).toBe(0);
      expect(fs.existsSync(path.join(base, 'halugraph.exe.old-1'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'not ours.txt'))).toBe(true);
      expect(fs.existsSync(script!)).toBe(false);
      reg(['delete', `HKCU\\Software\\halugraph-test\\${leaf}`, '/f']);
    });

    it('/D= into a non-empty folder without install.json: exit 2 and nothing written', () => {
      const root = path.join(tempDir('hlg-foreign-'), `${runKey}-f`);
      const base = path.join(root, 'B');
      fs.mkdirSync(base, { recursive: true });
      fs.writeFileSync(path.join(base, 'mine.txt'), 'user file');
      expect(spawnSync(setup, [`/S /TEST-ROOT="${root}" /D=${base}`], { windowsVerbatimArguments: true }).status).toBe(2);
      expect(fs.readdirSync(base)).toEqual(['mine.txt']);
      expect(fs.readdirSync(root)).toEqual(['B']);
      expect(reg(['query', `HKCU\\Software\\halugraph-test\\${path.basename(root)}`]).status).not.toBe(0);
    });

    it('/CHECKS=<file> writes the needs page’s four lines and exits', () => {
      const file = path.join(tempDir('hlg-checks-'), 'checks.txt');
      expect(spawnSync(setup, [`/S /CHECKS="${file}"`], { windowsVerbatimArguments: true }).status).toBe(0);
      expect(fs.readFileSync(file, 'utf8').split('\n').map((l) => l.split(' ')[0])).toEqual(['node', 'git', 'python', 'agent', '']);
    });
  });
});
