/**
 * The MCP parts of the user documentation (M6, spec §6.5) are written from the code, and stay so: the words
 * the UI shows for the transport (`TRANSPORT_TEXT`, the status bar's MCP tag, the menu-bar chip's sentence),
 * the files and settings every new project carries (`.mcp.json`, `.claude/settings.json`,
 * `.codex/config.toml`, `tools/cmd/halugraph-mcp.mjs`), the presence rule (an MCP agent drops at once, a
 * client agent after the §6.4 window), the wait lengths those settings give, and the numbers quoted for the
 * "moved to the background" and Codex time-out troubles — read from the sources that produce them. A change
 * to one of them fails here until the docs follow. *(OpenCode)* Also `opencode.json` (its MCP server, its numbers
 * against `waitCapSeconds('opencode', …)`) and OpenCode's own troubles (`opencode mcp list`, `MCP error -32001`,
 * every command asking).
 *
 * Claude Code's and Codex's own words (the MCP approval question, `✔ Connected`, *timed out awaiting
 * tools/call*) cannot be read from this repository; they were read from the real CLIs (Claude Code 2.1.286's
 * binary, the M6 CLI research) and must match the agent's reference, `tools/doc/halugraph-mcp.md`.
 *
 * This file is a test only (it reads the repository with node:fs); UI code never imports `node:*`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRESENCE_WINDOW_MS } from '../../../server/bridge';
import { MAX_CAP_S, OPENCODE_DEFAULT_CAP_S, TOOL_TIMEOUT_MARGIN_S, waitCapSeconds } from '../../../server/mcp/waitCaps';
import { agentChipTip } from '../../layout/MenuBar';
import { TRANSPORT_TEXT, transportSentence } from '../agent/transport';
import { DOC_PAGES, DOC_PAGE_IDS } from './content';
import { resolveDocLink } from './pages';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const source = (rel: string) => fs.readFileSync(path.join(REPO, rel), 'utf8');

const md = (id: string) => {
  const p = DOC_PAGES.find((x) => x.id === id);
  if (!p) throw new Error(`missing page ${id}`);
  return p;
};

/** Contents of all inline code spans and all lines of fenced code blocks. */
function codeTexts(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/^\s{0,3}```[^\n]*\n([\s\S]*?)\n\s{0,3}```/gm)) for (const l of m[1].split('\n')) out.add(l.trim());
  const noBlocks = text.replace(/^\s{0,3}```[^\n]*\n[\s\S]*?\n\s{0,3}```/gm, '');
  for (const m of noBlocks.matchAll(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g)) out.add(m[2].trim());
  return out;
}

/** The markdown under a heading (up to the next heading of the same or a higher level). */
function section(text: string, heading: RegExp): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^#{1,6} /.test(l) && heading.test(l.replace(/^#+ /, '')));
  if (start === -1) return '';
  const depth = /^#+/.exec(lines[start])![0].length;
  const end = lines.findIndex((l, i) => i > start && /^#{1,6} /.test(l) && /^#+/.exec(l)![0].length <= depth);
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

/** Pages (and anchors) a piece of markdown of page `from` links to. */
function linkTargets(text: string, from: string): Array<{ page: string; anchor?: string }> {
  const out: Array<{ page: string; anchor?: string }> = [];
  for (const m of text.matchAll(/\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]*)>?\)/g)) {
    const link = resolveDocLink(m[1], from, DOC_PAGE_IDS);
    if (link.kind === 'page') out.push({ page: link.page, ...(link.anchor ? { anchor: link.anchor } : {}) });
  }
  return out;
}

/** Text without markdown emphasis / code marks, whitespace collapsed (for sentences quoted from the UI). */
const plain = (s: string) => s.replace(/[*_`]/g, '').replace(/\s+/g, ' ');

/** The agent page's MCP section and its anchor. */
const MCP_HEADING = 'Connected via MCP';
const MCP_ANCHOR = { page: 'agent', anchor: 'connected-via-mcp' };

const settings = () => JSON.parse(source('templates/project/_claude/settings.json')) as { enabledMcpjsonServers?: string[]; env?: Record<string, string>; permissions: { allow: string[] } };
const codexConfig = () => source('templates/project/_codex/config.toml');
/** `tool_timeout_sec` and `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC` of the template's `[mcp_servers.halugraph]`. */
function codexNumbers(): { toolTimeout: string; envTimeout: string } {
  const block = /^\[mcp_servers\.halugraph\]\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(codexConfig())?.[1] ?? '';
  return {
    toolTimeout: /^tool_timeout_sec\s*=\s*(\d+)/m.exec(block)?.[1] ?? '',
    envTimeout: /HALUGRAPH_MCP_TOOL_TIMEOUT_SEC\s*=\s*"(\d+)"/.exec(block)?.[1] ?? '',
  };
}

/** *(OpenCode)* The seeded `opencode.json` (the template file has its real name). */
const opencodeJson = () =>
  JSON.parse(source('templates/project/opencode.json')) as { mcp: { halugraph: { command: string[]; timeout: number; environment: Record<string, string> } } };

describe('docs/user on MCP (M6)', () => {
  const agent = () => md('agent').markdown;
  const mcp = () => section(agent(), new RegExp(`^${MCP_HEADING}$`));
  const trouble = () => md('troubleshooting').markdown;

  it('the agent page has a section on MCP, and the pages an artist meets it on link to it', () => {
    expect(md('agent').headings.map((h) => h.text)).toContain(MCP_HEADING);
    expect(md('agent').headings.find((h) => h.text === MCP_HEADING)?.id).toBe(MCP_ANCHOR.anchor);
    for (const id of ['getting-started', 'terminal-and-agents', 'troubleshooting', 'faq', 'editor']) {
      expect(linkTargets(md(id).markdown, id), id).toContainEqual(MCP_ANCHOR);
    }
  });

  it('says what MCP is in plain words, and that there is nothing to set up but the one trust question', () => {
    const s = plain(mcp());
    expect(s).toContain('Model Context Protocol');
    expect(s).toMatch(/nothing to set up/i);
    expect(s).toMatch(/trust/i);
    expect(linkTargets(mcp(), 'agent')).toContainEqual({ page: 'terminal-and-agents', anchor: 'the-first-time-trust-the-folder' });
    // what the artist gets from it: the agent sees reference pictures directly (get_attachment, MCP only)
    expect(s).toMatch(/pictures/);
    expect(source('src/server/mcp/tools.ts')).toContain("name: 'get_attachment'");
  });

  it('names the files every new project carries for it, and the template seeds exactly those', () => {
    const code = codeTexts(mcp());
    for (const f of ['.mcp.json', 'tools/cmd/halugraph-mcp.mjs', '.claude/settings.json', '.codex/config.toml', 'opencode.json']) expect(code, f).toContain(f);
    // (OpenCode) its own file starts the same relay
    expect(opencodeJson().mcp.halugraph.command).toEqual(['node', 'tools/cmd/halugraph-mcp.mjs']);
    // the template's `_name` files become `.name` in a project (src/server/templates.ts)
    const mcpJson = JSON.parse(source('templates/project/_mcp.json')) as { mcpServers: Record<string, { command: string; args: string[] }> };
    expect(mcpJson.mcpServers.halugraph).toMatchObject({ command: 'node', args: ['tools/cmd/halugraph-mcp.mjs'] });
    expect(fs.existsSync(path.join(REPO, 'templates/project/tools/cmd/halugraph-mcp.mjs'))).toBe(true);
    expect(settings().enabledMcpjsonServers).toContain('halugraph');
    expect(settings().permissions.allow).toContain('mcp__halugraph');
    expect(codexConfig()).toMatch(/^\[mcp_servers\.halugraph\]$/m);
    expect(codexConfig()).toMatch(/^default_tools_approval_mode = "approve"/m);
  });

  it("uses the UI's own words for how the agent is connected", () => {
    const text = plain(agent());
    // the Agent panel's and Welcome's line (TransportNote)
    expect(source('src/ui/panels/agent/transport.tsx')).toContain('`Connected ${TRANSPORT_TEXT[transport]}`');
    expect(text).toContain(`Connected ${TRANSPORT_TEXT.mcp}`);
    expect(text).toContain(`Connected ${TRANSPORT_TEXT.cli}`);
    // the menu-bar chip's tooltip, exactly as MenuBar builds it — and every quote of it on any page
    const tips = [true, false].flatMap((waiting) =>
      (['mcp', 'cli'] as const).map((transport) => agentChipTip({ connected: true, waiting, name: 'Claude Code', transport })),
    );
    expect(text).toContain(tips[0]);
    for (const p of DOC_PAGES) {
      for (const m of plain(p.markdown).matchAll(/Claude Code is connected via [^.]*\.\s+It [^.]*\./g)) expect(tips, `${p.id}: ${m[0]}`).toContain(m[0]);
    }
    // the status bar's tag
    expect(source('src/ui/layout/StatusBar.tsx')).toMatch(/>\s*MCP\s*<\/Box>/);
    expect(mcp()).toContain('**MCP** tag');
  });

  it('editor.md: the menu bar chip and the status bar say how the agent is connected', () => {
    const editor = md('editor').markdown;
    expect(plain(editor)).toContain(transportSentence('mcp', 'Claude Code'));
    expect(section(editor, /^Status bar$/)).toContain('**MCP** tag');
  });

  it(`says an MCP agent drops at once when it quits, a client agent after ${PRESENCE_WINDOW_MS / 1000} s`, () => {
    const connected = plain(section(agent(), /^Is it connected\?$/));
    expect(connected).toContain(`${PRESENCE_WINDOW_MS / 1000} seconds`);
    expect(connected).toMatch(/via MCP[^.]*at once/);
    // troubleshooting's explanation of presence says the same
    expect(plain(section(trouble(), /^The agent does not connect$/))).toMatch(/via MCP[^.]*at once/);
    // and the server does it (spec §6.5 Presence)
    expect(source('src/server/bridge.ts')).toMatch(/this\.holds === 0 && this\.transport === 'mcp'\) this\.gone = true/);
  });

  it('the fallback is the command-line client, and Python stays a requirement', () => {
    const s = mcp();
    expect(codeTexts(s)).toContain('tools/cmd/halugraph-client');
    expect(plain(s)).toMatch(/works the same/);
    expect(plain(s)).toMatch(/Python/);
    // why: a compile step still pipes the client into node, also over MCP (process/compile.md)
    expect(source('templates/project/process/compile.md')).toMatch(/tools\/cmd\/halugraph-client graph <graph> --resolved --compile <id> \| node /);
    expect(plain(section(md('getting-started').markdown, /^What you need$/))).toMatch(/Python[^|]*\|[^|]*MCP/);
    // no page still says the client is the only way
    for (const p of DOC_PAGES) expect(p.markdown, p.id).not.toMatch(/only through the small command-line tool/);
  });

  it("over MCP every agent waits up to nine minutes with the project's settings", () => {
    const { envTimeout } = codexNumbers();
    expect(MAX_CAP_S).toBe(9 * 60);
    expect(waitCapSeconds('claude-code', { autoBackgroundMs: settings().env?.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS })).toBe(MAX_CAP_S);
    expect(waitCapSeconds('codex-mcp-client', { toolTimeoutSec: envTimeout })).toBe(MAX_CAP_S);
    // (OpenCode) its clientInfo name is `opencode`; opencode.json reports the limit to the relay
    expect(waitCapSeconds('opencode', { toolTimeoutSec: opencodeJson().mcp.halugraph.environment.HALUGRAPH_MCP_TOOL_TIMEOUT_SEC })).toBe(MAX_CAP_S);
    const loop = plain(section(agent(), /^The wait loop$/));
    expect(loop).toContain('nine minutes');
    expect(loop).toMatch(/MCP/);
  });

  it('terminal-and-agents.md: trusting the folder also turns MCP on; the MCP question some versions ask', () => {
    const trust = plain(section(md('terminal-and-agents').markdown, /^The first time: trust the folder$/));
    expect(trust).toMatch(/MCP/);
    // Claude Code's own words (2.1.286); the safe answer approves only halugraph
    expect(trust).toContain('New MCP server found in this project');
    expect(trust).toContain('Use this MCP server');
    expect(trust).toContain('Continue without using this MCP server');
  });

  it('troubleshooting.md: not connected via MCP — how to check, and why', () => {
    const t = section(trouble(), /^The agent is not connected via MCP$/);
    expect(t).not.toBe('');
    const code = codeTexts(t);
    for (const c of ['claude mcp list', 'codex mcp list', 'opencode mcp list', 'claude mcp reset-project-choices', '.mcp.json', 'opencode.json', 'halugraph init .']) expect(code, c).toContain(c);
    // the same words as the agent's own reference in every project
    const ref = source('templates/project/tools/doc/halugraph-mcp.md');
    for (const w of ['✔ Connected', '⏸ Pending approval']) {
      expect(ref, w).toContain(w);
      expect(t, w).toContain(w);
    }
    expect(plain(t)).toContain(`Connected ${TRANSPORT_TEXT.cli}`);
  });

  it('troubleshooting.md: "moved to the background" quotes the setting every project has', () => {
    const bg = section(trouble(), /moved to the background/);
    expect(bg).not.toBe('');
    expect(settings().env?.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS).toBe('0');
    expect(codeTexts(bg)).toContain('"CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS": "0"');
    expect(plain(bg)).toMatch(/Esc/);
  });

  it("troubleshooting.md: Codex's time-out quotes both numbers of .codex/config.toml", () => {
    const codex = section(trouble(), /timed out awaiting tools\/call/);
    expect(codex).not.toBe('');
    const { toolTimeout, envTimeout } = codexNumbers();
    expect(toolTimeout).not.toBe('');
    expect(envTimeout).toBe(toolTimeout);
    const code = codeTexts(codex);
    expect(code).toContain(`tool_timeout_sec = ${toolTimeout}`);
    expect(code).toContain(`env = { HALUGRAPH_MCP_TOOL_TIMEOUT_SEC = "${envTimeout}" }`);
    expect(source('templates/project/tools/doc/halugraph-mcp.md')).toContain('timed out awaiting tools/call');
  });

  it("tools/doc/halugraph-mcp.md: the agent's Codex time-out row blames the two numbers and never promises the event stayed queued", () => {
    const doc = source('templates/project/tools/doc/halugraph-mcp.md');
    const row = doc.split('\n').find((l) => l.startsWith('| Codex: "timed out awaiting tools/call'));
    expect(row, 'the Codex time-out row of the troubleshooting table').toBeTruthy();
    expect(row).toContain('`tool_timeout_sec`');
    expect(row).toContain('`HALUGRAPH_MCP_TOOL_TIMEOUT_SEC`');
    // Codex 0.160 and older send no cancel (0.180 does): until its next call supersedes it, the call it gave up on still waits in
    // halugraph, and an event arriving in that window is lost (spec §6.5 "Known gap (Codex)"; everything
    // after the next call is safe — "Superseded calls")
    expect(row).not.toMatch(/stays queued/);
    expect(row).toMatch(/lost/);
    // and the loop section does not promise more than that
    const loop = section(doc, /^The loop over MCP$/);
    expect(plain(loop)).toMatch(/Events are never lost/);
    expect(plain(loop)).toMatch(/older Codex \([^)]*\) never cancels a call it gives up on/);
  });

  it('(OpenCode) troubleshooting.md: "MCP error -32001" quotes both numbers of opencode.json, which agree with the wait cap', () => {
    const t = section(trouble(), /MCP error -32001/);
    expect(t).not.toBe('');
    const { timeout, environment } = opencodeJson().mcp.halugraph;
    const reported = environment.HALUGRAPH_MCP_TOOL_TIMEOUT_SEC;
    expect(timeout / 1000).toBe(Number(reported));
    // the two lines of opencode.json's `mcp.halugraph`, as they stand in the file
    const code = [...codeTexts(t)].map((c) => c.replace(/,$/, ''));
    const file = source('templates/project/opencode.json').split('\n').map((l) => l.trim().replace(/,$/, ''));
    for (const line of [`"timeout": ${timeout}`, `"environment": { "HALUGRAPH_MCP_TOOL_TIMEOUT_SEC": "${reported}" }`]) {
      expect(file, line).toContain(line);
      expect(code, line).toContain(line);
    }
    // halugraph ends each wait a minute before the reported limit; without one, after 50 s
    expect(waitCapSeconds('opencode', { toolTimeoutSec: reported })).toBe(Math.min(MAX_CAP_S, timeout / 1000 - TOOL_TIMEOUT_MARGIN_S));
    expect(waitCapSeconds('opencode', {})).toBe(OPENCODE_DEFAULT_CAP_S);
    expect(plain(t)).toMatch(/a minute before/);
    expect(plain(t)).toContain(`${OPENCODE_DEFAULT_CAP_S} seconds`);
    expect(plain(t)).toMatch(/nothing is lost/i);
    expect(source('templates/project/tools/doc/halugraph-mcp.md')).toContain('MCP error -32001: Request timed out');
  });

  it('(OpenCode) troubleshooting.md: every command asks — your own rules come first, agent.build.permission comes last', () => {
    const t = section(trouble(), /^OpenCode asks before every command$/);
    expect(t).not.toBe('');
    const code = codeTexts(t);
    expect(code).toContain('agent.build.permission');
    expect(code).toContain('OPENCODE_PERMISSION');
    expect(code).toContain('~/.config/opencode/opencode.json');
    // the agent's reference names the same causes
    const ref = source('templates/project/tools/doc/halugraph-mcp.md');
    for (const w of ['agent.build.permission', 'OPENCODE_PERMISSION']) expect(ref, w).toContain(w);
  });

  it('getting-started.md and faq.md know MCP', () => {
    expect(plain(section(md('getting-started').markdown, /^Connect the agent$/))).toMatch(new RegExp(`Connected ${TRANSPORT_TEXT.mcp}`));
    const faq = md('faq');
    const q = faq.headings.find((h) => /MCP/.test(h.text));
    expect(q, 'an FAQ entry about MCP').toBeTruthy();
    expect(plain(section(faq.markdown, /^Which AI does halugraph use\?$/))).toMatch(/MCP/);
    // another agent can use the same MCP server: the command .mcp.json gives
    expect(codeTexts(section(faq.markdown, /different agent/))).toContain('node tools/cmd/halugraph-mcp.mjs');
  });
});
