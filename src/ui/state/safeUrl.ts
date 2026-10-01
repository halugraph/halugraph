/**
 * *(M7)* URLs that came from the server and end up in an `href`, an iframe `src` or `window.open`. Behind the cloud
 * gateway the project server runs in the user's workspace, which is untrusted (spec §13 security stance), while
 * the UI runs on the main origin: a `javascript:` (or `data:`, `blob:` …) preview URL would run script there.
 * Only http(s) URLs pass — absolute, protocol-relative or relative to the page.
 */

const pageHref = (): string => (typeof window !== 'undefined' && window.location?.href ? window.location.href : 'http://localhost/');

/** `url` unchanged when it resolves (against the page) to an http or https URL, else null. */
export function safeHttpUrl(url: string, base: string = pageHref()): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url, base);
  } catch {
    return null;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : null;
}
