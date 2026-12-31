/** The sentences: for every need and type that a checker can say, and without the words of type theory. */
import { randomProgram } from '../../../../shared/atto/testPrograms';
import { makeRng } from '../../../../shared/testHelpers';
import { modelOf, PROGRAMS, fileOf } from './testViews';
import { rowsOf } from './rows';
import { NO_NAMES, WORDS, beadWord, changeSentence, errorHelp, errorText, fitsWord, givesWord, needSentence, typeHelp, typeNames, typeWord, useWord, widest, type TypeNames } from './words';

const names: TypeNames = {
  owner: new Map([['T', 'x'], ['T1', 'n'], ['T2', 'f']]),
  fits: new Map([['T', 'whole number'], ['T1', 'any type']]),
  given: new Map([['T4', 'f']]),
  lineOf: (node) => (node === 'main#4' ? 24 : undefined),
};

it.each([
  ['T1 == 3', 'n == 3 must work'],
  ['T * T', 'values of the type of x can be multiplied'],
  ['T < T', 'values of the type of x can be compared with <'],
  ['T4 > T4', 'values like what f gives can be compared with >'],
  ['T + T1', 'x + n must work'],
  ['-T', '-x must work'],
  ['T is a whole number', 'x must be a whole number'],
  ['T holds 300', '300 must fit in x'],
  ['option<T>', 'x must be a number, or true or false'],
  ['to<T>(T1)', 'n must be a number, it becomes the type of x'],
  ['to<float>(T1)', 'n must be a number, it becomes float'],
  ['print(T)', 'x can be printed'],
  ['T2(T) gives T4', 'f can be called with x'],
  ['T2(T, T1)', 'f can be called with x and n'],
  ['print(T2(T))', 'f can be called with x, and the result can be printed'],
  ['T4 is a value', 'what f gives must give a value'],
])('the need %s', (need, sentence) => {
  expect(needSentence(need, names)).toEqual({ text: sentence, known: true });
});

it('a need shows the words of the line where it has them, and one without a row as the checker wrote it', () => {
  expect(needSentence('T <= T', names, { text: 'x <= k', types: [] }).text).toBe('x <= k must work');
  expect(needSentence('T < T', names, { text: 'hits < limit', types: [['hits', 'n']] }).text).toBe('hits < limit must work (hits has the type of n)');
  expect(needSentence('T ~ T1', names)).toEqual({ text: 'T ~ T1', known: false });
});

it.each([
  ['s32', undefined, 'int'],
  ['f32', undefined, 'float'],
  ['T', undefined, 'same as x'],
  ['T', 'x', 'any whole number'],
  ['T1', 'n', 'any type'],
  ['T4', undefined, 'what f gives'],
  ['T9', undefined, 'depends on the use'],
  ['option<s32>', undefined, 'option<int>'],
  ['void', undefined, 'gives nothing'],
  ['lambda main#4', undefined, 'function in line 24'],
  ['fn half', undefined, 'the function half'],
  ['?', undefined, 'not known'],
])('the type %s beside %s', (type, self, word) => expect(typeWord(type, names, self)).toBe(word));

it('the longer words of a type, a use, a result, a conversion, an error and a change', () => {
  expect(typeHelp('int')).toBe('whole number, 32 bits');
  expect(typeHelp('u8')).toBe('whole number, 8 bits, never below 0');
  expect(typeHelp('float')).toBe('fraction, 32 bits');
  expect(typeHelp('option<int>')).toBe('an int, or nothing');
  expect(typeHelp('T')).toBe('');
  expect(fitsWord('nothing')).toBe('no type fits');
  expect(useWord({ args: ['s32', 'f32'] } as Parameters<typeof useWord>[0], names)).toBe('int, float');
  expect(givesWord('same as x')).toBe('gives the same type as x');
  expect(beadWord('float', true, names)).toEqual({ text: 'to float', help: 'a value can get lost here' });
  expect(beadWord('T', undefined, names).text).toBe('to type of x');
  expect(errorText({ text: 'lambda main#4 has no div; lambda does not convert to option<?>' }, names)).toBe('the function written in line 24 has no div; a function does not convert to option<not known>');
  const change = (c: object) => changeSentence({ label: 'n', edited: false, ...c } as Parameters<typeof changeSentence>[0], names, 'pick', { text: '8', line: 41 });
  // `T1` was the type of something else then: its former name must not be read with the names of today
  expect(change({ what: 'name', before: 'T1', beforeOpen: { T1: 'any type' }, after: 'u8' })).toBe('n in pick was any type, now u8');
  expect(change({ what: 'parameter', before: 'T1', beforeOpen: { T1: 'whole number' }, after: 'u8' })).toBe('n in pick took any whole number, now u8');
  expect(change({ what: 'name', before: 'option<T1>', beforeOpen: { T1: 'number' }, after: 'T' })).toBe('n in pick was option<any number>, now the same type as x');
  expect(change({ what: 'name', before: 'int', after: '200' })).toBe('n in pick was int, now a number that each use decides');
  expect(change({ what: 'value', before: 'int', after: 'u8 or float' })).toBe('8 in line 41 was int, now u8 or float');
  expect(errorHelp({ code: 'two-types' }, 'to<u32>(tiny)')).toContain('for example with to<u32>(tiny)');
  expect([widest('u8 and u32 for one value'), widest('int and float'), widest('bool and int'), widest('u64 and f32')]).toEqual(['u32', 'float', undefined, 'f32']);
  expect(typeWord('float or int?', names)).toBe('float or int?');
  expect(changeSentence({ what: 'result', before: 's32', after: 'f32' } as Parameters<typeof changeSentence>[0], names, 'mix')).toBe('what mix gives was int, now float');
});

const unknown = (text: string): string[] => {
  const file = fileOf(text);
  const out: string[] = [];
  for (const f of file.report?.functions ?? []) {
    const own = typeNames(f, () => 1);
    for (const n of f.needs) if (!needSentence(n.text, own).known) out.push(n.text);
  }
  return out;
};
it('knows every need of the examples', () => expect(Object.values(PROGRAMS).flatMap(unknown)).toEqual([]));
it('knows every need of random programs', () => {
  const out = new Set<string>();
  for (let seed = 1; seed <= 150; seed++) for (const n of unknown(randomProgram(makeRng(seed)))) out.add(n);
  expect([...out]).toEqual([]);
});

it('no word of type theory reaches a person', () => {
  const bad = /\b(generic|instance|polymorphic|infer|constraint|arity|AST|lambda)\b/i;
  const said = [...Object.values(WORDS).map((w) => (typeof w === 'function' ? String((w as (x: never) => string)(2 as never)) : w))];
  for (const text of Object.values(PROGRAMS)) {
    const file = fileOf(text);
    said.push(...rowsOf(modelOf(file, { open: file.shape.functions.map((f) => ({ path: [f.key], by: 'click' as const })) })).map((r) => r.label));
  }
  expect(said.filter((s) => bad.test(s))).toEqual([]);
  expect(typeWord('lambda x#1', NO_NAMES)).toBe('a function');
});
