import type { Acl, UserProfile } from '../contracts';
import { allocatedBytes, firstLoginFits } from './allocation';
import { testConfig } from './testConfig';

const GIB = 1024 ** 3;
const profile = (id: number, login: string): UserProfile => ({ schema: 1, id, login, seq: id, createdAt: '', lastLoginAt: '', projects: {} });
const acl: Acl = {
  version: 1,
  users: [
    { github: 'a', role: 'user', overrides: { quotaGb: 100 } },
    { github: 'b', role: 'user', overrides: {} },
  ],
};

describe('store allocation at a first login (spec §13.5)', () => {
  it('sums the quotas of every profile: from the ACL, or the default for users no longer in it (their image stays)', () => {
    const config = testConfig();
    expect(allocatedBytes(config, acl, [profile(1, 'a'), profile(2, 'b'), profile(3, 'gone')])).toBe((100 + 50 + 50) * GIB);
    expect(allocatedBytes(config, null, [profile(1, 'a')])).toBe(50 * GIB);
  });

  it('preallocated images must stay within budget_gb', () => {
    const config = testConfig({ store: { ...testConfig().store, preallocate: true, budgetGb: 200 } });
    expect(firstLoginFits(config, acl, [profile(1, 'a')], 50 * GIB)).toBe(true); // 100 + 50 + 50 = 200
    expect(firstLoginFits(config, acl, [profile(1, 'a'), profile(2, 'b')], 50 * GIB + 1)).toBe(false);
  });

  it('sparse images may reach budget_gb × overcommit', () => {
    const config = testConfig({ store: { ...testConfig().store, preallocate: false, budgetGb: 100, overcommit: 2 } });
    expect(firstLoginFits(config, acl, [profile(1, 'a')], 100 * GIB)).toBe(true);
    expect(firstLoginFits(config, acl, [profile(1, 'a')], 100 * GIB + 1)).toBe(false);
  });
});
