/**
 * `halugraph-cloud acl passwd` (spec §13.3 Password sign-in): set one user's password hash in a password ACL, keeping
 * the rest of the file — its comments, order, spacing and the other users — byte for byte where it can.
 *
 * * `setAclPassword(text, {login, hash, role?, limitsMax})` (pure): the file must be a valid password ACL now (an
 *   empty one, or one with only comments, becomes `version: 1` / `users: []`); a GitHub ACL or an invalid one is never
 *   edited (the error with `line:column`). An existing user (login ignoring case; the file's spelling stays) gets the
 *   hash in place of the old one, or a `password:` line under its `login:`; `role` sets its role. A new user is added
 *   at the end of `users:` (lower-case login, quoted when YAML would read it as something else). The edit is made on
 *   the text; when the layout is unusual (flow style) the YAML document is re-serialized instead. Either way the result
 *   is parsed again and must hold exactly the change.
 * * `writeAclKeeping(file, text, {expectKey})`: atomic (a temp file in the same folder, fsync, rename) with the old
 *   file's owner (only when run as root) and mode — but never wider than 0640 (`PASSWORD_FILE_MODE`): a password file
 *   readable by others (0644, fine for a GitHub ACL) is tightened and the caller told (`modeFixed`), since the gateway
 *   refuses it; refuses a symbolic link, anything but a regular file, and a file whose `aclFileKey` differs from the
 *   one read (another edit meanwhile). A missing file is created 0640 (`createOwner`: e.g. cloud.yaml's owner, so the
 *   gateway's group can read it).
 */
import fsp from 'node:fs/promises';
import { isMap, isScalar, isSeq, parseDocument, type Node as YamlNode, type Pair, type YAMLMap, type YAMLSeq } from 'yaml';
import { normalizeLogin } from '../../shared/cloudNames';
import type { CloudRole } from '../../shared/cloudApi';
import type { AclEntry, CloudConfig } from '../contracts';
import { parseAcl } from './acl';
import { errCode, writeFileAtomic, type Owner } from './files';
import { parsePasswordHash } from './passwords';

export interface SetPasswordOptions {
  login: string;
  hash: string;
  role?: CloudRole;
  limitsMax: CloudConfig['limitsMax'];
  /** *(spec §13.3 Sign-up with a CD-Key)* `quota_gb` of a **new** entry; an existing one is never touched. */
  quotaGb?: number;
}

export type SetPasswordResult = { ok: true; text: string; added: boolean } | { ok: false; error: string };

interface Edit {
  at: number;
  del: number;
  ins: string;
}

const NEW_FILE = 'version: 1\nusers: []\n';

/** A login as a YAML scalar: plain when YAML reads it back as that string, else double-quoted. */
function yamlLogin(login: string): string {
  return /^[a-z][a-z0-9-]*(?:_[a-z0-9]+)?$/.test(login) && !['true', 'false', 'null'].includes(login) ? login : JSON.stringify(login);
}

function applyEdits(src: string, edits: Edit[]): string {
  let out = src;
  for (const e of [...edits].sort((a, b) => b.at - a.at)) out = out.slice(0, e.at) + e.ins + out.slice(e.at + e.del);
  return out;
}

/** The offset of the start of the line after `offset` (the text's end, with a newline added when it has none). */
function lineAfter(src: string, offset: number): { at: number; prefix: string } {
  const nl = src.indexOf('\n', offset);
  return nl === -1 ? { at: src.length, prefix: '\n' } : { at: nl + 1, prefix: '' };
}

const rangeOf = (n: unknown): [number, number, number] | null => {
  const r = (n as YamlNode | null | undefined)?.range;
  return Array.isArray(r) ? (r as [number, number, number]) : null;
};

/** The text edit, or null when the layout calls for re-serializing the document. */
function textEdit(src: string, users: YamlNode | null, idx: number, login: string, hash: string, role: CloudRole | undefined, quotaGb: number | undefined): Edit[] | null {
  /** The column of `offset` (spaces before it on its line). */
  const col = (offset: number) => offset - (src.lastIndexOf('\n', offset - 1) + 1);
  if (idx >= 0) {
    if (!isSeq(users)) return null;
    const item = users.items[idx];
    if (!isMap(item) || (item as YAMLMap).flow) return null;
    const pairs = (item as YAMLMap).items as Pair[];
    const find = (k: string) => pairs.find((p) => isScalar(p.key) && p.key.value === k);
    const loginPair = find('login');
    const loginKey = rangeOf(loginPair?.key);
    const loginVal = rangeOf(loginPair?.value);
    if (!loginKey || !loginVal) return null;
    const indent = ' '.repeat(col(loginKey[0]));
    const after = lineAfter(src, loginVal[1]);
    const edits: Edit[] = [];
    const inserts: string[] = [];
    const pw = find('password');
    const pwVal = rangeOf(pw?.value);
    if (pw) {
      if (!pwVal) return null;
      edits.push({ at: pwVal[0], del: pwVal[1] - pwVal[0], ins: hash });
    } else inserts.push(`${indent}password: ${hash}\n`);
    if (role !== undefined) {
      const r = find('role');
      const rVal = rangeOf(r?.value);
      if (r) {
        if (!rVal) return null;
        edits.push({ at: rVal[0], del: rVal[1] - rVal[0], ins: role });
      } else inserts.push(`${indent}role: ${role}\n`);
    }
    if (inserts.length > 0) edits.push({ at: after.at, del: 0, ins: after.prefix + inserts.join('') });
    return edits;
  }
  const entry = (dash: string, key: string) => `${dash}- login: ${yamlLogin(login)}\n${key}password: ${hash}\n${role !== undefined ? `${key}role: ${role}\n` : ''}${quotaGb !== undefined ? `${key}quota_gb: ${quotaGb}\n` : ''}`;
  if (isSeq(users) && !(users as YAMLSeq).flow && users.items.length > 0) {
    const first = rangeOf(users.items[0]);
    const seqStart = rangeOf(users);
    const last = rangeOf(users.items[users.items.length - 1]);
    if (!first || !seqStart || !last || !isMap(users.items[0])) return null;
    const after = lineAfter(src, last[1]);
    return [{ at: after.at, del: 0, ins: after.prefix + entry(' '.repeat(col(seqStart[0])), ' '.repeat(col(first[0]))) }];
  }
  if (isSeq(users) && (users as YAMLSeq).flow && users.items.length === 0) {
    const r = rangeOf(users);
    if (!r) return null;
    // `users: []` → `users:` and the entry on the lines below (the space before `[` goes too)
    let at = r[0];
    while (at > 0 && (src[at - 1] === ' ' || src[at - 1] === '\t')) at--;
    const lines = entry('  ', '    ').replace(/\n$/, '');
    return [{ at, del: r[1] - at, ins: '\n' + lines }];
  }
  return null;
}

export function setAclPassword(text: string, o: SetPasswordOptions): SetPasswordResult {
  const login = normalizeLogin(o.login);
  if (login === null) return { ok: false, error: `${JSON.stringify(o.login)} is not a valid login (lower-case letters, digits and hyphens, at most 39; it becomes a URL)` };
  if (!parsePasswordHash(o.hash).ok) return { ok: false, error: 'that is not a password hash (internal error)' };
  const bom = text.startsWith('﻿') ? '﻿' : '';
  let src = bom ? text.slice(1) : text;
  let before = parseAcl(src, o.limitsMax, 'password');
  if (!before.ok && before.line === undefined && /empty/.test(before.error)) {
    src = src === '' || src.endsWith('\n') ? src + NEW_FILE : `${src}\n${NEW_FILE}`;
    before = parseAcl(src, o.limitsMax, 'password');
  }
  if (!before.ok) return { ok: false, error: before.error };
  const prior = before.acl.users;
  const idx = prior.findIndex((u) => (u.login ?? '').toLowerCase() === login);
  const expectEntry: AclEntry =
    idx >= 0 ? { ...prior[idx], password: o.hash, ...(o.role !== undefined ? { role: o.role } : {}) } : { login, password: o.hash, role: o.role ?? 'user', overrides: o.quotaGb === undefined ? {} : { quotaGb: o.quotaGb } };
  const expected = idx >= 0 ? prior.map((u, i) => (i === idx ? expectEntry : u)) : [...prior, expectEntry];
  /** An entry in one spelling (key order aside). */
  const canon = (e: AclEntry) => JSON.stringify([e.login, e.password ?? null, e.role, Object.entries(e.overrides).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
  const holds = (out: string): boolean => {
    const p = parseAcl(out, o.limitsMax, 'password');
    return p.ok && p.acl.users.length === expected.length && p.acl.users.every((u, i) => canon(u) === canon(expected[i]));
  };

  const doc = parseDocument(src, { version: '1.2', uniqueKeys: true, strict: true });
  const users = (isMap(doc.contents) ? (doc.contents.get('users', true) as YamlNode | null | undefined) : null) ?? null;
  const edits = textEdit(src, users, idx, login, o.hash, o.role, o.quotaGb);
  if (edits) {
    const out = applyEdits(src, edits);
    if (holds(out)) return { ok: true, text: bom + out, added: idx < 0 };
  }
  // an unusual layout: edit the document and write it out again (comments kept by the YAML library)
  let seq = users;
  if (!isSeq(seq)) {
    seq = doc.createNode([]) as YAMLSeq;
    doc.set('users', seq);
  }
  (seq as YAMLSeq).flow = false;
  if (idx >= 0) {
    const m = (seq as YAMLSeq).items[idx] as YAMLMap;
    m.flow = false;
    m.set('password', o.hash);
    if (o.role !== undefined) m.set('role', o.role);
  } else (seq as YAMLSeq).items.push(doc.createNode({ login, password: o.hash, ...(o.role !== undefined ? { role: o.role } : {}), ...(o.quotaGb !== undefined ? { quota_gb: o.quotaGb } : {}) }));
  const out = doc.toString({ lineWidth: 0 });
  if (holds(out)) return { ok: true, text: bom + out, added: idx < 0 };
  return { ok: false, error: 'the ACL could not be edited safely; edit it by hand (use halugraph-cloud acl hash for the hash)' };
}

/** What `writeAclKeeping` compares: the file as `lstat` sees it ('missing' when there is none). */
export async function aclFileKey(file: string): Promise<string> {
  try {
    const st = await fsp.lstat(file, { bigint: true });
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, st.mode].join(':');
  } catch (e) {
    if (errCode(e) === 'ENOENT') return 'missing';
    throw e;
  }
}

/** The widest mode `acl passwd` leaves on a password file: owner read-write, group read (the gateway), others nothing. */
export const PASSWORD_FILE_MODE = 0o640;

export async function writeAclKeeping(
  file: string,
  text: string,
  o: { expectKey: string | null; createOwner?: Owner | null },
): Promise<{ created: boolean; modeFixed?: { from: number; to: number } }> {
  let st;
  try {
    st = await fsp.lstat(file);
  } catch (e) {
    if (errCode(e) !== 'ENOENT') throw e;
    st = null;
  }
  if (st?.isSymbolicLink()) throw new Error(`${file}: is a symbolic link; the ACL must be a regular file`);
  if (st && !st.isFile()) throw new Error(`${file}: not a regular file`);
  if (o.expectKey !== null && (await aclFileKey(file)) !== o.expectKey) throw new Error(`${file}: changed while it was being edited; run the command again`);
  if (!st) {
    await writeFileAtomic(file, text, { mode: PASSWORD_FILE_MODE, owner: o.createOwner ?? null });
    return { created: true };
  }
  // a password file is never readable by others (nor executable, nor writable beyond the owner): a wider mode is fixed
  const from = st.mode & 0o777;
  const to = from & PASSWORD_FILE_MODE;
  await writeFileAtomic(file, text, { mode: to, owner: { uid: st.uid, gid: st.gid } });
  return from === to ? { created: false } : { created: false, modeFixed: { from, to } };
}
