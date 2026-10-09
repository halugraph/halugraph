/**
 * The per-workspace run folder `wsd` writes and bind-mounts read-only at `/run/halugraph` (spec §13.4, §13.9):
 * `/run/halugraph-wsd/ws/<n>/` (root 0755) with
 *   - `passwd` and `group` (0644): the image's `/etc/passwd` and `/etc/group` are symlinks to them; entries for
 *     root, nobody and `artist:x:<uid>:<uid>:<login>:/home/artist:/bin/bash`;
 *   - `workspace.key` (root:<uid> 0640): the supervisor's key, 32 random bytes base64url, new for every start.
 *
 * The identity for the supervisor's first-start seeding of `~/.gitconfig` travels as its `--user-id`, `--login`
 * and `--name` flags (docker.ts) — wsd itself never writes into a user's volume.
 *
 * Pure contents here; writing is in `core.ts` (`writeRunFolder`).
 */
import { randomBytes } from 'node:crypto';
import { LOGIN_RE } from '../../shared/cloudNames';

/** Where the run folder is mounted inside the container. */
export const RUN_MOUNT = '/run/halugraph';
/** The supervisor's key file inside the container. */
export const KEY_FILE_IN_CONTAINER = `${RUN_MOUNT}/workspace.key`;
/** The user's home inside the container (the bind-mounted image). */
export const HOME_IN_CONTAINER = '/home/artist';
/** The user's login shell: passwd's shell field and the container's `SHELL` (spec §11.2 starts terminals with `$SHELL -l`). */
export const SHELL_IN_CONTAINER = '/bin/bash';

/** A host uid / gid: a positive integer below 2^31 - 1 that is not root or nobody. */
export function isValidWorkspaceUid(uid: number): boolean {
  return Number.isSafeInteger(uid) && uid > 0 && uid < 2 ** 31 - 1 && uid !== 65534;
}

function checkUidLogin(uid: number, login: string): void {
  if (!isValidWorkspaceUid(uid)) throw new Error(`not a workspace uid: ${uid}`);
  if (!LOGIN_RE.test(login)) throw new Error(`not a valid login: ${JSON.stringify(login)}`);
}

/** `/etc/passwd` of a workspace. The login is the GECOS field (LOGIN_RE: no `:` or line break can occur). */
export function passwdFile(uid: number, login: string): string {
  checkUidLogin(uid, login);
  return [
    'root:x:0:0:root:/root:/usr/sbin/nologin',
    'nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin',
    `artist:x:${uid}:${uid}:${login}:${HOME_IN_CONTAINER}:${SHELL_IN_CONTAINER}`,
    '',
  ].join('\n');
}

/** `/etc/group` of a workspace (65534 is `nogroup`, as on Ubuntu). */
export function groupFile(uid: number, login: string): string {
  checkUidLogin(uid, login);
  return ['root:x:0:', 'nogroup:x:65534:', `artist:x:${uid}:`, ''].join('\n');
}

/** A GitHub display name made safe for an argument and a git config value: no control characters, ≤ 100 characters. */
export function cleanDisplayName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  let spaced = '';
  for (const ch of name) {
    const c = ch.codePointAt(0)!;
    spaced += c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029 ? ' ' : ch;
  }
  const clean = spaced.replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean).slice(0, 100).join('');
  return chars === '' ? undefined : chars;
}

/** A new workspace key: 32 random bytes, base64url (43 characters). */
export function newWorkspaceKey(random: (n: number) => Uint8Array = randomBytes): string {
  const bytes = random(32);
  if (bytes.length !== 32) throw new Error('the random source returned the wrong length');
  return Buffer.from(bytes).toString('base64url');
}

/** What a key read back from the run folder must look like. */
export const WORKSPACE_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
