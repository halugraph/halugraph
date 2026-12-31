/**
 * atto programs in halugraph (docs/spec.md §15): the types between the server, the check worker, the page's state and the
 * drawing. Types and limits only.
 *
 *   server   AttoFileInfo, AttoListResponse, AttoFileResponse, AttoMessage
 *   worker   AttoRequest -> AttoAnswer: first the shape (what the text says), then the report (what the checker found)
 *   page     AttoFileState: the newest text with the newest shape and report of it
 *
 * Two names for one thing
 * -----------------------
 * `id`   the checker's name of a place, `total#4`: its function and its number in the text of that function. It joins a shape
 *        with the report of the SAME text and means nothing in another version, because an inserted line renumbers what follows.
 * `key`  halugraph's name of a line, a parameter, a function or a part of an expression. It stays when the text changes
 *        around it. Selection, open frames, the layout and the comparison of types go by `key`. Opaque: never parse it.
 *
 * The page computes no type. Whatever it shows as a type is a text from the report.
 *
 * Fields added when the core got its division and its lines of the kind `bad` are optional, so that a program made by hand
 * for a test stays valid. What the worker sends always has them.
 */

/** Limits of the view. All but `budgetMs` and `retryMs` are counts, so that every machine cuts at the same place. */
export const ATTO_LIMITS = {
  /** Largest file that is read, in bytes. */
  fileBytes: 256 * 1024,
  /** Files in one listing; the rest is counted. */
  files: 1000,
  /** Time for one check before its worker is stopped. */
  budgetMs: 10_000,
  /** The same after **Try again**. */
  retryMs: 60_000,
  /** Parts of expressions in one shape. Lines after that have no `parts`. */
  parts: 60_000,
  /** Places of all uses together in one report. Uses after that have no `places` and no `calls`. */
  usePlaces: 60_000,
  /** Needs of one function in a report: a chain of functions with function parameters doubles them at each level. */
  needs: 100,
  /** Steps of the ways (`trail`) of all needs together, and of all errors. Needs and errors after that are only counted. */
  steps: 60_000,
  /** Letters of one text in a report that is no text of the file: a need, a type, a sentence of an error. The rest is `…`. */
  letters: 1000,
  /** Errors in one report. */
  errors: 500,
  /** Changed types in one answer. */
  changes: 200,
  /** Boxes that one canvas lays out. */
  boxes: 5000,
  /** Nodes that one canvas has mounted. */
  mounted: 150,
} as const;

// ---- server -----------------------------------------------------------------------------------------------------------------

/** One file in `atto/`. `name`: its path without `atto/` and `.atto`, `audio/env`, by the rules of graph names. */
export interface AttoFileInfo {
  name: string;
  /** Project-relative path. */
  file: string;
  bytes: number;
  /** Changes whenever the bytes do: the start of their sha256. `''` for a file that is not read, see `refused`. */
  version: string;
  /** Why its text is not read: over `fileBytes`, no UTF-8 text, or not readable. */
  refused?: 'large' | 'not-text' | 'unreadable';
}

/** GET /api/atto. Sorted by name. */
export interface AttoListResponse {
  files: AttoFileInfo[];
  /** Files over `ATTO_LIMITS.files`, or with a name that is no graph name: not listed. */
  left: number;
}

/** GET /api/atto/file?name=. 404: no such file. A `refused` file has no text. */
export interface AttoFileResponse extends AttoFileInfo {
  text?: string;
}

/** WebSocket: the whole listing after something in `atto/` changed, coalesced like `files`. The page reads the texts it shows again. */
export interface AttoMessage extends AttoListResponse {
  type: 'atto';
}

// ---- shape: what the text says, without types -------------------------------------------------------------------------------

/** A place in the file, counted from 1. A line starts at its first word. */
export interface AttoSpot {
  line: number;
  column: number;
}

export interface AttoShape {
  /** The name in the `unit` line; `''` when the file does not start as an atto file, and then there are no functions. */
  unit: string;
  functions: AttoFunction[];
  /** From a declaration to each place that reads it, from an assignment to its `var`, from a function to where it is named. */
  wires: AttoWire[];
  /** Lines without `parts` because of `ATTO_LIMITS.parts`. */
  cut: number;
}

export interface AttoFunction extends AttoSpot {
  /** `total#0`. */
  id: string;
  key: string;
  name: string;
  /** The header as written: `fn T average<T>(T sum, n)`. */
  text: string;
  /** Its `@id`, without the `@`. */
  tag?: string;
  /** Last line of the function. */
  endLine: number;
  params: AttoName[];
  /** Type names of the header, `T`. */
  types: string[];
  /** The result type, if a person wrote one. */
  written?: string;
  body: AttoLine[];
  /**
   * Something in it cannot be read, and an error says where. Mostly a line of the kind `bad`; the other lines are there and keep
   * their types. A function whose header cannot be read is not in the shape: only an error without a `node` speaks of it.
   */
  broken?: true;
}

/** A parameter of a function or of a `${ x -> .. }`. */
export interface AttoName extends AttoSpot {
  id: string;
  key: string;
  name: string;
  /** Its type, if a person wrote one. */
  written?: string;
}

export type AttoLineKind = 'let' | 'var' | 'set' | 'do' | 'return' | 'break' | 'continue' | 'if' | 'while' | 'for' | 'note' | 'bad';

/**
 * One statement. An `if` with its `elif`s and its `else` is one line with several blocks. A `bad` line cannot be read: `text` is as
 * in the file, it has no `parts`, and one block if deeper lines stand below it. Its `text` is empty where only the depth is wrong.
 */
export interface AttoLine extends AttoSpot {
  id: string;
  key: string;
  kind: AttoLineKind;
  /** As the one printer of atto writes it. For `if`, `while` and `for` the text of the first block's head. */
  text: string;
  /** Its `@id`, without the `@`. `text` leaves it out. */
  tag?: string;
  /** Last line of its blocks; `line` without blocks. */
  endLine: number;
  /** What `let`, `var` and `for` declare and `set` assigns. */
  name?: string;
  /** The type of `let` and `var`, if a person wrote one. */
  written?: string;
  /** The expressions in `text`. Empty with `blocks`: they stand at the heads. */
  parts: AttoPart[];
  /** `if`: one for each `if`, `elif`, `else`. `while`, `for`, `bad`: one. */
  blocks?: AttoBlock[];
  /** With `blocks`: ids of the declarations outside that it reads, and of the `var`s outside that it sets. */
  reads?: string[];
  changes?: string[];
}

export interface AttoBlock extends AttoSpot {
  key: string;
  head: 'if' | 'elif' | 'else' | 'while' | 'for' | 'bad';
  /** `elif n < 3`. */
  text: string;
  tag?: string;
  endLine: number;
  /** The condition; for `for` both ends. */
  parts: AttoPart[];
  body: AttoLine[];
}

export type AttoPartKind = 'number' | 'bool' | 'name' | 'pin' | 'paren' | 'neg' | 'not' | 'some' | 'none' | 'binary' | 'choice' | 'call' | 'to' | 'lambda';

/** An expression inside a line. `line` and `column` are where it starts in the file; `a + b` starts where `a` does. */
export interface AttoPart extends AttoSpot {
  id: string;
  key: string;
  kind: AttoPartKind;
  /** Its text is `text.slice(from, to)` of the line or head it stands in. */
  from: number;
  to: number;
  /** Column after its end in the file. Absent when the file is not written as the printer would: then only the line is marked. */
  endColumn?: number;
  /** Operands from left to right. `call`: the called thing first. `lambda`: its body. */
  of: AttoPart[];
  /** `name`: the name. `to`: the target type. `binary`: the sign or word between the operands. */
  word?: string;
  /** `lambda`: its named values. */
  params?: AttoName[];
  /** `name`: id of the declaration or function it stands for. `pin`: id of its lambda. */
  ref?: string;
  /** Its value, if it is made of numbers only: `1 / 4` has `0.25`. */
  exact?: string;
}

/**
 * Both ends are ids. `value`: a declaration to a reader. `assign`: a line that sets a `var` to its declaration. `update`: a `var`
 * to a line such as `x += 1`, which also reads it. `function`: a function to where it is named.
 */
export interface AttoWire {
  from: string;
  to: string;
  name: string;
  kind?: 'value' | 'assign' | 'update' | 'function';
}

// ---- report: what the checker found -----------------------------------------------------------------------------------------

/** `node` is an id; for a syntax error it can be the name of a function or empty, and then only line and column count. */
export interface AttoSpotAt extends AttoSpot {
  node: string;
}

/**
 * The record of `check --json` (`src/report.ts` of the core), with uses named (`key`) and cut to the limits. `lines` and `wires`
 * of the core's record are left out: the shape has them. A type is a text: `int`, `float`, `option<int>`, `T1` (open),
 * `fn same`, `lambda main#4`, `void`, `print`. `?`: not known, because of an error. A number that nothing has decided yet
 * shows its value, `3`. Where two types met by mistake it is the one that is written there, or both: `float or int?`.
 */
export interface AttoReport {
  functions: AttoFunctionReport[];
  /** Each lambda, with its uses; also one that nobody calls. */
  lambdas: AttoLambdaReport[];
  errors: AttoError[];
  /** Errors over `ATTO_LIMITS.errors`. */
  moreErrors: number;
}

/** A type that is open, and in a few words what fits: `any type`, `number`, `whole number`. It can be too wide; `needs` is exact. */
export interface AttoOpen {
  name: string;
  fits: string;
}

/** A `to<T>( )`. `loses`: some value would change. Absent: an open type decides it. */
export interface AttoConversion {
  node: string;
  from: string;
  to: string;
  loses?: boolean;
}

/** As for a function, with its own values open. `$0` and `$1` have the lambda itself as `node`. */
export interface AttoLambdaReport extends AttoSpotAt {
  instances: AttoUse[];
  params?: { name: string; node: string; type: string }[];
  result?: string;
  open?: AttoOpen[];
  needs?: AttoNeed[];
  moreNeeds?: number;
  places?: (AttoSpotAt & { name?: string; type: string })[];
  conversions?: AttoConversion[];
}

export interface AttoFunctionReport {
  name: string;
  node: string;
  params: { name: string; node: string; type: string }[];
  result: string;
  /** False: something in it, or in what it leads to, is wrong. */
  ok: boolean;
  /** What it asks of the types that are open. Computed from the body. */
  needs: AttoNeed[];
  /** Needs over `ATTO_LIMITS.needs`. */
  moreNeeds: number;
  /** Its types with everything open: "any type". A place with `name` is a declaration or a reader of it. */
  places: (AttoSpotAt & { name?: string; type: string })[];
  /** Its uses, one for each combination of real types. */
  instances: AttoUse[];
  open?: AttoOpen[];
  /** With everything open. */
  conversions?: AttoConversion[];
}

/**
 * `trail`: ids of the calls from this function to the one whose line asks, outermost first. `ports`: ids of the parameters it
 * speaks of; the id of the function itself stands for its result.
 */
export interface AttoNeed extends AttoSpotAt {
  text: string;
  trail: string[];
  ports?: string[];
}

export interface AttoUse {
  /** `i1`: only within this report. */
  id: string;
  /** Names the use across versions: its function and its types. */
  key: string;
  args: string[];
  result: string;
  /** Number of calls in the text that lead to it. */
  from: number;
  /** The real type of every place. */
  places?: { node: string; name?: string; type: string }[];
  /**
   * Which function or lambda, with which types, each call leads to: what opens at the call. Without `id` that one has an error and
   * no finished types: it opens with everything open.
   */
  calls?: { node: string; to: { node: string; id?: string } | 'print' }[];
  /** Absent where `places` is. */
  conversions?: AttoConversion[];
}

export type AttoErrorCode = 'syntax' | 'name' | 'two-types' | 'no-fit' | 'not-possible' | 'undecided' | 'no-return' | 'endless' | 'limit';

export interface AttoError extends AttoSpotAt {
  code: AttoErrorCode;
  /** The checker's sentence. */
  text: string;
  /** The calls that lead to the place, outermost first: for an error that only this use has. */
  trail: AttoSpotAt[];
  /** The places that brought the types. */
  causes: AttoSpotAt[];
  /** The line or call at which two types come together, if that is another place than the error's own. */
  meets?: AttoSpotAt;
}

/** A type that is another one than in the version the person has seen (language decision: a later line may decide it). */
export interface AttoTypeChange {
  /** What has the type now: a parameter, a line (what it declares or gives) or a function (its result). */
  key: string;
  fn: string;
  what: 'parameter' | 'name' | 'value' | 'result';
  /** For `value`: the key of the part whose type it is. */
  part?: string;
  /** `sum`; for `value` the text of the line; for `result` the name of the function. */
  label: string;
  before: string;
  after: string;
  /** What fitted the open types of `before`: their names mean something else in the report of today. */
  beforeOpen?: Record<string, string>;
  /** The line itself (for a parameter and a result the header) was edited too. False is the case a person would miss. */
  edited: boolean;
}

// ---- worker -----------------------------------------------------------------------------------------------------------------

/** A version with keys, as an earlier answer gave it. */
export interface AttoVersion {
  version: string;
  shape: AttoShape;
  /** Absent when its check was stopped. */
  report?: AttoReport;
  /** Only of the seen version: by function and line, what came later. See `seenLater`. */
  later?: AttoLater;
}

/**
 * Function key → key of a line, or of the function for its header → its text, and the first types that its parts had with it. Such a
 * type has the version it is from, and what fitted its open types.
 */
export type AttoLater = Record<string, Record<string, { text: string; types: Record<string, [type: string, version: string, open?: Record<string, string>]> }>>;

export interface AttoRequest {
  /** Counts up; an answer to an older one is dropped. */
  run: number;
  version: string;
  text: string;
  /** Gives the keys: the version that is on screen. */
  last: AttoVersion | null;
  /** Gives the former types: the version the person has seen. Its keys come from the same row of versions. */
  seen: AttoVersion | null;
}

/** `shape` comes at once, `report` when the types are found. No answer for `budgetMs`: the page stops the worker. */
export type AttoAnswer =
  | { run: number; kind: 'shape'; shape: AttoShape }
  | { run: number; kind: 'report'; report: AttoReport; changes: AttoTypeChange[]; moreChanges: number; later?: AttoLater }
  | { run: number; kind: 'failed'; message: string };

// ---- page state ------------------------------------------------------------------------------------------------------------

/** Why there are no types: over the time, or the checker broke down (its own fault, not the program's). */
export type AttoStop = 'time' | 'crash';

/** One open file, as the drawing gets it. `shape` and `report` always belong to `text`. */
export interface AttoFileState {
  info: AttoFileInfo;
  text: string;
  shape: AttoShape;
  /** Null while the types are being found, and after `stopped`: the drawing then shows the program without types. */
  report: AttoReport | null;
  stopped?: AttoStop;
  /** Types that changed since the person last said they had seen them, or since this page opened the file. */
  changes: AttoTypeChange[];
  moreChanges: number;
}

/** An example for tests of the drawing: `src/shared/atto/examples/*.json`. */
export interface AttoExample {
  /** What it shows. */
  about: string;
  text: string;
  shape: AttoShape;
  report: AttoReport | null;
  changes: AttoTypeChange[];
}
