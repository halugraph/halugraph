/**
 * *(M7, spec §13.6)* Server strings next to halugraph's own Markdown. In the cloud the project server is the user's
 * untrusted workspace: a string it sends (a repository path, a launcher hint) must never become a link, an image or
 * markup inside a dialog or note that halugraph shows as its own.
 *
 * - {@link mdInlineCode}: a value as ONE inline code span inside Markdown (a fence longer than any backtick run in
 *   it, line breaks as spaces — a blank line would end the paragraph and the span).
 * - {@link inlineCodeParts}: text split into plain and `` `code` `` parts, for `components/InlineCodeText.tsx` (text
 *   with code, no Markdown at all: no links, autolinks, images, HTML or emphasis).
 */

/** `value` as one Markdown inline code span: its text shows exactly (line breaks as spaces), nothing in it is parsed. */
export function mdInlineCode(value: string): string {
  const text = value.replace(/\s*[\r\n]+\s*/g, ' ');
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  // a span that starts or ends with a backtick (or a space) needs a padding space on both sides; one is stripped
  const pad = longest > 0 || text === '' || /^ | $/.test(text) ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** Split `text` into plain parts and `` `code` `` parts (single backticks; an unmatched one stays text). */
export function inlineCodeParts(text: string): { code: boolean; text: string }[] {
  const out: { code: boolean; text: string }[] = [];
  const re = /`([^`]+)`/g;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > at) out.push({ code: false, text: text.slice(at, m.index) });
    out.push({ code: true, text: m[1] });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ code: false, text: text.slice(at) });
  return out;
}
