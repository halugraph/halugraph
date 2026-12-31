/**
 * halugraph AI's keys (spec §13.17 The workspace's side, One request step 6, The rewrite):
 *
 * * **The workspace's halugraph AI key** = base64url(HMAC-SHA-256(workspace key, "halugraph ai key v1")): 43
 *   characters, new at every workspace start (the workspace key is per start). The supervisor writes it into
 *   `/tmp/halugraph-ai/ai.key`; the gateway derives the same key and sends only it to the broker (`sync`), so the
 *   broker never learns workspace keys. One-way: the derived key never reveals the workspace key. It works only on
 *   the workspace's own socket, so it is worthless anywhere else.
 * * **`aiKeyMatches`**: the broker's check of `x-goog-api-key` — both sides hashed with SHA-256, compared with
 *   `timingSafeEqual` (equal lengths by construction, so nothing leaks through a length mismatch or an early exit).
 * * **The safety id** sent to Google as `labels.safety_identifier` = "hlg-" + the first 24 hex digits of
 *   HMAC-SHA-256(salt, String(user id)) — pseudonymous, stable per user, keyed by the broker's own random salt
 *   (`safety-salt` in its state folder), never the gateway's session key.
 * * **The marker of a user's local prompts** (spec §13.17 The local model): from the same salt under a label of its own, so there is no
 *   further secret to keep.
 * * **Google's key** in the credential `gemini-api-key` (spec §13.17 Secrets and environment): `googleKeyProblem` is
 *   the one rule the broker, its loader (`ai/server.ts`) and doctor apply — trimmed; empty, a control character, a
 *   character above U+00FF (no HTTP header carries it) or more than 512 bytes is not a key (the broker runs, off). It
 *   never quotes the key.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const AI_KEY_CONTEXT = 'halugraph ai key v1';

/** The workspace's halugraph AI key: 43 base64url characters. */
export function aiKeyOf(workspaceKey: string): string {
  return createHmac('sha256', workspaceKey).update(AI_KEY_CONTEXT).digest('base64url');
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/**
 * Whether the header's key is the binding's key. Exact: no trimming, no case folding (a trailing newline or space is
 * a different key). An empty expected or given key never matches. Never throws.
 */
export function aiKeyMatches(expected: string, given: string | undefined): boolean {
  if (typeof given !== 'string' || given === '' || typeof expected !== 'string' || expected === '') return false;
  return timingSafeEqual(sha256(expected), sha256(given));
}

/** `labels.safety_identifier` for a user: "hlg-" + 24 hex digits (≤ 63 characters, Google's label limit). */
export function aiSafetyId(salt: Uint8Array, userId: number): string {
  return 'hlg-' + createHmac('sha256', salt).update(String(userId)).digest('hex').slice(0, 24);
}

export const AI_LOCAL_MARKER_CONTEXT = 'halugraph local model marker v1';

/** The user's marker at the start of a local model's prompt (chatBody.ts): 24 hex digits, never the safety id Google gets. */
export function aiLocalMarker(salt: Uint8Array, userId: number): string {
  return createHmac('sha256', salt).update(`${AI_LOCAL_MARKER_CONTEXT}\0${userId}`).digest('hex').slice(0, 24);
}

/** The most UTF-8 bytes Google's key may have (spec §13.17 Secrets and environment). */
export const GOOGLE_KEY_MAX_BYTES = 512;

/**
 * What is wrong with the credential's text as Google's key, or null: after trimming, empty, a control
 * character (C0, DEL, C1), a character an HTTP header cannot carry (above U+00FF: Node refuses the header, so every
 * call would fail before it is sent) or more than {@link GOOGLE_KEY_MAX_BYTES} UTF-8 bytes. The words never contain
 * the key.
 */
export function googleKeyProblem(
  text: string,
): 'is empty' | 'holds a control character' | 'holds a character an HTTP header cannot carry' | `has more than ${number} bytes` | null {
  const key = text.trim();
  if (key === '') return 'is empty';
  if (/[\u0000-\u001f\u007f-\u009f]/.test(key)) return 'holds a control character';
  if (/[^\u0000-\u00ff]/.test(key)) return 'holds a character an HTTP header cannot carry';
  if (Buffer.byteLength(key, 'utf8') > GOOGLE_KEY_MAX_BYTES) return `has more than ${GOOGLE_KEY_MAX_BYTES} bytes`;
  return null;
}
