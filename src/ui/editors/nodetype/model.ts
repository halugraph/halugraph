/**
 * Pure helpers of the node type editor: usages, categories, optional-field edits, default port lists,
 * colors and the YAML tab's parse-and-apply step. No components, no store — unit-tested in model.test.ts.
 */
import { alpha } from '@mui/material/styles';
import { defaultCategory, parseNodeTypeYaml } from '../../../shared';
import { SPECIAL_TYPES, type Diagnostic, type GraphDoc, type NodeTypeDef, type PortSpec } from '../../../shared/types';
import { CSS_NAMED_COLORS } from '../../components/cssColor';
import { safeCssColor } from '../../components/NodeTypeIcon';

/** The four core fields with artist-facing labels and hints (spec §3.3). */
export const CORE_FIELDS = [
  {
    key: 'function',
    label: 'Function',
    hint: 'What this node is for — its role in the app, in one or two sentences.',
    placeholder: 'e.g. Plays whatever audio is wired into it through the speakers.',
  },
  {
    key: 'approach',
    label: 'Approach',
    hint: 'How to build it: techniques, Web APIs, libraries, what flows through each port, edge cases.',
    placeholder: 'e.g. Web Audio: a ChannelMergerNode → GainNode (volume) → destination…',
  },
  {
    key: 'deliverables',
    label: 'Deliverables',
    hint: 'What the compiled node must produce: outputs, elements, visible or audible behaviour.',
    placeholder: 'e.g. Click-free output of every connected source; a "click to start" overlay.',
  },
  {
    key: 'preconditions',
    label: 'Preconditions',
    hint: 'What must be true for it to work: required wires, value types, permissions — and what to report otherwise.',
    placeholder: 'e.g. At least one of left/right must receive an audio signal.',
  },
] as const satisfies ReadonlyArray<{ key: keyof NodeTypeDef; label: string; hint: string; placeholder: string }>;

export type CoreField = (typeof CORE_FIELDS)[number]['key'];
export type OptionalField = 'description' | 'category' | 'color' | 'icon';

/** One graph that uses a node type, with the nodes (in graph order). */
export interface Usage {
  graph: string;
  nodes: Array<{ id: string; label?: string }>;
}

/** Every graph (sorted by name) whose nodes use `type`, with those nodes in graph order. */
export function nodeTypeUsages(graphs: Record<string, { doc: GraphDoc }>, type: string): Usage[] {
  const out: Usage[] = [];
  for (const name of Object.keys(graphs).sort((a, b) => a.localeCompare(b))) {
    const nodes = graphs[name].doc.nodes
      .filter((n) => n.type === type)
      .map((n) => (n.label ? { id: n.id, label: n.label } : { id: n.id }));
    if (nodes.length) out.push({ graph: name, nodes });
  }
  return out;
}

/** The palette category of a type: its explicit (non-blank) category or the folder default. */
export function effectiveCategory(name: string, def: NodeTypeDef): string {
  const c = def.category?.trim();
  return c ? c : defaultCategory(name);
}

/** All categories in use (effective ones), unique, sorted case-insensitively. */
export function knownCategories(nodeTypes: Record<string, { doc: NodeTypeDef }>): string[] {
  const set = new Set<string>();
  for (const [name, d] of Object.entries(nodeTypes)) set.add(effectiveCategory(name, d.doc));
  return [...set].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/**
 * Set an optional text field. Blank values remove the key (so the YAML does not grow `color: ""`).
 * Returns the same object when nothing changes.
 */
export function setOptionalField(def: NodeTypeDef, key: OptionalField, value: string): NodeTypeDef {
  const blank = value.trim() === '';
  if (blank) {
    if (!Object.prototype.hasOwnProperty.call(def, key)) return def;
    const { [key]: _removed, ...rest } = def;
    return rest;
  }
  if (def[key] === value) return def;
  return { ...def, [key]: value };
}

/** The first free port name: `base`, `base2`, `base3`, … */
export function suggestPortName(list: readonly PortSpec[], base: string): string {
  const taken = new Set(list.map((p) => p.name));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
}

/** Append a port (an undefined list becomes a new one). */
export function addPortSpec(list: readonly PortSpec[] | undefined, name: string): PortSpec[] {
  return [...(list ?? []), { name }];
}

/** Remove the port at `index` (same list when out of range). */
export function removePortSpec(list: PortSpec[], index: number): PortSpec[] {
  if (index < 0 || index >= list.length) return list;
  return list.filter((_, i) => i !== index);
}

/** Move the port at `from` to `to` (same list when invalid or unchanged). */
export function movePortSpec(list: PortSpec[], from: number, to: number): PortSpec[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/** Patch name / description of the port at `index`; a blank description removes it. Keeps `extra`. */
export function updatePortSpec(list: PortSpec[], index: number, patch: { name?: string; description?: string }): PortSpec[] {
  const cur = list[index];
  if (!cur) return list;
  let next: PortSpec = cur;
  if (patch.name !== undefined && patch.name !== cur.name) next = { ...next, name: patch.name };
  if (patch.description !== undefined && patch.description !== (cur.description ?? '')) {
    if (patch.description.trim() === '') {
      const { description: _d, ...rest } = next;
      next = rest;
    } else next = { ...next, description: patch.description };
  }
  if (next === cur) return list;
  return list.map((p, i) => (i === index ? next : p));
}

/** A problem with the name of port `index` (duplicate / looks like an index), or null. */
export function validatePortName(list: readonly PortSpec[], index: number): string | null {
  const name = list[index]?.name ?? '';
  if (name === '') return null;
  if (/^#\d+$/.test(name)) return 'Names like #3 are read as a port number in links — pick a word';
  if (list.some((p, i) => i !== index && p.name === name)) return `"${name}" is already used on this side`;
  return null;
}

// ---------------------------------------------------------------------------
// colors
// ---------------------------------------------------------------------------

/** Swatches offered by the color field: the library's category colors first, then a few extras. */
export const COLOR_PALETTE: ReadonlyArray<{ value: string; label: string }> = [
  { value: '#42a5f5', label: 'Blue (UI)' },
  { value: '#7e57c2', label: 'Purple (Audio)' },
  { value: '#ec407a', label: 'Pink (Media)' },
  { value: '#ff7043', label: 'Orange (Graphics)' },
  { value: '#26a69a', label: 'Teal (Data)' },
  { value: '#66bb6a', label: 'Green (Math)' },
  { value: '#c0ca33', label: 'Lime (Logic)' },
  { value: '#8d6e63', label: 'Brown (Time)' },
  { value: '#26c6da', label: 'Cyan (Text)' },
  { value: '#ef5350', label: 'Red (MIDI)' },
  { value: '#ab47bc', label: 'Violet (Input)' },
  { value: '#5c6bc0', label: 'Indigo (Core)' },
  { value: '#f9a825', label: 'Gold (Output)' },
  { value: '#78909c', label: 'Blue grey' },
  { value: '#fff176', label: 'Yellow' },
  { value: '#90a4ae', label: 'Grey' },
];

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** True when the browser says `value` is not a CSS color (unknown when it cannot tell, e.g. jsdom). */
function browserRejectsColor(value: string): boolean {
  try {
    return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && !CSS.supports('color', value);
  } catch {
    return false;
  }
}

/**
 * Normalize what the user typed into the color field. Hex values (with or without `#`, 3/4/6/8
 * digits) become lower-case `#rrggbb[aa]`; `rgb()` / `hsl()` and color names are kept as typed;
 * blank means "no color". Only colors the canvas and the Library can show are accepted (the same
 * rule as `safeCssColor` — `oklch()`, `var()` … would silently fall back to the category color);
 * anything else is rejected with a message.
 */
export function normalizeColorInput(input: string): { ok: true; value: string } | { ok: false; message: string } {
  const text = input.trim();
  if (text === '') return { ok: true, value: '' };
  const m = HEX.exec(text);
  if (m) {
    let hex = m[1].toLowerCase();
    if (hex.length === 3 || hex.length === 4) hex = [...hex].map((c) => c + c).join('');
    return { ok: true, value: `#${hex}` };
  }
  if (safeCssColor(text) === text && !browserRejectsColor(text)) return { ok: true, value: text };
  return { ok: false, message: 'Not a color — use a hex value like #7e57c2 (or rgb(), hsl(), a color name)' };
}

/**
 * `color` at `opacity` (0..1) as a CSS color that never throws: `rgba()` for hex colors, else
 * `color-mix()` (MUI's `alpha()` throws on color names and misreads `hsl(200 50% 50%)`).
 */
export function tint(color: string, opacity: number): string {
  if (/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color.trim())) {
    try {
      return alpha(color.trim(), opacity);
    } catch {
      // fall through
    }
  }
  const pct = Math.round(Math.min(Math.max(opacity, 0), 1) * 1000) / 10;
  return `color-mix(in srgb, ${color} ${pct}%, transparent)`;
}

/** Parse `#rgb`/`#rrggbb[aa]` into 0..255 channels (null for other color syntaxes). */
export function hexToRgb(color: string): [number, number, number] | null {
  const norm = normalizeColorInput(color);
  if (!norm.ok || !norm.value.startsWith('#')) return null;
  const v = norm.value.slice(1, 7);
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}

const resolvedColors = new Map<string, string | null>();

/**
 * Any CSS color as lower-case `#rrggbb`: hex values directly, color keywords from a static table
 * (components/cssColor.ts), `rgb()` / `hsl()` through the browser's canvas (cached). Null when the color is invalid or cannot be resolved here (jsdom).
 */
export function cssColorToHex(color: string): string | null {
  const text = color.trim();
  const hex = HEX.exec(text);
  if (hex) {
    const h = hex[1].toLowerCase();
    return `#${(h.length <= 4 ? [...h].map((c) => c + c).join('') : h).slice(0, 6)}`;
  }
  const named = CSS_NAMED_COLORS.get(text.toLowerCase());
  if (named) return named;
  const cached = resolvedColors.get(text);
  if (cached !== undefined) return cached;
  // jsdom has no canvas (and logs "not implemented" when asked for one): unknown, not cached.
  if (typeof document === 'undefined' || typeof navigator === 'undefined' || /jsdom/i.test(navigator.userAgent)) return null;
  let out: string | null = null;
  try {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return null;
    // fillStyle ignores invalid colors (the probe stays): a real color comes out the same after both probes.
    for (const probe of ['#000000', '#ffffff']) {
      ctx.fillStyle = probe;
      ctx.fillStyle = text;
      const v = String(ctx.fillStyle).toLowerCase();
      if (!/^#[0-9a-f]{6}$/.test(v) || (out !== null && out !== v)) {
        out = null;
        break;
      }
      out = v;
    }
  } catch {
    out = null;
  }
  resolvedColors.set(text, out);
  return out;
}

/** Black or white — whichever reads better on `color` (white when the color cannot be resolved). */
export function readableTextOn(color: string): '#000000' | '#ffffff' {
  const hex = cssColorToHex(color);
  const rgb = hex ? hexToRgb(hex) : null;
  if (!rgb) return '#ffffff';
  const lin = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  // Contrast against black vs. white: pick the larger.
  return (luminance + 0.05) / 0.05 > 1.05 / (luminance + 0.05) ? '#000000' : '#ffffff';
}

// ---------------------------------------------------------------------------
// YAML tab
// ---------------------------------------------------------------------------

export interface YamlApplyResult {
  /** True when the text parsed without errors (warnings are fine) and can be applied. */
  ok: boolean;
  value: NodeTypeDef;
  diagnostics: Diagnostic[];
}

/** Parse the YAML tab's text; `ok` = no error diagnostics. */
export function applyYamlText(text: string, name: string): YamlApplyResult {
  const { value, diagnostics } = parseNodeTypeYaml(text, name);
  return { ok: !diagnostics.some((d) => d.severity === 'error'), value, diagnostics };
}

/** True for the six special types of spec §3.4. */
export function isSpecialType(name: string): boolean {
  return (SPECIAL_TYPES as readonly string[]).includes(name);
}
