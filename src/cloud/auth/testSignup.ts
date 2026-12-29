/**
 * Test-only: an accounts file with accounts and keys in it (spec §13.3 Sign-up with a CD-Key), and a program that changes it from another
 * process. Never imported by library code.
 */
import { addBatch, hashCdKey, newCdKey, updateSignup, type SignupAccount, type SignupData } from './signupStore';
import { hashPassword } from './passwords';

export const T0 = '2026-12-01T10:00:00.000Z';

/** `n` new keys as a batch `friends-1` (or `id`). → the plain keys. */
export async function seedKeys(dataDir: string, n: number, o: { id?: string; expiresAt?: string } = {}): Promise<string[]> {
  const keys = Array.from({ length: n }, () => newCdKey());
  await updateSignup({ dataDir }, (d) =>
    addBatch(d, { id: o.id ?? 'friends-1', note: 'friends', createdAt: T0, ...(o.expiresAt ? { expiresAt: o.expiresAt } : {}), hashes: keys.map(hashCdKey) }),
  );
  return keys;
}

const hashes = new Map<string, Promise<string>>();
/** The scrypt hash of `password` (made once per process: it is slow on purpose). */
export function hashOf(password: string): Promise<string> {
  let h = hashes.get(password);
  if (!h) hashes.set(password, (h = hashPassword(password)));
  return h;
}

export async function seedAccount(dataDir: string, login: string, password = 'a long password', over: Partial<SignupAccount> = {}): Promise<void> {
  const hash = await hashOf(password);
  await updateSignup({ dataDir }, (d) => void d.accounts.push({ login, password: hash, createdAt: T0, batch: 'friends-1', key: 1, quotaGb: 5, ...over }));
}

export const edit = (dataDir: string, fn: (d: SignupData) => void) => updateSignup({ dataDir }, fn);
