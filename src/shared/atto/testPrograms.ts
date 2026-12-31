/**
 * Random atto programs and random edits, for the property tests of `src/shared/atto/` and of the drawing. Tests only.
 *
 * `randomProgram` writes every kind of line and expression, with names that mostly exist. Its programs can be read; whether their types
 * fit is left to chance. `damage` changes letters without a plan, so that most results cannot be read.
 */
import type { Rng } from '../testHelpers';

interface Scope {
  names: string[];
  vars: string[];
  loop: boolean;
}

class Writer {
  private n = 0;
  readonly out: string[] = [];
  readonly fns: { name: string; params: number }[] = [];
  private readonly r: Rng;

  constructor(r: Rng) {
    this.r = r;
  }

  private fresh(): string {
    return `${this.r.pick(['x', 'sum', 'level', 'n'])}${++this.n}`;
  }

  private number(): string {
    return this.r.pick(['0', '1', '2', '7', '300', '0.5', '1.25', '1e3', '0x1F']);
  }

  expr(names: readonly string[], depth: number, pins = 0): string {
    const r = this.r;
    const leaf = () => (pins && r.chance(0.5) ? `$${r.int(pins)}` : names.length && r.chance(0.7) ? r.pick(names) : this.number());
    if (depth <= 0 || r.chance(0.25)) return leaf();
    const e = () => this.expr(names, depth - 1, pins);
    switch (r.int(13)) {
      case 0:
        return `(${e()})`;
      case 1:
        return `-${leaf()}`;
      case 2:
        return `!(${e()} < ${e()})`;
      case 3:
        return `some(${e()})`;
      case 4:
        return r.pick(['none', 'true', 'false']);
      case 5:
        return `(${e()} < ${e()} ? ${e()} : ${e()})`;
      case 6:
        return `to<${r.pick(['int', 'float', 'u8', 'f64'])}>(${e()})`;
      case 7:
        return `\${ ${this.expr(names, depth - 1, 1 + r.int(2))} }`;
      case 8: {
        const p = this.fresh();
        return `\${ ${r.chance(0.3) ? 'int ' : ''}${p} -> ${this.expr([...names, p], depth - 1)} }`;
      }
      case 9:
      case 10:
        if (this.fns.length) {
          const f = r.pick(this.fns);
          return `${f.name}(${Array.from({ length: f.params }, e).join(', ')})`;
        }
        return leaf();
      default:
        return `(${e()} ${r.pick(['+', '-', '*', '/', 'div', '%'])} ${e()})`;
    }
  }

  block(depth: number, size: number, scope: Scope): void {
    const r = this.r;
    const mine: Scope = { names: [...scope.names], vars: [...scope.vars], loop: scope.loop };
    const put = (text: string) => void this.out.push('  '.repeat(depth) + text);
    const tag = () => (r.chance(0.05) ? `@t${1000 + this.n++}` : '');
    const inner = (loop = mine.loop, extra: string[] = []) => this.block(depth + 1, 1 + r.int(3), { names: [...mine.names, ...extra], vars: mine.vars, loop });
    const cond = () => `${this.expr(mine.names, 1)} ${r.pick(['<', '==', '>='])} ${this.expr(mine.names, 1)}`;
    for (let i = 0; i < size; i++) {
      const q = r.int(16);
      if (q < 5) {
        const word = r.pick(['let', 'var']);
        const name = this.fresh();
        put(`${word}${tag()} ${r.chance(0.3) ? `${r.pick(['int', 'float', 'u8'])} ` : ''}${name} = ${this.expr(mine.names, 2)}`);
        mine.names.push(name);
        if (word === 'var') mine.vars.push(name);
      } else if (q < 8 && mine.vars.length) put(`${r.pick(mine.vars)} ${r.pick(['=', '+=', '-=', '*=', '/=', 'div='])} ${this.expr(mine.names, 2)}`);
      else if (q === 8) put(`note ${r.pick(['about this', 'x', 'a  b'])}`);
      else if (q === 9 && depth < 4) {
        put(`if${tag()} ${cond()}`);
        inner();
        while (r.chance(0.3)) {
          put(`elif ${cond()}`);
          inner();
        }
        if (r.chance(0.5)) {
          put('else');
          inner();
        }
      } else if (q === 10 && depth < 4) {
        put(`while ${cond()}`);
        inner(true);
      } else if (q === 11 && depth < 4) {
        const name = this.fresh();
        put(`for ${name} in 0 .. ${this.expr(mine.names, 1)}`);
        inner(true, [name]);
      } else if (q === 12 && mine.loop) put(r.pick(['break', 'continue']));
      else put(`do${tag()} print(${this.expr(mine.names, 2)})`);
    }
  }
}

export function randomProgram(r: Rng, functions = 4, lines = 5): string {
  const w = new Writer(r);
  w.out.push('atto core 1', 'unit random/program');
  const count = 1 + r.int(functions);
  for (let i = 0; i < count; i++) {
    const params = Array.from({ length: r.int(3) }, (_, j) => `p${j}`);
    w.out.push('', `fn${r.chance(0.1) ? `@f${1000 + i}` : ''} f${i}(${params.map((p) => (r.chance(0.2) ? `int ${p}` : p)).join(', ')})`);
    w.block(1, 1 + r.int(lines), { names: params, vars: [], loop: false });
    if (r.chance(0.7)) w.out.push(`  return ${w.expr(params, 2)}`);
    w.fns.push({ name: `f${i}`, params: params.length });
  }
  w.out.push('', 'fn main()');
  w.block(1, 1 + r.int(lines), { names: [], vars: [], loop: false });
  return `${w.out.join('\n')}\n`;
}

/** The text with one to three pieces taken out, doubled or replaced. */
export function damage(r: Rng, text: string): string {
  let out = text;
  for (let n = 1 + r.int(3); n > 0; n--) {
    const at = r.int(out.length);
    const length = r.int(6);
    const put = r.pick(['', '', ' ', '\n', '  ', '(', ')', '}', '${ ', '@', 'else', 'fn ', 'let ', ' = ', '\u0000', 'é', out.slice(at, at + 12)]);
    out = out.slice(0, at) + put + out.slice(at + length);
  }
  return out;
}
