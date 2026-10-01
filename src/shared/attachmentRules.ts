/**
 * Internal: the normalization rules of node attachments (spec §12), shared by the ops (attachments.ts),
 * the JSON boundary (coerce.ts) and the YAML reader (yaml.ts), so all three agree. Not exported from index.ts.
 */
import type { AttachmentRole } from './types';

export const ATTACHMENT_ROLES: readonly AttachmentRole[] = ['reference', 'embed'];

/** The content-address prefix of an asset file name: 16 lower-case hex digits and a dash. */
export const HASH_PREFIX = /^[0-9a-f]{16}-/;

/** `reference` / `embed` (trimmed, any case), else undefined. */
export function parseRole(value: unknown): AttachmentRole | undefined {
  if (typeof value !== 'string') return undefined;
  const role = value.trim().toLowerCase();
  return (ATTACHMENT_ROLES as readonly string[]).includes(role) ? (role as AttachmentRole) : undefined;
}

/** The last path segment of a project-relative path (either separator). */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1];
}

/** A file's original (sanitized) name: its base name without the content-address prefix. */
export function originalName(file: string): string {
  return baseName(file).replace(HASH_PREFIX, '');
}

/** Control characters and line / paragraph separators → one space; trimmed. */
export function oneLine(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ').trim();
}

/**
 * Key of an attachment name — names are unique per node by this key. It is the key the app runtime's
 * `ctx.attachment(name)` matches with (hlg-runtime `attachmentKey`): trimmed, NFC, lower-case, so `café` (NFC),
 * `cafe\u0301` (NFD) and `CAFÉ` are one name.
 */
export function nameKey(name: string): string {
  return name.trim().normalize('NFC').toLowerCase();
}

/** `stem` + ` <n>` inserted before a short extension (`sketch 2.png`), or appended (`sketch 2`). */
function numbered(base: string, n: number): string {
  const m = /^(.+?)(\.[\p{L}\p{N}]{1,16})$/u.exec(base);
  return m ? `${m[1]} ${n}${m[2]}` : `${base} ${n}`;
}

/**
 * `base` (one line, trimmed, "attachment" when empty) made unique against `taken` (keys from nameKey)
 * with ` 2`, ` 3` …; never `__proto__`. A batch that names many items passes one `counters` map (next number to
 * try per base) so a list of thousands of same-named files stays linear: `taken` only grows within a batch,
 * so the numbers skipped before are still taken.
 */
export function uniqueAttachmentName(base: string, taken: ReadonlySet<string>, counters?: Map<string, number>): string {
  const clean = oneLine(base) || 'attachment';
  const free = (name: string) => !taken.has(nameKey(name)) && name !== '__proto__';
  if (free(clean)) return clean;
  const key = nameKey(clean);
  for (let n = counters?.get(key) ?? 2; ; n++) {
    const candidate = numbered(clean, n);
    if (free(candidate)) {
      counters?.set(key, n + 1);
      return candidate;
    }
  }
}

/** The default name of an attachment of `file` (its original name) made unique against `taken`. */
export function derivedAttachmentName(file: string, taken: ReadonlySet<string>, counters?: Map<string, number>): string {
  return uniqueAttachmentName(originalName(file), taken, counters);
}

/**
 * The names of a list as read from a file / JSON (reader and coerce): explicit names one line (`oneLine`); an
 * item read without a name (`name: ''`) gets its file's name, unique against EVERY explicit name of the list
 * (also later ones) and the names derived before it. Explicit duplicates are kept for the validator. Mutates
 * the fresh items in place.
 */
export function settleReadNames(list: { file: string; name: string }[]): void {
  for (const a of list) a.name = oneLine(a.name);
  const taken = new Set(list.filter((a) => a.name !== '').map((a) => nameKey(a.name)));
  const counters = new Map<string, number>();
  for (const a of list) {
    if (a.name !== '') continue;
    a.name = derivedAttachmentName(a.file, taken, counters);
    taken.add(nameKey(a.name));
  }
}

/** `accepts` given as one string: comma-separated patterns (like an HTML `accept` attribute). */
export function splitAccepts(text: string): string[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}
