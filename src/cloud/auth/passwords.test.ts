import { scryptSync } from 'node:crypto';
import { cpuMs, makeRng } from '../../shared/testHelpers';
import {
  createPasswordChecker,
  DEFAULT_PASSWORD_PARAMS,
  formatPasswordHash,
  hashPassword,
  hashPasswordSync,
  MAX_CHECK_MEMORY_BYTES,
  parsePasswordHash,
  PASSWORD_MAX_BYTES,
  PASSWORD_CHECK_CONCURRENCY,
  PASSWORD_CHECK_QUEUE,
  PasswordCheckerBusy,
  passwordProblem,
  scryptMemoryBytes,
  typicalParams,
  verifyPassword,
  verifyPasswordSync,
  type Derive,
} from './passwords';

/** The cheapest parameters the format accepts (fast tests). */
const FAST = { n: 16384, r: 8, p: 1 };
const b64 = (n: number, fill = 7) => Buffer.alloc(n, fill).toString('base64');
const SALT = b64(16);
const HASH = b64(32);

describe('parsePasswordHash: scrypt$N$r$p$salt$hash (spec §13.3 Password sign-in)', () => {
  it('reads what hashPassword writes, with the default parameters N 32768, r 8, p 1', async () => {
    const h = await hashPassword('correct horse');
    expect(h).toMatch(/^scrypt\$32768\$8\$1\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=$/);
    const p = parsePasswordHash(h);
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect([p.hash.n, p.hash.r, p.hash.p, p.hash.salt.length, p.hash.hash.length]).toEqual([32768, 8, 1, 16, 32]);
      expect(formatPasswordHash(p.hash)).toBe(h);
    }
    expect(DEFAULT_PASSWORD_PARAMS).toEqual({ n: 32768, r: 8, p: 1 });
  });

  it('accepts N a power of two from 2^14 up, r 8–16, p 1 (within 256 MiB of scrypt memory per check)', () => {
    for (const [n, r, p] of [
      [16384, 8, 1],
      [32768, 8, 1],
      [65536, 16, 1],
      [262144, 8, 1],
      [131072, 16, 1],
      [16384, 16, 1],
    ])
      expect(parsePasswordHash(`scrypt$${n}$${r}$${p}$${SALT}$${HASH}`).ok, `${n} ${r} ${p}`).toBe(true);
  });

  it('refuses parameters outside the bounds, and N × r that would need more memory per check than MAX_CHECK_MEMORY_BYTES', () => {
    const bad: [string, RegExp][] = [
      [`scrypt$8192$8$1$${SALT}$${HASH}`, /N must be a power of two from 16384 to 1048576/],
      [`scrypt$2097152$8$1$${SALT}$${HASH}`, /N must be a power of two/],
      [`scrypt$32769$8$1$${SALT}$${HASH}`, /N must be a power of two/],
      [`scrypt$32768$7$1$${SALT}$${HASH}`, /r must be a whole number from 8 to 16/],
      [`scrypt$32768$17$1$${SALT}$${HASH}`, /r must be/],
      [`scrypt$16384$32$1$${SALT}$${HASH}`, /r must be/],
      [`scrypt$32768$8$0$${SALT}$${HASH}`, /p must be 1/],
      // p adds CPU without memory: 4 checks of N 2^18 with p 4 would cost ~2 s each (the dummy hash copies them)
      [`scrypt$32768$8$2$${SALT}$${HASH}`, /p must be 1/],
      [`scrypt$262144$8$4$${SALT}$${HASH}`, /p must be 1/],
      [`scrypt$65536$16$2$${SALT}$${HASH}`, /p must be 1/],
      [`scrypt$1048576$8$1$${SALT}$${HASH}`, /need 1024 MiB of memory per check \(at most 256 MiB/],
      [`scrypt$524288$16$1$${SALT}$${HASH}`, /memory per check/],
      [`scrypt$262144$16$1$${SALT}$${HASH}`, /need 512 MiB of memory per check/],
    ];
    for (const [h, re] of bad) {
      const p = parsePasswordHash(h);
      expect(p.ok, h).toBe(false);
      if (!p.ok) expect(p.error, h).toMatch(re);
    }
    expect(scryptMemoryBytes({ n: 32768, r: 8, p: 1 })).toBeGreaterThanOrEqual(32 * 1024 * 1024);
    expect(MAX_CHECK_MEMORY_BYTES).toBe(256 * 1024 * 1024);
    expect(parsePasswordHash(`scrypt$262144$8$1$${SALT}$${HASH}`).ok).toBe(true);
  });

  it('refuses another scheme, a wrong shape, leading zeros, salts and hashes of another length or not canonical base64', () => {
    for (const h of [
      '',
      'scrypt',
      `bcrypt$32768$8$1$${SALT}$${HASH}`,
      `SCRYPT$32768$8$1$${SALT}$${HASH}`,
      `scrypt$32768$8$1$${SALT}`,
      `scrypt$32768$8$1$${SALT}$${HASH}$`,
      `scrypt$032768$8$1$${SALT}$${HASH}`,
      `scrypt$32768$08$1$${SALT}$${HASH}`,
      `scrypt$32768$8$+1$${SALT}$${HASH}`,
      `scrypt$32768.0$8$1$${SALT}$${HASH}`,
      `scrypt$32768$8$1$${b64(15)}$${HASH}`,
      `scrypt$32768$8$1$${b64(17)}$${HASH}`,
      `scrypt$32768$8$1$${SALT}$${b64(31)}`,
      `scrypt$32768$8$1$${SALT}$${b64(64)}`,
      `scrypt$32768$8$1$${SALT.replace(/=+$/, '')}$${HASH}`,
      `scrypt$32768$8$1$${SALT.replace(/\+|\//g, '-')}x$${HASH}`,
      `scrypt$32768$8$1$${SALT}$${HASH.slice(0, -2)}*=`,
      `scrypt$32768$8$1$ ${SALT}$${HASH}`,
      `scrypt$32768$8$1$${SALT}$${HASH}\n`,
      `x`.repeat(10_000),
    ]) {
      const p = parsePasswordHash(h);
      expect(p.ok, JSON.stringify(h.slice(0, 80))).toBe(false);
    }
    for (const v of [null, undefined, 42, {}, ['scrypt']]) expect(parsePasswordHash(v).ok).toBe(false);
  });

  it('never puts the hash, its salt or a password into an error message', () => {
    const secretSalt = Buffer.from('SECRET-SALT-1234').toString('base64');
    const secretHash = Buffer.from('SECRET-HASH-SECRET-HASH-1234567').toString('base64');
    for (const h of [`scrypt$8$8$1$${secretSalt}$${secretHash}`, `scrypt$32768$8$1$${secretSalt}$${secretHash}xx`, `hunter2-password`]) {
      const p = parsePasswordHash(h);
      expect(p.ok).toBe(false);
      if (!p.ok) {
        expect(p.error).not.toContain(secretSalt);
        expect(p.error).not.toContain(secretHash);
        expect(p.error).not.toContain('hunter2');
      }
    }
  });

  it('never throws on random input (seeded)', () => {
    const seed = 0x5c7e1;
    const rng = makeRng(seed);
    const alphabet = 'scrypt$0123456789+/=ABCDEFabcdef \n';
    for (let i = 0; i < 2000; i++) {
      const len = rng.int(120);
      let s = rng.chance(0.5) ? 'scrypt$' : '';
      for (let j = 0; j < len; j++) s += rng.pick([...alphabet]);
      expect(() => parsePasswordHash(s), `seed ${seed}, input ${JSON.stringify(s)}`).not.toThrow();
    }
  });
});

describe('hashPassword / verifyPassword', () => {
  it('verifies the right password and refuses a wrong one (also in the sync variants)', async () => {
    const h = await hashPassword('alice-demo', FAST);
    expect(await verifyPassword(h, 'alice-demo')).toBe(true);
    expect(await verifyPassword(h, 'alice-demO')).toBe(false);
    expect(await verifyPassword(h, '')).toBe(false);
    expect(verifyPasswordSync(h, 'alice-demo')).toBe(true);
    expect(verifyPasswordSync(h, 'alice-dem')).toBe(false);
    const s = hashPasswordSync('bob-demo', FAST);
    expect(verifyPasswordSync(s, 'bob-demo')).toBe(true);
    expect(await verifyPassword(s, 'bob-demo')).toBe(true);
  });

  it('is plain scrypt: the stored hash is scrypt(password, salt, 32, {N, r, p}) — any scrypt tool can make one', () => {
    const salt = Buffer.alloc(16, 3);
    const h = hashPasswordSync('correct horse battery', { ...FAST, salt });
    const expected = scryptSync(Buffer.from('correct horse battery'), salt, 32, { N: FAST.n, r: FAST.r, p: FAST.p });
    expect(h).toBe(`scrypt$16384$8$1$${salt.toString('base64')}$${expected.toString('base64')}`);
  });

  it('a new salt every time: two hashes of one password differ', async () => {
    expect(await hashPassword('same password', FAST)).not.toBe(await hashPassword('same password', FAST));
  });

  it('compares Unicode in NFC: a password typed as decomposed characters still matches', async () => {
    const h = await hashPassword('café-päss', FAST);
    expect(await verifyPassword(h, 'café-päss')).toBe(true);
    expect(await verifyPassword(h, 'cafe-pass')).toBe(false);
    // unicode, spaces and emoji are passwords like any other
    const u = await hashPassword(' 🔑 пароль 密码 ', FAST);
    expect(await verifyPassword(u, ' 🔑 пароль 密码 ')).toBe(true);
    expect(await verifyPassword(u, '🔑 пароль 密码')).toBe(false);
  });

  it('a hash that does not parse never verifies (and never throws)', async () => {
    expect(await verifyPassword('scrypt$1$1$1$x$y', 'x')).toBe(false);
    expect(verifyPasswordSync('', '')).toBe(false);
  });

  it('refuses to hash an unusable password', async () => {
    await expect(hashPassword('short', FAST)).rejects.toThrow(/at least 8 characters/);
    expect(() => hashPasswordSync('x'.repeat(PASSWORD_MAX_BYTES + 1), FAST)).toThrow(/at most 1024 bytes/);
    await expect(hashPassword('long enough', { n: 1024 })).rejects.toThrow(/N must be/);
  });
});

describe('passwordProblem (acl passwd, spec §13.3)', () => {
  it('at least 8 characters (counted as characters, not bytes or UTF-16 units), at most 1024 bytes', () => {
    expect(passwordProblem('1234567')).toMatch(/at least 8 characters/);
    expect(passwordProblem('12345678')).toBeNull();
    expect(passwordProblem('🔑🔑🔑🔑')).toMatch(/at least 8 characters/); // 8 UTF-16 units, 4 characters
    expect(passwordProblem('ä'.repeat(8))).toBeNull();
    expect(passwordProblem('ä'.repeat(512))).toBeNull(); // 1024 bytes
    expect(passwordProblem('ä'.repeat(513))).toMatch(/at most 1024 bytes/);
    expect(passwordProblem('')).toMatch(/at least 8/);
    expect(passwordProblem('abc\u0000defgh')).toMatch(/control characters/);
    expect(passwordProblem('abcdefgh\n')).toMatch(/control characters/);
  });
});

describe('typicalParams: the dummy hash costs what the real ones cost', () => {
  it('the parameters most hashes use; ties go to the costlier; none → the defaults', () => {
    const h = (n: number, r = 8, p = 1) => `scrypt$${n}$${r}$${p}$${SALT}$${HASH}`;
    expect(typicalParams([])).toEqual(DEFAULT_PASSWORD_PARAMS);
    expect(typicalParams([h(16384), h(16384), h(65536)])).toEqual({ n: 16384, r: 8, p: 1 });
    expect(typicalParams([h(16384), h(65536)])).toEqual({ n: 65536, r: 8, p: 1 });
    expect(typicalParams([h(16384, 8), h(16384, 16)])).toEqual({ n: 16384, r: 16, p: 1 });
    // a hash outside the bounds is no example
    expect(typicalParams([h(262144, 8, 4), h(262144, 8, 4), h(16384)])).toEqual({ n: 16384, r: 8, p: 1 });
    expect(typicalParams(['not a hash', undefined])).toEqual(DEFAULT_PASSWORD_PARAMS);
  });
});

describe('createPasswordChecker: at most 2 checks at a time and 32 waiting (spec §13.3)', () => {
  /** A derive the test releases by hand. */
  function heldDerive() {
    const calls: { params: { n: number; r: number; p: number }; release: () => void }[] = [];
    const derive: Derive = (password, salt, keylen, params) =>
      new Promise((resolve) => {
        calls.push({ params, release: () => resolve(scryptSync(password, salt, keylen, { N: params.n, r: params.r, p: params.p, maxmem: scryptMemoryBytes(params) })) });
      });
    return { calls, derive };
  }
  const flush = () => new Promise((r) => setImmediate(r));

  it('checks the right and a wrong password', async () => {
    const c = createPasswordChecker();
    const h = await hashPassword('right password', FAST);
    expect(await c.check(h, 'right password')).toBe(true);
    expect(await c.check(h, 'wrong password')).toBe(false);
  });

  it('an unknown login (no hash) is checked against a dummy hash with the same parameters — the same work — and never matches', async () => {
    const { calls, derive } = heldDerive();
    const c = createPasswordChecker({ derive });
    const like = { n: 65536, r: 16, p: 1 };
    const p1 = c.check(null, 'any password', like);
    await flush();
    expect(calls.map((x) => x.params)).toEqual([like]);
    calls[0].release();
    expect(await p1).toBe(false);
    // without `like`: the defaults
    const p2 = c.check(null, 'x');
    await flush();
    expect(calls[1].params).toEqual(DEFAULT_PASSWORD_PARAMS);
    calls[1].release();
    expect(await p2).toBe(false);
    // a known login with a wrong password does the same one derivation, with its own parameters
    const h = await hashPassword('right password', FAST);
    const p3 = c.check(h, 'wrong');
    await flush();
    expect(calls[2].params).toEqual(FAST);
    calls[2].release();
    expect(await p3).toBe(false);
    // a stored value that is no hash (cannot happen: the ACL is checked at load) is treated like no hash
    const p4 = c.check('garbage', 'garbage', like);
    await flush();
    expect(calls[3].params).toEqual(like);
    calls[3].release();
    expect(await p4).toBe(false);
  });

  it('a password over 1024 bytes does the same work and never matches', async () => {
    const { calls, derive } = heldDerive();
    const c = createPasswordChecker({ derive });
    const long = 'p'.repeat(PASSWORD_MAX_BYTES + 1);
    const h = hashPasswordSync('p'.repeat(PASSWORD_MAX_BYTES), FAST);
    const pr = c.check(h, long);
    await flush();
    expect(calls).toHaveLength(1);
    calls[0].release();
    expect(await pr).toBe(false);
  });

  it('runs 2 at a time (libuv keeps threads for file reads), queues 32, refuses the 35th at once with PasswordCheckerBusy (no work done), and serves the queue in order', async () => {
    expect([PASSWORD_CHECK_CONCURRENCY, PASSWORD_CHECK_QUEUE]).toEqual([2, 32]);
    const { calls, derive } = heldDerive();
    const c = createPasswordChecker({ derive });
    expect(c.stats()).toEqual({ running: 0, waiting: 0 });
    const h = hashPasswordSync('right password', FAST);
    const results: Promise<boolean>[] = [];
    for (let i = 0; i < 34; i++) results.push(c.check(h, i === 33 ? 'right password' : `wrong ${i}`));
    await flush();
    expect(calls).toHaveLength(2);
    expect(c.stats()).toEqual({ running: 2, waiting: 32 });
    await expect(c.check(h, 'one too many')).rejects.toBeInstanceOf(PasswordCheckerBusy);
    await expect(c.check(null, 'one too many')).rejects.toThrow(/busy/);
    expect(c.admit()).toBeNull();
    expect(calls).toHaveLength(2);
    // release one at a time: the next waiting one starts, never more than 2
    for (let done = 0; done < 34; done++) {
      calls[done].release();
      await flush();
      await flush();
      expect(c.stats().running).toBeLessThanOrEqual(2);
      expect(calls.length).toBe(Math.min(34, 2 + done + 1));
    }
    const all = await Promise.all(results);
    expect(all.filter(Boolean)).toHaveLength(1);
    expect(all[33]).toBe(true);
    expect(c.stats()).toEqual({ running: 0, waiting: 0 });
    // room again
    const again = c.check(h, 'right password');
    await flush();
    calls[34].release();
    expect(await again).toBe(true);
  });

  it('an admission can make a hash (spec §13.3 Sign-up with a CD-Key): it takes the same places, is used once and verifies', async () => {
    const c = createPasswordChecker({ concurrency: 1, queue: 0 });
    const a = c.admit()!;
    expect(c.admit()).toBeNull();
    const hash = await a.hash('a long password');
    expect(verifyPasswordSync(hash, 'a long password')).toBe(true);
    expect(c.stats()).toEqual({ running: 0, waiting: 0 });
    expect(c.admit()).not.toBeNull();
  });

  it('admit(): a place is taken before anything else (the route admits before it reads the ACL) — null when full, held until the check ends or release()', async () => {
    const { calls, derive } = heldDerive();
    const c = createPasswordChecker({ derive, concurrency: 1, queue: 1 });
    const a = c.admit();
    const b = c.admit();
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    // two places taken (one would run, one would wait), no work done yet
    expect(c.stats()).toEqual({ running: 0, waiting: 2 });
    expect(c.admit()).toBeNull();
    await expect(c.check(null, 'x')).rejects.toBeInstanceOf(PasswordCheckerBusy);
    expect(calls).toHaveLength(0);
    // an admission given back without a check frees its place (an early answer: rate limited, invalid ACL …)
    b!.release();
    b!.release();
    expect(c.stats()).toEqual({ running: 0, waiting: 1 });
    const pa = a!.check(null, 'a');
    await flush();
    expect(calls).toHaveLength(1);
    expect(c.stats()).toEqual({ running: 1, waiting: 0 });
    // an admitted check never gets PasswordCheckerBusy: it waits for the run slot
    const d = c.admit()!;
    expect(c.admit()).toBeNull();
    const pd = d.check(null, 'd');
    await flush();
    expect(calls).toHaveLength(1);
    expect(c.stats()).toEqual({ running: 1, waiting: 1 });
    calls[0].release();
    expect(await pa).toBe(false);
    await flush();
    expect(calls).toHaveLength(2);
    calls[1].release();
    expect(await pd).toBe(false);
    expect(c.stats()).toEqual({ running: 0, waiting: 0 });
    // the check gave the place back; a release after it changes nothing, and an admission checks once
    a!.release();
    expect(c.stats()).toEqual({ running: 0, waiting: 0 });
    await expect(a!.check(null, 'again')).rejects.toThrow(/once/);
    expect(c.stats()).toEqual({ running: 0, waiting: 0 });
  });

  it('a derivation that fails frees its slot and reports false', async () => {
    let n = 0;
    const c = createPasswordChecker({ concurrency: 1, queue: 1, derive: async () => (n++ === 0 ? Promise.reject(new Error('out of memory')) : Buffer.alloc(32)) });
    const h = hashPasswordSync('right password', FAST);
    await expect(c.check(h, 'right password')).rejects.toThrow(/out of memory/);
    expect(c.stats()).toEqual({ running: 0, waiting: 0 });
    expect(await c.check(h, 'right password')).toBe(false);
  });

  it('honours other limits', async () => {
    const { calls, derive } = heldDerive();
    const c = createPasswordChecker({ derive, concurrency: 1, queue: 0 });
    const a = c.check(null, 'a');
    await expect(c.check(null, 'b')).rejects.toBeInstanceOf(PasswordCheckerBusy);
    await flush();
    calls[0].release();
    expect(await a).toBe(false);
  });
});

describe('timing: an unknown login costs what a wrong password costs (spec §13.3: logins cannot be probed)', () => {
  it('unknown login vs wrong password vs entry without a hash: the same CPU, within a factor of 2 (cpuMs, best of 3)', () => {
    const real = hashPasswordSync('the right password', FAST);
    const like = FAST;
    const wrong = cpuMs(() => verifyPasswordSync(real, 'a wrong password'), { runs: 3 });
    const unknown = cpuMs(() => verifyPasswordSync(null, 'a wrong password', like), { runs: 3 });
    expect(wrong.result).toBe(false);
    expect(unknown.result).toBe(false);
    const ratio = unknown.ms / wrong.ms;
    expect(ratio, `unknown ${unknown.ms.toFixed(1)} ms, wrong ${wrong.ms.toFixed(1)} ms`).toBeGreaterThan(0.5);
    expect(ratio, `unknown ${unknown.ms.toFixed(1)} ms, wrong ${wrong.ms.toFixed(1)} ms`).toBeLessThan(2);
    // a right password costs the same too (the comparison is constant-time; no early exit)
    const right = cpuMs(() => verifyPasswordSync(real, 'the right password'), { runs: 3 });
    expect(right.result).toBe(true);
    expect(right.ms / wrong.ms).toBeGreaterThan(0.5);
    expect(right.ms / wrong.ms).toBeLessThan(2);
    // and the work is real scrypt work: at least a few ms at the cheapest parameters (a stub would take ~0)
    expect(unknown.ms).toBeGreaterThan(2);
  });
});
