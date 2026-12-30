/**
 * *(brands, spec §13.18)* Passages of the guide (`docs/user`) that are not true, or make no sense, on a site with a brand once its names are
 * put in: such a site is hosted (`HOSTED`), and may offer fewer AIs (`FOR_LIST`, `NO_SITE_AI`, `NO_OPENCODE`, `ONLY_SITE_AI`). Each is replaced
 * before `siteGuide.ts` puts the names in, so the new words are written as the guide's are: halugraph, halugraph.com, halugraph AI.
 *
 * Every pattern must match the guide, and no heading may come or go: `src/ui/siteLeaks.test.tsx`. Pure.
 */
import { offerText, type AgentOffer, type OfferedAi } from '../../../shared/offeredAgents';

type Offer = readonly OfferedAi[];
export type GuideEdit = readonly [RegExp, string | ((offer: AgentOffer) => string)];
export type GuideEdits = Readonly<Record<string, readonly GuideEdit[]>>;

const AI = 'halugraph AI';
/** The entries that are run with the user's own account. */
const own = (offer: AgentOffer) => (offer ?? (['claude', 'codex', 'opencode'] as const)).filter((a) => a !== 'site');
const has = (offer: AgentOffer, ai: OfferedAi) => offer === null || offer.includes(ai);
/** OpenCode runs for the site's AI too. */
const runsOpencode = (offer: AgentOffer) => has(offer, 'opencode') || has(offer, 'site');

/** On every site with a brand: it is hosted, and what it is like is its operator's choice. */
export const HOSTED: GuideEdits = {
  index: [
    [/^\| install halugraph and build your first app \|/m, '| build your first app |'],
    [/install Claude Code, Codex or OpenCode, or use/, 'or use'],
    [/Claude Code, Codex and OpenCode reach halugraph's tools through it/, "the agent reaches halugraph's tools through it"],
  ],
  'getting-started': [
    [/running app: install halugraph, start a project/, 'running app: start a project'],
    [
      /^## What you need$[\s\S]*?(?=^## )/m,
      '## What you need\n\nOn halugraph.com you need a modern browser: Chrome or Edge recommended (Web MIDI, camera, microphone); Firefox and Safari work for most apps. ' +
        'Everything else is in your workspace.\n\nThe next section, *From the icon*, *From a terminal* and *Windows* are about the program on your own computer.\n\n',
    ],
    [/^## Start a project$/m, '## Start a project\n\nOn your dashboard press **New project** ([Projects](cloud.md#projects)).'],
    [/ Not installed yet\? The card shows the command that installs\s+it, and \*\*Open a terminal\*\* opens a terminal for it \(\[more\]\([^)]*\)\)\./, ''],
    [/To open it on your phone, start halugraph with\s+`--host 0\.0\.0\.0` \(see \[[^\]]*\]\([^)]*\)\)\./, 'To open it on your phone, sign in to halugraph there first ([more](cloud.md#previews-are-private)).'],
  ],
  agent: [[/which Claude Code, Codex and OpenCode find in\s+their tool list by themselves/, 'which the agent finds in its\n   tool list by itself']],
  'terminal-and-agents': [
    [/, starting \*\*Claude Code\*\*, \*\*Codex\*\* or \*\*OpenCode\*\*, installing them, what is/, ', starting the agent, what is'],
    [/halugraph's terminals run on your computer, in your/, "halugraph's terminals run in your workspace, in your"],
    [/what halugraph found on this computer:/, 'what halugraph found in your workspace:'],
    [/\*\*Stopping halugraph\*\* ends every terminal/, '**Stopping your workspace** ends every terminal'],
    [/After you start halugraph again, the old tabs/, 'When it runs again, the old tabs'],
    [
      /^## Install Claude Code, Codex or OpenCode$[\s\S]*?(?=^## )/m,
      '## Installing an agent\n\nThere is nothing to install: the agents are in your workspace, and an update of halugraph.com brings newer ones. ' +
        'Should the card say *Needs an update* or *Not installed*, restart your workspace.\n\n',
    ],
  ],
  editor: [[/offers the agents on your computer;/, 'offers the agents of this site;']],
  troubleshooting: [[/^Claude Code, Codex and OpenCode reach halugraph through its MCP tools/m, 'The agent reaches halugraph through its MCP tools']],
  'compiling-and-preview': [
    [/`http:\/\/127\.0\.0\.1:4748\/preview\/latest\/`/, '`https://<id>.halugraph.com/preview/latest/`'],
    [
      /^Previews are served on \*\*their own port\*\*[\s\S]*?(?=^### Sound, camera)/m,
      "Each project's previews have an address of their own. That keeps generated apps apart from halugraph itself: an app (or a library it uses) can never\n" +
        "talk to your project's files.\n\nTo try an app on your phone, sign in to halugraph there and open the preview's address: only you can open it\n([Previews are private](cloud.md#previews-are-private)).\n\n",
    ],
    [/; on your computer only while halugraph runs\. At your computer's network address[^|]*(?= \|)/, '.'],
  ],
  faq: [
    [/^The agent is \*\*Claude Code\*\* \(Anthropic\)[\s\S]*?(?=^## )/m, whichAi],
    [
      /^halugraph runs on your computer and only listens on[\s\S]*?(?=^## )/m,
      (offer) =>
        'Your projects are in your workspace on halugraph.com: the person who runs the site can read them\n([Privacy and backups](cloud.md#privacy-and-backups)). Previews open only for you, until you publish an app.\n\n' +
        `The agent sends what it reads — your graphs, node types, the generated code — to its AI service to do its work, like any use of these agents${
          has(offer, 'opencode') ? ' (OpenCode with your own AI: to the provider you chose)' : ''
        }.${has(offer, 'site') ? ` ${offer === null ? 'Where the site offers it, what' : 'What'} you do with ${AI} goes through halugraph.com ([more](cloud.md#halugraph-ai)).` : ''}\n\n`,
    ],
    [/ You only need a terminal of your own to start halugraph itself\./, ''],
    [/^Patching, saving and the history work offline\.[\s\S]*?(?=^## )/m, 'No: your projects and the agent are in your workspace on halugraph.com, and the page needs its connection to it.\n\n'],
    [/^Yes — start `halugraph` on each folder;[\s\S]*?(?=^## )/m, 'Yes: up to 4 can be open at the same time, each with its own agent ([Projects](cloud.md#projects)).\n\n'],
    [/^`Ctrl\+C` in halugraph's terminal[\s\S]*/m, '**Stop workspace** on your dashboard ends its terminals and the agents in them. Your files stay. It starts again when you open a project.\n'],
  ],
  cloud: [
    [
      /^\*\*halugraph\.com\*\* runs halugraph for you on the internet[\s\S]*?(?=^```)/m,
      '**halugraph.com** is halugraph in the browser, with nothing to install. You sign in and get your own **workspace** — a small\n' +
        'private Linux computer that keeps your projects, runs your terminals and your AI agent, and builds your apps. How you sign in is the choice of\n' +
        'the person who runs the site: with GitHub, or with a login and a password ([Password sign-in](#password-sign-in-demos)).\n\n',
    ],
    [/^Everything in the other pages of this guide works here too\. This page is about what is different\./m, 'This page is about the site; the other pages of this guide are about working with halugraph.'],
    [
      /: the page says what halugraph is and shows a picture of the editor\. Choose\s+\*\*Sign in with GitHub\*\* there\. GitHub asks/,
      ': the page says what halugraph is. Choose **Sign in** there, or\n  **Sign in with GitHub** where the site uses it. GitHub asks',
    ],
    [/^\* The same page starts with \*\*Run it on your computer\*\*[\s\S]*?(?=^\* )/m, ''],
    [/^\* A link to `https:\/\/halugraph\.com` that you post[\s\S]*?as it is now\. Search engines/m, '* Search engines'],
    [/^\* Only accounts on the invitation list get in — anyone else/m, '* With GitHub, only accounts on the invitation list get in — anyone else'],
    [/ \(halugraph for your own computer is on the front\s+page\)/, ''],
    [/ \(on your dashboard; \$5\.00 a day unless the operator set another; it resets at 00:00 UTC\)/, ' (on your dashboard; it resets at 00:00 UTC)'],
  ],
};

function whichAi(offer: AgentOffer): string {
  const MAKER: Record<OfferedAi, string> = {
    site: `**${AI}**, which halugraph.com pays for`,
    claude: '**Claude Code** (Anthropic)',
    codex: '**Codex** (OpenAI)',
    opencode: '**OpenCode** (open source, for many AI providers)',
  };
  const mine = own(offer).map((a) => MAKER[a]);
  const list = mine.length < 2 ? mine.join('') : `${mine.slice(0, -1).join(', ')} or ${mine[mine.length - 1]}`;
  const paid = offer !== null && offer.includes('site');
  const said = [...(paid ? [MAKER.site] : []), ...(list === '' ? [] : [`${list}, with your own account`])].join(', or ') || 'an AI coding agent';
  return (
    `The agent is ${said}. halugraph starts it for you in a terminal tab (**Start agent**;\n[more](terminal-and-agents.md#start-the-agent)) and hands work to it through its own tools in your workspace — over MCP, the\n` +
    'tool connection built into these agents, or a small command-line tool — and the agent writes files in your\nproject.\n\n' +
    (has(offer, 'opencode')
      ? 'OpenCode works with the provider you choose. Without a model of yours it quietly uses a free trial model of OpenCode Zen, whose\nmakers say they collect feedback with it; so halugraph starts OpenCode without the first prompt until you have\nset up a model ([more](terminal-and-agents.md#opencode-set-up-a-model-first)).\n\n'
      : '')
  );
}

/** What the rows, buttons and commands are, with a list of AIs. */
const START_LINE = (offer: Offer) =>
  [
    ...(offer.includes('claude') ? ['claude "Read AGENTS.md and strictly follow it."'] : []),
    ...(offer.includes('codex') ? ['codex "Read AGENTS.md and strictly follow it."'] : []),
    ...(offer.includes('opencode') ? ['opencode --prompt "Read AGENTS.md and strictly follow it."'] : []),
    ...(offer.includes('site') ? ['/tmp/halugraph-ai/opencode --prompt "Read AGENTS.md and strictly follow it."'] : []),
  ].join('\n');

function choices(offer: Offer): string {
  const rows: Record<OfferedAi, string> = {
    site: `| **${AI}** | halugraph starts the AI that halugraph.com pays for in a new terminal tab |`,
    claude: '| **Claude Code** | halugraph starts Claude Code in a new terminal tab |',
    codex: "| **Codex** | halugraph starts OpenAI's Codex in a new terminal tab |",
    opencode: `| **OpenCode** | halugraph starts OpenCode, an open-source agent, in a new terminal tab, with ${offer.includes('site') ? `**${AI}** or ` : ''}a model you set up |`,
  };
  const listed = offer.filter((a) => a !== 'site' || !offer.includes('opencode')).map((a) => rows[a]);
  if (own(offer).length > 0) listed.push('| **Manual instructions** | the commands to start the agent yourself |');
  return `It offers:\n\n| choice | what happens |\n|---|---|\n${listed.join('\n')}\n`;
}

/** The names of a longer list are put in by `siteGuide.ts`. */
const heading = (offer: Offer) => (offer.length === 1 ? 'What the agent is like' : 'Claude Code, Codex or OpenCode?');
/** The first button's agent. */
const firstRow = (offer: Offer) => offerText(offer.filter((a) => a !== 'site' || !offer.includes('opencode')).slice(0, 1), AI);

function compared(offer: Offer): string {
  const mine = own(offer);
  const follow = 'the same `AGENTS.md`, use the same halugraph tools\n(via MCP, or the command-line client), and report in the same panels';
  const first =
    offer.length < 2
      ? 'The agent compiles your graphs: it follows `AGENTS.md`, uses halugraph\'s tools (via MCP, or the command-line client), and\nreports in the panels.'
      : `They compile your graphs the same way: they follow ${follow}. Use the one you have an account\nfor.${offer.includes('site') && mine.length > 0 ? ` ${AI} needs none.` : ''}`;
  return `${first}\n\nWhat you notice:\n\n`;
}

/** With any list of AIs, by what is on it. */
export const FOR_LIST: GuideEdits = {
  agent: [
    [/the \*\*Start the compiler agent\*\* card: Claude Code, Codex, or\s+the manual instructions with copy buttons/, 'the **Start the compiler agent** card'],
  ],
  'terminal-and-agents': [
    [/^It offers four choices:\n\n(?:\|.*\n)+/m, (o) => choices(o!)],
    [/\*Start Claude Code\*, \*Connect to halugraph\*/, (o) => `*Start ${firstRow(o!)}*, *Connect to halugraph*`],
    [/The card turns green\s+\(\*Claude Code is connected\*\)/, 'The card turns green'],
    [/\*Still waiting for Claude Code to connect\./, (o) => `*Still waiting for ${firstRow(o!)} to connect.`],
    [/\*Claude Code is starting in its terminal tab…\* \(or \*Codex is …\*, \*OpenCode is …\*\)/, (o) => `*${firstRow(o!)} is starting in its terminal tab…*`],
    [/^claude "Read AGENTS\.md and strictly follow it\."\ncodex .*\nopencode .*$/m, (o) => START_LINE(o!)],
    [/^## Claude Code, Codex or OpenCode\?$/m, (o) => `## ${heading(o!)}`],
    [/^All three compile your graphs the same way:[\s\S]*?^What you notice:\n\n/m, (o) => compared(o!)],
    [/^\* \*\*Claude Code\*\* asks before commands[\s\S]*?(?=^\* )/m, (o) => (o!.includes('claude') ? '* **Claude Code** asks before commands its settings do not allow (`.claude/settings.json` in your\n  project allows everything a compile needs). Answer in its tab.\n' : '')],
    [/^\* \*\*Codex\*\* works in its \*sandbox\*[\s\S]*?(?=^\* )/m, (o) => (o!.includes('codex') ? '* **Codex** uses your workspace as its sandbox: its own may not work inside it ([more](cloud.md#the-agent-in-your-workspace)).\n' : '')],
    [
      /^\* \*\*OpenCode\*\* has no sandbox\.[\s\S]*?(?=^If you cannot trust the folder in Codex)/m,
      (o) =>
        runsOpencode(o)
          ? `* **${o!.includes('opencode') ? 'OpenCode' : AI}** ${o!.includes('opencode') ? '' : 'runs in OpenCode. It '}asks in its tab before anything the project's \`opencode.json\` does not allow\n  ([OpenCode's permissions](agent.md#opencodes-permissions)). Its subagents (helpers for big compiles) run in the foreground: while they\n  work, the agent posts no updates.\n\n`
          : '\n',
    ],
    [/^If you cannot trust the folder in Codex,[\s\S]*?(?=^## Safety)/m, (o) => (o!.includes('codex') ? 'If you cannot trust the folder in Codex, start it yourself in a terminal tab:\n\n```\ncodex --sandbox danger-full-access\n```\n\n' : '')],
    [/\[Claude Code, Codex or OpenCode\?\](?=\(#claude-code-codex-or-opencode\))/, (o) => `[${heading(o!)}]`],
  ],
  faq: [
    [/^## Can I use a different agent than Claude Code\?$/m, '## Can I use another agent?'],
    [/^Yes: \*\*Codex\*\* and \*\*OpenCode\*\* are built in[\s\S]*?Beyond those three, the protocol is open/m, 'The buttons start the ones this site offers. The protocol is open'],
    [/^halugraph is developed and tested mostly with Claude Code\.\n/m, ''],
  ],
};

/** The site pays for no AI. */
export const NO_SITE_AI: GuideEdits = {
  cloud: [
    [/^\* \*\*halugraph AI\*\* — where your site offers it[\s\S]*?(?=^\* )/m, ''],
    [/OpenCode with `\/tmp\/halugraph-ai\/opencode --continue` if you used\s+halugraph AI, else `opencode --continue` \(with your own AI — without a model of your own, that is\s+OpenCode Zen's free trial model\)/, 'OpenCode with `opencode --continue`'],
    [/For OpenCode you can also use \*\*halugraph AI\*\*\s+\(\[below\]\(#halugraph-ai\)\), or your own provider:/, 'OpenCode needs a provider of your own:'],
    [/^## halugraph AI$[\s\S]*?(?=^## )/m, '## An AI the site pays for\n\nThis site has none: use an AI of your own.\n\n'],
    [/^\* halugraph AI requests pass through[\s\S]*?(?=^\* )/m, ''],
  ],
  'terminal-and-agents': [[/^On halugraph\.com the OpenCode card also offers \*\*halugraph AI\*\*[\s\S]*?\n\n/m, '']],
};

/** OpenCode is here for the site's AI only: it is a row of its own, not a choice below OpenCode. */
export const NO_OPENCODE: GuideEdits = {
  cloud: [
    [/OpenCode with `\/tmp\/halugraph-ai\/opencode --continue` if you used\s+halugraph AI, else `opencode --continue` \(with[\s\S]*?free trial model\)/, 'halugraph AI with `/tmp/halugraph-ai/opencode --continue`'],
    [/For OpenCode you can also use \*\*halugraph AI\*\*\s+\(\[below\]\(#halugraph-ai\)\), or your own provider:/, '**halugraph AI** needs no sign-in ([below](#halugraph-ai)).'],
    [/^\* \*\*OpenCode\*\* with your own AI needs a model provider of yours[\s\S]*?(?=^All of this works)/m, '\n'],
    [/choose \*\*OpenCode\*\*, then \*\*halugraph AI\*\* under \*\*Model for OpenCode\*\*, then \*\*Start\*\*/, 'choose **halugraph AI**, then **Start**'],
    [/ The other choice, \*\*Your own AI\*\*, is\s+OpenCode with a model provider of yours, as above\./, ''],
    [/( and halugraph shows a notice \("OpenCode stopped: …"\)) with \*\*Use your own AI\*\*\./, '$1.'],
    [/: cancel it \(the notice's \*\*Cancel compile\*\*\), start your own AI, and compile again — or\s+continue the session with your own AI through `opencode --continue`\./, ', cancel it (the notice\'s **Cancel compile**).'],
    [/\n {2}A plain `opencode --continue` uses your own AI\./, ''],
  ],
  'terminal-and-agents': [
    [/^\*\*OpenCode without a model\.\*\*[\s\S]*?(?=^Good to know:)/m, ''],
    [/\n {2}\(For OpenCode started without the first prompt it repeats what to type\.\)/, ''],
    [
      /^OpenCode works with many AI providers, so before it can do anything[\s\S]*?(?=^On halugraph\.com the OpenCode card)/m,
      'On this site OpenCode runs with **halugraph AI**, which needs no model of yours.\n\n',
    ],
    [/On halugraph\.com the OpenCode card also offers \*\*halugraph AI\*\*/, 'On halugraph.com the **Agent** panel offers **halugraph AI**'],
    [/You choose it under \*\*Model for OpenCode\*\*; the other choice, \*\*Your own AI\*\*, is the model you set up here\./, 'It runs in OpenCode.'],
    [/^\* \*\*OpenCode waits for you to type\*\*[\s\S]*?(?=^\* )/m, ''],
  ],
};

/** The site's AI is the only one: nothing to sign in to, no question about trust, and no agent that is started by hand. */
export const ONLY_SITE_AI: GuideEdits = {
  'getting-started': [
    [/^3\. \*\*The first time only,\*\*[\s\S]*?\n\n/m, '3. There is nothing to sign in to. The note on the card says what goes where.\n\n'],
    [/: trusting the\s+folder also let Claude Code or Codex use halugraph's tools directly \(OpenCode reads the project's\s+`opencode\.json` for that\), with nothing/, ": it uses halugraph's\ntools directly, with nothing"],
    [/^\*\*Prefer a terminal window of your own\?\*\*[\s\S]*?(?=^## )/m, ''],
  ],
  agent: [
    [/ The first time, answer its\s+trust question in that tab \(OpenCode asks none, but needs a model first:\s+\[set one up\]\([^)]*\)\)\./, ''],
    [/^ {3}Or start it yourself \(\*\*Manual instructions\*\*\)[\s\S]*?(?=^2\. )/m, ''],
  ],
  'terminal-and-agents': [
    [/press \*\*Start agent\*\*, answer one question the first time, and the agent is\s+connected\./, 'press **Start agent**, and the agent is connected.'],
    [/ The \*\*first time\*\* in a project, Claude Code and Codex ask you[\s\S]*?(?=\n\n)/, ''],
    [/(^### Manual instructions$)[\s\S]*?(?=^## )/m, '$1\n\nThere are none on this site: its AI is started with the button.\n\n'],
    [
      /^## The first time: trust the folder$[\s\S]*?(?=^### OpenCode: set up a model first)/m,
      '## The first time\n\nhalugraph AI asks no question: it reads the project\'s `opencode.json` at once and starts halugraph\'s MCP server\n([Connected via MCP](agent.md#connected-via-mcp)). A project imported from a `.zip` or\n' +
        "from GitHub with agent files that differ from halugraph's own gets a note — read it before you start the agent:\n[halugraph.com](cloud.md#the-agent-in-your-workspace).\n\n",
    ],
    [/^\* \*\*A question\*\* — answer it there\.[\s\S]*?(?=^\* )/m, ''],
    [/^You can always use \[Manual instructions\]\(#manual-instructions\) instead\.\n\n/m, ''],
  ],
  editor: [[/ in a terminal tab — or choose \*\*Manual instructions\*\*\s+for copyable commands \([\s\S]*?remembered in this browser\)\./, ' in a terminal tab.']],
  faq: [[/, and the agent picks them up once you trusted the project folder \(the\s+one question it asks the first time; OpenCode asks none and reads them at once\)\./, ', and the agent picks them up by itself.']],
  cloud: [
    [/, or open a terminal tab\s+\(`` Ctrl\+Shift\+` ``\) and run `claude` there yourself[\s\S]*?(?=^Sign-ins are kept)/m, '. There is nothing\nto sign in to: halugraph.com pays for **halugraph AI** ([below](#halugraph-ai)).\n\n'],
    [/^Sign-ins are kept in your workspace[\s\S]*?\n\n/m, ''],
    [/ You can still use your own AI\."/, '"'],
    [
      /^\* \*\*Use my own AI\.\*\*[\s\S]*?(?=^\* )/m,
      '* **Stop it.** The chat and the **Agent** panel say when halugraph AI started by itself, and what goes where. **Stop it** ends it there, and it\n  does not start by itself in this project again until you start it by hand.\n',
    ],
    [/you chose another AI for the project, today's/, "today's"],
    [/ Start a new session\s+\(\/new\) to send less, or use your own AI\."/, ' Start a new session (/new) to send less."'],
  ],
};

/** The tables that hold for a site with this list. */
export const editsFor = (offer: AgentOffer): GuideEdits[] => [
  HOSTED,
  ...(offer === null ? [] : [FOR_LIST]),
  ...(has(offer, 'site') ? [] : [NO_SITE_AI]),
  ...(offer !== null && offer.includes('site') && !offer.includes('opencode') ? [NO_OPENCODE] : []),
  ...(offer !== null && offer.length === 1 && offer[0] === 'site' ? [ONLY_SITE_AI] : []),
];
