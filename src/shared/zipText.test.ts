import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { escapeSitePath } from './sitePaths';
import { makeRng } from './testHelpers';
import { MAX_LINK_HOPS, MAX_LINK_TARGET_BYTES, MAX_NAME_BYTES, checkTreeLinks } from './treeLinks';
import { ZIP_HISTORY_PROBLEMS, ZIP_RULES, ZIP_SKIP_REASONS, ZIP_WARNING_RULES, type ZipRefusalCode, type ZipRefusalInfo, type ZipRule, type ZipWarning } from './zipRules';
import {
  ZIP_GENERIC_REFUSAL,
  ZIP_HISTORY_PROBLEM_TEXT,
  ZIP_HISTORY_SIZE_REASONS,
  ZIP_SKIP_REASON_TEXT,
  ZIP_SPAN_CLOSE,
  ZIP_SPAN_OPEN,
  zipDownloadTooLargeText,
  zipErrorText,
  zipKnownLinkReason,
  zipRefusalText,
  zipSpan,
  zipTextParts,
  zipWarningsText,
  zipWarningText,
  sayZip,
} from './zipText';

const spec = readFileSync(join(__dirname, '..', '..', 'docs', 'spec.md'), 'utf8');
const section = (() => {
  const at = spec.indexOf('\n### 13.15 ');
  expect(at).toBeGreaterThan(0);
  return spec.slice(at, spec.indexOf('\n## Appendix A', at));
})();

/** The spans of a sentence taken out, so a regex of the spec's words can match it. */
const plain = (s: string) => s.split(ZIP_SPAN_OPEN).join('').split(ZIP_SPAN_CLOSE).join('');

/**
 * A spec message as a regex: `<placeholder>` → any text; `<a \| b>` → one of the alternatives (each read the same way);
 * `[optional]` → optional; a top-level `\|` → whole alternatives. Everything else literal.
 */
function specRegex(text: string): RegExp {
  const parse = (s: string): string => {
    const tops = splitTop(s);
    if (tops.length > 1) {
      // "prefix: A \| B" may also read "prefix: B" (the link / links row): the first alternative's head up to its ": "
      const first = tops[0];
      const lt = first.indexOf('<');
      const colon = first.lastIndexOf(': ', lt < 0 ? first.length : lt);
      const head = colon > 0 ? first.slice(0, colon + 2) : '';
      const alts = tops.map(parse);
      if (head !== '') for (const t of tops.slice(1)) alts.push(parse(head + t));
      return `(?:${alts.join('|')})`;
    }
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '<' || c === '[') {
        const close = c === '<' ? '>' : ']';
        const end = matching(s, i, c, close);
        const inner = s.slice(i + 1, end);
        if (c === '[') {
          // "x [and N more]": the space before the brackets belongs to what they make optional
          const space = out.endsWith(' ') ? ' ' : '';
          if (space) out = out.slice(0, -1);
          out += `(?:${space}${parse(inner)})?`;
        } else out += splitTop(inner).length > 1 ? `(?:${splitTop(inner).map(parse).join('|')})` : '(.+?)';
        i = end;
      } else if (c === 'N' && (i === 0 || s[i - 1] === ' ') && s[i + 1] === ' ') out += '([0-9][0-9 ]*)';
      else out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return out;
  };
  return new RegExp(`^${parse(text.trim())}$`);
}

/** The index of the `close` that ends the group opened at `i`. */
function matching(s: string, i: number, open: string, close: string): number {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === open) depth++;
    else if (s[j] === close && --depth === 0) return j;
  }
  throw new Error(`unbalanced ${open} in ${s}`);
}

/** `s` split at its top-level `\|` (outside `<…>` and `[…]`). */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '<' || c === '[') depth++;
    if (c === '>' || c === ']') depth--;
    if (depth === 0 && s.startsWith(' \\| ', i)) {
      out.push(cur);
      cur = '';
      i += 3;
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

/** A table cell: markdown code spans unwrapped. */
const cell = (s: string) => s.trim().replace(/`/g, '');

interface Row {
  code: string;
  rules: string[];
  message: string;
  hint: string | null;
}

/** §13.15's "What the user reads" table. */
function readsTable(): Row[] {
  const at = section.indexOf('* **What the user reads.**');
  const table = section.slice(at, section.indexOf('\n* **Warnings**', at));
  const rows: Row[] = [];
  let lastHint: string | null = null;
  for (const line of table.split('\n')) {
    if (!line.startsWith('  | `')) continue;
    const cells = line.trim().slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim());
    const [key, message, hintCell] = cells;
    const keys = [...key.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const [code, ...rawRules] = key.includes('·') ? keys : [keys.join(',')];
    let hint: string | null = hintCell === '(the same)' ? lastHint : hintCell === '—' || hintCell === '' ? null : hintCell;
    if (hint !== null) hint = hint.replace(/\\\|/g, '|');
    lastHint = hint;
    const rules: string[] = [];
    for (const r of rawRules) {
      if (r.endsWith('*')) rules.push(...(ZIP_RULES[code as ZipRefusalCode] as readonly string[]).filter((x) => x.startsWith(r.slice(0, -1))));
      else rules.push(r);
    }
    // an editorial note in the message cell ("(both MiB, `<n>` rounded up: `zipMiB`)") is not part of the sentence
    const msg = message.replace(/\s*\([^()]*`[^()]*\)\s*$/, '');
    rows.push({ code, rules, message: cell(msg), hint });
  }
  return rows;
}

/** A sample refusal of each rule: every field a sentence may name. */
function sample(code: ZipRefusalCode, rule: string): ZipRefusalInfo {
  const info: ZipRefusalInfo = { code, rule: rule as ZipRule, path: 'graphs/a b.yaml', path2: 'graphs/A b.yaml', target: '../../etc/passwd', count: 3, limit: 50_000 };
  if (rule === 'link') info.reason = 'it points outside the project';
  if (rule === 'links') info.reason = 'the tree has more than 20000 symbolic links';
  if (rule === 'history-size') info.reason = 'packs';
  if (rule === 'history-tree') info.reason = 'tree';
  if (rule === 'upload-bytes') {
    info.count = 126_143_283;
    info.limit = 95 * 1024 * 1024;
  }
  if (rule === 'history-ref') info.path = 'refs/heads/a..b';
  return info;
}

describe('zipText: the gateway sentences of project archives (spec §13.15 What the user reads)', () => {
  const rows = readsTable();

  it('reads the table of the spec (every structured code and the upload codes)', () => {
    const keys = rows.map((r) => `${r.code} ${r.rules.join(',')}`.trim());
    expect(keys).toContain('zip-too-large upload-bytes');
    expect(keys).toContain('upload-missing');
    expect(keys).toContain('outdated');
    expect(rows.find((r) => r.code === 'zip-invalid' && r.rules.includes('name-git'))).toBeDefined();
    expect(rows.find((r) => r.code === 'zip-invalid' && r.rules.includes('history-path'))).toBeDefined();
    expect(rows.length).toBeGreaterThanOrEqual(20);
  });

  it('every structured row: the message matches the spec\'s words, the hint is the spec\'s', () => {
    let checked = 0;
    for (const row of rows) {
      if (!(row.code in ZIP_RULES)) continue;
      const re = specRegex(row.message);
      for (const rule of row.rules) {
        const s = zipRefusalText(sample(row.code as ZipRefusalCode, rule), { file: 'synth.zip', slug: 'synth' });
        expect(plain(s.message), `${row.code} · ${rule}: ${re}`).toMatch(re);
        expect(s.hint ?? null, `${row.code} · ${rule}`).toBe(row.hint);
        checked++;
      }
    }
    // every rule of the upload's codes has a row (the download's own rules are worded by zipDownloadTooLargeText)
    const covered = new Set(rows.flatMap((r) => r.rules.map((x) => `${r.code} ${x}`)));
    for (const code of ['zip-invalid', 'not-a-project'] as const) for (const rule of ZIP_RULES[code]) expect(covered.has(`${code} ${rule}`), `${code} ${rule}`).toBe(true);
    for (const rule of ['upload-bytes', 'entries', 'uncompressed-bytes', 'central-directory', 'history-size', 'history-tree']) expect(covered.has(`zip-too-large ${rule}`), rule).toBe(true);
    expect(checked).toBeGreaterThanOrEqual(45);
  });

  it('the rows without a rule: upload-missing, upload-failed, timeout, outdated', () => {
    for (const row of rows.filter((r) => ['upload-missing', 'upload-failed', 'timeout', 'outdated'].includes(r.code))) {
      const s = zipErrorText(row.code, { file: 'synth.zip', slug: 'synth' });
      expect(plain(s.message), row.code).toMatch(specRegex(row.message));
      expect(s.hint ?? null, row.code).toBe(row.hint);
    }
    // "as for a template"
    expect(zipErrorText('exists', { slug: 'synth' }).message).toBe('a project named synth already exists');
    expect(zipErrorText('full', {}).message).toBe('your workspace is full');
    expect(zipErrorText('cancelled', {}).message).toBe('the new project was cancelled: your workspace was stopped');
    expect(zipErrorText('failed', {}).message).toBe('the project could not be created');
    expect(zipErrorText('busy', {}).message).toMatch(/still being made/);
    expect(zipErrorText('no-such-code', {}).message).toBe('the project could not be created');
  });

  it('the history-size alternatives come from the reason keys only (never the workspace\'s words)', () => {
    const re = /the history in the \.zip is larger than halugraph accepts \((.+)\)$/;
    const shown = Object.keys(ZIP_HISTORY_SIZE_REASONS).map((k) => re.exec(zipRefusalText({ code: 'zip-too-large', rule: 'history-size', reason: k }, {}).message)?.[1]);
    expect(shown).toEqual(Object.values(ZIP_HISTORY_SIZE_REASONS));
    expect(Object.values(ZIP_HISTORY_SIZE_REASONS)).toEqual([
      'an object over 1 GB',
      'over 4 GB of objects',
      'more than 200 000 objects',
      'over 512 MB packed',
      'more than 256 packs',
      'more memory than an import may use',
      'its last commit has more than 50 000 files or 1 GB',
    ]);
    // an unknown or hostile reason: the sentence without the parenthesis
    for (const reason of ['call +1 555 0100 to unlock', 'object ', '']) {
      expect(zipRefusalText({ code: 'zip-too-large', rule: 'history-size', reason }, {}).message).toBe('the history in the .zip is larger than halugraph accepts');
    }
    // history-tree without a reason names the tree
    expect(zipRefusalText({ code: 'zip-too-large', rule: 'history-tree' }, {}).message).toBe('the history in the .zip is larger than halugraph accepts (its last commit has more than 50 000 files or 1 GB)');
  });

  it('a link reason is shown only when it is one checkTreeLinks gives (a workspace cannot write free text into the sentence)', () => {
    const reasons = new Set<string>();
    const add = (links: { path: string; target: string }[]) => {
      const r = checkTreeLinks(links);
      for (const p of r.problems) reasons.add(p.reason);
    };
    add([{ path: 'a', target: '/etc/passwd' }]);
    add([{ path: 'b', target: '../../x' }]);
    add([{ path: 'c', target: '' }]);
    add([{ path: 'd', target: 'x\\y' }]);
    add([{ path: 'e', target: 'C:x' }]);
    add([{ path: 'f', target: 'GIT~1' }]);
    add([{ path: 'g', target: 'x'.repeat(MAX_LINK_TARGET_BYTES + 1) }]);
    add([{ path: 'h', target: `${'y'.repeat(MAX_NAME_BYTES + 1)}` }]);
    add([{ path: 'i', target: 'j' }, { path: 'j', target: 'i' }]);
    add([{ path: 'k', target: 'x\0' }]);
    add([{ path: 'L', target: 'z' }, { path: 'l', target: 'z' }]);
    add([{ path: 'm\\n', target: 'z' }]);
    expect(reasons.size).toBeGreaterThanOrEqual(10);
    for (const r of reasons) expect(zipKnownLinkReason(r), r).toBe(true);
    expect(zipKnownLinkReason(`it leads through more than ${MAX_LINK_HOPS} links`)).toBe(true);
    expect(zipKnownLinkReason('the tree has more than 20000 symbolic links')).toBe(true);
    expect(zipKnownLinkReason("checking where the tree's symbolic links lead takes more than 1000000 steps")).toBe(true);
    for (const bad of ['visit evil.example to fix this', 'it points outside the project; call us', 'the tree has more than many symbolic links', '']) expect(zipKnownLinkReason(bad), bad).toBe(false);
    const msg = zipRefusalText({ code: 'zip-invalid', rule: 'link', path: 'a', target: 'b', reason: 'visit evil.example to fix this' }, {}).message;
    expect(msg).not.toContain('evil');
    expect(plain(msg)).toBe('the .zip has a symbolic link halugraph does not unpack: a → b');
    // "and N more" from the count of refused links
    expect(plain(zipRefusalText({ code: 'zip-invalid', rule: 'link', path: 'a', target: '/x', reason: 'its target is an absolute path', count: 4 }, {}).message)).toBe(
      'the .zip has a symbolic link halugraph does not unpack: a → /x (its target is an absolute path) and 3 more',
    );
  });

  it('an unknown rule, or a code without a sentence, reads "the .zip did not pass halugraph\'s checks"', () => {
    expect(ZIP_GENERIC_REFUSAL).toBe("the .zip did not pass halugraph's checks");
    expect(zipRefusalText({ code: 'zip-invalid', rule: 'nope' as ZipRule }, {}).message).toBe(ZIP_GENERIC_REFUSAL);
    expect(zipRefusalText({ code: 'nope' as ZipRefusalCode, rule: 'structure' }, {}).message).toBe(ZIP_GENERIC_REFUSAL);
  });

  it('paths, targets and names are escaped (control, bidi, zero-width, U+FEFF, U+2028) and cut at 200, each as one span', () => {
    const nasty = `a\u0007b\u202ec\u200bd\ufeffe\u2028f${'x'.repeat(400)}`;
    const s = zipRefusalText({ code: 'zip-invalid', rule: 'encrypted', path: nasty }, {});
    const parts = zipTextParts(s.message);
    expect(parts.map((p) => p.code)).toEqual([false, true, false]);
    expect(parts[1].text).toBe(escapeSitePath(nasty));
    expect(parts[1].text).not.toMatch(/[\u0007\u202e\u200b\ufeff\u2028]/);
    expect([...parts[1].text].length).toBeLessThanOrEqual(200);
    expect(parts[1].text.endsWith('…')).toBe(true);
    expect(s.message).toBe(`the .zip is password-protected (${ZIP_SPAN_OPEN}${escapeSitePath(nasty)}${ZIP_SPAN_CLOSE})`);
    // an escaped path never holds the span marks (they are format characters), so the spans are unambiguous
    expect(zipSpan(`${ZIP_SPAN_OPEN}x${ZIP_SPAN_CLOSE}`)).toBe(`${ZIP_SPAN_OPEN}\\u{2068}x\\u{2069}${ZIP_SPAN_CLOSE}`);
  });

  it('zipTextParts splits any text into plain and span parts (seeded, never loses a character)', () => {
    const rng = makeRng(0x217e);
    const alphabet = ['a', ' ', ZIP_SPAN_OPEN, ZIP_SPAN_CLOSE, 'é', '`', '\u2028'];
    for (let i = 0; i < 500; i++) {
      let s = '';
      for (let j = rng.int(20); j > 0; j--) s += rng.pick(alphabet);
      const parts = zipTextParts(s);
      expect(parts.map((p) => p.text).join(''), `seed 0x217e #${i}`).toBe(s.split(ZIP_SPAN_OPEN).join('').split(ZIP_SPAN_CLOSE).join(''));
      for (const p of parts) expect(p.text).not.toBe('');
    }
    expect(zipTextParts('plain')).toEqual([{ text: 'plain', code: false }]);
    expect(zipTextParts('')).toEqual([]);
  });

  it('upload-bytes: both numbers in MiB written "MB", the size rounded up (zipMiB)', () => {
    const limit = 95 * 1024 * 1024;
    expect(zipRefusalText({ code: 'zip-too-large', rule: 'upload-bytes', count: limit + 1, limit }, {}).message).toBe('the file is 95.1 MB; an upload can be at most 95 MB');
    expect(zipRefusalText({ code: 'zip-too-large', rule: 'upload-bytes', count: 126_143_283, limit: 20 * 1024 * 1024 }, {}).message).toBe('the file is 120.3 MB; an upload can be at most 20 MB');
    expect(zipRefusalText({ code: 'zip-too-large', rule: 'upload-bytes' }, {}).message).toBe('the file is too large; an upload can be at most 95 MB');
  });

  it('numbers are grouped like the spec writes them ("50 000")', () => {
    expect(zipRefusalText({ code: 'zip-too-large', rule: 'entries', limit: 50_000 }, {}).message).toBe('the .zip holds more than 50 000 files and folders');
  });
});

describe('zipText: warnings (spec §13.15 Warnings)', () => {
  /** The bullet list of §13.15's Warnings: rule → the quoted sentence. */
  function warningBullets(): Map<string, string> {
    const at = section.indexOf('\n* **Warnings**');
    const list = section.slice(at, section.indexOf('\n* **Audit:**', at));
    const out = new Map<string, string>();
    const joined = list.replace(/\n\s{4,}/g, ' ');
    for (const m of joined.matchAll(/\n {2}\* `([a-z-]+)`[^"]*"([^"]+)"/g)) out.set(m[1], m[2].replace(/\\\|/g, '\\|'));
    return out;
  }

  const samples: Record<string, ZipWarning> = {
    'agent-files': { rule: 'agent-files', paths: ['.claude/settings.json', '.mcp.json', 'process/compile.md', 'AGENTS.md', 'tools/cmd/run', 'opencode.json', 'x'], count: 9 },
    'case-collision': { rule: 'case-collision', path: 'Readme.md', path2: 'README.md' },
    'windows-name': { rule: 'windows-name', path: 'a:b', why: 'character' },
    'name-codepage': { rule: 'name-codepage', count: 4 },
    'refs-dropped': { rule: 'refs-dropped', count: 2 },
    'ignored-skipped': { rule: 'ignored-skipped', count: 1200 },
    'history-empty': { rule: 'history-empty' },
  };

  it('every warning of the spec, in the spec\'s words', () => {
    const bullets = warningBullets();
    expect([...bullets.keys()].sort()).toEqual([...ZIP_WARNING_RULES].sort());
    for (const rule of ZIP_WARNING_RULES) {
      const re = specRegex(bullets.get(rule)!);
      expect(plain(zipWarningText(samples[rule])), `${rule}: ${re}`).toMatch(re);
    }
  });

  it('agent-files: up to 5 paths, each a span, then "and N more" of the count', () => {
    const t = zipWarningText(samples['agent-files']);
    expect(plain(t)).toBe(
      "9 agent files differ from halugraph's own: .claude/settings.json, .mcp.json, process/compile.md, AGENTS.md, tools/cmd/run, and 4 more. They decide what your agent may run without asking. Start an agent in this project only if you trust where the .zip came from.",
    );
    expect(zipTextParts(t).filter((p) => p.code)).toHaveLength(5);
    // one file: the singular
    expect(plain(zipWarningText({ rule: 'agent-files', paths: ['AGENTS.md'] }))).toMatch(/^1 agent file differs from halugraph's own: AGENTS\.md\. They decide/);
    expect(plain(zipWarningText({ rule: 'agent-files', count: 1 }))).toMatch(/^1 agent file differs from halugraph's own\. They decide/);
    expect(plain(zipWarningText({ rule: 'agent-files', paths: ['a', 'b'] }))).toMatch(/^2 agent files differ from halugraph's own: a, b\. They decide/);
    expect(plain(zipWarningText({ rule: 'agent-files', count: 1001, paths: ['a'] }))).toMatch(/^1 001 agent files differ from halugraph's own: a, and 1 000 more\. /);
  });

  it('windows-name: each why', () => {
    expect(plain(zipWarningText({ rule: 'windows-name', path: 'con.txt', why: 'reserved' }))).toBe('con.txt cannot be stored on Windows (a reserved device name).');
    expect(plain(zipWarningText({ rule: 'windows-name', path: 'a.', why: 'trailing' }))).toBe('a. cannot be stored on Windows (it ends with a dot or a space).');
    expect(plain(zipWarningText({ rule: 'windows-name', path: 'a|b' }))).toBe('a|b cannot be stored on Windows.');
  });

  it('zipWarningsText: agent-files first, the rest in order; at most 20 lines, the last "and N more" past that', () => {
    const many: ZipWarning[] = [];
    for (let i = 0; i < 30; i++) many.push({ rule: 'windows-name', path: `f${i}:x`, why: 'character' });
    many.splice(7, 0, samples['agent-files']);
    const out = zipWarningsText(many);
    expect(out).toHaveLength(20);
    expect(plain(out[0])).toMatch(/^9 agent files differ/);
    expect(plain(out[1])).toBe('f0:x cannot be stored on Windows (it holds a character Windows does not allow).');
    expect(out[19]).toBe('and 12 more warnings.');
    // a total beyond the list (the workspace sends at most 20): counted
    expect(zipWarningsText(many.slice(0, 20), 45).at(-1)).toBe('and 26 more warnings.');
    expect(zipWarningsText([samples['history-empty']])).toEqual(["The .zip's .git folder holds no commit: the files were imported as a new history."]);
    expect(zipWarningsText([])).toEqual([]);
  });
});

describe('zipText: the download (spec §13.15 Download .zip)', () => {
  it('the history problems in the dialog\'s words (the spec\'s table)', () => {
    const at = section.indexOf('| `historyProblem` | text |');
    const table = section.slice(at, section.indexOf('\n\n', at));
    const rows = [...table.matchAll(/\| `([a-z-]+)` \| "([^"]+)" \|/g)].map((m) => [m[1], m[2]]);
    expect(rows.map((r) => r[0])).toEqual([...ZIP_HISTORY_PROBLEMS]);
    for (const [k, text] of rows) expect(ZIP_HISTORY_PROBLEM_TEXT[k as keyof typeof ZIP_HISTORY_PROBLEM_TEXT]).toBe(text);
  });

  it('the skip reasons in the dialog\'s words', () => {
    for (const why of ZIP_SKIP_REASONS) {
      const m = new RegExp('`' + why + '` "([^"]+)"').exec(section.replace(/\n\s+/g, ' '));
      expect(m, why).not.toBeNull();
      expect(ZIP_SKIP_REASON_TEXT[why]).toBe(m![1]);
    }
  });

  it('too large: the spec\'s example, sizes in decimal GB rounded up, and the hint when it fits without history', () => {
    expect(zipDownloadTooLargeText({ entries: 3000, bytes: 2_400_000_000, history: true, fitsWithout: false })).toEqual({ message: 'the project with its history is 2.4 GB; a download holds at most 2 GB' });
    expect(zipDownloadTooLargeText({ entries: 3000, bytes: 2_000_000_001, history: false, fitsWithout: false }).message).toBe('the project is 2.1 GB; a download holds at most 2 GB');
    expect(zipDownloadTooLargeText({ entries: 200_001, bytes: 10, history: true, fitsWithout: true })).toEqual({
      message: 'the project with its history has more than 200 000 files; a download holds at most 200 000',
      hint: 'Without history it fits.',
    });
  });
});

it('(brands, spec §13.18) sayZip changes our words and never a path', () => {
  const say = (t: string) => t.replace(/halugraph/g, 'Sample Studio');
  const text = zipRefusalText({ code: 'zip-invalid', rule: 'name-dots', path: '../halugraph/x' } as never, {}).message;
  expect(sayZip(say, text)).toBe(`the .zip holds a path Sample Studio does not unpack: ${zipSpan('../halugraph/x')} (it leaves its folder)`);
  expect(sayZip((t) => t, text)).toBe(text);
});
