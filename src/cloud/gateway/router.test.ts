import type { GatewayRoute } from '../contracts';
import { RouteTable } from './router';

const r = (method: GatewayRoute['method'], path: string, scope: GatewayRoute['scope'] = 'gateway'): GatewayRoute => ({ method, path, scope, auth: 'user', handle: async () => {} });

describe('RouteTable', () => {
  const routes = [
    r('GET', '/api/me'),
    r('POST', '/api/projects'),
    r('POST', '/api/projects/:slug/rename'),
    r('DELETE', '/api/sessions/:id'),
    r('POST', '/api/sessions/end-all'),
    r('GET', '/api/operations/:id'),
    r('GET', '/api/git/remote', 'project'),
    r('POST', '/api/git/push', 'project'),
    r('GET', '/api/git/operations/:id', 'project'),
  ];
  const t = new RouteTable(routes);

  it('matches by scope, method and path; params are decoded and keep their case', () => {
    const m = t.match('gateway', 'POST', '/api/projects/My%20Synth/rename');
    expect(m).toMatchObject({ route: routes[2], params: { slug: 'My Synth' } });
    expect(t.match('project', 'GET', '/api/git/operations/AbC')).toMatchObject({ params: { id: 'AbC' } });
    expect(t.match('gateway', 'GET', '/api/git/remote')).toBeNull();
  });
  it('literals beat parameters', () => {
    const m = t.match('gateway', 'POST', '/api/sessions/end-all');
    expect(m && 'route' in m && m.route).toBe(routes[4]);
    expect(t.match('gateway', 'DELETE', '/api/sessions/end-all')).toMatchObject({ route: routes[3], params: { id: 'end-all' } });
  });
  it('project routes match the way Express does: any letter case, a trailing slash, encoded unreserved letters', () => {
    expect(t.match('project', 'POST', '/API/Git/Push')).toMatchObject({ route: routes[7] });
    expect(t.match('project', 'POST', '/api/git/push/')).toMatchObject({ route: routes[7] });
    expect(t.match('project', 'POST', '/api/g%69t/push')).toMatchObject({ route: routes[7] });
  });
  it('HEAD uses a GET route; a known path with another method → the allowed methods', () => {
    expect(t.match('gateway', 'HEAD', '/api/me')).toMatchObject({ route: routes[0] });
    expect(t.match('gateway', 'PUT', '/api/me')).toEqual({ allowed: ['GET', 'HEAD'] });
  });
  it('no match: wrong length, empty or malformed parameter', () => {
    expect(t.match('gateway', 'GET', '/api/me/x')).toBeNull();
    expect(t.match('gateway', 'GET', '/api/operations/')).toBeNull();
    expect(t.match('gateway', 'GET', '/api/operations/%E0%A4%A')).toBeNull();
    expect(t.match('gateway', 'GET', '')).toBeNull();
  });
});
