/**
 * The CD-Key field of the sign-up page (spec §13.3 Sign-up with a CD-Key): one input whose dashes come by themselves, also in the
 * middle of a key and after a paste. Pure.
 */
import { CD_KEY_ALPHABET, CD_KEY_INPUT_MAX, formatCdKey } from '../shared/cdKey';

/** Everything that is not a letter or a digit: spaces, every dash, zero-width characters. */
const NOT_KEY_RE = /[^\p{L}\p{N}]/gu;
/** A whole key as the operator's list writes it, with something else around it (its number, a comment). */
const LISTED_KEY_RE = new RegExp(`(?:^|\\s)((?:[${CD_KEY_ALPHABET}]{5}-){4}[${CD_KEY_ALPHABET}]{5})(?:\\s|$)`, 'i');

const strip = (text: string) => text.replace(NOT_KEY_RE, '').toUpperCase();

/**
 * What the field shows for the text `raw` with the caret at `caret`: upper case, in groups of five. A character that no key has
 * stays, so the person sees it. A pasted line of a key list ("017  BCDFG-…") becomes its key.
 */
export function formatKeyInput(raw: string, caret: number = raw.length): { value: string; caret: number } {
  const listed = LISTED_KEY_RE.exec(raw);
  if (listed) return { value: listed[1].toUpperCase(), caret: listed[1].length };
  const value = formatCdKey(strip(raw)).slice(0, CD_KEY_INPUT_MAX);
  // the caret stays after the same number of key characters; at the end of a group it stands before the dash
  const before = strip(raw.slice(0, caret)).length;
  return { value, caret: Math.min(value.length, before + Math.max(0, Math.ceil(before / 5) - 1)) };
}
