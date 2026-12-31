/**
 * The workspace's halugraph AI key and the pseudonymous safety id (spec §13.17 The workspace's side, The rewrite).
 */
import { createHmac } from 'node:crypto';
import { makeRng } from '../shared/testHelpers';
import http from 'node:http';
import { AI_KEY_CONTEXT, GOOGLE_KEY_MAX_BYTES, aiKeyMatches, aiKeyOf, aiLocalMarker, aiSafetyId, googleKeyProblem } from './aiKey';
import { AI_KEY_RE } from './ai/protocol';

const WS_KEY = 'hlg-test-workspace-key-0123456789abcdefghijk';

describe("aiKeyOf (spec §13.17 The workspace's side)", () => {
  it('a pinned vector: base64url(HMAC-SHA-256(workspace key, "halugraph ai key v1"))', () => {
    expect(AI_KEY_CONTEXT).toBe('halugraph ai key v1');
    expect(aiKeyOf(WS_KEY)).toBe('48lVBgenrT3tOX-2GaPT1u9UlXe81bpNQIvplSBW8eY');
    expect(aiKeyOf(WS_KEY)).toBe(createHmac('sha256', WS_KEY).update(AI_KEY_CONTEXT).digest('base64url'));
  });

  it('deterministic, 43 base64url characters, different per key, never containing the input', () => {
    const rng = makeRng(5);
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const key = Array.from({ length: 1 + rng.int(60) }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[rng.int(64)]).join('');
      const k = aiKeyOf(key);
      expect(k, `seed 5 #${i} ${key}`).toBe(aiKeyOf(key));
      expect(k, `seed 5 #${i}`).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(AI_KEY_RE.test(k)).toBe(true);
      if (key.length >= 4) expect(k.includes(key), `seed 5 #${i} ${key}`).toBe(false);
      seen.add(`${key}\u0000${k}`);
    }
    const keys = new Set([...seen].map((s) => s.split('\u0000')[1]));
    const inputs = new Set([...seen].map((s) => s.split('\u0000')[0]));
    expect(keys.size).toBe(inputs.size);
    expect(aiKeyOf(WS_KEY)).not.toBe(aiKeyOf(WS_KEY + 'x'));
    expect(aiKeyOf(WS_KEY)).not.toBe(aiKeyOf(WS_KEY.slice(1)));
  });

  it('unicode and empty keys still give a key (the workspace key is ASCII; nothing throws)', () => {
    expect(aiKeyOf('')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(aiKeyOf('ключ 🔑')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('aiKeyMatches (spec §13.17 One request, step 6)', () => {
  const k = aiKeyOf(WS_KEY);

  it('true for the same key only', () => {
    expect(aiKeyMatches(k, k)).toBe(true);
    expect(aiKeyMatches(k, `${k}`.slice(0))).toBe(true);
    expect(aiKeyMatches(k, aiKeyOf('other'))).toBe(false);
    expect(aiKeyMatches(k, k.slice(0, -1) + (k.endsWith('A') ? 'B' : 'A'))).toBe(false);
  });

  it('false for undefined, empty, a trailing newline or space, other case — and never throws on a length mismatch', () => {
    for (const given of [undefined, '', `${k}\n`, `${k} `, ` ${k}`, k.toUpperCase() === k ? k.toLowerCase() : k.toUpperCase(), k.slice(0, 10), k + k, 'x'.repeat(10_000), '\u0000', 'é'.repeat(43)]) {
      expect(() => aiKeyMatches(k, given)).not.toThrow();
      expect(aiKeyMatches(k, given), JSON.stringify(given)?.slice(0, 40)).toBe(false);
    }
    // an empty expected key never matches anything, not even an empty given one
    expect(aiKeyMatches('', '')).toBe(false);
    expect(aiKeyMatches('', undefined)).toBe(false);
  });
});

describe('aiLocalMarker (spec §13.17 The local model)', () => {
  const salt = new Uint8Array(32).fill(7);
  it('24 hex digits, constant per salt and user, different for another user or salt', () => {
    const a = aiLocalMarker(salt, 42);
    expect(a).toMatch(/^[0-9a-f]{24}$/);
    expect(aiLocalMarker(new Uint8Array(32).fill(7), 42)).toBe(a);
    expect(aiLocalMarker(salt, 43)).not.toBe(a);
    expect(aiLocalMarker(new Uint8Array(32).fill(8), 42)).not.toBe(a);
  });
  it('is not the id Google gets, so neither gives the other away', () => {
    expect(aiSafetyId(salt, 42)).not.toContain(aiLocalMarker(salt, 42));
  });
});

describe('aiSafetyId (spec §13.17 The rewrite)', () => {
  const salt = new Uint8Array(32).fill(7);

  it('"hlg-" + 24 hex of HMAC-SHA-256(salt, String(userId)): a pinned vector', () => {
    expect(aiSafetyId(salt, 42)).toBe('hlg-c375c508be09c2d7595d823c');
    expect(aiSafetyId(salt, 42)).toMatch(/^hlg-[0-9a-f]{24}$/);
  });

  it('stable per (salt, id); different per id and per salt; at most 63 characters', () => {
    expect(aiSafetyId(salt, 42)).toBe(aiSafetyId(new Uint8Array(32).fill(7), 42));
    expect(aiSafetyId(salt, 42)).not.toBe(aiSafetyId(salt, 43));
    expect(aiSafetyId(salt, 42)).not.toBe(aiSafetyId(new Uint8Array(32).fill(8), 42));
    const big = 2 ** 50 + 3; // password users (spec §13.3)
    expect(aiSafetyId(salt, big)).toMatch(/^hlg-[0-9a-f]{24}$/);
    expect(aiSafetyId(salt, big).length).toBeLessThanOrEqual(63);
  });
});

describe('googleKeyProblem — Google\'s key in the credential (spec §13.17 Secrets and environment): one rule for the broker, its loader and doctor', () => {
  it('trimmed; empty, a control character (C0, DEL, C1) or more than 512 UTF-8 bytes is a problem; never quotes the key', () => {
    expect(GOOGLE_KEY_MAX_BYTES).toBe(512);
    expect(googleKeyProblem('AIzaSyA-not-a-real-key-0123456789abcdef\n')).toBeNull();
    expect(googleKeyProblem(`  ${'k'.repeat(512)}\r\n`)).toBeNull();
    expect(googleKeyProblem('')).toBe('is empty');
    expect(googleKeyProblem(' \n\t\r\n')).toBe('is empty');
    for (const c of ['\u0000', '\u0007', '\n', '\t', '\u001f', '\u007f', '\u0080', '\u0085', '\u009f']) {
      expect(googleKeyProblem(`AIza${c}key`), JSON.stringify(c)).toBe('holds a control character');
    }
    expect(googleKeyProblem('AIza\u00a0key')).toBeNull(); // a no-break space is no control character
    expect(googleKeyProblem('k'.repeat(513))).toBe('has more than 512 bytes');
    expect(googleKeyProblem('é'.repeat(256))).toBeNull(); // 512 bytes
    expect(googleKeyProblem('é'.repeat(256) + 'k')).toBe('has more than 512 bytes');
    for (const k of ['secret-AIza', 'k'.repeat(600), 'AIza\u0007x']) expect(String(googleKeyProblem(k))).not.toContain(k.trim().slice(0, 4));
  });

  it('a character an HTTP header cannot carry (above U+00FF) is a problem: every call would fail before it is sent', () => {
    for (const c of ['\u0100', '€', '名', '\u{1F600}', '\uDC50']) {
      expect(googleKeyProblem(`AIza${c}key`), JSON.stringify(c)).toBe('holds a character an HTTP header cannot carry');
      expect(() => http.validateHeaderValue('x-goog-api-key', `AIza${c}key`), JSON.stringify(c)).toThrow();
    }
    // seeded: whatever the rule accepts, Node's header check accepts too (the key is sent trimmed)
    const SEED = 5410;
    const rng = makeRng(SEED);
    const pool = ['A', 'z', '0', '-', '_', ' ', '\u00a0', 'é', 'ÿ', '\u0100', '€', '\t', '\u007f', '\u0085', '名', '\uD83D', '\uDE00'];
    let accepted = 0;
    for (let i = 0; i < 3000; i++) {
      const key = Array.from({ length: 1 + rng.int(12) }, () => pool[rng.int(pool.length)]).join('');
      if (googleKeyProblem(key) !== null) continue;
      accepted++;
      expect(() => http.validateHeaderValue('x-goog-api-key', key.trim()), `seed ${SEED} #${i} ${JSON.stringify(key)}`).not.toThrow();
    }
    expect(accepted).toBeGreaterThan(50);
  });
});
