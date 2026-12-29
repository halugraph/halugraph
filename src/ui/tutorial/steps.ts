/**
 * The 13 steps of the interactive tutorial (spec §7.8), adapted to a scratch graph (`tutorial`) so
 * the user's own graphs are never touched: welcome → explorer → add a Button → add a Label → wire
 * clicked → text → write the label's action → wire the elements into the App → rewiring tip → save →
 * connect the agent → compile → watch it build → done.
 */
import { shellQuote } from '../components/CopyButton';
import { SHELL_INFO, WINDOWS_SHELLS, cdCommand, osFamilyOf, startAgentCommand, type TerminalShell } from '../../shared/shellCommands';
import { browserPlatform, shellFor, useTerminalShellPref } from '../state/terminalShell';
import type { GraphDoc } from '../../shared/types';
import { formatKeybinding, IS_MAC, runCommand } from '../commands/registry';
import { openShortcuts } from '../help/ShortcutsDialog';
import { editorId } from '../layout/panelIds';
import { notify } from '../state/ui';
import { getDockApi } from '../state/workbench';
import { usePreviewUi } from '../panels/preview/previewState';
import { OUTPUT_TYPE } from '../../shared/types';
import {
  BUTTON_TYPE,
  LABEL_ACTION,
  LABEL_TYPE,
  addTutorialNode,
  hasNodeOfType,
  hasWire,
  labelHasAction,
  nodesOfType,
  selectedLabel,
  setLabelAction,
  wirePorts,
  type PortEnd,
} from './checks';
import type { StepContext, StepEnv, StoreView, TargetContext, TutorialStep } from './engine';
import { deleteTutorialGraph } from './scratch';
import { terminalsOf } from '../launcher/model';
import { quickStartAgent, refreshAgents, useLauncher } from '../launcher/state';
import { AGENT_FILES_TUTORIAL, halugraphAiSite } from '../launcher/model';
import { HOSTED_CODEX_LINE, hostedOf } from '../cloud/hosted';
import { useCloudMe } from '../cloud/usage';
import { formatUsd } from '../../shared/halugraphAi';
import { byTour, canvasNodes, graphEditor, graphNodeElement, inspectorAction, libraryItem } from './targets';
import { BRAND, BY_HAND, agentsText, mayName, say } from '../brand';
import { OFFERED_AI_NAMES } from '../../shared/offeredAgents';
import type { AgentCli } from '../../shared/types';

export const AGENT_PROMPT = 'Read AGENTS.md and strictly follow it.';

const CLICKED: PortEnd = { type: BUTTON_TYPE, port: 'clicked' };
const TEXT: PortEnd = { type: LABEL_TYPE, port: 'text' };
const BUTTON_ELEMENT: PortEnd = { type: BUTTON_TYPE, port: 'element' };
const LABEL_ELEMENT: PortEnd = { type: LABEL_TYPE, port: 'element' };
const CONTENT: PortEnd = { type: 'output', port: 'content' };

const docOf = (s: StoreView, ctx: StepContext) => s.graphs[ctx.graph]?.doc;

/** Quote a path for a shell `cd` (the one helper of components/CopyButton.tsx; re-exported). */
export { shellQuote };

/** The command that starts the agent in the project folder, for `shell` (default POSIX). */
export function agentCommand(root: string | undefined, shell: TerminalShell = 'posix'): string {
  return startAgentCommand(shell, root);
}

/** *(M5)* The copyable manual commands only matter when the app cannot open a terminal itself. */
const manualOnly = (s: Pick<StoreView, 'server'>) => !terminalsOf(s.server?.project).available;
/** *(M7)* Behind the cloud gateway (`ProjectInfo.hosted`). */
const isHosted = (s: Pick<StoreView, 'server'>) => hostedOf(s.server?.project) !== null;
/** *(M7, spec §13.6 item 3)* "run this in a terminal tab (Ctrl+Shift+`)" with the POSIX line. */
/** *(M7, spec §13.4)* Codex by hand in a workspace: the same flag the launcher adds. *(OpenCode)* plain `opencode` (no sandbox flag). */
const HOSTED_CODEX_HINT = `Using Codex? Run \`${HOSTED_CODEX_LINE}\` instead of \`claude\`. Using OpenCode? Run \`opencode\` instead of \`claude\`.`;
/** *(OpenCode)* The three agents of the launcher. */
const AGENTS = '**Claude Code**, **Codex** or **OpenCode**';

/**
 * *(halugraph AI, spec §13.17 The launcher)* Hosted step 10's OpenCode sentence: with `me.ai` (this user has a
 * budget) halugraph AI first — chosen in the Agent panel, where its first start always is — and the sign-in for
 * your own; without it, today's sentence. The site is the page's own host.
 */
function hostedOpenCodeSentence(): string {
  const ai = useCloudMe.getState().me?.ai;
  if (!ai) return 'OpenCode asks nothing, but it needs a model: sign in with `opencode auth login` in a terminal tab first.';
  const site = halugraphAiSite();
  return (
    say`OpenCode needs a model: choose **halugraph AI** in the Agent panel (no sign-in; Gemini paid for by ${site}, up to ${formatUsd(ai.budgetMicroUsd)} a day), ` +
    say('or sign in to your own with `opencode auth login` in a terminal tab. The first halugraph AI start is from the Agent panel.')
  );
}

function hostedRunLine(s: Pick<StoreView, 'server'>, lead: string, program?: string): string {
  return `${lead} (${formatKeybinding('Ctrl+Shift+`', IS_MAC)}):\n\n\`\`\`\n${startAgentCommand('posix', s.server?.project.root, program)}\n\`\`\``;
}

/**
 * *(brands, spec §13.18)* Step 10 on a site whose brand lists its AIs: it names only those, and what each of them asks for. A command to
 * run by hand is there for the first one that runs with the user's own account.
 */
function listedAgentBody(s: Pick<StoreView, 'server'>): string {
  const listed = agentsText()
    .split(/(, | or )/)
    .map((part, i) => (i % 2 === 0 ? `**${part}**` : part))
    .join('');
  const one = BRAND.agents?.length === 1;
  const program: Record<AgentCli, string> = { claude: 'claude', codex: HOSTED_CODEX_LINE, opencode: 'opencode' };
  const first = BY_HAND[0] as AgentCli | undefined;
  const launcher = terminalsOf(s.server?.project).available;
  const start = say`In the **Agent** panel, ${one ? 'press Start' : 'pick one and press Start'}: it opens in a terminal tab here, and halugraph tells it *${AGENT_PROMPT}*`;
  const byHand = first && `${hostedRunLine(s, launcher ? 'Or run this in a terminal tab' : 'Run this in a terminal tab', program[first])}\n\nthen tell it${launcher ? ' the same.' : `: *${AGENT_PROMPT}*`}`;
  const asking = BY_HAND.filter((a) => a !== 'opencode');
  const names = asking.map((a) => OFFERED_AI_NAMES[a]).join(' and ');
  const accounts = asking.map((a) => (a === 'claude' ? 'Claude' : 'ChatGPT')).join(' or ');
  const trust = useLauncher.getState().agentFiles ? `${AGENT_FILES_TUTORIAL}.` : 'it is your project, so choose yes.';
  const ai = useCloudMe.getState().me?.ai;
  const paid = ai && `is Gemini, paid for by ${halugraphAiSite()}, up to ${formatUsd(ai.budgetMicroUsd)} a day for you.`;
  return [
    `The compiler is an AI coding agent — ${listed} — running in your workspace.`,
    ...(launcher ? [start] : []),
    ...(byHand ? [byHand] : []),
    ...(names ? [`**The first time only**, ${names} ${asking.length === 1 ? 'asks' : 'ask'} you to log in to your ${accounts} account and whether you trust this folder — ${trust}`] : []),
    ...(mayName('site') && paid ? [`${BRAND.aiName} needs no sign-in: it ${paid}`] : []),
    ...(mayName('opencode') ? ['OpenCode asks nothing, but it needs a model: sign in with `opencode auth login` in a terminal tab first.'] : []),
    'This step goes on by itself once the agent is connected — or press Next and connect it later.',
  ].join('\n\n');
}

/** The shell the tutorial writes commands for: the server's OS family + the remembered Windows choice. */
function tutorialShell(s: Pick<StoreView, 'server'>): TerminalShell {
  return shellFor(osFamilyOf(s.server?.project, browserPlatform()), useTerminalShellPref.getState().windows);
}

async function copy(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    notify(`${what} copied`, 'success');
  } catch {
    notify(`Could not copy — select the text in the tutorial card instead.`, 'warning');
  }
}

function edit(env: StepEnv, fn: (g: GraphDoc) => GraphDoc): void {
  env.store.getState().updateGraph(env.graph, fn);
}

/**
 * Show the scratch graph. An editor tab that is already visible is left alone: re-activating it would
 * move keyboard focus into the canvas (away from the tutorial card).
 */
function openTutorialGraph(env: StepEnv): void {
  if (getDockApi()?.getPanel(editorId('graph', env.graph))?.api.isVisible) return;
  env.workbench.openGraph(env.graph);
}

const present = (e: Element | null): e is Element => e !== null;

/**
 * Fit the canvas to the scratch graph when one of its nodes is cut off by the edge of the canvas
 * (a node dropped near the border of a small canvas) — the step is about to point at it. A view in
 * which every node is visible is left alone. Runs on the next frame, once the editor is shown.
 */
function showAllNodes(env: StepEnv): void {
  requestAnimationFrame(() => {
    const editor = graphEditor(document, env.graph);
    if (!editor) return;
    const pane = (editor.querySelector('.react-flow') ?? editor).getBoundingClientRect();
    const cutOff = canvasNodes(document, env.graph).some((n) => {
      const r = n.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      return r.left < pane.left || r.top < pane.top || r.right > pane.right || r.bottom > pane.bottom;
    });
    if (!cutOff) return;
    env.store.getState().setActiveGraph(env.graph);
    void runCommand('graph.fitView');
  });
}

/** Show the scratch graph with all its nodes in sight (the canvas steps). */
function openTutorialCanvas(env: StepEnv): void {
  openTutorialGraph(env);
  showAllNodes(env);
}

/** Library + the canvas it drops into + the Library row of the type to add. */
function libraryAndCanvas(type: string): (ctx: TargetContext) => Element[] {
  return (ctx) => [byTour(ctx.doc, 'library'), graphEditor(ctx.doc, ctx.graph), libraryItem(ctx.doc, type)].filter(present);
}

function canvasTarget(ctx: TargetContext): Element | null {
  return graphEditor(ctx.doc, ctx.graph);
}

/** The canvas plus a ring around the first node of each of `types` (the nodes the step talks about). */
function canvasAnd(types: readonly string[]): (ctx: TargetContext) => Element[] {
  return (ctx) => {
    const doc = docOf(ctx.state, ctx);
    const nodes = types.map((t) => {
      const n = nodesOfType(doc, t)[0];
      return n ? graphNodeElement(ctx.doc, ctx.graph, n.id) : null;
    });
    return [graphEditor(ctx.doc, ctx.graph), ...nodes].filter(present);
  };
}

/** The card never covers the scratch graph's nodes when it can help it. */
function nodesOnCanvas(ctx: TargetContext): Element[] {
  return canvasNodes(ctx.doc, ctx.graph);
}

/** The newest compile of the project (server.compiles is newest first). */
const newestCompile = (s: StoreView) => s.server?.compiles[0] ?? null;

async function compileTutorialGraph(env: StepEnv): Promise<void> {
  env.workbench.openGraph(env.graph);
  env.store.getState().setActiveGraph(env.graph);
  await runCommand('run.compileActive');
}

/** Step 6: the selected label → the Inspector's action field; else the label on the canvas. */
function labelActionTargets(ctx: TargetContext): Element[] {
  const doc = docOf(ctx.state, ctx);
  const selected = selectedLabel(doc, ctx.state.selection, ctx.graph);
  if (selected) {
    const field = inspectorAction(ctx.doc);
    const node = graphNodeElement(ctx.doc, ctx.graph, selected);
    return [field, node].filter(present);
  }
  const label = nodesOfType(doc, LABEL_TYPE)[0];
  const node = label ? graphNodeElement(ctx.doc, ctx.graph, label.id) : null;
  return [node ?? graphEditor(ctx.doc, ctx.graph), byTour(ctx.doc, 'inspector')].filter(present);
}

const key = (binding: string) => `**${formatKeybinding(binding, IS_MAC)}**`;

export const TUTORIAL_STEPS: TutorialStep[] = [
  {
    id: 'welcome',
    title: say('Welcome to halugraph'),
    placement: 'center',
    body:
      say('halugraph is a patcher for apps. You **wire nodes** together and **describe in plain words** what each one ') +
      `should do — an AI agent (${BRAND.agents === null ? 'Claude Code' : agentsText()}) is the compiler that turns your patch into a real web app.\n\n` +
      "In about three minutes you'll patch a tiny click counter. It lives in a scratch graph called **tutorial**, " +
      'so your own graphs stay untouched.',
    onEnter: openTutorialGraph,
  },
  {
    id: 'explorer',
    title: 'Your project',
    target: 'explorer',
    placement: 'left',
    body:
      'The **Explorer** lists your **graphs** (patches) and **node types** (the building blocks). ' +
      'The ★ marks the main graph — the app your project compiles. The **tutorial** graph is in here too.',
    onEnter: (env) => env.workbench.showPanel('explorer'),
  },
  {
    id: 'add-button',
    title: 'Add a Button',
    target: libraryAndCanvas(BUTTON_TYPE),
    reveal: (ctx) => libraryItem(ctx.doc, BUTTON_TYPE),
    keepClear: nodesOnCanvas,
    placement: 'left',
    body:
      'The **Library** holds every node type. Find **button** under *UI* (or type to search) and **drag it onto ' +
      'the canvas** — or double-click it to drop it into the open graph.',
    onEnter: (env) => {
      openTutorialGraph(env);
      env.workbench.showPanel('library');
    },
    advanceWhen: (s, _e, ctx) => hasNodeOfType(docOf(s, ctx), BUTTON_TYPE),
    rewindOnResume: true,
    doneText: 'Button added!',
    doIt: (env) => edit(env, (g) => addTutorialNode(g, BUTTON_TYPE, env.store.getState().nodeTypes[BUTTON_TYPE]?.doc)),
  },
  {
    id: 'add-label',
    title: 'Add a Label',
    target: libraryAndCanvas(LABEL_TYPE),
    reveal: (ctx) => libraryItem(ctx.doc, LABEL_TYPE),
    keepClear: nodesOnCanvas,
    placement: 'left',
    body: 'Now add a **label** (also under *UI*) the same way. It will show the number of clicks.',
    onEnter: (env) => {
      openTutorialGraph(env);
      env.workbench.showPanel('library');
    },
    advanceWhen: (s, _e, ctx) => hasNodeOfType(docOf(s, ctx), LABEL_TYPE),
    rewindOnResume: true,
    doneText: 'Label added!',
    doIt: (env) => edit(env, (g) => addTutorialNode(g, LABEL_TYPE, env.store.getState().nodeTypes[LABEL_TYPE]?.doc)),
  },
  {
    id: 'wire-click',
    title: 'Wire the click',
    target: canvasAnd([BUTTON_TYPE, LABEL_TYPE]),
    keepClear: nodesOnCanvas,
    body:
      "Drag from the Button's **clicked** output (its right edge) to the Label's **text** input (its left edge). " +
      'Every click now flows into the label.',
    onEnter: openTutorialCanvas,
    advanceWhen: (s, _e, ctx) => hasWire(docOf(s, ctx), CLICKED, TEXT),
    rewindOnResume: true,
    doneText: 'Wired!',
    doIt: (env) => edit(env, (g) => wirePorts(g, CLICKED, TEXT)),
  },
  {
    id: 'label-action',
    title: 'Say what it should do',
    target: labelActionTargets,
    keepClear: nodesOnCanvas,
    revealTarget: true,
    holdWhileTyping: true,
    body:
      'Click the **Label** to select it, then write its **action** in the Inspector:\n\n' +
      `> ${LABEL_ACTION}\n\n` +
      'That sentence *is* the code — the agent reads it and programs the node.',
    onEnter: (env) => {
      openTutorialCanvas(env);
      env.workbench.showPanel('inspector');
    },
    advanceWhen: (s, _e, ctx) => labelHasAction(docOf(s, ctx)),
    rewindOnResume: true,
    doneText: 'Nicely put — press Next when you are done writing.',
    actions: [{ id: 'copy-action', label: 'Copy the sentence', variant: 'link', run: () => copy(LABEL_ACTION, 'Sentence') }],
    doIt: (env) => {
      edit(env, (g) => setLabelAction(g, LABEL_ACTION));
      const label = nodesOfType(env.store.getState().graphs[env.graph]?.doc, LABEL_TYPE)[0];
      if (label) env.store.getState().setSelection({ graph: env.graph, nodes: [label.id], edges: [] });
    },
  },
  {
    id: 'wire-app',
    title: 'Put it on the page',
    target: canvasAnd([BUTTON_TYPE, LABEL_TYPE, OUTPUT_TYPE]),
    keepClear: nodesOnCanvas,
    body:
      'Everything you want to **see** goes into the **App** node. Wire both **element** outputs — the ' +
      "Button's and the Label's — into App's **content** input. Wire order is page order.",
    onEnter: openTutorialCanvas,
    checklist: [
      { label: 'Button element → App content', done: (s, ctx) => hasWire(docOf(s, ctx), BUTTON_ELEMENT, CONTENT) },
      { label: 'Label element → App content', done: (s, ctx) => hasWire(docOf(s, ctx), LABEL_ELEMENT, CONTENT) },
    ],
    rewindOnResume: true,
    doneText: 'Your app has a page.',
    doIt: (env) => edit(env, (g) => wirePorts(wirePorts(g, BUTTON_ELEMENT, CONTENT), LABEL_ELEMENT, CONTENT)),
  },
  {
    id: 'rewire-tip',
    title: 'Rewiring & moving around',
    target: canvasTarget,
    keepClear: nodesOnCanvas,
    body:
      '- **Shift-drag** (or right-drag) a port to pick up **all** its wires and drop them on another port.\n' +
      '- **Middle- or right-drag** the empty canvas to pan, **wheel** to zoom.\n' +
      '- **Right-click** anything for more; **double-click** the canvas to quick-add a node.',
    onEnter: openTutorialGraph,
  },
  {
    id: 'save',
    title: 'Save your work',
    target: 'save-button',
    placement: 'bottom',
    spotlightPadding: 4,
    body: () => `Press ${key('Ctrl+S')} to save. Every save is a **git commit**, so you can always go back — the **History** panel lists them.`,
    advanceWhen: (_s, ev) => ev.saved > 0,
    hint: `Press ${formatKeybinding('Ctrl+S', IS_MAC)} to continue`,
    doneText: 'Saved — that was a commit.',
  },
  {
    id: 'agent',
    title: 'Connect the agent',
    target: 'agent',
    body: (s) => {
      // *(M7)* in the cloud: the launcher, or one POSIX line in a terminal tab (there is no terminal of your own)
      if (isHosted(s) && BRAND.agents !== null) return listedAgentBody(s);
      if (isHosted(s)) {
        const launcher = terminalsOf(s.server?.project).available;
        return (
          `The compiler is an AI coding agent — ${AGENTS} — running in your workspace.\n\n` +
          (launcher
            ? say('In the **Agent** panel, pick one and press Start: it opens in a terminal tab here, and halugraph tells it ') +
              `*${AGENT_PROMPT}*\n\n${hostedRunLine(s, 'Or run this in a terminal tab')}\n\nthen tell it the same. ${HOSTED_CODEX_HINT}\n\n`
            : `${hostedRunLine(s, 'Run this in a terminal tab')}\n\nthen tell it: *${AGENT_PROMPT}* ${HOSTED_CODEX_HINT}\n\n`) +
          '**The first time only**, Claude Code and Codex ask you to log in to your Claude (or ChatGPT) account and whether you trust this folder — ' +
          // *(M7, zip; spec §11.6)* a project imported with agent files that differ from halugraph's own: the Agent
          // panel's note says which, instead of "it is your project"
          (useLauncher.getState().agentFiles ? `${AGENT_FILES_TUTORIAL}.\n\n` : 'it is your project, so choose yes.\n\n') +
          // *(OpenCode, spec §11.6)* no trust question: its first-time note is about the model; *(halugraph AI)* with
          // `me.ai`: halugraph AI, or your own
          `${hostedOpenCodeSentence()}\n\n` +
          'This step goes on by itself once the agent is connected — or press Next and connect it later.'
        );
      }
      // *(M5, spec §11)* with terminals the Agent panel's launcher starts it in a terminal tab
      if (terminalsOf(s.server?.project).available) {
        return (
          `The compiler is an AI coding agent — ${AGENTS} — running in your project folder.\n\n` +
          say('In the **Agent** panel, pick one and press Start: it opens in a terminal tab here, and halugraph tells it ') +
          `*${AGENT_PROMPT}*\n\n` +
          '**The first time only**, Claude Code and Codex ask whether you trust this folder. It is your project, so choose yes in that tab ' +
          '(the Agent panel shows the exact words).\n\n' +
          // *(OpenCode, spec §11.6)* no trust question: its first-time note is about the model
          'OpenCode asks nothing, but it needs a model: set one up in it with /connect (the Agent panel says how).\n\n' +
          'This step goes on by itself once the agent is connected — or press Next and connect it later.'
        );
      }
      const shell = tutorialShell(s);
      const root = s.server?.project.root;
      return (
        `The compiler is **Claude Code**, running in your project folder. In ${shell === 'posix' ? 'a terminal' : `**${SHELL_INFO[shell].name}**`}:\n\n` +
        '```\n' +
        `${root ? `${cdCommand(shell, root)}\n` : ''}claude\n` +
        '```\n\n' +
        `then tell it: *${AGENT_PROMPT}*\n\n` +
        // *(OpenCode, review)* by hand nothing holds the first prompt back (the launcher does, spec §11.6)
        'Using Codex or OpenCode? Run `codex` or `opencode` instead of `claude`. OpenCode needs a model first: type `/connect` in it (or run `opencode auth login`) before you tell it the sentence.\n\n' +
        'This step goes on by itself once the agent is connected — or press Next and connect it later.'
      );
    },
    onEnter: (env) => {
      env.workbench.showPanel('agent');
      void refreshAgents();
    },
    advanceWhen: (s) => !!s.server?.agent.connected,
    allowNext: true,
    doneText: 'The agent is connected.',
    actions: [
      // "Do it for me": start the remembered agent (else the first one found) in a terminal tab
      {
        id: 'start-agent',
        label: 'Do it for me',
        primary: true,
        visible: (s) => terminalsOf(s.server?.project).available && !s.server?.agent.connected,
        run: async () => void (await quickStartAgent({ explain: true })),
      },
      {
        id: 'copy-command',
        label: 'Copy command',
        visible: (s) => manualOnly(s) || isHosted(s),
        run: (env) => {
          const st = env.store.getState();
          return copy(agentCommand(st.server?.project.root, isHosted(st) ? 'posix' : tutorialShell(st)), 'Command');
        },
      },
      { id: 'copy-prompt', label: 'Copy prompt', visible: manualOnly, run: () => copy(AGENT_PROMPT, 'Prompt') },
      // Windows: the other shells, one click away (the choice is shared with the Agent connect card)
      ...WINDOWS_SHELLS.map((w) => ({
        id: `shell-${w}`,
        label: `Use ${SHELL_INFO[w].name}`,
        variant: 'link' as const,
        visible: (s: StoreView) => {
          const current = tutorialShell(s);
          return manualOnly(s) && current !== 'posix' && current !== w;
        },
        run: () => useTerminalShellPref.getState().setShell(w),
      })),
    ],
  },
  {
    id: 'compile',
    title: 'Compile!',
    target: 'compile-button',
    placement: 'bottom',
    spotlightPadding: 4,
    body: () =>
      'Time to build it. **Compile this graph** saves your patch and hands it to the agent, which turns it into a ' +
      'real web app.\n\n' +
      `Day to day you'll press ${key('F5')} (or the **Compile** button): it builds your project's **main** graph ★.`,
    advanceWhen: (_s, ev) => ev.compileRequested > 0,
    hint: 'Compile to continue',
    doneText: 'Compile requested.',
    actions: [{ id: 'compile-tutorial', label: 'Compile this graph', primary: true, run: compileTutorialGraph }],
  },
  {
    id: 'watch',
    title: 'Watch it build',
    target: ['preview', 'problems', 'statusbar'],
    body: (s, ctx) => {
      const compiled = newestCompile(s);
      const preview =
        compiled?.graph === ctx.graph
          ? '- **Preview** shows the finished app, live, once the agent is done. Click that button a few times!'
          : compiled
            ? `- **Preview** shows the finished app, live. That compile builds your **${compiled.graph}** graph — ` +
              'to try the click counter, compile the tutorial graph too.'
            : '- **Preview** shows the finished app, live, after a compile.';
      return (
        '- The **status bar** shows what the agent is doing, with progress.\n' +
        '- **Problems** lists anything odd it finds in your patch — click one to jump to the node.\n' +
        preview
      );
    },
    onEnter: (env) => {
      env.workbench.showPanel('problems');
      // the step asks you to click the running app: a Preview that was left off is turned on (like showBuildInPreview)
      usePreviewUi.getState().setEnabled(true);
      env.workbench.showPanel('preview');
    },
    actions: [
      {
        id: 'compile-tutorial',
        label: 'Compile the tutorial graph',
        visible: (s, ctx) => newestCompile(s)?.graph !== ctx.graph,
        run: compileTutorialGraph,
      },
    ],
  },
  {
    // not 'done': that is a reserved progress value (engine.ts), a reload here would count as finished
    id: 'finish',
    title: "That's it — you're patching!",
    placement: 'center',
    body:
      'You placed nodes, wired them, described them in plain words and let the agent compile them. Next:\n\n' +
      '- Open the graphs in **examples/** for ideas.\n' +
      '- **Help → Hands-on tour** runs this tour again.',
    actions: [
      { id: 'docs', label: 'Documentation', variant: 'link', run: (env) => env.workbench.openDocs() },
      { id: 'shortcuts', label: 'Keyboard shortcuts', variant: 'link', run: () => openShortcuts() },
      { id: 'delete-graph', label: 'Delete it', finish: true, visible: (s, ctx) => !!s.graphs[ctx.graph], run: removeScratchGraph },
      { id: 'keep-graph', label: 'Keep the tutorial graph', primary: true, finish: true, visible: (s, ctx) => !!s.graphs[ctx.graph], run: () => {} },
    ],
  },
];

async function removeScratchGraph(env: StepEnv): Promise<void> {
  try {
    const outcome = await deleteTutorialGraph(env.store, env.graph);
    if (outcome === 'pending') notify(`The ${env.graph} graph is removed — your next save deletes its file too.`, 'info');
    else if (outcome === 'saved') notify(`The ${env.graph} graph is deleted.`, 'success');
  } catch (e) {
    notify(`Could not delete the ${env.graph} graph: ${e instanceof Error ? e.message : String(e)}`, 'error');
  }
}

/** Index of a step by id (-1 when unknown). */
export function stepIndex(id: string): number {
  return TUTORIAL_STEPS.findIndex((s) => s.id === id);
}
