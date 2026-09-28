/**
 * Internal: tolerant reading of a YAML AST (yaml v2) into plain data, with diagnostics.
 * Used by yaml.ts; never throws for any input text.
 */
import { LineCounter, isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import type { Document, Node as YNode, YAMLMap } from 'yaml';
import type { Diagnostic, Severity } from './types';
import { defineKey } from './util';

/** Max YAML nodes materialized for unknown (`extra`) values per file — stops alias bombs. */
const PLAIN_NODE_BUDGET = 100_000;

export interface ReadTarget {
  graph?: string;
  nodeType?: string;
  file?: string;
}

export class YamlReader {
  readonly diagnostics: Diagnostic[] = [];
  readonly root: YNode | null;
  private readonly doc: Document.Parsed;
  private readonly lines = new LineCounter();
  private readonly ids = new Set<string>();
  private budget = PLAIN_NODE_BUDGET;
  private tooComplexReported = false;
  private rootReported = false;

  constructor(
    private readonly source: string,
    private readonly target: ReadTarget,
  ) {
    this.doc = parseDocument(source, { lineCounter: this.lines, prettyErrors: true });
    for (const err of this.doc.errors) {
      const pos = err.linePos?.[0];
      this.push('yaml-syntax', 'error', firstLine(err.message), pos?.line, pos?.col);
    }
    for (const warn of this.doc.warnings) {
      const pos = warn.linePos?.[0];
      this.push('yaml-warning', 'warning', firstLine(warn.message), pos?.line, pos?.col);
    }
    this.root = this.deref(this.doc.contents as YNode | null);
  }

  /** Top-level mapping, or null (reports yaml-not-a-mapping once for non-null non-maps). */
  rootMap(): YAMLMap | null {
    const root = this.root;
    if (root === null || isNullScalar(root)) return null;
    if (isMap(root)) return root;
    if (!this.rootReported) {
      this.rootReported = true;
      this.report('yaml-not-a-mapping', 'error', 'Expected a YAML mapping (key: value pairs) at the top level', root);
    }
    return null;
  }

  /** Record a diagnostic located at `at` (a YAML node). */
  report(code: string, severity: Severity, message: string, at?: YNode | null, node?: string): void {
    const offset = at?.range?.[0];
    const pos = typeof offset === 'number' ? this.lines.linePos(offset) : undefined;
    this.push(code, severity, message, pos?.line, pos?.col, node);
  }

  private push(code: string, severity: Severity, message: string, line?: number, column?: number, node?: string): void {
    const where = this.target.graph ?? this.target.nodeType ?? this.target.file ?? '';
    let id = `yaml:${code}:${where}:${line ?? ''}:${column ?? ''}`;
    for (let n = 2; this.ids.has(id); n++) id = `yaml:${code}:${where}:${line ?? ''}:${column ?? ''}:${n}`;
    this.ids.add(id);
    const d: Diagnostic = { id, severity, code, message, source: 'yaml' };
    if (this.target.graph !== undefined) d.graph = this.target.graph;
    if (this.target.nodeType !== undefined) d.nodeType = this.target.nodeType;
    if (node !== undefined && node !== '') d.node = node;
    if (this.target.file !== undefined) d.file = this.target.file;
    if (line !== undefined) d.line = line;
    if (column !== undefined) d.column = column;
    this.diagnostics.push(d);
  }

  /** Follow aliases; unresolvable aliases are reported and read as null. */
  deref(node: YNode | null | undefined): YNode | null {
    if (node === null || node === undefined) return null;
    if (!isAlias(node)) return node;
    const target = node.resolve(this.doc) as YNode | undefined;
    if (!target) {
      this.report('yaml-unresolved-alias', 'error', `Unknown alias *${node.source}`, node);
      return null;
    }
    return target;
  }

  /**
   * Split a mapping into known fields (matched case-insensitively; an exact lower-case key wins,
   * otherwise the first spelling) and the remaining entries (in document order).
   */
  fields(map: YAMLMap, known: readonly string[]): Fields {
    const entries = map.items.map((pair) => ({
      key: this.keyText(pair.key as YNode | null),
      keyNode: pair.key as YNode | null,
      value: pair.value as YNode | null,
    }));
    const chosen = new Map<string, Entry>();
    for (const lower of known) {
      const candidates = entries.filter((e) => e.key.toLowerCase() === lower);
      if (candidates.length) chosen.set(lower, candidates.find((e) => e.key === lower) ?? candidates[0]);
    }
    const winners = new Set(chosen.values());
    const rest: Entry[] = [];
    const shadowed: { entry: Entry; winner: string }[] = [];
    for (const e of entries) {
      if (winners.has(e)) continue;
      const lower = e.key.toLowerCase();
      if (!known.includes(lower)) {
        rest.push(e);
      } else if (e.key !== chosen.get(lower)!.key) {
        shadowed.push({ entry: e, winner: chosen.get(lower)!.key });
        rest.push(e);
      }
      // exact duplicates are already reported by the YAML parser (yaml-syntax); the first one wins
    }
    return {
      get: (name) => this.deref(chosen.get(name)?.value ?? null),
      node: (name) => chosen.get(name)?.value ?? chosen.get(name)?.keyNode ?? null,
      rest,
      shadowed,
    };
  }

  /** Report known keys that appeared under a second spelling (kept in extra). */
  reportShadowed(fields: Fields, nodeId?: string): void {
    for (const { entry, winner } of fields.shadowed) {
      this.report('yaml-duplicate-key', 'warning', `Key "${entry.key}" duplicates "${winner}"; kept as an extra field`, entry.keyNode, nodeId);
    }
  }

  /** Text of a scalar-ish field: strings as-is, other plain scalars by their source text, null → undefined. */
  text(node: YNode | null, field: string, nodeId?: string): string | undefined {
    node = this.deref(node);
    if (node === null) return undefined;
    if (isScalar(node)) return scalarText(node);
    this.report('yaml-invalid-field', 'error', `"${field}" must be text, not a ${isSeq(node) ? 'list' : 'mapping'}`, node, nodeId);
    return undefined;
  }

  /** A finite number from a number or numeric string scalar, else undefined. */
  number(node: YNode | null): number | undefined {
    node = this.deref(node);
    if (node === null || !isScalar(node)) return undefined;
    const v = node.value;
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
    return Number.isFinite(n) ? n : undefined;
  }

  /** Convert unknown values to plain JSON-like data (aliases resolved, cycles cut, size-limited). */
  plain(node: YNode | null, nodeId?: string): unknown {
    try {
      return this.toPlain(node, new Set(), nodeId);
    } catch (err) {
      if (!(err instanceof TooComplex)) throw err;
      if (!this.tooComplexReported) {
        this.tooComplexReported = true;
        this.report('yaml-too-complex', 'error', 'Value is too large (alias expansion limit reached); it was dropped', node, nodeId);
      }
      return null;
    }
  }

  private toPlain(node: YNode | null, stack: Set<YNode>, nodeId?: string): unknown {
    if (--this.budget < 0) throw new TooComplex();
    if (node !== null && isAlias(node)) {
      const target = this.deref(node);
      if (target !== null && stack.has(target)) {
        this.report('yaml-cyclic-alias', 'error', `Alias *${node.source} refers to itself; replaced by null`, node, nodeId);
        return null;
      }
      return this.toPlain(target, stack, nodeId);
    }
    if (node === null) return null;
    if (isScalar(node)) return scalarPlain(node);
    stack.add(node);
    try {
      if (isSeq(node)) return node.items.map((item) => this.toPlain(item as YNode | null, stack, nodeId));
      if (isMap(node)) {
        const out: Record<string, unknown> = {};
        for (const pair of node.items) {
          defineKey(out, this.keyText(pair.key as YNode | null), this.toPlain(pair.value as YNode | null, stack, nodeId));
        }
        return out;
      }
      return null;
    } finally {
      stack.delete(node);
    }
  }

  private keyText(key: YNode | null): string {
    const k = this.deref(key);
    if (k === null) return '';
    if (isScalar(k)) return scalarText(k) ?? '';
    const range = k.range;
    return range ? this.source.slice(range[0], range[1]).trim() : '';
  }
}

interface Entry {
  key: string;
  keyNode: YNode | null;
  value: YNode | null;
}

export interface Fields {
  /** Dereferenced value node of a known field (null when missing or empty). */
  get(name: string): YNode | null;
  /** Node to point diagnostics at for a known field. */
  node(name: string): YNode | null;
  /** Unknown (and shadowed duplicate) entries, in document order. */
  rest: Entry[];
  /** Known keys given twice with different spellings (the loser is also in `rest`). */
  shadowed: { entry: Entry; winner: string }[];
}

class TooComplex extends Error {}

function firstLine(message: string): string {
  return message.split('\n')[0].trim();
}

export function isNullScalar(node: YNode): boolean {
  return isScalar(node) && node.value === null;
}

/** True for a null scalar or an empty-string scalar (both mean "nothing" for list-ish fields). */
export function isEmptyScalar(node: YNode): boolean {
  return isScalar(node) && (node.value === null || node.value === '');
}

export { defineKey, isMap, isScalar, isSeq };

type ScalarNode = YNode & { value: unknown; source?: string };

/** String value of a scalar: strings verbatim, null → undefined, other values by exact source text. */
function scalarText(node: YNode): string | undefined {
  const { value, source } = node as ScalarNode;
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  return typeof source === 'string' && source !== '' ? source : String(value);
}

function scalarPlain(node: YNode): unknown {
  const { value, source } = node as ScalarNode;
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return value;
  return typeof source === 'string' ? source : String(value);
}

