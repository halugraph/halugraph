/**
 * The URL rule of a template repository (spec §13.8 New project from a template), one rule for cloud.yaml
 * (`project_templates[i].repo`, src/cloud/config.ts), the gateway's supervisor client and the supervisor itself.
 *
 * Accepted: `https://<host>[:port]/<path>` with a path, without credentials (no `@` in the authority at all), query,
 * fragment, spaces, control characters or backslashes, at most 2048 characters, whose host does not start with `-`
 * (also not when percent-encoded: git decodes the URL before it connects). `http://` only with `allowHttp` AND a
 * loopback host (`isLoopbackHost`: tests and `halugraph-cloud dev`, `insecure_dev: true`). Everything else — ssh://,
 * git://, file://, `ext::…`, scp style `git@host:x`, a local path, an upper-case scheme — is "not an https:// git
 * URL". A value holding `<` or `>` is the shipped example's placeholder (`https://github.com/<owner>/haluworld.git`),
 * named as such before any URL rule (a URL parser would percent-encode it into a valid URL).
 *
 * The URL is never normalised: whoever accepts it runs git with exactly this string. A leaf module (no cloud imports
 * besides `loopback.ts`): config.ts, workspace/client.ts and workspace/templates.ts use it.
 */
import { isLoopbackHost } from './loopback';

/** The longest `repo` accepted. */
export const MAX_TEMPLATE_URL = 2048;

/** A value still holding the example's placeholder (`<` or `>`). */
export function isTemplatePlaceholder(raw: string): boolean {
  return /[<>]/.test(raw);
}

/** Why `raw` cannot be a template repository URL, or null. `allowHttp`: http:// on a loopback host (insecure_dev). */
export function templateRepoProblem(raw: string, o: { allowHttp: boolean }): string | null {
  if (raw.length > MAX_TEMPLATE_URL) return `is too long (at most ${MAX_TEMPLATE_URL} characters)`;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(raw)) return 'contains a space or a control character';
  if (isTemplatePlaceholder(raw)) return 'still holds a placeholder (<…>)';
  const scheme = raw.startsWith('https://') ? 'https' : raw.startsWith('http://') ? 'http' : null;
  if (scheme === null) return 'must be an https:// git URL';
  if (raw.includes('\\')) return 'is not a URL';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'is not a URL';
  }
  if (u.protocol !== `${scheme}:`) return 'must be an https:// git URL';
  const authority = raw.slice(`${scheme}://`.length).split(/[/?#]/, 1)[0];
  let decodedHost = authority;
  try {
    decodedHost = decodeURIComponent(authority);
  } catch {
    return 'is not a URL';
  }
  if (u.username !== '' || u.password !== '' || authority.includes('@')) return 'must not contain credentials';
  if (scheme === 'http' && !(o.allowHttp && isLoopbackHost(u.hostname))) return 'is plain http, which is allowed only for a loopback host with insecure_dev: true (development)';
  if (u.search !== '' || u.hash !== '' || raw.includes('?') || raw.includes('#')) return 'must not have a query or fragment';
  if (u.pathname === '' || u.pathname === '/') return 'must name a repository (a path such as /owner/repo.git)';
  if (u.hostname.startsWith('-') || decodedHost.startsWith('-') || authority.startsWith('-')) return 'has a host that starts with "-"';
  return null;
}
