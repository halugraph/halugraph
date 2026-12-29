/**
 * CD-Keys (spec §13.3 Sign-up with a CD-Key): the format of a key, shared by the sign-up page, the gateway and the host
 * CLI. Pure: the random characters come from the caller.
 *
 * A key is 24 random characters of `CD_KEY_ALPHABET` and one check character (Luhn mod 22), shown in five groups of five:
 * `BCDFG-HJKMN-PQRTV-WXY34-79BCV`. The alphabet has no vowel (no words) and one of each look-alike pair, so 0 / O, 1 / I / L,
 * 2 / Z, 5 / S, 6 / G, 8 / B and U / V cannot be confused.
 */

/** The 22 characters of a key; a character's place is its value in the check. */
export const CD_KEY_ALPHABET = 'BCDFGHJKMNPQRTVWXY3479';
/** The random characters of a key (107 bits). */
export const CD_KEY_RANDOM_LENGTH = 24;
/** The characters of a key: the random ones and the check character. */
export const CD_KEY_LENGTH = CD_KEY_RANDOM_LENGTH + 1;
/** The longest text read as a key (a pasted key with spaces and dashes). */
export const CD_KEY_INPUT_MAX = 100;
/** What a person reads when the text they typed is not a complete key. */
export const CD_KEY_FORMAT_TEXT =
  'That is not a complete CD-Key. Check the characters: a CD-Key never contains 0, 1, 2, 5, 6, 8 or the letters A E I L O S U Z.';

/** What `normalizeCdKey` removes: white space, zero-width characters, every dash and the minus sign. */
const SEPARATORS_RE = /[\s\p{Pd}\u00ad\u200b-\u200d\u2060\u2212]/gu;

/** The check character of `body` (any run of alphabet characters; "" when one is not in the alphabet, or for ""). */
export function cdKeyCheck(body: string): string {
  const n = CD_KEY_ALPHABET.length;
  let sum = 0;
  let factor = 2;
  for (let i = body.length - 1; i >= 0; i--) {
    const v = CD_KEY_ALPHABET.indexOf(body[i]);
    if (v < 0) return '';
    const add = v * factor;
    sum += Math.floor(add / n) + (add % n);
    factor = factor === 2 ? 1 : 2;
  }
  return body === '' ? '' : CD_KEY_ALPHABET[(n - (sum % n)) % n];
}

/** The 25 characters of a typed or pasted key (upper case, spaces and dashes removed), or null when it is not a key. */
export function normalizeCdKey(text: string): string | null {
  if (typeof text !== 'string' || text.length > CD_KEY_INPUT_MAX) return null;
  const key = text.replace(SEPARATORS_RE, '').toUpperCase();
  if (key.length !== CD_KEY_LENGTH) return null;
  const check = cdKeyCheck(key.slice(0, CD_KEY_RANDOM_LENGTH));
  return check !== '' && check === key[CD_KEY_RANDOM_LENGTH] ? key : null;
}

/** Why `text` is not a key (`CD_KEY_FORMAT_TEXT`), or null. */
export function cdKeyProblem(text: string): string | null {
  return normalizeCdKey(text) === null ? CD_KEY_FORMAT_TEXT : null;
}

/** A key's characters in groups of five with dashes (also a part of a key, while it is typed). */
export function formatCdKey(key: string): string {
  return (key.match(/[^]{1,5}/g) ?? []).join('-');
}

/** A key as it could stand in a text: 25 alphabet characters in any case, up to 3 separators between two of them. */
const KEY_SHAPED_RE = new RegExp(
  `(?<![A-Za-z0-9])[${CD_KEY_ALPHABET}](?:[\\s\\p{Pd}\\u00ad\\u200b-\\u200d\\u2060\\u2212]{0,3}[${CD_KEY_ALPHABET}]){${CD_KEY_LENGTH - 1}}(?![A-Za-z0-9])`,
  'giu',
);

/** `text` with everything shaped like a key replaced (the check character is not looked at: a mistyped key counts). */
export function redactCdKeys(text: string, replacement = '[CD-Key]'): string {
  return text.replace(KEY_SHAPED_RE, () => replacement);
}
