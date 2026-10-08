/**
 * *(agent compiles, spec §5.6, §7.5, §7.6)* The user docs on compiles the agent requests quote the UI and keep the
 * rule: the agent compiles only for a message the artist typed, never for Problems › Ask agent to fix or the
 * Inspector's empty-box review; nothing is saved or committed for it; Cancel compile on the toast; Save and compile
 * again for unsaved edits; older command-line projects stay on F5. The labels come from the code that shows them
 * (the toasts' exported texts — not the module's source text, whose comments quote the labels too), so a renamed
 * button fails here until the docs follow.
 *
 * This file is a test only (it reads the repository with node:fs); UI code never imports `node:*`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANUAL_NEEDLE } from '../../../server/projectManual';
import { AGENT_COMPILE_LABELS, agentCompileInfo } from '../../commands/agentCompiles';
import { makeCompile } from '../../test/fixtures';
import { DOC_PAGES, DOC_PAGE_IDS } from './content';
import { resolveDocLink } from './pages';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const source = (rel: string) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const md = (id: string) => {
  const p = DOC_PAGES.find((x) => x.id === id);
  if (!p) throw new Error(`missing page ${id}`);
  return p;
};
function section(text: string, heading: RegExp): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^#{1,6} /.test(l) && heading.test(l.replace(/^#+ /, '')));
  if (start === -1) return '';
  const depth = /^#+/.exec(lines[start])![0].length;
  const end = lines.findIndex((l, i) => i > start && /^#{1,6} /.test(l) && /^#+/.exec(l)![0].length <= depth);
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}
const plain = (s: string) => s.replace(/[*_`]/g, '').replace(/\s+/g, ' ');
function linkTargets(text: string, from: string): Array<{ page: string; anchor?: string }> {
  const out: Array<{ page: string; anchor?: string }> = [];
  for (const m of text.matchAll(/\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]*)>?\)/g)) {
    const link = resolveDocLink(m[1], from, DOC_PAGE_IDS);
    if (link.kind === 'page') out.push({ page: link.page, ...(link.anchor ? { anchor: link.anchor } : {}) });
  }
  return out;
}

const ANCHOR = { page: 'agent', anchor: 'asking-the-agent-to-compile' };
/** The toast's title before the graph name, and its actions (spec §7.6) — as the UI shows them. */
const TOAST_LABELS = [
  agentCompileInfo(makeCompile('c1', { graph: 'main', requestedBy: 'agent' })).title.replace(/ "main"$/, ''),
  AGENT_COMPILE_LABELS.cancel,
  AGENT_COMPILE_LABELS.again,
  AGENT_COMPILE_LABELS.keep,
];

describe('docs/user on compiles the agent requests (agent compiles)', () => {
  const sec = () => section(md('agent').markdown, /^Asking the agent to compile$/);

  it('agent.md has the section under "Talking to the agent", and the compile and trouble pages link to it', () => {
    expect(sec()).not.toBe('');
    expect(section(md('agent').markdown, /^Talking to the agent$/)).toContain('### Asking the agent to compile');
    expect(md('agent').headings.find((h) => h.text === 'Asking the agent to compile')?.id).toBe(ANCHOR.anchor);
    for (const id of ['compiling-and-preview', 'troubleshooting']) expect(linkTargets(md(id).markdown, id), id).toContainEqual(ANCHOR);
    // the event table: a compile event also comes from the artist's request to the agent
    expect(md('agent').markdown).toMatch(/\| \*\*compile\*\* \| you pressed Compile \(`F5`\), or asked the agent to compile \|/);
  });

  it('states the rule: a typed message only, never on its own, not for the generated messages; when in doubt, not', () => {
    const s = plain(sec());
    expect(s).toMatch(/only when you ask for it in a message you typed/);
    expect(s).toMatch(/never on its own/);
    expect(s).toMatch(/when in doubt, the agent does not compile/);
    expect(s).toMatch(/Nothing is saved or committed for it/);
    expect(s).toMatch(/older halugraph.*command-line tool cannot request compiles.*F5.*MCP can/);
  });

  it("quotes the UI's labels: the Problems button, the Inspector box, the toast and its actions", () => {
    const s = plain(sec());
    // Problems › Ask agent to fix (spec §7.2: origin 'problems'); Inspector › Ask the agent (origin 'review')
    expect(source('src/ui/panels/Problems.tsx')).toContain('aria-label="Ask agent to fix"');
    expect(source('src/ui/panels/inspector/AskAgent.tsx')).toContain('title="Ask the agent"');
    expect(s).toContain('Ask agent to fix in the Problems panel');
    expect(s).toContain('empty Ask the agent box');
    // the toasts (spec §7.6): what the UI shows, and what the docs quote
    expect(TOAST_LABELS).toEqual(['The agent requested a compile of', 'Cancel compile', 'Save and compile again', 'Keep it']);
    for (const label of TOAST_LABELS) expect(s, label).toContain(label);
  });

  it('troubleshooting has both entries; the suggested AGENTS.md line names what projectManual.ts looks for', () => {
    const cannot = plain(section(md('troubleshooting').markdown, /^The agent says it cannot start a compile$/));
    const unasked = section(md('troubleshooting').markdown, /^The agent compiled although you did not ask$/);
    expect(cannot).toContain('Ask agent to fix');
    expect(cannot).toMatch(/older halugraph/);
    expect(plain(unasked)).toContain('Cancel compile');
    // a line without the needle would make halugraph add "This project's AGENTS.md was written before …" (spec §6.2)
    expect(unasked).toContain(`\`${MANUAL_NEEDLE}\``);
  });

  it('compiling-and-preview.md says the agent compile saves nothing first and how a replaced compile reads', () => {
    const s = plain(section(md('compiling-and-preview').markdown, /^When the agent compiles$/));
    expect(s).toContain('Nothing is saved first');
    expect(s).toContain('replaced by compile');
    expect(s).toContain('Cancel compile');
  });
});
