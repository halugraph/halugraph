/**
 * Internal: deterministic YAML output helpers (yaml v2 AST builders + stable scalar styles).
 */
import { Document, Pair, Scalar, YAMLMap, YAMLSeq } from 'yaml';
import type { Node as YNode } from 'yaml';

/** Strings a YAML 1.1 or 1.2 reader would resolve to a non-string (bool/null/number/timestamp/merge). */
const AMBIGUOUS = [
  /^(?:y|Y|yes|Yes|YES|n|N|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/,
  /^(?:~|null|Null|NULL)$/,
  /^[-+]?(?:0b[01_]+|0o[0-7_]+|0x[0-9a-fA-F_]+|[0-9][0-9_]*(?::[0-5]?[0-9])*(?:\.[0-9_]*)?(?:[eE][-+]?[0-9]+)?|\.[0-9_]+(?:[eE][-+]?[0-9]+)?)$/,
  /^[-+]?\.(?:inf|Inf|INF)$/,
  /^\.(?:nan|NaN|NAN)$/,
  /^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}/,
  /^(?:<<|=)$/,
];

/** Characters that cannot appear literally inside a block scalar (they would be normalized or rejected). */
// eslint-disable-next-line no-control-regex
const NOT_BLOCK_SAFE = /[\r\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\ufeff]/;

/** Whitespace-only lines are indistinguishable from indentation inside a block scalar. */
const BLANKISH_LINE = /(?:^|\n)[ \t]+(?:\n|$)/;

/** A string scalar with a stable style: block literal for multi-line text, double quotes when ambiguous. */
export function str(value: string): Scalar {
  const s = new Scalar(value);
  if (value.includes('\n') && !NOT_BLOCK_SAFE.test(value) && !BLANKISH_LINE.test(value)) s.type = Scalar.BLOCK_LITERAL;
  else if (value === '' || value.includes('\n') || AMBIGUOUS.some((re) => re.test(value))) s.type = Scalar.QUOTE_DOUBLE;
  return s;
}

/** An integer scalar (rounded; -0 normalized to 0). */
export function int(value: number): Scalar {
  return new Scalar(Math.round(value) || 0);
}

/**
 * Build a mapping from ordered entries; entries with an undefined node are skipped. String keys are
 * known field names and written plain (so `y:` stays unquoted); unknown keys are passed as scalars
 * built with `str` (quoted by the same rules as values).
 */
export function map(entries: [string | Scalar, YNode | undefined][], flow = false): YAMLMap {
  const m = new YAMLMap();
  m.flow = flow;
  for (const [k, value] of entries) {
    if (value !== undefined) m.items.push(new Pair(typeof k === 'string' ? new Scalar(k) : k, value));
  }
  return m;
}

export function seq(items: YNode[]): YAMLSeq {
  const s = new YAMLSeq();
  s.items.push(...items);
  return s;
}

/** Arbitrary JSON-like data (unknown keys) → YAML node. Unsupported values become null. */
export function plain(value: unknown): YNode {
  if (typeof value === 'string') return str(value);
  if (typeof value === 'number' || typeof value === 'boolean') return new Scalar(value);
  if (typeof value === 'bigint') return new Scalar(Number(value));
  if (Array.isArray(value)) return seq(value.map(plain));
  if (value && typeof value === 'object') {
    return map(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [str(k), plain(v)]),
    );
  }
  return new Scalar(null);
}

/** Entries for `extra`, skipping undefined values and keys already written as known fields. */
export function extraEntries(extra: Record<string, unknown> | undefined, known: readonly string[]): [Scalar, YNode][] {
  if (!extra) return [];
  return Object.entries(extra)
    .filter(([k, v]) => v !== undefined && !known.includes(k))
    .map(([k, v]) => [str(k), plain(v)]);
}

/** Render a document (no line folding) with an optional leading comment line. */
export function render(root: YNode, comment?: string): string {
  const doc = new Document();
  doc.contents = root;
  const text = doc.toString({ lineWidth: 0 });
  return comment ? `# ${comment}\n${text}` : text;
}
