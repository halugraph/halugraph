/**
 * Matching of the route modules' `GatewayRoute`s (spec §13.2): gateway scope paths under `/_`, project scope paths
 * under `/<login>/<slug>`. Literal segments compare the way the project server's Express router does (any letter
 * case, a trailing slash, percent-encoded unreserved characters — `routeSegments` in policy.ts), so the gateway's own
 * routes (`api/git/…`) catch every spelling that would otherwise reach the workspace. Parameters are the raw segment,
 * percent-decoded, with their case kept. More literal segments win over parameters; HEAD falls back to GET.
 */
import type { GatewayRoute } from '../contracts';
import { routeSegments } from './policy';

interface Compiled {
  route: GatewayRoute;
  segs: string[];
  literals: number;
}

export type RouteMatch = { route: GatewayRoute; params: Record<string, string> } | { allowed: string[] };

export class RouteTable {
  private readonly compiled: Compiled[];

  constructor(routes: readonly GatewayRoute[]) {
    this.compiled = routes
      .map((route) => {
        const segs = route.path.replace(/\/+$/, '').slice(1).split('/');
        return { route, segs: segs.map((s) => (s.startsWith(':') ? s : s.toLowerCase())), literals: segs.filter((s) => !s.startsWith(':')).length };
      })
      .sort((a, b) => b.literals - a.literals);
  }

  private matchPath(c: Compiled, norm: string[], raw: string[]): Record<string, string> | null {
    if (c.segs.length !== norm.length) return null;
    const params: Record<string, string> = {};
    for (let i = 0; i < c.segs.length; i++) {
      const p = c.segs[i];
      if (p.startsWith(':')) {
        if (raw[i] === '') return null;
        try {
          params[p.slice(1)] = decodeURIComponent(raw[i]);
        } catch {
          return null;
        }
      } else if (p !== norm[i]) return null;
    }
    return params;
  }

  /** `rest`: the raw path after `/_` (gateway) or `/<login>/<slug>` (project), without the query. */
  match(scope: GatewayRoute['scope'], method: string, rest: string): RouteMatch | null {
    if (!rest.startsWith('/')) return null;
    const norm = routeSegments(rest);
    const raw = rest.replace(/\/+$/, '').slice(1).split('/');
    if (raw.length !== norm.length) return null;
    const allowed = new Set<string>();
    const wanted = method === 'HEAD' ? ['HEAD', 'GET'] : [method];
    for (const want of wanted) {
      for (const c of this.compiled) {
        if (c.route.scope !== scope) continue;
        const params = this.matchPath(c, norm, raw);
        if (!params) continue;
        if (c.route.method === want) return { route: c.route, params };
      }
    }
    for (const c of this.compiled) {
      if (c.route.scope === scope && this.matchPath(c, norm, raw)) {
        allowed.add(c.route.method);
        if (c.route.method === 'GET') allowed.add('HEAD');
      }
    }
    return allowed.size > 0 ? { allowed: [...allowed].sort() } : null;
  }
}
