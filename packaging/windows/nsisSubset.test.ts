/**
 * nsisSubset.ts, the test-only interpreter that runs installer.nsi's `CheckBase` here (windows.test.ts, C-F8): its
 * NSIS semantics against the rules of NSIS 3's sources (exec.c EW_ASSIGNVAR, util.c myatoi, LogicLib, WordFunc.nsh),
 * and its refusals — anything it does not simulate throws, naming the line.
 */
import { describe, expect, it } from 'vitest';
import { DESKTOP_TEXT, DOWNLOAD_ORIGIN } from '../../src/shared/desktop';
import { nsisDefines, nsisInt, nsisReplaceAll, nsisStrCpy, nsisWordCount, runNsisFunction, type NsisWorld } from './nsisSubset';
import { renderRequirementsNsh } from './render.mjs';

const empty: NsisWorld = { vars: {}, defines: {}, exists: () => false, list: () => null };
const fn = (body: string, head = '') => `${head}Function T\n${body}\nFunctionEnd\n`;
const run = (body: string, world: Partial<NsisWorld> = {}, head = '') => runNsisFunction(fn(body, head), 'T', { ...empty, ...world });

describe('StrCpy (exec.c EW_ASSIGNVAR)', () => {
  it.each([
    ['abc', false, 0, 0, 'abc'],
    ['abc', true, 1, 0, 'a'],
    ['abc', true, -1, 0, 'ab'],
    ['abc', true, -5, 0, ''],
    ['abc', true, 1, -1, 'c'],
    ['abc', true, 1, 1, 'b'],
    ['abc', false, 0, 2, 'c'],
    ['abc', false, 0, 5, ''],
    ['abc', false, 0, -5, ''],
    ['abc', true, 0, 0, ''],
    ['', true, 1, -1, ''],
    ['', true, -1, 0, ''],
  ] as const)('%j maxGiven=%j maxlen=%j offset=%j → %j', (src, given, n, start, want) => {
    expect(nsisStrCpy(src, given, n, start)).toBe(want);
  });

  it('as an instruction: an empty maxlen copies everything, a maxlen variable that reads 0 copies nothing', () => {
    const r = run(['StrCpy $0 "a:\\b" "" 2', 'StrCpy $1 "abc" $2', 'StrCpy $3 "abc" $4 -2', 'StrCpy $5 "abc" 1 -1'].join('\n'), { vars: { 2: '0', 4: '1' } });
    expect([r.vars['0'], r.vars['1'], r.vars['3'], r.vars['5']]).toEqual(['\\b', '', 'b', 'c']);
  });
});

describe('numbers (util.c myatoi), IntOp, StrLen', () => {
  it.each([
    ['12', 12],
    ['-3', -3],
    ['0x1F', 31],
    ['017', 15],
    ['08', 8],
    ['12abc', 12],
    ['', 0],
    ['abc', 0],
    ['4294967297', 1],
  ] as const)('%j → %j', (s, n) => expect(nsisInt(s)).toBe(n));

  it('IntOp + - * /, StrLen in UTF-16 units', () => {
    const r = run(['StrLen $0 "zoë 🙂"', 'IntOp $1 $0 + 1', 'IntOp $2 $1 * 3', 'IntOp $3 $2 / 4', 'IntOp $4 $3 - 10'].join('\n'));
    expect([r.vars['0'], r.vars['1'], r.vars['2'], r.vars['3'], r.vars['4']]).toEqual(['6', '7', '21', '5', '-5']);
  });
});

describe('WordFunc', () => {
  it.each([
    ['server\\share', '\\', 2],
    ['server\\share\\x', '\\', 3],
    ['server', '\\', 1],
    ['', '\\', 1],
    ['\\', '\\', 0],
    ['\\a\\\\b\\', '\\', 2],
    ['a::b', '::', 2],
    ['aXb', 'x', 2],
    ['abc', '', 1],
  ] as const)('WordFind %j %j "#" → %j (non-empty words; 1 without the delimiter)', (s, d, n) => {
    expect(nsisWordCount(s, d)).toBe(n);
  });

  it('WordReplace "+": every occurrence, found case-insensitively; none → unchanged', () => {
    expect(nsisReplaceAll('<B> and <b>', '<B>', 'C:\\x $R0')).toBe('C:\\x $R0 and C:\\x $R0');
    expect(nsisReplaceAll('no placeholder', '<B>', 'x')).toBe('no placeholder');
  });
});

describe('lines, strings, variables, macros, LogicLib', () => {
  it('quotes of three kinds, $\\" inside a "…" string, $$, comments; a variable by its longest declared name', () => {
    const r = run(['StrCpy $Home "C:\\h"', `StrCpy $0 "a $\\"q$\\" $$R0 'x' $HomeX" ; a comment`, "StrCpy $1 'say \"hi\"' # another", 'StrCpy $2 `$Home\\`'].join('\n'), {}, 'Var Home\nVar HomeX\n');
    expect(r.vars['0']).toBe(`a "q" $R0 'x' `);
    expect(r.vars['1']).toBe('say "hi"');
    expect(r.vars['2']).toBe('C:\\h\\');
  });

  it('a macro of the script takes its arguments as defines; a define is put into the line before it is split', () => {
    const script = ['!macro Two A B', '  StrCpy ${A} "${B}-${B}"', '!macroend', fn('!insertmacro Two $0 "${WORD}"')].join('\n');
    const r = runNsisFunction(script, 'T', { ...empty, defines: { WORD: 'x y' } });
    expect(r.vars['0']).toBe('x y-x y');
  });

  it('If / ElseIf / Else with AndIf, OrIf, IfNot, FileExists, Errors; StrCmp ignores letter case, IntCmp reads numbers', () => {
    const body = [
      '${If} $0 == "ABC"',
      '${AndIf} $1 <= 9',
      '  StrCpy $9 "and"',
      '${ElseIf} $0 == "x"',
      '${OrIfNot} ${FileExists} "$1\\f"',
      '  StrCpy $9 "or"',
      '${Else}',
      '  StrCpy $9 "else"',
      '${EndIf}',
      'SetErrors',
      '${If} ${Errors}',
      '${AndIf} ${Errors}',
      '  StrCpy $8 "twice"',
      '${Else}',
      '  StrCpy $8 "cleared"',
      '${EndIf}',
    ].join('\n');
    const at = (v0: string, v1: string, files: string[] = []) => run(body, { vars: { 0: v0, 1: v1 }, exists: (p) => files.includes(p) }).vars;
    expect(at('abc', '9')['9']).toBe('and');
    expect(at('abc', '10', ['10\\f'])['9']).toBe('else');
    expect(at('abc', '10')['9']).toBe('or');
    expect(at('X', '10', ['10\\f'])['9']).toBe('or');
    expect(at('abc', '9')['8']).toBe('cleared');
  });

  it('Do / DoWhile … Loop with Break; FindFirst lists . and .. first (not in a drive root), then empty with the error flag', () => {
    const body = [
      'StrCpy $5 ""',
      'FindFirst $1 $2 "$0\\*"',
      '${DoWhile} $2 != ""',
      '  StrCpy $5 "$5|$2"',
      '  FindNext $1 $2',
      '${Loop}',
      'FindClose $1',
      'StrCpy $6 0',
      '${Do}',
      '  IntOp $6 $6 + 1',
      '  ${If} $6 >= 3',
      '    ${Break}',
      '  ${EndIf}',
      '${Loop}',
    ].join('\n');
    const list = (d: string) => (d === 'C:\\d' || d === 'C:' ? ['a', 'b'] : null);
    expect(run(body, { vars: { 0: 'C:\\d' }, list }).vars['5']).toBe('|.|..|a|b');
    expect(run(body, { vars: { 0: 'C:' }, list }).vars['5']).toBe('|a|b');
    const missing = run(body, { vars: { 0: 'C:\\none' }, list });
    expect(missing.vars['5']).toBe('');
    expect(missing.vars['6']).toBe('3');
  });

  it('MessageBox is recorded; SetErrorLevel and Quit end the run', () => {
    const r = run(['MessageBox MB_ICONSTOP|MB_OK "stop $0" /SD IDOK', 'SetErrorLevel 2', 'Quit', 'StrCpy $1 "after"'].join('\n'), { vars: { 0: 'here' } });
    expect(r).toMatchObject({ messages: [{ options: 'MB_ICONSTOP|MB_OK', text: 'stop here' }], errorLevel: 2, quit: true });
    expect(r.vars['1']).toBe('');
  });

  it.each([
    ['an instruction it does not know', 'Rename "a" "b"', /line 2: Rename is not simulated/],
    ['an unknown variable', 'StrCpy $0 "$Nope"', /line 2: an unknown variable/],
    ['an unknown define', 'StrCpy $0 "${NOPE}"', /line 2: an unknown define/],
    ['a chain mixing AndIf and OrIf', '${If} 1 == 1\n${AndIf} 1 == 1\n${OrIf} 1 == 1\n${EndIf}', /line 4: a chain that mixes/],
    ['a line continued by \\', 'StrCpy $0 \\\n  "x"', /line 2: a line continued/],
    ['WordFind with another option', '${WordFind} "a b" " " "+1" $0', /options other than "#"/],
    ['a loop that never ends', '${Do}\n${Loop}', /does not end/],
    ['a value beyond NSIS_MAX_STRLEN', `StrCpy $0 "${'x'.repeat(1024)}"`, /NSIS_MAX_STRLEN/],
  ])('refuses %s, naming the line', (_what, body, want) => {
    expect(() => run(body)).toThrow(want);
  });

  it('nsisDefines reads the rendered requirements.nsh: a text evaluates back to DESKTOP_TEXT', () => {
    const defines = nsisDefines(renderRequirementsNsh({ release: '0.1.0-abc1234', origin: DOWNLOAD_ORIGIN }));
    for (const key of ['installBaseRefused', 'installForeign', 'uninstallKeptProject'] as const) {
      expect(run('StrCpy $0 "${X}"', { defines: { X: defines[`HLG_TEXT_${key}`] } }).vars['0'], key).toBe(DESKTOP_TEXT[key]);
    }
    expect(run('StrCpy $0 "${X}"', { defines: { X: nsisDefines('!define Q "say $\\"$$1$\\""\n').Q } }).vars['0']).toBe('say "$1"');
  });
});
