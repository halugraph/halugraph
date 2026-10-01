/**
 * Tiny self-contained HTML pages the server shows in a browser: "UI not built", preview 404s and the
 * preview index. No external resources (they are shown on the preview origin too), dark and light.
 * `injectMeta` adds a meta tag to the UI's index.html (the terminal token, M5).
 */

/** Escape text for HTML element content and attribute values. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** A centered page with a title and an HTML `body` (the caller escapes what it puts in). */
export function htmlPage(title: string, body: string, opts: { wide?: boolean } = {}): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark light; --bg: #1e1e1e; --fg: #ddd; --strong: #fff; --muted: #999; --code: #333; --line: #333; --link: #4daafc; }
  @media (prefers-color-scheme: light) { :root { --bg: #fafafa; --fg: #333; --strong: #111; --muted: #666; --code: #eee; --line: #ddd; --link: #0066b8; } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 15px/1.5 system-ui, sans-serif; background: var(--bg); color: var(--fg); }
  main { max-width: ${opts.wide ? '48rem' : '34rem'}; width: 100%; min-width: 0; box-sizing: border-box; padding: 2rem 1rem; overflow-wrap: anywhere; }
  h1 { font-size: 1.3rem; margin: 0 0 .5rem; color: var(--strong); }
  a { color: var(--link); }
  code { background: var(--code); padding: .1rem .35rem; border-radius: 4px; }
  .muted { color: var(--muted); }
  .table { overflow-x: auto; margin-top: 1rem; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: .4rem .6rem; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: normal; }
  th { font-weight: 600; color: var(--muted); font-size: .85rem; }
  .nowrap { white-space: nowrap; }
  @media (max-width: 600px) { .wide-only { display: none; } th, td { padding: .4rem .35rem; } }
</style></head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>
`;
}

/**
 * Put `<meta name="…" content="…">` into an HTML document (M5: the terminal token, spec §11): right after
 * the opening `<head>` tag, else after the doctype, else at the very start (the parser moves it into the
 * head either way). Name and content are escaped.
 */
export function injectMeta(html: string, name: string, content: string): string {
  const tag = `<meta name="${escapeHtml(name)}" content="${escapeHtml(content)}">`;
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return html.slice(0, doctype[0].length) + tag + html.slice(doctype[0].length);
  return tag + html;
}
