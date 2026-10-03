/**
 * Test-only: runs one `Function … FunctionEnd` of the real installer.nsi against a fake world, so the decisions no
 * Linux run can execute (no Windows, no Wine here) are checked for their behaviour, not for their text — first of
 * all `CheckBase`, which refuses a drive root, `%USERPROFILE%` and a folder inside `<H>` (spec §14.3, C-F8).
 *
 * A small interpreter of the NSIS subset those functions use, with NSIS 3's semantics:
 *  - `StrCpy var str [maxlen] [offset]` as exec.c `EW_ASSIGNVAR`: a negative offset counts from the end (still
 *    negative: empty), a negative maxlen cuts from the end; a maxlen token that is given and not `""` but reads 0
 *    copies nothing. `StrLen` in UTF-16 units (the Unicode build). `IntOp var a op b` (+ - * / %), 32-bit.
 *  - Numbers as util.c `myatoi`: an optional `-`, `0x` hex, a leading `0` octal, else decimal, up to the first other
 *    character.
 *  - LogicLib: `${If}` / `${IfNot}`, then directly `${AndIf}` / `${AndIfNot}` or `${OrIf}` / `${OrIfNot}` (a chain
 *    that mixes both is refused: LogicLib's order there is not simulated), `${ElseIf}`, `${Else}`, `${EndIf}`;
 *    `${Do}` / `${DoWhile} cond` … `${Loop}`, `${Break}`. Conditions `==` / `!=` (StrCmp: case-insensitive),
 *    `<` `<=` `>` `>=` (IntCmp), `${FileExists} path` (IfFileExists: file or folder), `${Errors}` (IfErrors: tests
 *    and clears the flag).
 *  - WordFunc: `${WordFind} str delim "#" var` as WordFindBody's `#`: the number of non-empty words, `1` when the
 *    delimiter does not occur (or the string is empty); `${WordReplace} str from to "+" var`: every occurrence,
 *    found case-insensitively, the string unchanged when there is none.
 *  - `FindFirst handle name "<dir>\*"` / `FindNext` / `FindClose` (`.` and `..` first, as FindFirstFile in a folder
 *    that is not a drive root; at the end both outputs empty and the error flag set), `MessageBox` (recorded),
 *    `SetErrorLevel`, `Quit`, `ClearErrors`, `SetErrors`.
 *  - Lines: tokens split by white space, `"…"` / `'…'` / `` `…` `` quoted (`$\"` does not end a `"` token),
 *    `;` / `#` comments; `${NAME}` from the defines given (requirements.nsh: `nsisDefines`) is put into the line
 *    before it is split, as makensis does; `!insertmacro` of the script's own `!macro … !macroend` with its
 *    parameters as defines. In strings `$$`, `$\n`, `$\r`, `$\t`, `$\"` and `$<variable>` (the longest declared
 *    name: `Var` lines, `$0`–`$9`, `$R0`–`$R9` and the constants the world gives).
 *
 * Anything else — another instruction, an unknown variable or define, a value longer than NSIS_MAX_STRLEN (1024),
 * a line continued by `\` — throws, naming the line: a function that grows a new instruction needs it here first, so
 * the simulation never silently differs from makensis.
 */

const NSIS_MAX_STRLEN = 1024;
const MAX_LOOP_ROUNDS = 100_000;

export interface NsisWorld {
  /** Variables and constants at the call (`INSTDIR`, `PROFILE`, `Home`, …); the rest of `$R0`–`$R9` starts empty. */
  vars: Record<string, string>;
  /** `${NAME}` values, as their `!define` lines give them (`nsisDefines`). */
  defines: Record<string, string>;
  /** IfFileExists: a file or a folder. */
  exists(path: string): boolean;
  /** The entries of a folder (without `.` and `..`), or null when `dir` is not one. */
  list(dir: string): readonly string[] | null;
}

export interface NsisRun {
  /** Every variable after the run. */
  vars: Record<string, string>;
  /** The MessageBox calls, in order. */
  messages: { options: string; text: string }[];
  /** The last SetErrorLevel, else undefined. */
  errorLevel?: number;
  /** Quit ran. */
  quit: boolean;
}

/** The `!define NAME "value"` lines of a rendered requirements.nsh: each value as makensis keeps it (quotes off). */
export function nsisDefines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [i, line] of text.split('\n').entries()) {
    const toks = tokenize(line.replace(/\r$/, ''), i + 1);
    if (toks[0]?.text !== '!define') continue;
    if (toks.length !== 3) throw new Error(`nsisDefines: line ${i + 1}: ${line}`);
    out[toks[1].text] = toks[2].text;
  }
  return out;
}

// ---- lines and tokens ------------------------------------------------------------------------------

interface Token {
  /** Without its quotes. */
  text: string;
  quoted: boolean;
}

function tokenize(line: string, at: number): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === ' ' || c === '\t') {
      i++;
      continue;
    }
    if (c === ';' || c === '#') break;
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      let text = '';
      for (;;) {
        if (j >= line.length) throw new Error(`line ${at}: an unterminated ${c} string: ${line}`);
        if (line[j] === '$' && j + 2 < line.length && line[j + 1] === '\\') {
          text += line.slice(j, j + 3);
          j += 3;
          continue;
        }
        if (line[j] === '$' && line[j + 1] === '$') {
          text += '$$';
          j += 2;
          continue;
        }
        if (line[j] === c) break;
        text += line[j++];
      }
      out.push({ text, quoted: true });
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < line.length && line[j] !== ' ' && line[j] !== '\t') j++;
    out.push({ text: line.slice(i, j), quoted: false });
    i = j;
  }
  return out;
}

/** `${NAME}` → its value, for every name in `defines` (others, such as `${If}`, stay). */
function substituteDefines(line: string, defines: Record<string, string>): string {
  return line.replace(/\$\{([^{}]+)\}/g, (m, name: string) => (Object.prototype.hasOwnProperty.call(defines, name) ? defines[name] : m));
}

interface Line {
  at: number;
  toks: Token[];
}

interface Macro {
  params: string[];
  body: { at: number; text: string }[];
}

function macrosOf(source: string[]): Map<string, Macro> {
  const out = new Map<string, Macro>();
  for (let i = 0; i < source.length; i++) {
    const head = tokenize(source[i], i + 1);
    if (head[0]?.text !== '!macro') continue;
    const body: Macro['body'] = [];
    let j = i + 1;
    for (; j < source.length && tokenize(source[j], j + 1)[0]?.text !== '!macroend'; j++) body.push({ at: j + 1, text: source[j] });
    if (j >= source.length) throw new Error(`line ${i + 1}: !macro without !macroend`);
    out.set(head[1].text, { params: head.slice(2).map((t) => t.text), body });
    i = j;
  }
  return out;
}

function expand(lines: { at: number; text: string }[], defines: Record<string, string>, macros: Map<string, Macro>, depth = 0): Line[] {
  if (depth > 20) throw new Error('!insertmacro nested too deep');
  const out: Line[] = [];
  for (const { at, text } of lines) {
    if (text.trimEnd().endsWith('\\')) throw new Error(`line ${at}: a line continued by \\ is not simulated`);
    const toks = tokenize(substituteDefines(text, defines), at);
    if (toks.length === 0) continue;
    if (toks[0].text === '!insertmacro') {
      const m = macros.get(toks[1]?.text ?? '');
      if (!m) throw new Error(`line ${at}: no !macro ${toks[1]?.text}`);
      const args = toks.slice(2).map((t) => t.text);
      if (args.length !== m.params.length) throw new Error(`line ${at}: !insertmacro ${toks[1].text} takes ${m.params.length} arguments`);
      const scope = { ...defines };
      m.params.forEach((p, k) => (scope[p] = args[k]));
      out.push(...expand(m.body, scope, macros, depth + 1));
      continue;
    }
    out.push({ at, toks });
  }
  return out;
}

// ---- the tree ----------------------------------------------------------------------------------------

type Cond = { kind: 'cmp'; a: Token; op: string; b: Token; not: boolean } | { kind: 'exists'; path: Token; not: boolean } | { kind: 'errors'; not: boolean };
interface Chain {
  conds: Cond[];
  join: 'and' | 'or';
  at: number;
}
type Node = { kind: 'stmt'; line: Line } | { kind: 'if'; branches: { chain: Chain; body: Node[] }[]; otherwise: Node[] } | { kind: 'loop'; pre: Chain | null; body: Node[]; at: number };

const COMPARE_OPS = ['==', '!=', '<', '<=', '>', '>='];

function cond(line: Line, from: number, not: boolean): Cond {
  const t = line.toks.slice(from);
  if (t.length === 2 && t[0].text === '${FileExists}') return { kind: 'exists', path: t[1], not };
  if (t.length === 1 && t[0].text === '${Errors}') return { kind: 'errors', not };
  if (t.length === 3 && !t[1].quoted && COMPARE_OPS.includes(t[1].text)) return { kind: 'cmp', a: t[0], op: t[1].text, b: t[2], not };
  throw new Error(`line ${line.at}: a condition that is not simulated: ${line.toks.map((x) => x.text).join(' ')}`);
}

const IF_HEADS: Record<string, boolean> = { '${If}': false, '${IfNot}': true };
const ELSEIF_HEADS: Record<string, boolean> = { '${ElseIf}': false, '${ElseIfNot}': true };
const AND: Record<string, boolean> = { '${AndIf}': false, '${AndIfNot}': true };
const OR: Record<string, boolean> = { '${OrIf}': false, '${OrIfNot}': true };

function parseBlock(lines: Line[], pos: { i: number }, ends: string[]): Node[] {
  const out: Node[] = [];
  while (pos.i < lines.length) {
    const line = lines[pos.i];
    const head = line.toks[0].text;
    if (ends.includes(head)) return out;
    pos.i++;
    if (head in IF_HEADS) {
      const branches: { chain: Chain; body: Node[] }[] = [];
      let chain = parseChain(lines, pos, cond(line, 1, IF_HEADS[head]), line.at);
      let otherwise: Node[] = [];
      for (;;) {
        const body = parseBlock(lines, pos, ['${ElseIf}', '${ElseIfNot}', '${Else}', '${EndIf}']);
        branches.push({ chain, body });
        const end = lines[pos.i];
        if (!end) throw new Error(`line ${line.at}: \${If} without \${EndIf}`);
        pos.i++;
        const e = end.toks[0].text;
        if (e in ELSEIF_HEADS) {
          chain = parseChain(lines, pos, cond(end, 1, ELSEIF_HEADS[e]), end.at);
          continue;
        }
        if (e === '${Else}') {
          otherwise = parseBlock(lines, pos, ['${EndIf}']);
          if (!lines[pos.i]) throw new Error(`line ${line.at}: \${If} without \${EndIf}`);
          pos.i++;
        }
        break;
      }
      out.push({ kind: 'if', branches, otherwise });
      continue;
    }
    if (head === '${Do}' || head === '${DoWhile}') {
      const pre = head === '${DoWhile}' ? { conds: [cond(line, 1, false)], join: 'and' as const, at: line.at } : null;
      if (head === '${Do}' && line.toks.length !== 1) throw new Error(`line ${line.at}: \${Do} takes nothing`);
      const body = parseBlock(lines, pos, ['${Loop}']);
      const end = lines[pos.i];
      if (!end || end.toks.length !== 1) throw new Error(`line ${line.at}: \${Do} without a plain \${Loop}`);
      pos.i++;
      out.push({ kind: 'loop', pre, body, at: line.at });
      continue;
    }
    if (/^\$\{(AndIf|AndIfNot|OrIf|OrIfNot|ElseIf|ElseIfNot|Else|EndIf|Loop|LoopWhile|LoopUntil|DoUntil|Continue|Select|Case|Switch|For|ForEach|Unless)\}$/.test(head)) {
      throw new Error(`line ${line.at}: ${head} is not simulated here`);
    }
    out.push({ kind: 'stmt', line });
  }
  if (ends.length) throw new Error(`a block ends without ${ends.join(' / ')}`);
  return out;
}

function parseChain(lines: Line[], pos: { i: number }, first: Cond, at: number): Chain {
  const chain: Chain = { conds: [first], join: 'and', at };
  let joined: 'and' | 'or' | null = null;
  while (pos.i < lines.length) {
    const line = lines[pos.i];
    const head = line.toks[0].text;
    const join = head in AND ? 'and' : head in OR ? 'or' : null;
    if (!join) break;
    if (joined && joined !== join) throw new Error(`line ${line.at}: a chain that mixes \${AndIf} and \${OrIf} is not simulated`);
    joined = join;
    chain.conds.push(cond(line, 1, join === 'and' ? AND[head] : OR[head]));
    pos.i++;
  }
  chain.join = joined ?? 'and';
  return chain;
}

// ---- running ---------------------------------------------------------------------------------------

class QuitSignal {}
class BreakSignal {}

/** util.c `myatoi`. */
export function nsisInt(s: string): number {
  let i = 0;
  let sign = 1;
  let base = 10;
  let top = '9';
  if (s[i] === '-') {
    i++;
    sign = -1;
  }
  if (s[i] === '0') {
    i++;
    if (s[i] >= '0' && s[i] <= '7') {
      base = 8;
      top = '7';
    }
    if (s[i] === 'x' || s[i] === 'X') {
      base = 16;
      i++;
    }
  }
  let v = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    let d: number;
    if (c >= '0' && c <= top) d = c.charCodeAt(0) - 48;
    else if (base === 16 && /[a-fA-F]/.test(c)) d = c.toLowerCase().charCodeAt(0) - 87;
    else break;
    v = (Math.imul(v, base) + d) >>> 0;
  }
  return Math.imul(v | 0, sign) | 0;
}

/** exec.c `EW_ASSIGNVAR`. `maxGiven`: the maxlen token is there and not `""`. */
export function nsisStrCpy(src: string, maxGiven: boolean, newlen: number, start: number): string {
  if (maxGiven && newlen === 0) return '';
  const l = src.length;
  let s = start < 0 ? l + start : start;
  if (s < 0) return '';
  if (s > l) s = l;
  let p = src.slice(s);
  if (newlen !== 0) {
    let n = newlen < 0 ? p.length + newlen : newlen;
    if (n < 0) n = 0;
    p = p.slice(0, n);
  }
  return p;
}

const fold = (s: string) => s.toLowerCase();

/**
 * WordFunc.nsh WordFindBody with the `#` option, step by step: `piece` is `StrCpy $8 $R0 $7 $6`, `start` is `$5`,
 * `i` is `$6`; the end of the string with no delimiter seen (`$8$5` = `0`) is error 1, which `#` returns as `1`.
 */
export function nsisWordCount(str: string, delim: string): number {
  if (str === '') return 1;
  let count = 0;
  let start = 0;
  let i = 0;
  for (;;) {
    const piece = nsisStrCpy(str, true, delim.length, i);
    if (piece === '' && start === 0) return 1;
    if (piece === '') {
      if (start !== i) count++;
      return count;
    }
    if (fold(piece) === fold(delim)) {
      if (start !== i) count++;
      i += delim.length;
      start = i;
      continue;
    }
    i++;
  }
}

/** WordFunc.nsh WordReplace with the `+` option: every occurrence, found case-insensitively. */
export function nsisReplaceAll(str: string, from: string, to: string): string {
  if (from === '') return str;
  let out = '';
  let i = 0;
  while (i < str.length) {
    if (fold(str.slice(i, i + from.length)) === fold(from)) {
      out += to;
      i += from.length;
    } else out += str[i++];
  }
  return out;
}

class Machine {
  vars = new Map<string, string>();
  names: string[];
  errors = false;
  messages: NsisRun['messages'] = [];
  errorLevel?: number;
  finds = new Map<string, string[]>();
  handles = 0;

  constructor(
    private world: NsisWorld,
    declared: string[],
  ) {
    for (const n of [...Array.from({ length: 10 }, (_, i) => `${i}`), ...Array.from({ length: 10 }, (_, i) => `R${i}`), ...declared]) this.vars.set(n, '');
    for (const [k, v] of Object.entries(world.vars)) this.vars.set(k, v);
    this.names = [...this.vars.keys()].sort((a, b) => b.length - a.length);
  }

  value(tok: Token, at: number): string {
    const s = tok.text;
    let out = '';
    for (let i = 0; i < s.length; ) {
      if (s[i] !== '$') {
        out += s[i++];
        continue;
      }
      const next = s[i + 1];
      if (next === '$') {
        out += '$';
        i += 2;
        continue;
      }
      if (next === '\\') {
        const e = s[i + 2];
        const map: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', "'": "'", '`': '`' };
        if (!(e in map)) throw new Error(`line ${at}: $\\${e} is not simulated`);
        out += map[e];
        i += 3;
        continue;
      }
      if (next === '{') throw new Error(`line ${at}: an unknown define in ${JSON.stringify(s)}`);
      const name = this.names.find((n) => s.startsWith(n, i + 1));
      if (!name) throw new Error(`line ${at}: an unknown variable in ${JSON.stringify(s)}`);
      out += this.vars.get(name)!;
      i += 1 + name.length;
    }
    return out;
  }

  target(tok: Token, at: number): string {
    const name = tok.text.startsWith('$') ? tok.text.slice(1) : '';
    if (!this.vars.has(name)) throw new Error(`line ${at}: ${tok.text} is not a variable`);
    return name;
  }

  set(name: string, v: string, at: number): void {
    if (v.length >= NSIS_MAX_STRLEN) throw new Error(`line ${at}: a value of ${v.length} characters (NSIS_MAX_STRLEN is ${NSIS_MAX_STRLEN}): not simulated`);
    this.vars.set(name, v);
  }

  test(c: Cond, at: number): boolean {
    let r: boolean;
    if (c.kind === 'exists') r = this.world.exists(this.value(c.path, at));
    else if (c.kind === 'errors') {
      r = this.errors;
      this.errors = false;
    } else {
      const a = this.value(c.a, at);
      const b = this.value(c.b, at);
      if (c.op === '==') r = fold(a) === fold(b);
      else if (c.op === '!=') r = fold(a) !== fold(b);
      else {
        const x = nsisInt(a);
        const y = nsisInt(b);
        r = c.op === '<' ? x < y : c.op === '<=' ? x <= y : c.op === '>' ? x > y : x >= y;
      }
    }
    return c.not ? !r : r;
  }

  chain(ch: Chain): boolean {
    if (ch.join === 'and') {
      for (const c of ch.conds) if (!this.test(c, ch.at)) return false;
      return true;
    }
    for (const c of ch.conds) if (this.test(c, ch.at)) return true;
    return false;
  }

  run(nodes: Node[]): void {
    for (const n of nodes) {
      if (n.kind === 'stmt') this.stmt(n.line);
      else if (n.kind === 'if') {
        const b = n.branches.find((x) => this.chain(x.chain));
        this.run(b ? b.body : n.otherwise);
      } else {
        for (let round = 0; ; round++) {
          if (round > MAX_LOOP_ROUNDS) throw new Error(`line ${n.at}: the loop does not end`);
          if (n.pre && !this.chain(n.pre)) break;
          try {
            this.run(n.body);
          } catch (e) {
            if (e instanceof BreakSignal) break;
            throw e;
          }
        }
      }
    }
  }

  stmt(line: Line): void {
    const { at, toks } = line;
    const op = toks[0].text;
    const args = toks.slice(1);
    const need = (min: number, max = min) => {
      if (args.length < min || args.length > max) throw new Error(`line ${at}: ${op} with ${args.length} arguments is not simulated`);
    };
    switch (op) {
      case 'StrCpy': {
        need(2, 4);
        const maxTok = args[2];
        const maxGiven = maxTok !== undefined && maxTok.text !== '';
        const newlen = maxTok ? nsisInt(this.value(maxTok, at)) : 0;
        const start = args[3] ? nsisInt(this.value(args[3], at)) : 0;
        this.set(this.target(args[0], at), nsisStrCpy(this.value(args[1], at), maxGiven, newlen, start), at);
        return;
      }
      case 'StrLen':
        need(2);
        this.set(this.target(args[0], at), String(this.value(args[1], at).length), at);
        return;
      case 'IntOp': {
        need(4);
        const a = nsisInt(this.value(args[1], at));
        const b = nsisInt(this.value(args[3], at));
        const o = args[2].text;
        let r: number;
        if (o === '+') r = (a + b) | 0;
        else if (o === '-') r = (a - b) | 0;
        else if (o === '*') r = Math.imul(a, b);
        else if ((o === '/' || o === '%') && b !== 0) r = o === '/' ? (a / b) | 0 : a % b | 0;
        else throw new Error(`line ${at}: IntOp ${o} is not simulated`);
        this.set(this.target(args[0], at), String(r), at);
        return;
      }
      case '${WordFind}': {
        need(4);
        if (this.value(args[2], at) !== '#') throw new Error(`line ${at}: \${WordFind} options other than "#" are not simulated`);
        this.set(this.target(args[3], at), String(nsisWordCount(this.value(args[0], at), this.value(args[1], at))), at);
        return;
      }
      case '${WordReplace}': {
        need(5);
        if (this.value(args[3], at) !== '+') throw new Error(`line ${at}: \${WordReplace} options other than "+" are not simulated`);
        this.set(this.target(args[4], at), nsisReplaceAll(this.value(args[0], at), this.value(args[1], at), this.value(args[2], at)), at);
        return;
      }
      case 'FindFirst': {
        need(3);
        const pattern = this.value(args[2], at);
        if (!pattern.endsWith('\\*')) throw new Error(`line ${at}: FindFirst only on "<dir>\\*" is simulated`);
        const dir = pattern.slice(0, -2);
        const entries = this.world.list(dir);
        const handle = this.target(args[0], at);
        const name = this.target(args[1], at);
        if (entries === null) {
          this.set(handle, '', at);
          this.set(name, '', at);
          this.errors = true;
          return;
        }
        const root = /^[A-Za-z]:$/.test(dir);
        const all = [...(root ? [] : ['.', '..']), ...entries];
        const h = `find${++this.handles}`;
        this.finds.set(h, all.slice(1));
        this.set(handle, h, at);
        this.set(name, all[0] ?? '', at);
        if (all.length === 0) this.errors = true;
        return;
      }
      case 'FindNext': {
        need(2);
        const rest = this.finds.get(this.value(args[0], at));
        const name = this.target(args[1], at);
        const next = rest?.shift();
        if (next === undefined) {
          this.set(name, '', at);
          this.errors = true;
        } else this.set(name, next, at);
        return;
      }
      case 'FindClose':
        need(1);
        this.finds.delete(this.value(args[0], at));
        return;
      case 'MessageBox': {
        need(2, 4);
        if (args.length > 2 && !(args.length === 4 && args[2].text === '/SD')) throw new Error(`line ${at}: MessageBox with return labels is not simulated`);
        this.messages.push({ options: args[0].text, text: this.value(args[1], at) });
        return;
      }
      case 'SetErrorLevel':
        need(1);
        this.errorLevel = nsisInt(this.value(args[0], at));
        return;
      case 'Quit':
        need(0);
        throw new QuitSignal();
      case 'ClearErrors':
        need(0);
        this.errors = false;
        return;
      case 'SetErrors':
        need(0);
        this.errors = true;
        return;
      case '${Break}':
        need(0);
        throw new BreakSignal();
      default:
        throw new Error(`line ${at}: ${op} is not simulated`);
    }
  }
}

/** Run `Function <name>` of `script` (the text of an .nsi file) in `world`. */
export function runNsisFunction(script: string, name: string, world: NsisWorld): NsisRun {
  const source = script.split('\n').map((l) => l.replace(/\r$/, ''));
  const start = source.findIndex((l) => l.trim() === `Function ${name}`);
  if (start < 0) throw new Error(`no Function ${name}`);
  const end = source.findIndex((l, i) => i > start && l.trim() === 'FunctionEnd');
  if (end < 0) throw new Error(`Function ${name} has no FunctionEnd`);
  const declared = source.flatMap((l, i) => {
    const t = tokenize(l, i + 1);
    return t[0]?.text === 'Var' ? [t[1].text === '/GLOBAL' ? t[2].text : t[1].text] : [];
  });
  const lines = expand(
    source.slice(start + 1, end).map((text, k) => ({ at: start + 2 + k, text })),
    world.defines,
    macrosOf(source),
  );
  const tree = parseBlock(lines, { i: 0 }, []);
  const m = new Machine(world, declared);
  let quit = false;
  try {
    m.run(tree);
  } catch (e) {
    if (e instanceof QuitSignal) quit = true;
    else if (e instanceof BreakSignal) throw new Error(`Function ${name}: \${Break} outside a loop`);
    else throw e;
  }
  return { vars: Object.fromEntries(m.vars), messages: m.messages, ...(m.errorLevel !== undefined ? { errorLevel: m.errorLevel } : {}), quit };
}
