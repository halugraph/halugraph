/**
 * *(chat first, spec §7.8)* The steps of the guide in the chat: say what to make → choose the AI → it works → the app →
 * the graph → a node → Compile → the builds → the rest of the editor. Fixed texts by halugraph, never written as if the
 * AI said them: they promise neither what it answers nor how long it takes. The first three steps only wait for something
 * that happens (`skipIfMet`), so the guide always stands where the project does. It makes no graph and sends nothing.
 *
 * *(mobile first)* In the phone form a step that speaks of the graph, the Preview or More stands on that screen (`screen`), and its
 * words name what is there. A finished build does not take the screen from the chat: the card has a button for it.
 *
 * {@link guideCard} is what the card shows now: pure, from the step and {@link GuideFacts}.
 */
import type { ServerState } from '../../shared/types';
import { BRAND } from '../brand';
import { runCommand } from '../commands/registry';
import { STACKED_BELOW, dockWidth } from '../layout/placement';
import { showScreen } from '../layout/phone/shell';
import { AGENT_LABEL, agentPlace, agentTerminals } from '../launcher/model';
import { usePreviewUi } from '../panels/preview/previewState';
import { AGENT_CONNECTED, NOTHING_HEARD } from '../state/selectors';
import { notify } from '../state/ui';
import { arrangementOf, isPhone, useView } from '../state/view';
import type { StepContext, StepEnv, StepEvents, StoreView, TutorialStep } from './engine';

/** What the card depends on besides its step. */
export interface GuideFacts {
  server: ServerState | null;
  /** An agent was started here and has not said hello yet. */
  launching: boolean;
  /** *(auto start)* halugraph AI is starting by itself; `maybe`: this page does not know yet whether it does. */
  auto?: 'yes' | 'maybe';
  /** The plain chat, not the panel of the full editor. */
  chat: boolean;
  /** The user sees a graph, so a question can refer to it. */
  graphInView: boolean;
  /** Nodes selected in the graph that a message would refer to. */
  selectedNodes: number;
  /** The main graph has a node besides the App and comments. */
  hasNodes: boolean;
  /** The phone form: one screen at a time, the actions of a node in a bar below the canvas. */
  phone?: boolean;
  /** The last stored message of the user was sent before halugraph was restarted, and no AI was seen since. */
  lost: boolean;
}

export interface GuideCardView {
  title: string;
  /** Markdown. */
  body: string;
  /** The agent launcher stands in the card. */
  launcher: boolean;
  /** A button with this text opens the launcher below the card. */
  connect?: string;
  /** A button sends the lost message again. */
  resend?: true;
  /** Texts for the message box. */
  ideas: readonly string[];
}

export interface ChatStep extends TutorialStep {
  body: string;
  /** Counted in "n of 5": the part that explains the editor. */
  numbered?: boolean;
  /** The button that goes on (default "Next"). */
  nextLabel?: string;
  /** The phone's screen the step speaks of, where its card is; without one it stays in the conversation. */
  screen?: 'graph' | 'preview' | 'more';
  /** What differs from `title` and `body` in this state. */
  now?(facts: GuideFacts): Partial<GuideCardView>;
}

const userSpoke = (server: ServerState | null) => server?.log.some((l) => l.source === 'user') ?? false;
const built = (s: Pick<StoreView, 'server'>) => s.server?.compiles.some((c) => c.state === 'succeeded') ?? false;
const connected = (server: ServerState | null) => server?.agent.connected ?? false;
/** Connected, or its terminal runs: it may only be waiting there for a permission. */
const reachable = (server: ServerState | null) => connected(server) || agentTerminals(server?.terminals).some((t) => t.running);

const OPENS_BELOW = ': the line below the message box opens that.';

const AUTO_STARTING: Partial<GuideCardView> = { title: `${BRAND.aiName} is starting`, body: 'It needs a moment. Messages wait until it is connected.' };

/** An agent's terminal runs and the agent has not said hello, or is about to, also after a reload: null when it is not so. */
function startingCard({ server, launching, chat, auto }: GuideFacts): Partial<GuideCardView> | null {
  if (launching || connected(server)) return null;
  if (auto === 'yes') return AUTO_STARTING;
  if (agentPlace(server?.agent, server?.terminals) !== 'starting')
    return auto === 'maybe' && !reachable(server) ? { title: 'Looking for an AI', body: 'This takes a moment. Messages wait until one is connected.' } : null;
  const terminal = agentTerminals(server?.terminals).find((t) => t.running);
  const agent = terminal?.agent;
  if (terminal?.auto) return AUTO_STARTING;
  return {
    title: `${agent ? AGENT_LABEL[agent] : 'The AI'} is starting`,
    body: `It may be asking something in its terminal${chat ? OPENS_BELOW : '.'} Messages wait until it is connected.`,
    connect: 'Choose another AI',
  };
}

/** A question for the agent: only when one is there to answer. */
const ask = (facts: GuideFacts, text: string): readonly string[] => (connected(facts.server) ? [text] : []);

/** The user changed the action of a node that was there and has not saved it: the agent's changes come from the disk. */
function actionEdited(s: StoreView, _events: StepEvents, ctx: StepContext): boolean {
  const graph = s.graphs[ctx.graph];
  if (!graph?.dirty) return false;
  const before = new Map(graph.base.nodes.map((n) => [n.id, n.action]));
  return graph.doc.nodes.some((n) => before.has(n.id) && before.get(n.id) !== n.action);
}

const onPhone = () => useView.getState().form === 'phone';
const inSimple = () => arrangementOf(useView.getState()) === 'simple';

function showPreview(env: StepEnv): void {
  usePreviewUi.getState().setEnabled(true); // the card says that the app is there
  if (inSimple()) useView.getState().setPart('preview', true);
  else env.workbench.showPanel('preview');
}

function openFullEditor(): void {
  useView.getState().setView('full');
  notify('The 3-minute tour builds a click counter in a graph of its own.', 'info', {
    title: 'Want to wire one by hand?',
    actions: [{ label: 'Start the tour', run: () => void runCommand('help.tour') }],
  });
}

/** A window of a phone's size without the phone form (**Phone layout: Never**). */
const smallWindow = () => !onPhone() && isPhone(window);

export const CHAT_STEPS: readonly ChatStep[] = [
  {
    id: 'chat-say',
    title: BRAND.guide.question,
    body: 'Say it in your own words. An AI agent answers here, asks what it needs to know and builds it as a small web app.',
    advanceWhen: (s) => userSpoke(s.server) || built(s),
    skipIfMet: true,
    now: ({ lost }) =>
      lost
        ? { title: `${BRAND.name} was restarted`, body: 'No AI has answered your last message. Send it again, or write another one.', resend: true }
        : { ideas: BRAND.guide.ideas },
  },
  {
    id: 'chat-connect',
    title: 'Choose the AI',
    body: 'No AI is connected yet. Choose one to go on.',
    advanceWhen: (s) => connected(s.server) || built(s),
    skipIfMet: true,
    now: (facts) =>
      startingCard(facts) ?? {
        launcher: true,
        ...(userSpoke(facts.server) && (facts.server?.pendingEvents ?? 0) > 0
          ? { body: `Your message is waiting. No AI is connected yet. Choose one: it gets your message as soon as it is connected. Messages wait only while ${BRAND.name} is running.` }
          : {}),
      },
  },
  {
    id: 'chat-talk',
    title: 'Your message is with the AI',
    body: 'What it writes appears here. If it asks something, answer it. If it needs a permission, it asks in its terminal. When it starts to build, a compile card shows the progress. You can keep writing meanwhile.',
    advanceWhen: built,
    skipIfMet: true,
    rewindOnResume: true,
    now: (facts) => {
      const { server, launching, chat } = facts;
      const starting = startingCard(facts);
      if (starting) return starting;
      if (!connected(server) && !launching && agentPlace(server?.agent, server?.terminals) === 'own')
        return {
          title: NOTHING_HEARD,
          body: 'If it still runs in your own terminal, look there; otherwise start it again.',
          connect: 'Start it again',
        };
      if (!connected(server) && (launching || !reachable(server)))
        return { title: 'The agent is not connected any more', body: 'Start it again to go on. Requests it has not picked up wait in the queue.', launcher: true };
      const last = server?.compiles[0];
      if (last?.state === 'failed' && !server?.log.some((l) => l.source === 'user' && last.finishedAt !== undefined && l.createdAt > last.finishedAt))
        return { title: 'This build failed', body: 'The compile card above says why. Ask the AI to fix it, or press **Compile** to try again.' };
      if (!userSpoke(server))
        return { title: AGENT_CONNECTED, body: `Tell it what to make. If ${BRAND.name} was restarted, a message that was still waiting is gone. Then send it again.` };
      return chat && agentTerminals(server?.terminals).some((t) => t.running)
        ? {
            body: 'What it writes appears here. If it asks something here, answer in the chat. If it needs a permission, it asks in its terminal: the line below the message box opens that. When it starts to build, a compile card shows the progress. You can keep writing meanwhile.',
          }
        : {};
    },
  },
  {
    id: 'chat-result',
    title: 'Here is your app',
    body: 'It runs in the **Preview**. To change it, say what should be different. That is the whole loop: say it, look at it, say more. **Save** keeps this version in the project’s history.',
    onEnter: (env) => {
      if (!onPhone()) showPreview(env);
    },
    nextLabel: 'Show me how it works',
    now: ({ phone }) => (phone ? { body: 'It runs in the **Preview**, one of the buttons at the bottom. To change it, say what should be different. That is the whole loop: say it, look at it, say more. **Save** keeps this version in the project’s history.' } : {}),
    actions: [
      { id: 'look', label: 'Open the app', visible: onPhone, run: showPreview },
      { id: 'enough', label: 'That is enough for now', finish: true, run: () => {} }],
  },
  {
    id: 'chat-graph',
    title: 'Your app is a graph',
    body: 'Each box is a node: a button, a sound, a picture. The wires carry what one node gives to the next. The AI draws this graph from what you say, and you can change it too.',
    numbered: true,
    screen: 'graph',
    onEnter: (env) => env.workbench.openGraph(env.graph),
    now: (facts) => ({
      ideas: ask(facts, 'Explain my graph to me'),
      ...(facts.hasNodes
        ? {}
        : { body: 'Each box is a node: a button, a sound, a picture. The wires carry what one node gives to the next. The AI draws this graph from what you say, and you can change it too. This one has only its App node so far.' }),
    }),
  },
  {
    id: 'chat-nodes',
    title: 'A node says what it does',
    body: 'Select a node and read its **action**. That sentence is what the AI builds from. Change a word if you like.',
    numbered: true,
    screen: 'graph',
    advanceWhen: actionEdited,
    allowNext: true,
    holdWhileTyping: true,
    onEnter: (env) => {
      env.workbench.openGraph(env.graph);
      // below this width it would leave the conversation no room; the node shows its action itself
      if (!onPhone() && dockWidth() >= STACKED_BELOW) env.workbench.showPanel('inspector');
    },
    now: (facts) => ({
      ideas: facts.graphInView && facts.selectedNodes === 1 ? ask(facts, 'What does this node do?') : [],
      ...(facts.phone ? { body: 'Tap a node, then **Edit** below the graph, and read its **action**. That sentence is what the AI builds from. Change a word if you like.' } : {}),
    }),
  },
  {
    id: 'chat-compile',
    title: 'Compile builds it again',
    body: `After changes in the graph press **Compile**. ${BRAND.name} saves them and the AI builds the app from the graph. In the chat you can also just ask for it.`,
    numbered: true,
    screen: 'graph',
    onEnter: (env) => {
      if (onPhone()) env.workbench.openGraph(env.graph);
    },
    advanceWhen: (s, events) => events.compileRequested > 0 && reachable(s.server),
    allowNext: true,
    now: (facts) =>
      reachable(facts.server) || (facts.auto && !facts.launching)
        ? { ideas: ask(facts, 'Change something small and show me what changed') }
        : { body: 'No AI is connected, so a build would wait. Choose one first.', launcher: true },
  },
  {
    id: 'chat-preview',
    title: 'Every build is kept',
    body: 'The list at the top of the **Preview** goes back to an earlier build. The arrow opens the app in its own tab.',
    numbered: true,
    screen: 'preview',
    onEnter: showPreview,
  },
  {
    id: 'chat-panels',
    title: 'The rest of the editor',
    body: 'The **Library** has the nodes you can add, the **Explorer** your graphs, **Problems** what looks wrong, **History** every save. The full editor shows them all; **View → Simple view** brings you back here.',
    numbered: true,
    screen: 'more',
    onEnter: () => {
      if (onPhone()) showScreen('more');
    },
    now: ({ phone }) => phone ? { body: '**More** has the rest: the **Explorer** with your graphs, the **Library** of nodes you can add, **Problems** with what looks wrong, **History** with every save, and this guide under **Help**.' } : (smallWindow() ? { body: 'The full editor has more: a **Library** of nodes, all your graphs, **Problems** and the **History** of every save. It needs a wider window than this one.' } : {}),
    actions: [
      { id: 'stay', label: 'Stay in the simple view', finish: true, keepView: true, visible: () => inSimple() && !smallWindow(), run: () => {} },
      { id: 'full', label: 'Open the full editor', primary: true, finish: true, visible: () => inSimple() && !smallWindow(), run: openFullEditor },
      { id: 'done', label: 'Done', primary: true, finish: true, visible: () => !inSimple() || smallWindow(), run: () => { if (onPhone()) useView.getState().setView('full'); } },
    ],
  },
];

/** The part that explains the editor, for "n of 5". */
const NUMBERED = CHAT_STEPS.filter((s) => s.numbered);

/** "2 of 5", or null for a step outside that part. */
export function stepNumber(step: ChatStep): string | null {
  const i = NUMBERED.indexOf(step);
  return i < 0 ? null : `${i + 1} of ${NUMBERED.length}`;
}

/** What the card of `step` shows in this state. */
export function guideCard(step: ChatStep, facts: GuideFacts): GuideCardView {
  return { title: step.title, body: step.body, launcher: false, ideas: [], ...step.now?.(facts) };
}

/**
 * Where a stored step resumes in this project, null when it is not one of the guide. The progress belongs to the user,
 * not to a project: one with nothing made and nothing said starts at the first step.
 */
export function chatResumeStart(id: string, view: StoreView, isNew: boolean): { index: number; stored: number } | null {
  const stored = CHAT_STEPS.findIndex((s) => s.id === id);
  if (stored < 0) return null;
  return { stored, index: isNew && !userSpoke(view.server) ? 0 : stored };
}
