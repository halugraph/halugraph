/**
 * Which passwords a person may choose when they sign up with a CD-Key (spec §13.3 Sign-up with a CD-Key): the sign-up page checks this
 * before it sends anything, the gateway checks it again. Stricter than `acl passwd` (8 characters).
 *
 * Diagnostic code (spec Appendix A.5): `cloud-password-weak`. Pure.
 */
import { normalizeCdKey } from './cdKey';
import { SIGNUP_PASSWORD_MIN } from './cloudApi';

export const SIGNUP_PASSWORD_TEXT = `Use at least ${SIGNUP_PASSWORD_MIN} characters, and not your login name or CD-Key.`;
export const SIGNUP_PASSWORD_CONTROL_TEXT = 'Use only characters you can type: no line breaks or tabs.';
/** What scrypt is given at most (`PASSWORD_MAX_BYTES`), in UTF-8. */
export const SIGNUP_PASSWORD_MAX_BYTES = 1024;
export const SIGNUP_PASSWORD_LONG_TEXT = `Use at most ${SIGNUP_PASSWORD_MAX_BYTES} bytes (plain letters and digits are one byte each).`;

/** The UTF-8 bytes of `text` (a lone surrogate counts as U+FFFD). */
function utf8Length(text: string): number {
  let n = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

/** Why `password` cannot be chosen by the person who signs up as `login`, or null. A CD-Key counts in any spelling, also another one. */
export function signupPasswordProblem(password: string, login: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(password)) return SIGNUP_PASSWORD_CONTROL_TEXT;
  const nfc = password.normalize('NFC');
  if (utf8Length(password) > SIGNUP_PASSWORD_MAX_BYTES || utf8Length(nfc) > SIGNUP_PASSWORD_MAX_BYTES) return SIGNUP_PASSWORD_LONG_TEXT;
  if (Array.from(nfc).length < SIGNUP_PASSWORD_MIN) return SIGNUP_PASSWORD_TEXT;
  if (nfc.toLowerCase() === login.toLowerCase() || normalizeCdKey(password) !== null) return SIGNUP_PASSWORD_TEXT;
  return null;
}
