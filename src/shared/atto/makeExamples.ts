/**
 * Makes the example reports in `examples/` (docs/spec.md §15.9) from programs and the copy of the checker. `scripts/atto-core.mjs` runs it,
 * and `core.test.ts` holds the files equal to what it gives. The drawing is built and tested against them.
 */
import { findTypes, readShape } from './analyse';
import type { AttoExample, AttoVersion } from './contract';

const head = (name: string) => `atto core 1\nunit examples/${name}\n\n`;

const CHANGED = `${head('changed')}fn mix(int n, float level)
  var sum = 0
  for i in 0 .. n
    sum += 2
  return sum

fn main()
  do print(mix(3, 0.25))
`;

/** `text` null: the program of this name in `programs/`. `after`: the example that is the version before this one. */
const EXAMPLES: { name: string; about: string; text: string | null; after?: string }[] = [
  { name: 'same', about: 'One function with three uses: with an int, a float and an option.', text: null },
  { name: 'tour', about: 'The worked examples: a lambda used with two types, conversions, two signs for division, a loop with a var, a function that calls itself.', text: null },
  { name: 'errors', about: 'Six errors: one only in a use, two calls away; two types at one operator; nothing decides; does not fit; the wrong sign for a division, twice.', text: null },
  { name: 'clock', about: 'Whole numbers: div and %. A fraction of two whole numbers with conversions that can lose a value.', text: null },
  { name: 'curves', about: 'Functions that take and give functions; lambdas with named values; a loop variable that nothing reads.', text: null },
  { name: 'mandelbrot', about: 'A loop with two vars that depend on each other, and a return inside of it.', text: null },
  { name: 'primes', about: 'A function handed to another one, and one that calls itself.', text: null },
  { name: 'root', about: 'A while loop, used with two kinds of fraction.', text: null },
  { name: 'synth', about: 'A small synthesizer: seven functions, a voice used with a function and with a lambda.', text: null },
  {
    name: 'blocks',
    about: 'Every kind of line: note, if with elif and else, while with break and continue, for in for, a lambda in a lambda, ids, conversions that can lose a value.',
    text: `${head('blocks')}fn@k3f9 soft(x, k)
  note soft knee above k
  if x <= k
    return x
  let over = x - k
  return k + over / (1 + over)

fn sort(n, int low)
  var@w1x2 steps = 0
  var left = n
  while left > low
    if left % 2 == 0
      left div= 2
    elif left == 7
      note seven is left out
      break
    else
      left -= 1
      continue
    steps += 1
  return steps

fn void table(size)
  for row in 0 .. size
    for column in 0 .. row
      do print(row * column)

fn main()
  let float level = 0.8
  let add = \${ x -> \${ y -> x + y } }
  do print(soft(level, 0.5))
  let int count = sort(100, 3)
  let u8 small = to<u8>(count)
  do table(small)
  do print(add(1)(2))
  do print(add(1.5)(to<float>(count)))
`,
  },
  {
    name: 'nested',
    about: 'A lambda that calls itself with other types, a function handed on through two calls, one name with many readers.',
    text: `${head('nested')}fn use(f, x)
  return f(x)

fn twice(f, x)
  return use(f, use(f, x))

fn main()
  let float k = 0.5
  let g = \${ $1 <= 0 ? to<int>($2 + $2) : $0($0, $1 - 1, 300) }
  let u8 b = 3
  do print(g(g, 1, b))
  do print(twice(\${ $0 * k }, k))
  do print(twice(\${ $0 + 1 }, 4))
  do print(k + k * k)
  do print(use(\${ $0 - k }, k))
`,
  },
  {
    name: 'broken',
    about: 'Lines that cannot be read, one of them with lines below it. All other lines and functions keep their types.',
    text: `${head('broken')}fn half(x)
  let y = x *
  return y

fn count(n)
  var sum = 0
  while sum <
    sum += n
  return sum

fn double(x)
  return x + x

fn main()
  do print(half(4.0))
  do print(count(3))
  do print(double(4))
`,
  },
  { name: 'no-header', about: 'Not an atto file: no functions, one error.', text: 'hello\nworld\n' },
  { name: 'change-before', about: 'The version before `change-after`: sum is an int.', text: CHANGED },
  {
    name: 'change-after',
    about: 'A line was put in, and sum is a float now, also in lines that nobody touched.',
    text: CHANGED.replace('    sum += 2\n', '    note the level decides the type of sum\n    sum += 2\n    sum = sum * level\n'),
    after: 'change-before',
  },
];

export const EXAMPLE_NAMES = EXAMPLES.map((e) => e.name);

/** JSON with a line for each function, wire, place …, so that a change can be read. */
function print(x: unknown, depth: number): string {
  if (depth && Array.isArray(x) && x.length) return `[\n${x.map((v) => print(v, depth - 1)).join(',\n')}\n]`;
  if (!depth || Array.isArray(x) || x === null || typeof x !== 'object') return JSON.stringify(x);
  const entries = Object.entries(x).filter(([, v]) => v !== undefined);
  return `{\n${entries.map(([k, v]) => `${JSON.stringify(k)}: ${print(v, depth - 1)}`).join(',\n')}\n}`;
}

/** File name → text. `program` gives the text of a program in `programs/`. */
export function makeExamples(program: (name: string) => string): Record<string, string> {
  const out: Record<string, string> = {};
  const versions = new Map<string, AttoVersion>();
  for (const { name, about, text: own, after } of EXAMPLES) {
    const text = own ?? program(name);
    const last = after ? versions.get(after)! : null;
    const req = { run: last ? 2 : 1, version: name, text, last, seen: last };
    const shape = readShape(req);
    const { report, changes } = findTypes(req, shape);
    versions.set(name, { version: name, shape, report });
    const example: AttoExample = { about, text, shape, report, changes };
    out[`examples/${name}.json`] = `${print(example, 3)}\n`;
  }
  return out;
}
