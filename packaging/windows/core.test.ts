/**
 * The portable C of halugraph.exe (`hlgcore.h`, spec §14.3) compiled natively with zig and driven by `coretest.c`:
 * install.json for NSIS (`--install-json … set|get`: unknown values byte for byte, Node's format), the PATH edits
 * (`--path add|remove`) and the command-line quoting, each against a reference (JSON.parse / JSON.stringify, a
 * TypeScript model, the MSVC argument rules), with seeded random inputs (makeRng; the seed is in each title).
 * Without zig 0.17.0 the suite is skipped and its title names the missing tool (plan D39).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeRng, type Rng } from '../../src/shared/testHelpers';
import { RELEASE_NAME_RE } from '../../src/shared/desktop';
import { WINDOWS_DIR, findZig, runZig } from './testTools';

const found = findZig();
const zigTitle = found.zig ? '' : ` (skipped: ${found.why})`;

/** The harness: one process, one line per command, answers in order. */
class Core {
  private child!: ChildProcessWithoutNullStreams;
  private waiting: ((line: string) => void)[] = [];
  start(exe: string): void {
    this.child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => this.waiting.shift()?.(line));
    this.child.stderr.on('data', (d) => process.stderr.write(`coretest: ${d}`));
  }
  stop(): void {
    this.child?.stdin.end();
  }
  async call(cmd: string, ...fields: (Buffer | null)[]): Promise<{ code: number; data: Buffer | null }> {
    const line = [cmd, ...fields.map((f) => (f === null ? '-' : f.length === 0 ? '=' : f.toString('hex')))].join(' ');
    const answer = new Promise<string>((resolve) => this.waiting.push(resolve));
    this.child.stdin.write(`${line}\n`);
    const [code, hex] = (await answer).split(' ');
    return { code: Number(code), data: hex === '-' || hex === undefined ? null : Buffer.from(hex, 'hex') };
  }
}

const core = new Core();
let tmp = '';

const u8 = (s: string) => Buffer.from(s, 'utf8');
/** UTF-16LE bytes of a JS string, unit for unit (lone surrogates kept). */
const u16 = (s: string) => {
  const b = Buffer.alloc(s.length * 2);
  for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), i * 2);
  return b;
};
const from16 = (b: Buffer | null) => {
  if (!b) return '';
  let s = '';
  for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode(b.readUInt16LE(i));
  return s;
};

async function set(file: Buffer | string | null, ...kv: string[]) {
  const r = await core.call('set', typeof file === 'string' ? u8(file) : file, ...kv.map(u8));
  return { code: r.code, text: r.data ? r.data.toString('utf8') : '', bytes: r.data };
}
async function get(file: Buffer | string | null, key: string) {
  const r = await core.call('get', typeof file === 'string' ? u8(file) : file, u8(key));
  return { code: r.code, value: r.code === 0 ? from16(r.data) : r.data ? r.data.toString('utf8') : '' };
}
const node = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

describe.skipIf(!found.zig)(`hlgcore.h natively (zig cc -fsanitize=undefined)${zigTitle}`, () => {
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-core-'));
    const exe = path.join(tmp, 'coretest');
    runZig(found.zig as string, ['cc', '-std=c11', '-O1', '-g', '-Wall', '-Wextra', '-Werror', '-fsanitize=undefined', path.join(WINDOWS_DIR, 'coretest.c'), '-o', exe], tmp);
    core.start(exe);
  }, 600_000);
  afterAll(() => {
    core.stop();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe('--install-json set', () => {
    const fresh = {
      schema: 1,
      source: 'https://halugraph.com',
      autoUpdate: true,
      installer: 'setup.exe',
      home: 'C:\\Users\\Jürgen Ö\\.halugraph',
      desktopIcon: false,
      uninstallKey: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\halugraph',
      pathKey: 'HKCU\\Environment',
      runOnceKey: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce',
    };
    const freshArgs = ['schema', '1', 'source', fresh.source, 'autoUpdate', 'true', 'installer', 'setup.exe', 'home', fresh.home, 'desktopIcon', 'false', 'uninstallKey', fresh.uninstallKey, 'pathKey', fresh.pathKey, 'runOnceKey', fresh.runOnceKey];

    it('a missing file is {}: the installer’s keys in argument order, exactly as Node writes them (UTF-8, no BOM, LF)', async () => {
      const r = await set(null, ...freshArgs);
      expect(r.code).toBe(0);
      expect(r.text).toBe(node(fresh));
      expect(r.bytes!.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
    });

    it('a re-install keeps autoUpdate and every key it does not set, byte for byte, in Node’s format', async () => {
      const before = { ...fresh, autoUpdate: false, created: ['C:\\a', 'C:\\b ü'], extra: { nested: [1, 2.5e-7, { 'x y': null }], text: 'tab\there "quoted" \\ ☃ 😀' }, later: true };
      const r = await set(node(before), 'schema', '1', 'source', 'https://example.test', 'installer', 'setup.exe', 'home', 'D:\\h', 'desktopIcon', 'true');
      expect(r.code).toBe(0);
      expect(r.text).toBe(node({ ...before, source: 'https://example.test', home: 'D:\\h', desktopIcon: true }));
    });

    it('skips a byte order mark an editor added, and writes none', async () => {
      const r = await set(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), u8(node({ schema: 1, keep: 'x' }))]), 'home', 'C:\\h');
      expect(r.code).toBe(0);
      expect(r.text).toBe(node({ schema: 1, keep: 'x', home: 'C:\\h' }));
    });

    it('another formatting: values keep their raw text (spacing, escapes, number spelling), keys too; JSON.parse reads the result', async () => {
      const raw = '{"keep" :  [ 1 ,2,{"a" :"\\u00fc"} ] ,"num":1.50E+2,"\\u0068ome":"old","esc":"\\/\\ud83d\\ude00"}';
      const r = await set(raw, 'home', 'C:\\new', 'desktopIcon', 'true');
      expect(r.code).toBe(0);
      expect(r.text).toBe('{\n  "keep": [ 1 ,2,{"a" :"\\u00fc"} ],\n  "num": 1.50E+2,\n  "\\u0068ome": "C:\\\\new",\n  "esc": "\\/\\ud83d\\ude00",\n  "desktopIcon": true\n}\n');
      expect(JSON.parse(r.text)).toEqual({ keep: [1, 2, { a: 'ü' }], num: 150, home: 'C:\\new', esc: '/😀', desktopIcon: true });
    });

    it('a key that occurs twice is set at both places (JSON.parse reads the last); the same key twice in the arguments: the last wins', async () => {
      const r = await set('{"home":"a","x":1,"home":"b"}', 'home', 'c', 'home', 'd');
      expect(r.code).toBe(0);
      expect(r.text).toBe('{\n  "home": "d",\n  "x": 1,\n  "home": "d"\n}\n');
      expect(JSON.parse(r.text).home).toBe('d');
    });

    it('encodes values as JSON.stringify does: quotes, backslashes, control characters, unicode as UTF-8', async () => {
      const value = 'C:\\x "y"\b\f\n\r\t\u0001\u001f\u007f é 日本 😀';
      const r = await set('{}', 'home', value, 'odd key "\\"', 'v');
      expect(r.code).toBe(0);
      expect(r.text).toBe(node({ home: value, 'odd key "\\"': 'v' }));
    });

    it('schema takes a decimal integer, autoUpdate and desktopIcon true or false; anything else fails (2) and writes nothing', async () => {
      for (const [k, v] of [['autoUpdate', 'yes'], ['autoUpdate', 'True'], ['desktopIcon', '1'], ['desktopIcon', ''], ['schema', '1.0'], ['schema', '01'], ['schema', ''], ['schema', '1e3'], ['schema', '"1"'], ['schema', '1234567890123456'], ['', 'x']]) {
        const r = await set('{"keep":1}', k, v);
        expect(r.code, `${k}=${v}`).toBe(2);
      }
      for (const v of ['0', '1', '-3', '123456789012345']) expect((await set(null, 'schema', v)).text).toBe(`{\n  "schema": ${v}\n}\n`);
      expect((await core.call('set', u8('{}'))).code).toBe(2); // nothing to set
    });

    it('a file that is not JSON, or not an object, fails (2) with the reason', async () => {
      const notJson = ['', ' ', '{', '{"a":1,}', "{'a':1}", '{"a":NaN}', '{"a":01}', '{"a":1} x', '{"a":1}{}', '// c\n{}', '{"a":"\u0001"}', '{"a":"\\x"}', '{"a":"\\u12"}', '{"a" 1}', '{a:1}', '[1,]', '\ufeff\ufeff{}', '{"a":-}', '{"a":1.}', '{"a":.5}', '{"a":1e}', '{"a":tru}', '{"a":nul}'];
      for (const text of notJson) {
        const r = await set(text, 'home', 'x');
        expect(r.code, JSON.stringify(text)).toBe(2);
        expect(r.text, JSON.stringify(text)).toBe('the file is not JSON');
      }
      for (const text of ['[]', '"x"', '1', 'null', 'true', ' [ {} ] ']) {
        const r = await set(text, 'home', 'x');
        expect(r.code, text).toBe(2);
        expect(r.text, text).toBe('the file is not a JSON object');
      }
    });

    it('nesting is limited to 256 levels (deeper fails as not JSON; JSON.parse would take it — install.json is never that deep)', async () => {
      const deep = (d: number) => `{"x":${'['.repeat(d - 1)}${']'.repeat(d - 1)}}`;
      expect((await set(deep(256), 'home', 'h')).code).toBe(0);
      expect((await set(deep(257), 'home', 'h')).code).toBe(2);
      expect((await set(`{"x":${'['.repeat(100_000)}`, 'home', 'h')).code).toBe(2);
    });

    function randomString(rng: Rng, max: number): string {
      const pool = ['a', 'Z', '0', ' ', '"', '\\', '/', '\n', '\t', '\u0000', '\u001f', '\u007f', 'é', 'ü', '日', '本', '😀', '\u2028', '\ud800', '\udfff', '%', '$', '`', "'", '{', '}', '[', ']', ':', ','];
      let s = '';
      const n = rng.int(max);
      for (let i = 0; i < n; i++) s += rng.pick(pool);
      return s;
    }
    function randomValue(rng: Rng, depth: number): unknown {
      const kind = rng.int(depth > 3 ? 4 : 6);
      if (kind === 0) return randomString(rng, 12);
      if (kind === 1) return rng.chance(0.5);
      if (kind === 2) return rng.chance(0.5) ? rng.int(1_000_000) - 500_000 : (rng.next() - 0.5) * 10 ** (rng.int(40) - 20);
      if (kind === 3) return null;
      if (kind === 4) return Array.from({ length: rng.int(4) }, () => randomValue(rng, depth + 1));
      const o: Record<string, unknown> = {};
      for (let i = rng.int(4); i > 0; i--) o[`k${randomString(rng, 5)}`] = randomValue(rng, depth + 1);
      return o;
    }
    /** A key that is not an array index (JavaScript would move those first) and has no lone surrogate (JSON.stringify escapes those; UTF-8 arguments cannot carry them). */
    function randomKey(rng: Rng): string {
      return `${rng.pick(['home', 'source', 'schema', 'autoUpdate', 'desktopIcon', 'x', 'é'])}${rng.chance(0.5) ? randomString(rng, 4).replace(/[\ud800-\udfff\u0000]/g, '?') : ''}`;
    }

    it('random Node-written files and random sets give exactly Node’s output (seed 6061, 300 cases)', async () => {
      const rng = makeRng(6061);
      for (let c = 0; c < 300; c++) {
        const obj: Record<string, unknown> = {};
        for (let i = rng.int(8); i > 0; i--) obj[randomKey(rng)] = randomValue(rng, 0);
        const kv: string[] = [];
        const expected: Record<string, unknown> = { ...obj };
        const fromNothing: Record<string, unknown> = {};
        for (let i = 1 + rng.int(4); i > 0; i--) {
          const key = randomKey(rng);
          const kind = key === 'schema' ? 2 : key === 'autoUpdate' || key === 'desktopIcon' ? 1 : 0;
          const value = kind === 2 ? String(rng.int(1000)) : kind === 1 ? String(rng.chance(0.5)) : randomString(rng, 10).replace(/[\ud800-\udfff\u0000]/g, '?'); // an argument holds no NUL
          kv.push(key, value);
          expected[key] = kind === 0 ? value : JSON.parse(value);
          fromNothing[key] = expected[key];
        }
        const missing = rng.chance(0.1);
        const r = await set(missing ? null : node(obj), ...kv);
        const want = node(missing ? fromNothing : expected);
        expect(r.text, `seed 6061 case ${c}`).toBe(want);
      }
    });

    it('random damage: a cut or a changed byte fails exactly when JSON.parse fails (seed 7177, 400 cases)', async () => {
      const rng = makeRng(7177);
      for (let c = 0; c < 400; c++) {
        const obj: Record<string, unknown> = {};
        for (let i = 1 + rng.int(5); i > 0; i--) obj[randomKey(rng)] = randomValue(rng, 0);
        let bytes = u8(node(obj));
        if (rng.chance(0.5)) bytes = bytes.subarray(0, rng.int(bytes.length));
        else {
          bytes = Buffer.from(bytes);
          bytes[rng.int(bytes.length)] = rng.pick([0x22, 0x5c, 0x7b, 0x7d, 0x2c, 0x3a, 0x20, 0x00, 0x0a, 0xff, 0x80, 0x31, 0x74]);
        }
        let parsed: unknown = undefined;
        try {
          parsed = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          parsed = undefined;
        }
        const isObject = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
        const r = await set(bytes, 'home', 'h');
        expect(r.code, `seed 7177 case ${c}: ${JSON.stringify(bytes.toString('latin1'))}`).toBe(isObject ? 0 : 2);
        if (isObject) expect(JSON.parse(r.text), `seed 7177 case ${c}`).toEqual({ ...(parsed as object), home: 'h' });
      }
    });
  });

  describe('--install-json get', () => {
    it('a string as it stands (escapes decoded, surrogate pairs and lone surrogates kept as units), true / false / a number as its text', async () => {
      const file = '{"home":"C:\\\\Users\\\\J\\u00fcrgen \\ud83d\\ude00 \\ud800 日本","autoUpdate":false,"schema":1,"n":-1.5e3}';
      expect(await get(file, 'home')).toEqual({ code: 0, value: 'C:\\Users\\Jürgen 😀 \ud800 日本' });
      expect(await get(file, 'autoUpdate')).toEqual({ code: 0, value: 'false' });
      expect(await get(file, 'schema')).toEqual({ code: 0, value: '1' });
      expect(await get(file, 'n')).toEqual({ code: 0, value: '-1.5e3' });
      expect(await get('{"\\u0068ome":"escaped key"}', 'home')).toEqual({ code: 0, value: 'escaped key' });
      expect(await get('{"home":"first","home":"last"}', 'home')).toEqual({ code: 0, value: 'last' });
      expect(await get(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), u8('{"home":"bom"}')]), 'home')).toEqual({ code: 0, value: 'bom' });
      expect(await get('{"home":""}', 'home')).toEqual({ code: 0, value: '' });
    });

    it('raw UTF-8 decodes as Node reads the file (a bad byte is U+FFFD)', async () => {
      const r = await core.call('get', Buffer.concat([u8('{"home":"a'), Buffer.from([0xff, 0xc3]), u8('b€"}')]), u8('home'));
      expect(r.code).toBe(0);
      expect(from16(r.data)).toBe(new TextDecoder().decode(Buffer.concat([u8('a'), Buffer.from([0xff, 0xc3]), u8('b€')])));
    });

    it('no such key, or no file: 1', async () => {
      expect((await get('{"home":"x"}', 'source')).code).toBe(1);
      expect((await get('{}', 'home')).code).toBe(1);
      expect((await get(null, 'home')).code).toBe(1);
      expect((await get('{"Home":"x"}', 'home')).code).toBe(1);
    });

    it('fails (2): not JSON, not an object, null, an object or array, over 1023 characters, a control character (NSIS would read a shorter path)', async () => {
      const cases: [string, string][] = [
        ['{"home":', 'the file is not JSON'],
        ['["home"]', 'the file is not a JSON object'],
        ['{"home":null}', 'the value is null'],
        ['{"home":{}}', 'the value is an object or an array'],
        ['{"home":["a"]}', 'the value is an object or an array'],
        [`{"home":"${'x'.repeat(1024)}"}`, 'the value is longer than 1023 characters'],
        [`{"home":"${'😀'.repeat(512)}"}`, 'the value is longer than 1023 characters'],
        ['{"home":"C:\\\\a\\nC:\\\\b"}', 'the value holds a control character'],
        ['{"home":"C:\\\\a\\u0000b"}', 'the value holds a control character'],
        ['{"home":"tab\\there"}', 'the value holds a control character'],
      ];
      for (const [file, why] of cases) expect(await get(file, 'home'), file.slice(0, 40)).toEqual({ code: 2, value: why });
      expect(await get(`{"home":"${'x'.repeat(1023)}"}`, 'home')).toEqual({ code: 0, value: 'x'.repeat(1023) });
    });

    it('random strings come back as JSON.parse reads them (seed 8191, 300 cases)', async () => {
      const rng = makeRng(8191);
      const pool = ['a', ' ', '"', '\\', '/', 'é', '日', '😀', '\ud83d', '\ude00', '\u2028', '\u007f', '$', '%', 'C:', '\\\\server'];
      for (let c = 0; c < 300; c++) {
        let s = '';
        for (let i = rng.int(30); i > 0; i--) s += rng.pick(pool);
        const r = await get(JSON.stringify({ other: 1, home: s }), 'home');
        expect(r, `seed 8191 case ${c}`).toEqual({ code: 0, value: s });
      }
    });
  });

  describe('--path add | remove (unit for unit; ASCII case fold here, CompareStringOrdinal on Windows)', () => {
    const add = async (v: string, d: string) => {
      const r = await core.call('padd', u16(v), u16(d));
      return { code: r.code, value: r.code === 1 ? from16(r.data) : v };
    };
    const rem = async (v: string, d: string) => {
      const r = await core.call('prem', u16(v), u16(d));
      return { code: r.code, value: r.code === 1 ? from16(r.data) : v };
    };
    const B = 'C:\\Users\\Ada\\AppData\\Local\\Programs\\halugraph\\bin';

    it('add appends ;<dir> once (also after a trailing ;, so remove restores the value exactly); ignores case, a trailing \\ and quotes; keeps the rest unit for unit', async () => {
      expect(await add('', B)).toEqual({ code: 1, value: B });
      expect(await add('C:\\a', B)).toEqual({ code: 1, value: `C:\\a;${B}` });
      expect(await add('C:\\a;', B)).toEqual({ code: 1, value: `C:\\a;;${B}` });
      expect(await add('C:\\a;;%USERPROFILE%\\x;', B)).toEqual({ code: 1, value: `C:\\a;;%USERPROFILE%\\x;;${B}` });
      expect(await add(`C:\\a;${B.toUpperCase()}\\;d`, B)).toEqual({ code: 0, value: `C:\\a;${B.toUpperCase()}\\;d` });
      expect(await add(`"${B}"`, B)).toEqual({ code: 0, value: `"${B}"` });
      expect(await add(B, `${B}\\`)).toEqual({ code: 0, value: B });
      expect(await add('\ud800;C:\\x', B)).toEqual({ code: 1, value: `\ud800;C:\\x;${B}` });
      expect((await add('C:\\a', '')).code).toBe(9);
      expect((await add('C:\\a', '\\\\')).code).toBe(9);
    });

    it('a 4000-character PATH is no problem (NSIS would cut it at 1024)', async () => {
      const long = Array.from({ length: 200 }, (_, i) => `C:\\tools\\folder-number-${String(i).padStart(4, '0')}`).join(';');
      expect(long.length).toBeGreaterThan(4000);
      const r = await add(long, B);
      expect(r).toEqual({ code: 1, value: `${long};${B}` });
      expect(await rem(r.value, B)).toEqual({ code: 1, value: long });
    });

    it('remove takes out exactly our entry (every copy, any case or trailing \\) and keeps the rest, empty entries included', async () => {
      expect(await rem(B, B)).toEqual({ code: 1, value: '' });
      expect(await rem(`${B};C:\\a`, B)).toEqual({ code: 1, value: 'C:\\a' });
      expect(await rem(`C:\\a;${B}`, B)).toEqual({ code: 1, value: 'C:\\a' });
      expect(await rem(`C:\\a;;${B.toLowerCase()}\\;C:\\b;${B};`, B)).toEqual({ code: 1, value: 'C:\\a;;C:\\b;' });
      expect(await rem(`C:\\a;${B}x;${B}\\sub`, B)).toEqual({ code: 0, value: `C:\\a;${B}x;${B}\\sub` });
      expect(await rem('', B)).toEqual({ code: 0, value: '' });
    });

    /** The reference: the same rules in TypeScript. */
    const core16 = (e: string) => {
      let s = e.length >= 2 && e.startsWith('"') && e.endsWith('"') ? e.slice(1, -1) : e;
      s = s.replace(/[\\/]+$/, '');
      return s.replace(/[a-z]/g, (c) => c.toUpperCase());
    };
    const refAdd = (v: string, d: string) => (v.split(';').some((e) => core16(e) !== '' && core16(e) === core16(d)) ? { code: 0, value: v } : { code: 1, value: v === '' ? d : `${v};${d}` });
    const refRem = (v: string, d: string) => {
      const kept = v.split(';').filter((e) => !(core16(e) !== '' && core16(e) === core16(d)));
      return kept.length === v.split(';').length ? { code: 0, value: v } : { code: 1, value: kept.join(';') };
    };

    it('random PATH values against the TypeScript reference; add then remove gives back the value (seed 9001, 400 cases)', async () => {
      const rng = makeRng(9001);
      const parts = ['C:\\a', 'c:\\A\\', '"C:\\a"', '', 'D:\\x y', '%PATH%', 'é', '\ud800', 'C:\\A/', 'ß', 'İ'];
      for (let c = 0; c < 400; c++) {
        const v = Array.from({ length: rng.int(6) }, () => rng.pick(parts)).join(';');
        const d = rng.pick(['C:\\a', 'C:\\A\\', 'D:\\x y', 'é']);
        expect(await add(v, d), `seed 9001 case ${c} add ${JSON.stringify(v)}`).toEqual(refAdd(v, d));
        expect(await rem(v, d), `seed 9001 case ${c} remove ${JSON.stringify(v)}`).toEqual(refRem(v, d));
        const added = await add(v, d);
        if (added.code === 1) expect((await rem(added.value, d)).value, `seed 9001 case ${c}: add then remove`).toBe(v);
      }
    });
  });

  describe('command lines (hlg_quote_arg)', () => {
    /** The MSVC / UCRT argument rules (what Node's own argv parsing applies), for the arguments after argv[0]. */
    function parseArgs(s: string): string[] {
      const args: string[] = [];
      let i = 0;
      for (;;) {
        while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
        if (i >= s.length) return args;
        let arg = '';
        let quoted = false;
        while (i < s.length) {
          const c = s[i];
          if (!quoted && (c === ' ' || c === '\t')) break;
          if (c === '\\') {
            let j = i;
            while (j < s.length && s[j] === '\\') j++;
            const bs = j - i;
            if (j < s.length && s[j] === '"') {
              arg += '\\'.repeat(Math.floor(bs / 2));
              if (bs % 2 === 1) {
                arg += '"';
                i = j + 1;
              } else i = j;
            } else {
              arg += '\\'.repeat(bs);
              i = j;
            }
          } else if (c === '"') {
            if (quoted && s[i + 1] === '"') {
              arg += '"';
              i += 2;
            } else {
              quoted = !quoted;
              i++;
            }
          } else {
            arg += c;
            i++;
          }
        }
        args.push(arg);
      }
    }
    const quote = async (...args: string[]) => from16((await core.call('quote', ...args.map(u16))).data);

    it('plain arguments stay as they are; the rest are quoted with the backslash rules', async () => {
      expect(await quote('C:\\nodejs\\node.exe', '--desktop')).toBe('C:\\nodejs\\node.exe --desktop');
      expect(await quote('C:\\Program Files\\nodejs\\node.exe')).toBe('"C:\\Program Files\\nodejs\\node.exe"');
      expect(await quote('')).toBe('""');
      expect(await quote('a"b')).toBe('"a\\"b"');
      expect(await quote('C:\\dir with space\\')).toBe('"C:\\dir with space\\\\"');
      expect(await quote('x\\\\"y')).toBe('"x\\\\\\\\\\"y"');
      expect(await quote('pick ü日本')).toBe('"pick ü日本"');
    });

    it('random argument lists read back exactly (seed 4242, 500 cases)', async () => {
      const rng = makeRng(4242);
      const pool = ['a', ' ', '\t', '"', '\\', '\\\\', '"\\', 'ü', '日', '😀', '&', '^', '%', "'", '\n', '\v'];
      for (let c = 0; c < 500; c++) {
        const args = Array.from({ length: 1 + rng.int(4) }, () => Array.from({ length: rng.int(8) }, () => rng.pick(pool)).join(''));
        const line = await quote(...args);
        expect(parseArgs(line), `seed 4242 case ${c}: ${JSON.stringify(args)}`).toEqual(args);
      }
    });
  });

  describe('small rules', () => {
    it('hlg_version_text: the first dotted number; its major', async () => {
      const ver = async (s: string) => {
        const r = await core.call('ver', s === '' ? Buffer.alloc(0) : u8(s));
        return [r.code, r.data ? r.data.toString('utf8') : ''];
      };
      expect(await ver('v22.20.0\r\n')).toEqual([22, '22.20.0']);
      expect(await ver('22.9.1')).toEqual([22, '22.9.1']);
      expect(await ver('git version 2.44.0.windows.1')).toEqual([2, '2.44.0']);
      expect(await ver('Python 3.12.3')).toEqual([3, '3.12.3']);
      expect(await ver('v20.')).toEqual([20, '20']);
      expect(await ver('no version')).toEqual([-1, '']);
      expect(await ver('')).toEqual([-1, '']);
      expect(await ver('1'.repeat(40))).toEqual([-1, '']);
    });

    it('hlg_release_name_ok is RELEASE_NAME_RE; current is read up to its LF (seed 3131, 400 random names)', async () => {
      const rel = async (s: string) => {
        const r = await core.call('rel', s === '' ? Buffer.alloc(0) : u8(s));
        return { ok: r.code === 1, current: r.data ? r.data.toString('utf8') : '' };
      };
      expect(await rel('0.1.0-1a4dd61')).toEqual({ ok: true, current: '0.1.0-1a4dd61' });
      expect(await rel('0.1.0-1a4dd61\n')).toEqual({ ok: false, current: '0.1.0-1a4dd61' });
      expect(await rel('0.1.0-1a4dd61\r\n')).toEqual({ ok: false, current: '0.1.0-1a4dd61' });
      for (const bad of ['', '.', '..', '-x', '.0.1.partial', 'a/b', 'a\\b', 'a b', 'ü', 'x'.repeat(65)]) expect((await rel(bad)).ok, bad).toBe(false);
      expect((await rel('x'.repeat(64))).ok).toBe(true);
      const rng = makeRng(3131);
      const pool = ['a', 'Z', '0', '.', '+', '-', '_', ' ', 'é', '/'];
      for (let c = 0; c < 400; c++) {
        const s = Array.from({ length: rng.int(8) }, () => rng.pick(pool)).join('');
        expect((await rel(s)).ok, `seed 3131 case ${c}: ${s}`).toBe(RELEASE_NAME_RE.test(s));
      }
    });
  });
});
