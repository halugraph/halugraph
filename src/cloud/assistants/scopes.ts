/**
 * What an assistant may do (spec §13.19 Scopes and tokens). `projects:read` is always part of a connection, `projects:work` may be left
 * out by the user and includes reading. A connection keeps the version of what the user agreed to per scope: when a scope gains a power
 * its version goes up, and older connections do not get the scope's tools until the user agrees again.
 */
import type { AssistantScope } from '../../shared/cloudApi';

export const SCOPES = ['projects:read', 'projects:work'] as const satisfies readonly AssistantScope[];
export const CONSENT_VERSIONS: Readonly<Record<AssistantScope, number>> = { 'projects:read': 1, 'projects:work': 1 };
/** Asked for by some assistants to get a refresh token; they get one anyway. Accepted, never granted, never in a 401. */
export const OFFLINE_ACCESS = 'offline_access';

export const isScope = (v: unknown): v is AssistantScope => (SCOPES as readonly unknown[]).includes(v);

/** The scopes a `scope` parameter asks for, in our order; absent or only `offline_access`: all. null: an unknown one. */
export function requestedScopes(raw: string | undefined): AssistantScope[] | null {
  const names = (raw ?? '').split(' ').filter((s) => s !== '');
  if (names.some((n) => n !== OFFLINE_ACCESS && !isScope(n))) return null;
  const asked = names.filter(isScope);
  if (asked.length === 0) return [...SCOPES];
  return SCOPES.filter((s) => s === 'projects:read' || asked.includes(s));
}

/** The scopes of a stored connection that still count. */
export function validScopes(c: { scopes: readonly AssistantScope[]; consent: Partial<Record<AssistantScope, number>> }): AssistantScope[] {
  return c.scopes.filter((s) => c.consent[s] === CONSENT_VERSIONS[s]);
}
