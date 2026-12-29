/**
 * *(brands, spec §13.18)* The guide on a site with a brand. There is one guide (`docs/user`); here its prose says the site's names and,
 * with a list of AIs, "Claude Code, Codex or OpenCode" becomes the ones the site offers. What would not be true then is replaced
 * first (`siteGuideEdits.ts`). Code, links and file names stay. So do the
 * sections about the program on one's own computer (`OWN_COMPUTER`): there it is called halugraph. `guideNote` says both above each page.
 *
 * Anchors are the original's, so every link into the guide still arrives. Pure.
 */
import { offerText, type AgentOffer } from '../../../shared/offeredAgents';
import { sayNames, type SiteNames } from '../../../shared/siteNames';
import { extractHeadings, titleOf, type DocPage } from './pages';
import { editsFor } from './siteGuideEdits';

export type GuideNames = Pick<SiteNames, 'name' | 'site' | 'aiName'>;

/** Sections (anchors, with what is below them) that speak of halugraph installed on a computer: its name stays there. */
export const OWN_COMPUTER: Readonly<Record<string, readonly string[]>> = {
  'getting-started': ['install-halugraph', 'from-the-icon', 'from-a-terminal', 'windows'],
  'terminal-and-agents': ['what-runs-in-it', 'safety', 'the-terminal-is-not-available', 'this-page-has-no-terminal-token', 'windows-git-bash-quirks', 'developing-halugraph-itself-npm-run-dev'],
  troubleshooting: ['port-busy-or-the-wrong-port', 'already-running', 'the-page-says-ui-not-built', 'git-is-not-installed', 'installing-updating-and-uninstalling', 'windows'],
  faq: ['does-it-work-on-windows'],
};

const LIST_RE = /(\b[Ii]nstall\s+)?(\*\*)?Claude\s+Code(?:\*\*)?,\s+(?:\*\*)?Codex(?:\*\*)?,?\s+(?:(or|and)\s+)?(?:\*\*)?OpenCode(?:\*\*)?/g;
/** The buttons that start an agent; OpenCode's stands for the site's AI too where both are offered. */
const START_RE = /\*\*Start Claude Code\*\* \(or \*\*Start Codex\*\*, \*\*Start OpenCode\*\*\)/g;
function startButtons(offer: NonNullable<AgentOffer>, aiName: string): string {
  const [first, ...rest] = offer.filter((a) => a !== 'site' || !offer.includes('opencode')).map((a) => `**Start ${offerText([a], aiName)}**`);
  return first === undefined ? '**Start**' : rest.length === 0 ? first : `${first} (or ${rest.join(', ')})`;
}
/** The program itself: it keeps its name. */
const PROGRAM_RE = /(\b[Ii]nstall(?:ing)? halugraph\b)/;
/** Fenced blocks, code spans, and where a link leads. */
const CODE_RE = /(^\s{0,3}(`{3,}|~{3,})[\s\S]*?^\s{0,3}\2[`~]*\s*$|(`+)[\s\S]*?[^`]\3(?!`)|\]\([^)\s]*\))/m;

/** Where a site keeps previews and published works is its operator's choice, which the page does not know: said in general. */
const PREVIEWS_RE = /,\s+as\s+on\s+halugraph\.com \(`https:\/\/<id>\.halugraph\.com`\)/g;
/** The site's own addresses, also inside code; the program's downloads are halugraph's. */
const sayAddress = (names: GuideNames, code: string) =>
  code
    .replace(/https:\/\/halugraph\.com(?!\/_\/download|\/install)/g, () => `https://${names.site}`)
    .replace(/((?:<id>|\/\/[a-z0-9]{16})\.)halugraph(?:-preview)?\.com/g, '$1<preview domain>')
    .replace(/halugraph\.cc\b/g, '<publish domain>');

function sayProse(names: GuideNames, offer: AgentOffer, text: string): string {
  const listed =
    offer === null
      ? text
      : text.replace(START_RE, () => startButtons(offer, names.aiName)).replace(LIST_RE, (_m, install: string | undefined, bold: string | undefined, word: string | undefined) => {
          // the site's own AI is not installed by anybody
          const agents = (install ?? '') + offerText(install ? offer.filter((a) => a !== 'site') : offer, names.aiName);
          const said = word === 'and' ? agents.replace(/ or (?=[^,]*$)/, ' and ') : agents;
          return bold === undefined ? said : `**${said}**`;
        });
  // a name broken over two lines is put on the first
  return listed
    .replace(/halugraph(\n[> ]*)AI\b/g, 'halugraph AI$1')
    .replace(/halugraph\.cc\b/g, 'the publish domain')
    .split(PROGRAM_RE)
    .map((part) => (PROGRAM_RE.test(part) ? part : sayNames(names, part)))
    .join('');
}

/** Markdown in the site's words; its code and link targets stay, but for the site's own address. */
export function sayMarkdown(names: GuideNames, offer: AgentOffer, markdown: string): string {
  let rest = markdown.replace(PREVIEWS_RE, '');
  let out = '';
  for (let m = CODE_RE.exec(rest); m !== null; m = CODE_RE.exec(rest)) {
    out += sayProse(names, offer, rest.slice(0, m.index)) + sayAddress(names, m[0]);
    rest = rest.slice(m.index + m[0].length);
  }
  return out + sayProse(names, offer, rest);
}

/** The words in the guide's drawings and listings, by line; a name takes room from the spaces after it, so that the lines still meet. */
const wide = (word: string, was: string) => word.padEnd(was.length - 1) + (word.length < was.length ? ' ' : '');
export const PICTURES: Readonly<Record<string, readonly [RegExp, (names: GuideNames, was: string) => string][]>> = {
  index: [
    [/(?<=^ {3}you {2,})halugraph +(?=the agent \(Claude Code)/m, (n, was) => wide(n.name, was)],
    [/the agent \(Claude Code, Codex, OpenCode\)$/m, () => 'the agent'],
  ],
  agent: [
    [/(?<=^ +your browser +)halugraph \(server\) +(?=terminal)/m, (n, was) => wide(`${n.name} (server)`, was)],
    [/terminal: claude$/m, () => 'terminal: the agent'],
    [/halugraph's MCP tools +(?=│)/, (_n, was) => wide("the project's MCP tools", was)],
  ],
  cloud: [[/(?<=^ your browser +)halugraph\.com$/m, (n) => n.site]],
  editor: [[/(?<=^┌ )halugraph(?= {2}my-first-app)/m, () => '[logo]   ']],
  'file-formats': [
    [/(?<=the agent's way to )halugraph(?=: its MCP server)/, (n) => n.name],
    [/(?<=the MCP server Claude Code starts for this project: )halugraph(?='s)/, (n) => n.name],
    [/(?<=the same for OpenCode: )halugraph(?='s MCP server)/, (n) => n.name],
  ],
};

/** The page as it is true for a hosted site with this list (`siteGuideEdits.ts`); no heading comes or goes. */
function forSite(page: DocPage, offer: AgentOffer): DocPage {
  const edits = editsFor(offer).flatMap((t) => t[page.id] ?? []);
  if (edits.length === 0) return page;
  const markdown = edits.reduce((text, [re, by]) => (typeof by === 'string' ? text.replace(re, by) : text.replace(re, () => by(offer))), page.markdown);
  return { ...page, markdown, headings: extractHeadings(markdown).map((h, i) => ({ ...h, id: page.headings[i].id })) };
}

export function sitePage(original: DocPage, names: GuideNames, offer: AgentOffer): DocPage {
  const page = forSite(original, offer);
  const lines = page.markdown.split('\n');
  const own = OWN_COMPUTER[page.id] ?? [];
  const parts: { from: number; keep: boolean }[] = [{ from: 0, keep: false }];
  let depth = 0;
  for (const h of page.headings) {
    if (depth > 0 && h.depth <= depth) {
      parts.push({ from: h.line - 1, keep: false });
      depth = 0;
    }
    if (depth === 0 && own.includes(h.id)) {
      parts.push({ from: h.line - 1, keep: true });
      depth = h.depth;
    }
  }
  const text = parts
    .map(({ from, keep }, i) => {
      const part = lines.slice(from, parts[i + 1]?.from).join('\n');
      return keep ? part : sayMarkdown(names, offer, part);
    })
    .join('\n');
  const markdown = (PICTURES[page.id] ?? []).reduce((t, [re, by]) => t.replace(re, (was) => by(names, was)), text);
  const headings = extractHeadings(markdown).map((h, i) => ({ ...h, id: page.headings[i].id }));
  return { ...page, title: titleOf(markdown, page.id), markdown, headings };
}

/** The line above each page of the guide; null for halugraph. */
export function guideNote(names: GuideNames | null, offer: AgentOffer): string | null {
  if (names === null) return null;
  return (
    `${names.name} runs on halugraph. Commands, file names and what this guide says about halugraph on your own computer keep that name.` +
    (offer === null ? '' : ` This site offers ${offerText(offer, names.aiName)}. Sections about other agents do not apply here.`)
  );
}
