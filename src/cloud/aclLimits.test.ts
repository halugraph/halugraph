import { ACL_AI_DAILY_USD_MAX, ACL_LIMIT_MIN, ACL_LIMITS, aiDailyUsdProblem } from './aclLimits';

describe('the bounds acl.yaml and signup: share (spec §13.3, §13.9)', () => {
  it('every overridable limit has one YAML name and a minimum', () => {
    expect(ACL_LIMITS.map((l) => l.key).sort()).toEqual(Object.keys(ACL_LIMIT_MIN).sort());
    expect(new Set(ACL_LIMITS.map((l) => l.yaml)).size).toBe(ACL_LIMITS.length);
  });

  it('ai_daily_usd: 0 to 1000 in cents, or default; a text is never quoted', () => {
    for (const ok of [0, 0.01, 1, 19.99, ACL_AI_DAILY_USD_MAX, 'default']) expect(aiDailyUsdProblem(ok), String(ok)).toBeNull();
    for (const bad of [-1, 1000.01, 0.001, NaN, Infinity, '1', null, undefined, true]) expect(aiDailyUsdProblem(bad), String(bad)).not.toBeNull();
    expect(aiDailyUsdProblem('SECRET')).not.toContain('SECRET');
  });
});
