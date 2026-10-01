import { inspect } from 'node:util';
import { createTokenVault, USER_TOKEN_MAX_MS } from './tokens';
import { fakeClock } from './testTimers';

describe('GitHub user token vault (spec §13.3: in memory only)', () => {
  it('keeps a token per session until it expires', () => {
    const clock = fakeClock();
    const v = createTokenVault(clock);
    v.set('s1', 'ghu_one', clock.now() + 60_000);
    v.set('s2', 'ghu_two', clock.now() + 120_000);
    expect(v.get('s1')).toBe('ghu_one');
    clock.advance(60_000);
    expect(v.get('s1')).toBeNull();
    expect(v.get('s2')).toBe('ghu_two');
    v.delete('s2');
    expect(v.get('s2')).toBeNull();
    expect(v.get('unknown')).toBeNull();
  });

  it('never keeps a token longer than 8 hours', () => {
    const clock = fakeClock();
    const v = createTokenVault(clock);
    v.set('s', 'ghu_x', clock.now() + 365 * 86_400_000);
    clock.advance(USER_TOKEN_MAX_MS - 1);
    expect(v.get('s')).toBe('ghu_x');
    clock.advance(1);
    expect(v.get('s')).toBeNull();
  });

  it('drops expired tokens when new ones arrive (bounded memory)', () => {
    const clock = fakeClock();
    const v = createTokenVault(clock);
    for (let i = 0; i < 100; i++) v.set(`s${i}`, 't', clock.now() + 1000);
    clock.advance(1000);
    v.set('fresh', 't', clock.now() + 1000);
    expect(v.size()).toBe(1);
  });

  it('never shows a token when inspected or serialized', () => {
    const clock = fakeClock();
    const v = createTokenVault(clock);
    v.set('s', 'ghu_secret_value', clock.now() + 1000);
    expect(inspect(v, { depth: 10, showHidden: true })).not.toContain('ghu_secret_value');
    expect(JSON.stringify({ v })).not.toContain('ghu_secret_value');
  });
});
