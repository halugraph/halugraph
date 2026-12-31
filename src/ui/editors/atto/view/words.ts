/**
 * What the page says for what the checker says (docs/spec.md §15.6), for somebody who does not know type theory. Every sentence
 * of the drawing is here. Nothing is computed about types: a type is a text of the report, and this only names it.
 */
import type { AttoError, AttoErrorCode, AttoFunctionReport, AttoLambdaReport, AttoNeed, AttoTypeChange, AttoUse } from '../../../../shared/atto/contract';

/** What a type text of one function is told with. */
export interface TypeNames {
  /** Of an open type: the first parameter that has it. */
  owner: ReadonlyMap<string, string>;
  /** Of an open type: what fits, in the checker's few words. */
  fits: ReadonlyMap<string, string>;
  /** Of an open type that nothing in the header has: the function parameter whose call gives it. */
  given: ReadonlyMap<string, string>;
  /** The file's line of a node, for a function written inside a line. */
  lineOf(node: string): number | undefined;
}

export const NO_NAMES: TypeNames = { owner: new Map(), fits: new Map(), given: new Map(), lineOf: () => undefined };

const ALIAS: Record<string, string> = { s32: 'int', f32: 'float' };
const LAMBDA = /\blambda ([\w.]+#\d+)/g;
/** An open type starts with a capital, a type of the language never does. */
const OPEN = /\b[A-Z]\w*\b/g;
export const isOpenType = (type: string): boolean => /^[A-Z]\w*$/.test(type);
export const hasOpenType = (type: string): boolean => /\b[A-Z]\w*\b/.test(type.replace(LAMBDA, '').replace(/^fn \S+$/, ''));
const isBareNumber = (type: string): boolean => /^-?[\d.]/.test(type);

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** `any whole number`, from the checker's `whole number`. */
export function fitsWord(fits: string | undefined): string {
  if (!fits || fits === 'any type') return 'any type';
  return fits === 'nothing' ? 'no type fits' : `any ${fits}`;
}

/** A type as it stands beside a name. `self`: the name it stands beside, so that `x` does not say *as x*. */
export function typeWord(type: string, names: TypeNames, self?: string): string {
  if (ALIAS[type]) return ALIAS[type];
  if (type === '?') return 'not known';
  // two types that met by mistake, `float or int?`
  if (type.endsWith('?')) return type;
  if (type === 'void') return 'gives nothing';
  if (isBareNumber(type)) return 'a number';
  if (type.startsWith('fn ')) return `the function ${type.slice(3)}`;
  const lambda = /^lambda ([\w.]+#\d+)$/.exec(type);
  if (lambda) {
    const line = names.lineOf(lambda[1]);
    return line === undefined ? 'a function' : `function in line ${line}`;
  }
  if (/ or /.test(type)) return type.split(' or ').map((t) => typeWord(t, names, self)).join(' or ');
  if (isOpenType(type)) {
    const owner = names.owner.get(type);
    if (owner !== undefined && owner !== self) return `same as ${owner}`;
    if (owner !== undefined) return fitsWord(names.fits.get(type));
    const given = names.given.get(type);
    return given === undefined ? 'depends on the use' : `what ${given} gives`;
  }
  const option = /^option<(.*)>$/.exec(type);
  if (option) return `option<${typeWord(option[1], names, self)}>`;
  return type;
}

/** What a function gives, from the word of its type. */
export function givesWord(type: string): string {
  if (type === 'gives nothing') return type;
  if (type === 'not known') return 'what it gives is not known';
  if (type === 'depends on the use') return 'what it gives depends on the use';
  return type.startsWith('same as ') ? `gives the ${type.replace('same as', 'same type as')}` : `gives ${type}`;
}

/** The longer words of a hover or a sheet; '' if the type says it all. */
export function typeHelp(type: string): string {
  const whole = /^([su])(8|16|32|64)$/.exec(type === 'int' ? 's32' : type);
  if (whole) return `whole number, ${whole[2]} bits${whole[1] === 'u' ? ', never below 0' : ''}`;
  const fraction = /^f(32|64)$/.exec(type === 'float' ? 'f32' : type);
  if (fraction) return `fraction, ${fraction[1]} bits`;
  if (type === 'bool') return 'true or false';
  const option = /^option<(.*)>$/.exec(type);
  if (option && !hasOpenType(option[1])) return `${/^[aeiou]/.test(option[1]) ? 'an' : 'a'} ${option[1]}, or nothing`;
  return '';
}

/** `int, float`: the types of a use, one word for each parameter. */
export function useWord(use: AttoUse, names: TypeNames): string {
  return use.args.length ? use.args.map((a) => typeWord(a, names)).join(', ') : 'no values';
}

// ---- needs ------------------------------------------------------------------------------------------------------------------

/** Replaces the open types of a need by names of parameters. */
function named(text: string, names: TypeNames): string {
  const tidy = text.replace(LAMBDA, (_, node: string) => {
    const line = names.lineOf(node);
    return line === undefined ? 'a function' : `the function in line ${line}`;
  });
  return tidy.replace(OPEN, (t) => names.owner.get(t) ?? (names.given.has(t) ? `what ${names.given.get(t)} gives` : t));
}

const listOf = (args: string): string => args.replace(/, ([^,]*)$/, ' and $1');

/**
 * One need as a sentence, and whether the table had a row for it. `written`: the words of the line that asks. `hits < limit` is then
 * said as it stands, with what an open type has to do with `hits`. Without them two values of one type have no words of their own.
 */
export function needSentence(text: string, names: TypeNames, written?: Written): { text: string; known: boolean } {
  const say = (s: string) => ({ text: s, known: true });
  const of = (t: string) => named(t, names);
  let m: RegExpExecArray | null;
  if ((m = /^(\S+) is a whole number$/.exec(text))) return say(`${of(m[1])} must be a whole number`);
  if ((m = /^(\S+) holds (\S+)$/.exec(text))) return say(`${m[2]} must fit in ${of(m[1])}`);
  if ((m = /^option<(\w+)>$/.exec(text))) return say(`${of(m[1])} must be a number, or true or false`);
  if ((m = /^(.+) is a value$/.exec(text))) return say(`${of(m[1])} must give a value`);
  if ((m = /^to<([\w<>]+)>\((.+)\)$/.exec(text))) {
    const to = isOpenType(m[1]) ? `the type of ${of(m[1])}` : (ALIAS[m[1]] ?? m[1]);
    // a source that is settled asks nothing of itself: then the need is about the target
    if (!hasOpenType(m[2])) return say(isOpenType(m[1]) ? `${of(m[1])} must be a number` : `${m[2]} becomes ${to}`);
    return say(isOpenType(m[1]) && of(m[1]) === of(m[2]) ? `${of(m[2])} must be a number` : `${of(m[2])} must be a number, it becomes ${to}`);
  }
  if ((m = /^print\((\w+)\((.*)\)\)$/.exec(text))) return say(`${of(m[1])} can be called with ${listOf(of(m[2])) || 'nothing'}, and the result can be printed`);
  if ((m = /^print\((.+)\)$/.exec(text))) return say(`${of(m[1])} can be printed`);
  if ((m = /^(\w+)\((.*?)\)(?: gives (.+))?$/.exec(text)) && (isOpenType(m[1]) || /^[a-z_]\w*$/.test(m[1]))) {
    const gives = m[3] === undefined || (isOpenType(m[3]) && !names.owner.has(m[3])) ? '' : isOpenType(m[3]) ? `, and gives the type of ${of(m[3])}` : `, and gives ${typeWord(m[3], names)}`;
    return say(`${of(m[1])} can be called with ${listOf(of(m[2])) || 'nothing'}${gives}`);
  }
  if (written && (/^-\w+$/.test(text) || SIGNS.test(text))) return say(`${written.text} must work${written.types.map(([name, type]) => ` (${name} has the type of ${type})`).join('')}`);
  if ((m = /^-(\w+)$/.exec(text))) return say(`-${of(m[1])} must work`);
  if ((m = SIGNS.exec(text))) {
    const [left, right] = [of(m[1]), of(m[3])];
    if (left === right && hasOpenType(m[1])) return say(`${/^what /.test(left) ? `values like ${left}` : `values of the type of ${left}`} can be ${DONE[m[2]] ?? `compared with ${m[2]}`}`);
    return say(`${left} ${m[2]} ${right} must work`);
  }
  return { text, known: false };
}

const SIGNS = /^(.+?) ([-+*/%]|div|==|!=|<=?|>=?) (.+)$/;
const DONE: Record<string, string> = { '+': 'added', '-': 'subtracted', '*': 'multiplied', '/': 'divided', div: 'divided with div', '%': 'divided with %' };

/** The words of a line for a need. `types`: names in it that are no parameters, each with the parameter whose type it has. */
export interface Written {
  text: string;
  types: [string, string][];
}

/** The names a report's types are told with. `lineOf`: from the shape. */
export function typeNames(report: Pick<AttoFunctionReport | AttoLambdaReport, 'params' | 'open' | 'needs'> | undefined, lineOf: TypeNames['lineOf'], outer?: TypeNames): TypeNames {
  const owner = new Map(outer?.owner);
  const fits = new Map(outer?.fits);
  const given = new Map(outer?.given);
  for (const p of report?.params ?? []) if (isOpenType(p.type) && !owner.has(p.type)) owner.set(p.type, p.name);
  // `option<T1>` alone: T1 is told as what is in the parameter
  for (const p of report?.params ?? []) for (const t of p.type.match(OPEN) ?? []) if (!owner.has(t)) owner.set(t, `what is in ${p.name}`);
  for (const o of report?.open ?? []) fits.set(o.name, o.fits);
  for (const n of report?.needs ?? []) {
    const m = /^(\w+)\(.*\) gives (\w+)$/.exec(n.text);
    if (m && isOpenType(m[2]) && !owner.has(m[2]) && !given.has(m[2]) && owner.has(m[1])) given.set(m[2], owner.get(m[1])!);
  }
  return { owner, fits, given, lineOf };
}

/** Needs that another one of the list already says: a whole number can be added. The rest keeps its order, the telling ones first. */
export function needOrder(needs: readonly AttoNeed[]): AttoNeed[] {
  const rank = (n: AttoNeed) => (/ is a whole number$/.test(n.text) ? 0 : / holds /.test(n.text) ? 2 : 1);
  return needs.map((n, i) => ({ n, i })).sort((a, b) => rank(a.n) - rank(b.n) || a.i - b.i).map((x) => x.n);
}

// ---- errors -----------------------------------------------------------------------------------------------------------------

const HELP: Record<AttoErrorCode, string> = {
  syntax: 'The text cannot be read here. The other lines are still read.',
  name: 'Nothing has this name here. Look for a spelling mistake, or declare it above.',
  'two-types': 'Two things that must have the same type do not.',
  'no-fit': 'The number is too large, or not of the kind that this type holds. Choose another type or another number.',
  'not-possible': 'This type cannot do this. Choose another one, or convert first.',
  undecided: 'Nothing says which type this has. Write one.',
  'no-return': 'On one way through the function nothing is returned.',
  endless: 'This would go on without an end. Write the types in the header, or call it with the same types.',
  limit: 'This is more than the checker looks at. Split it in smaller parts.',
};

export function errorText(e: Pick<AttoError, 'text'>, names: TypeNames): string {
  const text = e.text.replace(/\blambda\b(?! [\w.]+#\d)/g, 'a function').replace(/<\?>/g, '<not known>');
  return text.replace(LAMBDA, (_, node: string) => {
    const line = names.lineOf(node);
    return line === undefined ? 'a function' : `the function written in line ${line}`;
  });
}
/** `convert`: a conversion that would do here, `to<u32>(tiny)`. */
export const errorHelp = (e: Pick<AttoError, 'code'>, convert?: string): string => `${HELP[e.code] ?? ''}${e.code !== 'two-types' ? '' : convert ? ` Convert one of them, for example with ${convert}.` : ' Change one of them.'}`;

/** Of the number types that a text names the one that holds the most. */
export function widest(text: string): string | undefined {
  const rank = (t: string) => {
    const [kind, bits] = t === 'int' ? ['s', 32] : t === 'float' ? ['f', 32] : [t[0], Number(t.slice(1))];
    return (kind === 'f' ? 1000 : 0) + Number(bits) + (kind === 's' ? 1 : 0);
  };
  const all = [...new Set(text.match(/\b(?:int|float|[su](?:8|16|32|64)|f(?:32|64))\b/g) ?? [])];
  return all.length < 2 ? undefined : all.reduce((a, b) => (rank(b) > rank(a) ? b : a));
}

// ---- the rest ---------------------------------------------------------------------------------------------------------------

/** The former type. An open one is told by what fitted it: whose type it was is in another report. */
export function formerWord(c: Pick<AttoTypeChange, 'before' | 'beforeOpen'>): string {
  return typeWord(c.before, { ...NO_NAMES, owner: new Map(Object.keys(c.beforeOpen ?? {}).map((t) => [t, t])), fits: new Map(Object.entries(c.beforeOpen ?? {})) }, isOpenType(c.before) ? c.before : undefined).replace(/same as (\w+)/g, (_, t: string) => fitsWord(c.beforeOpen?.[t]));
}
/** The type of today in the middle of a sentence. */
export function currentWord(c: AttoTypeChange, names: TypeNames): string {
  const now = typeWord(c.after, names, c.what === 'parameter' ? c.label : undefined);
  if (now === 'a number') return 'a number that each use decides';
  return now.startsWith('same as ') ? `the same type as ${now.slice(8)}` : now === 'depends on the use' ? 'another type in each use' : now;
}
/** `sum in mix was int, now float`. `where`: of a value, its words and its line. */
export function changeSentence(c: AttoTypeChange, names: TypeNames, fnName: string, where?: { text: string; line: number }): string {
  const what = c.what === 'result' ? `what ${fnName} gives` : c.what !== 'value' ? `${c.label} in ${fnName}` : where ? `${where.text} in line ${where.line}` : `“${c.label}” in ${fnName}`;
  return `${what} ${c.what === 'parameter' && c.beforeOpen ? 'took' : 'was'} ${formerWord(c)}, now ${currentWord(c, names)}`;
}

export const WORDS = {
  readOnly: 'Read only',
  readOnlyHelp: (file: string) => `You can look at this program here, not change it. Ask the agent, or edit ${file} in your own editor; the drawing follows.`,
  usedIn: (n: number, cut = 0) => (cut > 0 ? (n === 0 ? 'uses not counted' : `used in ${plural(n, 'place')} or more`) : n === 0 ? 'not used' : `used in ${plural(n, 'place')}`),
  cut: (n: number) => `This program is very long. ${plural(n, 'line')} ${n === 1 ? 'is' : 'are'} drawn without what is in them: calls there cannot be opened, and uses there are not counted.`,
  typesNotKnown: 'types not known, because of the error',
  starts: 'the program starts here',
  showTypes: 'Show types for',
  anyType: 'any type',
  sameAbove: 'the same as above',
  finding: 'Finding the types…',
  overTime: 'Finding the types took too long, so the program is drawn without them.',
  crashed: 'The checker broke down. That is a fault of the checker, not of the program. The program is drawn without types.',
  tryAgain: 'Try again',
  openHere: 'Open here',
  closeHere: 'Close',
  openTab: 'Open in a tab',
  notEdited: 'This line was not edited.',
  tooMany: 'That would be too much for one drawing. Open it in a tab.',
  fold: (n: number) => `${plural(n, 'line')}, zoom in`,
  round: 'changes in each round',
  asTree: 'Show as a tree',
  asText: 'Show as text',
} as const;

export function beadWord(to: string, loses: boolean | undefined, names: TypeNames): { text: string; help: string } {
  const type = typeWord(to, names);
  const help = loses === undefined ? 'whether a value can get lost depends on the use' : loses ? 'a value can get lost here' : 'no value gets lost here';
  return { text: `to ${isOpenType(to) ? `type of ${names.owner.get(to) ?? 'the use'}` : type}`, help };
}
