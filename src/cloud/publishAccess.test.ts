import { PUBLISH_PROBLEM_TEXT } from '../shared/cloudApi';
import { publishLoginProblem } from '../shared/cloudNames';
import type { AclDecision, PublishConfig } from './contracts';
import { mayPublish, publishProblem } from './publishAccess';

const ON = (access: PublishConfig['access']) => ({ publish: { domain: 'halugraph.cc', access, maxSites: 10, maxSiteBytes: 100 * 1024 * 1024, maxSiteFiles: 5000 } });
const OFF = { publish: null };
const LIMITS = { quotaBytes: 1, cpus: 1, memoryBytes: 1, pids: 64, maxProjects: 1, maxRunningProjects: 1, maxAttachmentBytes: 1 };
const allowed = (publish?: boolean): AclDecision => ({ allowed: true, role: 'user', limits: LIMITS, ...(publish === undefined ? {} : { publish }) });
const denied: AclDecision = { allowed: false, code: 'cloud-acl-denied', reason: 'not listed' };

describe.skipIf(process.platform === 'win32')('who may publish (spec §13.13) — cloud mode is Linux-only (spec §13)', () => {
  it('access: acl (the default) — only entries with publish: true', () => {
    expect(mayPublish(ON('acl'), allowed(true), false)).toBe(true);
    expect(mayPublish(ON('acl'), allowed(), false)).toBe(false);
    expect(mayPublish(ON('acl'), allowed(false), false)).toBe(false);
  });
  it('access: everyone — every allowed user, except entries with publish: false', () => {
    expect(mayPublish(ON('everyone'), allowed(), false)).toBe(true);
    expect(mayPublish(ON('everyone'), allowed(true), false)).toBe(true);
    expect(mayPublish(ON('everyone'), allowed(false), false)).toBe(false);
  });
  it('never when the ACL denies, a block stands, or publishing is off', () => {
    for (const access of ['acl', 'everyone'] as const) {
      expect(mayPublish(ON(access), denied, false)).toBe(false);
      expect(mayPublish(ON(access), allowed(true), true)).toBe(false);
    }
    expect(mayPublish(OFF, allowed(true), false)).toBe(false);
    expect(mayPublish({}, allowed(true), false)).toBe(false);
  });

  it('publishProblem: null exactly when the login can publish and mayPublish holds', () => {
    for (const access of ['acl', 'everyone'] as const) {
      for (const d of [allowed(), allowed(true), allowed(false), denied]) {
        for (const blocked of [false, true]) {
          for (const login of ['skmp', 'admin', 'octocat_acme']) {
            const may = mayPublish(ON(access), d, blocked) && publishLoginProblem(login, 'halugraph.cc') === null;
            expect(publishProblem(ON(access), login, d, blocked) === null, `${access} ${JSON.stringify(d)} ${blocked} ${login}`).toBe(may);
          }
        }
      }
    }
  });

  it('the codes and their exact texts, in the order of the spec: ACL, login, access, block', () => {
    expect(publishProblem(ON('everyone'), 'skmp', denied, true)).toEqual({ code: 'not-allowed', text: "Publishing isn't turned on for your account — ask the administrator." });
    expect(publishProblem(ON('everyone'), 'octocat_acme', allowed(), true)).toEqual({
      code: 'login',
      text: "You can't publish: your login “octocat_acme” can't be a web address on halugraph.cc — it contains “_”, which a web address cannot hold.",
    });
    expect(publishProblem(ON('acl'), 'skmp', allowed(), true)).toEqual({ code: 'not-allowed', text: PUBLISH_PROBLEM_TEXT['not-allowed'] });
    expect(publishProblem(ON('acl'), 'skmp', allowed(true), true)).toEqual({
      code: 'blocked',
      text: 'The administrator turned publishing off for your account. Your published sites are offline.',
    });
    expect(publishProblem(ON('everyone'), 'skmp', allowed(), false)).toBeNull();
  });

  it('publishing off reads as not allowed (fail closed; callers show nothing at all then)', () => {
    expect(publishProblem(OFF, 'skmp', allowed(true), false)).toEqual({ code: 'not-allowed', text: PUBLISH_PROBLEM_TEXT['not-allowed'] });
  });
});
