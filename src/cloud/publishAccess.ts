/**
 * Who may publish (spec §13.13 Who may publish) — pure. A user may publish, and their sites are served, only while
 * all of these hold, checked in this order:
 *   1. the ACL allows them (§13.3; a `users revoke` stands → not served, kept);
 *   2. their login can be a host name on the publish domain (`publishLoginProblem`, src/shared/cloudNames.ts);
 *   3. `publishing.access` is `everyone` and their ACL entry does not say `publish: false`, or it is `acl` (the default)
 *      and their entry says `publish: true`;
 *   4. no admin block stands.
 * `mayPublish` is 1, 3 and 4 (serving checks the login itself, on the host's label); `publishProblem` names the first
 * that fails as `CloudPublishInfo.problem` with the text the UI shows: `not-allowed` for 1 and 3, `login` for 2,
 * `blocked` for 4. Publishing off counts as not allowed (fail closed); callers show nothing at all then.
 */
import { PUBLISH_PROBLEM_TEXT, type PublishProblemCode } from '../shared/cloudApi';
import { publishLoginProblem } from '../shared/cloudNames';
import type { AclDecision, CloudConfig } from './contracts';

/** Whether the ACL decision, the configuration's `publishing.access` and the block let this user publish. */
export function mayPublish(config: Pick<CloudConfig, 'publish'>, decision: AclDecision, blocked: boolean): boolean {
  const publish = config.publish;
  if (!publish || !decision.allowed || blocked) return false;
  return publish.access === 'everyone' ? decision.publish !== false : decision.publish === true;
}

/** Why this user cannot publish (the first failing condition, see the module header), or null. */
export function publishProblem(
  config: Pick<CloudConfig, 'publish'>,
  login: string,
  decision: AclDecision,
  blocked: boolean,
): { code: PublishProblemCode; text: string } | null {
  const notAllowed = { code: 'not-allowed' as const, text: PUBLISH_PROBLEM_TEXT['not-allowed'] };
  const publish = config.publish;
  if (!publish || !decision.allowed) return notAllowed;
  const loginText = publishLoginProblem(login, publish.domain);
  if (loginText) return { code: 'login', text: loginText };
  if (!mayPublish(config, decision, false)) return notAllowed;
  if (blocked) return { code: 'blocked', text: PUBLISH_PROBLEM_TEXT.blocked };
  return null;
}
