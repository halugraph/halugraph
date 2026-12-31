/**
 * Built-in global commands (spec §7.7) — everything reachable from the menu bar, the command
 * palette and the global keyboard shortcuts. `registerBuiltinCommands()` is called once at startup.
 * *(installers)* File → Stop halugraph… (`file.stopHalugraph`, local mode only): the flow is `stop.ts`.
 */
import { BRAND, say } from '../brand';
import { createNode, OUTPUT_TYPE, type GraphDoc } from '../../shared';
import type { AgentMessageRequest } from '../../shared/api';
import type { MessageOrigin, MessageView } from '../../shared/types';
import { DESKTOP_TEXT } from '../../shared/desktop';
import { PHONE_LAYOUT_TEXT } from '../../shared/phoneLayout';
import { HALUGRAPH_VERSION } from '../../shared/version';
import { fallbackPreviewBase } from '../api/base';
import { attachmentTarget, cleanupUnusedAttachments, runForSelected } from '../attachments/actions';
import { currentHosted, dashboardHref } from '../cloud/hosted';
import { openPublishDialog, publishEnabled, publishVisible } from '../cloud/publish';
import { restartWorkspace } from '../cloud/restart';
import { sessionEnded } from '../cloud/session';
import { runDownloadZip, zipDownloadVisible } from '../cloud/zipLoader';
import { pullFlow, pushFlow } from '../git/flows';
import { pushBlocker } from '../git/model';
import { useGit } from '../git/state';
import { openShortcuts } from '../help/ShortcutsDialog';
import { toggleAutoCollapse, useBottomPanel } from '../layout/autoCollapse';
import { PANEL_IDS, PANEL_META, type PanelId } from '../layout/panelIds';
import { canShowPreview } from '../panels/preview/model';
import { usePreviewUi } from '../panels/preview/previewState';
import { EXAMPLE_PREFIX } from '../state/attoNames';
import { toggleFollow, useFollow } from '../state/follow';
import { newNameProblem } from '../state/newName';
import { activeCompiles, currentCompile, latestPreviewUrl, liveActiveGraph } from '../state/selectors';
import { useStore } from '../state/store';
import { notify, showDialog, useUi } from '../state/ui';
import { offerConnect, showConnect } from '../launcher/connect';
import { chatOnly, useView } from '../state/view';
import { workbench } from '../state/workbench';
import { newTerminal, setTerminalScreenReader, toggleTerminal, useTerminalUi } from '../terminal/terminals';
import { startChatTutorial, startTutorial } from '../tutorial';
import { confirmOverwrite } from './overwrite';
import { registerCommand, reportError, type Command } from './registry';
import { stopHalugraph, stopVisible, useStopped } from './stop';

export { confirmOverwrite, conflictedDocs } from './overwrite';

const NAME_HELP = 'Letters, digits, `_`, `-` and `.`; use `/` for folders (e.g. `synth/voice`).';

/** "untitled", "untitled2", … — the first name not in `taken`. */
export function suggestName(base: string, taken: Iterable<string>): string {
  const set = new Set(taken);
  if (!set.has(base)) return base;
  for (let i = 2; ; i++) if (!set.has(`${base}${i}`)) return `${base}${i}`;
}

/** Normalize user input for a graph / node type name: trim, drop a YAML extension and leading/trailing slashes. */
export function normalizeEntityInput(text: string): string {
  return text
    .trim()
    .replace(/\\/g, '/')
    .replace(/\.(ya?ml)$/i, '')
    .replace(/^\/+|\/+$/g, '');
}


async function promptName(opts: { title: string; what: string; suggestion: string }): Promise<string | null> {
  const res = await showDialog({
    title: opts.title,
    markdown: `Name of the new ${opts.what}. ${NAME_HELP}`,
    actions: ['Cancel', 'Create'],
    input: { placeholder: opts.suggestion, default: opts.suggestion },
  });
  if (res.action !== 'Create') return null;
  const name = normalizeEntityInput(res.text ?? '');
  return name === '' ? null : name;
}

async function newGraph() {
  const s = useStore.getState();
  const name = await promptName({ title: 'New graph', what: 'graph', suggestion: suggestName('untitled', Object.keys(s.graphs)) });
  if (!name) return;
  const taken = newNameProblem('graph', name);
  if (taken) throw new Error(taken);
  if (!useStore.getState().createGraph(name)) throw new Error(`"${name}" is not a valid graph name. ${NAME_HELP.replace(/`/g, '')}`);
  workbench.openGraph(name);
}

/**
 * "New app graph…" (File menu, Welcome page): ask for a name and create a graph with an App
 * (`output`) node, then open it. Problems (invalid / taken name, also in another letter case) are
 * reported as an error toast; never throws.
 */
export async function newAppGraph(): Promise<void> {
  const res = await showDialog({
    title: 'New app graph',
    markdown: 'Name of the new graph. It starts with an **App** node — wire what you want to see into its `content`. Use `/` for folders (e.g. `apps/visuals`).',
    actions: ['Cancel', 'Create'],
    input: { placeholder: 'app', default: suggestName('app', Object.keys(useStore.getState().graphs)) },
  });
  if (res.action !== 'Create') return;
  const name = normalizeEntityInput(res.text ?? '');
  if (!name) return;
  const taken = newNameProblem('graph', name);
  if (taken) {
    notify(taken, 'error', { title: 'New app graph' });
    return;
  }
  const s = useStore.getState();
  const app = createNode(OUTPUT_TYPE, s.nodeTypes[OUTPUT_TYPE]?.doc, { id: 'app', action: 'Describe your app here: what it shows and how it should feel.' });
  app.position = { x: 480, y: 160 };
  const doc: GraphDoc = { description: '', nodes: [app] };
  if (!s.createGraph(name, doc)) {
    notify(`"${name}" is not a valid graph name. Letters, digits, _, - and . — use / for folders.`, 'error', { title: 'New app graph' });
    return;
  }
  workbench.openGraph(name);
}

async function newNodeType() {
  const s = useStore.getState();
  const name = await promptName({ title: 'New node type', what: 'node type', suggestion: suggestName('custom/node', Object.keys(s.nodeTypes)) });
  if (!name) return;
  const taken = newNameProblem('node', name);
  if (taken) throw new Error(taken);
  if (!useStore.getState().createNodeType(name)) throw new Error(`"${name}" is not a valid node type name. ${NAME_HELP.replace(/`/g, '')}`);
  workbench.openNodeType(name);
}

async function save(message?: string) {
  // Editors with unapplied text (Source view, Inspector fields …) apply it first: Ctrl+S saves what is on screen.
  useStore.getState().flushPendingEdits();
  if (!(await confirmOverwrite())) return;
  const res = await useStore.getState().save(message);
  notify(res.commit ? `Saved — commit ${res.commit.slice(0, 7)}` : 'Saved — nothing new to commit', 'success');
}

async function saveWithMessage() {
  useStore.getState().flushPendingEdits(); // before the dialog takes the focus
  const res = await showDialog({
    title: 'Save with message',
    markdown: 'Describe what you changed. Every save is a git commit.',
    actions: ['Cancel', 'Save'],
    input: { placeholder: 'e.g. Add a reverb to the synth' },
  });
  if (res.action !== 'Save') return;
  await save(res.text?.trim() || undefined);
}

/** Save + compile `graph` (main when omitted); throws on failure. False when the user cancelled. */
async function compile(graph?: string): Promise<boolean> {
  useStore.getState().flushPendingEdits();
  if (!(await confirmOverwrite())) return false;
  const rec = await useStore.getState().compile(graph);
  const agent = useStore.getState().server?.agent;
  if (!agent?.connected) {
    const actions = [{ label: 'How to connect', run: showConnect }];
    if (chatOnly(useView.getState())) {
      offerConnect();
      notify('The build starts once an AI is connected.', 'warning', { title: 'Waiting for an AI', actions });
    } else notify(`Compile ${rec.id} is queued, but no agent is connected. ${BRAND.agents === null ? 'Start Claude Code in the project folder' : 'Start one in the Agent panel'} to run it.`, 'warning', { title: 'Waiting for an agent', actions });
  }
  return true;
}

/**
 * "Compile this graph" (graph toolbar, Inspector): save and compile `graph` with exactly the
 * semantics of the Run commands — ask before overwriting docs changed on disk, warn when no agent is
 * connected — without changing the active graph. F5 / `run.compile` keeps compiling the MAIN graph
 * (spec §7.7). Errors become an error toast (with the server's hint); never throws. Resolves true
 * when a compile was requested.
 */
export async function compileGraph(graph?: string): Promise<boolean> {
  try {
    return await compile(graph);
  } catch (e) {
    reportError(e, 'Compile');
    return false;
  }
}

async function cancelCompile() {
  const target = currentCompile(useStore.getState().server);
  if (!target) return;
  await useStore.getState().cancelCompile(target.id);
  notify(`Compile ${target.id} cancelled`, 'info');
}

function openPreview() {
  const url = latestPreviewUrl(useStore.getState().server) ?? `${fallbackPreviewBase()}latest/`;
  window.open(url, '_blank', 'noopener');
}

/** Turn the Preview off (no frame: the app stops running there) or on again, and show its panel. */
function togglePreview() {
  usePreviewUi.getState().toggleEnabled();
  workbench.showPanel('preview');
}

/** A value for a markdown table cell: one line, pipes escaped. */
export function mdCell(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, ' ').replace(/\|/g, '\\|');
}

/** Inline code for a table cell, with a fence longer than any backtick run inside the value. */
export function mdCodeCell(value: string): string {
  const cell = mdCell(value);
  const longest = Math.max(0, ...(cell.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return longest > 0 ? `${fence} ${cell} ${fence}` : `${fence}${cell}${fence}`;
}

async function about() {
  const s = useStore.getState();
  const project = s.server?.project;
  const version = project?.version ?? HALUGRAPH_VERSION;
  const what = 'patch your app as a graph; an AI agent is the compiler.';
  const lines = [
    BRAND.look === null ? `**halugraph** ${version} — ${what}` : `**${BRAND.name}** — ${what}`,
    '',
    `| | |`,
    `|---|---|`,
    `| Project | ${mdCell(s.hlg?.name || '—')} |`,
    `| Folder | ${project?.root ? mdCodeCell(project.root) : '—'} |`,
    // (M7) in the cloud the server's own URL is inside the workspace: show the project's public address
    currentHosted() ? `| Address | ${mdCell(currentHosted()!.publicUrl)} |` : `| Server | ${mdCell(project?.url ?? '—')} |`,
    `| Main graph | ${s.hlg?.main ? mdCodeCell(s.hlg.main) : '—'} |`,
  ];
  const runsOn = BRAND.look === null ? null : BRAND.version(version);
  if (runsOn !== null) lines.push('', runsOn);
  await showDialog({ title: `About ${BRAND.name}`, markdown: lines.join('\n'), actions: ['OK'] });
}

/**
 * Send a message to the agent — every "message the agent" button goes through here (the Agent panel,
 * Inspector › Ask the agent, Problems › Ask agent to fix, the canvas menu, `agent.message`). The agent
 * reads the files, so unsaved edits are saved first (one commit, like Compile; asking Overwrite / Cancel
 * first when docs are in conflict): it sees what the artist sees, and its edits then find clean docs,
 * which reload instead of becoming "changed on disk" conflicts (spec §7.2). False when the user cancelled
 * (nothing saved or sent); throws when the save or the send failed (a failed save sends nothing).
 * *(agent compiles)* `origin`: `problems` / `review` for a text halugraph generated (the agent may request a
 * compile only while it handles a message the artist typed, spec §5.6); a typed text passes none.
 * *(tracked prompts)* `keep: false`: leave it out of the stored conversation (spec §6.7).
 * *(chat first)* `view: 'chat'`: typed where no graph is on screen (spec §6.2); never with an `origin` or a `context`.
 */
export async function sendToAgent(text: string, context?: AgentMessageRequest['context'], origin?: MessageOrigin, keep?: false, view?: MessageView): Promise<boolean> {
  useStore.getState().flushPendingEdits();
  if (!(await confirmOverwrite())) return false;
  if (useStore.getState().isDirty()) await useStore.getState().save();
  if (view) await useStore.getState().sendAgentMessage(text, context, origin, keep, view);
  else if (keep === false) await useStore.getState().sendAgentMessage(text, context, origin, keep);
  else if (origin) await useStore.getState().sendAgentMessage(text, context, origin);
  else await useStore.getState().sendAgentMessage(text, context);
  return true;
}

/** What a "message the agent" dialog shows. */
export interface AgentMessageDialog {
  title: string;
  markdown: string;
  placeholder: string;
}

/** *(tracked prompts, spec §7.5)* These dialogs cannot leave a message out: they say when it is stored. */
function storedNote(): string | null {
  const c = useStore.getState().server?.conversation;
  return c?.choice === 'on' && c.problem !== 'full' && c.problem !== 'link' ? 'This message is stored with the project.' : null;
}

/**
 * A "message the agent" dialog (the canvas "Ask agent about this node…", `agent.message`): ask for the text,
 * then sendToAgent with `context()` (read when sending). The typed text is never lost: when the artist
 * cancels "Overwrite changes on disk?" or the save / send fails (also a toast), the dialog opens again with
 * the text and says why it was not sent — only Cancel there discards it. True when sent.
 */
export async function messageAgentInDialog(dialog: AgentMessageDialog, context: () => AgentMessageRequest['context']): Promise<boolean> {
  let draft: string | undefined;
  let notSent: string | null = null;
  for (;;) {
    const res = await showDialog({
      title: dialog.title,
      markdown: [dialog.markdown, storedNote(), notSent && `**Not sent** — ${notSent}`].filter(Boolean).join('\n\n'),
      actions: ['Cancel', 'Send'],
      input: { multiline: true, placeholder: dialog.placeholder, ...(draft !== undefined ? { default: draft } : {}) },
    });
    const text = res.text?.trim();
    if (res.action !== 'Send' || !text) return false;
    draft = res.text;
    try {
      if (await sendToAgent(text, context())) {
        notify('Message sent to the agent', 'info');
        return true;
      }
      notSent = 'your unsaved edits conflict with changes on disk. **Send** saves yours over them; **Cancel** discards this message.';
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      notify(message, 'error', { title: 'Could not message the agent' });
      notSent = message.replace(/\s*[\r\n]+\s*/g, ' ');
    }
  }
}

/** The agent message context of the focused graph (and its selected nodes); none for a graph that is gone. */
function activeContext(): AgentMessageRequest['context'] {
  const s = useStore.getState();
  const graph = liveActiveGraph(s);
  if (!graph) return undefined;
  const nodes = s.selection.graph === graph ? s.selection.nodes : [];
  return { graph, ...(nodes.length ? { nodes: [...nodes] } : {}) };
}

async function messageAgent() {
  const ctx = activeContext();
  const nodes = ctx?.nodes?.length ? `, nodes ${ctx.nodes.map((n) => `\`${n}\``).join(', ')}` : '';
  await messageAgentInDialog(
    { title: 'Message the agent', markdown: ctx ? `Context: graph \`${ctx.graph}\`${nodes}.` : '', placeholder: 'What should the agent do?' },
    activeContext,
  );
}

const hasActiveGraph = () => liveActiveGraph(useStore.getState()) !== null;
/** *(M7)* Push / pull can work here: git, a repository, a commit — and nothing running (spec §13.8), and the cloud session did not end. */
const canUseGit = () => {
  const g = useGit.getState();
  return !sessionEnded() && g.running === null && pushBlocker(g.info, g.error) === null;
};
/** *(M7)* The workspace can still be reached (in the cloud: the session did not end; always true locally). */
const workspaceReachable = () => !sessionEnded();
/** *(M7)* The page runs behind the cloud gateway (`ProjectInfo.hosted`). */
const isHosted = () => currentHosted() !== null;
const hasAttachmentTarget = () => attachmentTarget() !== null;
const canUndo = () => {
  const s = useStore.getState();
  return s.activeGraph !== null && (s.graphs[s.activeGraph]?.past.length ?? 0) > 0;
};
const canRedo = () => {
  const s = useStore.getState();
  return s.activeGraph !== null && (s.graphs[s.activeGraph]?.future.length ?? 0) > 0;
};

/** All built-in commands. */
export function builtinCommands(): Command[] {
  const viewCommands: Command[] = PANEL_IDS.map((id: PanelId) => ({
    id: `view.${id}`,
    title: PANEL_META[id].title,
    category: 'View',
    ...(PANEL_META[id].keys ? { keys: PANEL_META[id].keys } : {}),
    run: () => workbench.showPanel(id),
  }));
  return [
    // File
    { id: 'file.newGraph', title: 'New graph…', category: 'File', keys: 'Ctrl+N', run: newGraph },
    {
      id: 'file.newAppGraph',
      title: 'New app graph…',
      category: 'File',
      description: 'A new graph that starts with an App node',
      run: newAppGraph,
    },
    { id: 'file.newNodeType', title: 'New node type…', category: 'File', run: newNodeType },
    { id: 'file.quickOpen', title: 'Go to graph or node type…', category: 'File', keys: 'Ctrl+P', run: () => useUi.getState().openOverlay('quickOpen') },
    {
      id: 'file.openMain',
      title: 'Open main graph',
      category: 'File',
      when: () => !!useStore.getState().hlg?.main,
      run: () => workbench.openGraph(useStore.getState().hlg!.main),
    },
    { id: 'file.save', title: 'Save', category: 'File', keys: 'Ctrl+S', run: () => save() },
    { id: 'file.saveWithMessage', title: 'Save with message…', category: 'File', keys: 'Ctrl+Shift+S', run: saveWithMessage },
    // Git (M7, spec §13.8) — no default keys
    {
      id: 'git.push',
      title: 'Push',
      category: 'Git',
      description: 'Send your saved commits to the git remote (in the cloud: your GitHub repository)',
      when: canUseGit,
      run: () => pushFlow(),
    },
    {
      id: 'git.pull',
      title: 'Pull and merge',
      category: 'Git',
      description: 'Merge the commits of the remote into this project',
      when: canUseGit,
      run: () => pullFlow(),
    },
    // Cloud (M7, spec §13.6) — only behind the gateway; Publish (spec §13.13) only where the gateway publishes
    {
      id: 'cloud.publish',
      title: 'Publish…',
      category: 'File',
      description: 'Publish a build of this project at its public address',
      visible: publishVisible,
      when: publishEnabled,
      run: () => openPublishDialog(),
    },
    // *(M7, zip; spec §13.15)* the dialog is a lazy chunk, loaded by the command on a hosted page only
    {
      id: 'cloud.downloadZip',
      title: 'Download project as .zip…',
      category: 'File',
      description: "A .zip of this project's files and, by default, its history",
      visible: zipDownloadVisible,
      when: workspaceReachable,
      run: () => runDownloadZip(),
    },
    {
      id: 'cloud.dashboard',
      title: 'Dashboard',
      category: 'File',
      description: say('Your projects, usage and push targets on halugraph.com'),
      visible: isHosted,
      run: () => window.location.assign(dashboardHref()),
    },
    {
      id: 'cloud.restartWorkspace',
      title: 'Restart workspace…',
      category: 'File',
      description: say('Stop and start your workspace (after a halugraph update)'),
      visible: isHosted,
      when: workspaceReachable,
      run: () => restartWorkspace(),
    },
    // *(installers, spec §7.7, §14.5)* a desktop-started server has no console: the editor can stop it (local mode only)
    {
      id: 'file.stopHalugraph',
      title: DESKTOP_TEXT.stopMenu,
      category: 'File',
      description: say('Stop the halugraph server of this project'),
      visible: stopVisible,
      when: () => useStopped.getState().stopped === null,
      run: () => stopHalugraph(),
    },
    // Edit
    {
      id: 'edit.undo',
      title: 'Undo',
      category: 'Edit',
      keys: 'Ctrl+Z',
      keyScope: 'canvas',
      when: canUndo,
      run: () => useStore.getState().undo(useStore.getState().activeGraph!),
    },
    {
      id: 'edit.redo',
      title: 'Redo',
      category: 'Edit',
      keys: ['Ctrl+Shift+Z', 'Ctrl+Y'],
      keyScope: 'canvas',
      when: canRedo,
      run: () => useStore.getState().redo(useStore.getState().activeGraph!),
    },
    { id: 'edit.commandPalette', title: 'Command palette…', category: 'Edit', keys: ['Ctrl+Shift+P', 'F1'], run: () => useUi.getState().openOverlay('palette') },
    // View
    ...viewCommands,
    // Terminal (M5, spec §11) — inside a focused terminal these keys are handled by the terminal itself
    {
      id: 'view.terminal',
      title: 'Terminal',
      category: 'View',
      keys: 'Ctrl+`',
      description: 'Show the terminal (the last one used; opens one when none is open) — from a terminal, back to the editor',
      run: toggleTerminal,
    },
    {
      id: 'terminal.new',
      title: 'New terminal',
      category: 'View',
      keys: 'Ctrl+Shift+`',
      description: 'Open a new terminal in the project folder',
      when: workspaceReachable,
      run: async () => void (await newTerminal()),
    },
    {
      id: 'terminal.screenReader',
      title: 'Toggle terminal screen reader mode',
      category: 'View',
      description: 'Terminals expose their output to screen readers and announce new output (remembered in this browser)',
      run: () => setTerminalScreenReader(!useTerminalUi.getState().screenReader),
    },
    {
      id: 'view.simple',
      title: 'Simple view',
      category: 'View',
      get description() {
        return `${useView.getState().view === 'simple' ? 'On' : 'Off'}: only the conversation, with the graph and the preview beside it when you want them (remembered per project)`;
      },
      when: () => useView.getState().view !== null,
      run: () => useView.getState().setView(useView.getState().view === 'simple' ? 'full' : 'simple'),
    },
    {
      id: 'view.phoneLayout',
      title: `${PHONE_LAYOUT_TEXT.title}…`,
      category: 'View',
      description: 'When the phone layout is used, and whether its page zooms (remembered in this browser, for the dashboard too)',
      run: () => useUi.getState().openOverlay('phoneLayout'),
    },
    {
      id: 'view.followAgent',
      title: 'Follow the agent',
      category: 'View',
      get description() {
        return `${useFollow.getState().on ? 'On' : 'Off'}: the canvas goes to what the agent changes while you do not work in it (remembered in this browser)`;
      },
      run: toggleFollow,
    },
    { id: 'view.resetLayout', title: 'Reset layout', category: 'View', run: () => workbench.resetLayout() },
    {
      id: 'view.autoCollapseBottom',
      title: 'Auto-collapse bottom panel',
      category: 'View',
      // a getter: the palette shows whether it is on (the View menu shows a check, commands/menus.ts MENU_CHECKS)
      get description() {
        return `${useBottomPanel.getState().autoCollapse ? 'On' : 'Off'}: the bottom panel shrinks to its tabs while you work elsewhere (remembered in this browser)`;
      },
      run: toggleAutoCollapse,
    },
    { id: 'view.toggleTheme', title: 'Toggle light / dark theme', category: 'View', visible: () => BRAND.twoModes, run: () => useUi.getState().toggleTheme() },
    // Run
    { id: 'run.compile', title: 'Compile', category: 'Run', keys: ['F5', 'Ctrl+Enter'], description: 'Save and compile the main graph', run: async () => void (await compile()) },
    {
      id: 'run.compileActive',
      title: 'Compile active graph',
      category: 'Run',
      when: hasActiveGraph,
      run: async () => {
        const graph = liveActiveGraph(useStore.getState());
        if (graph) await compile(graph);
      },
    },
    { id: 'run.cancelCompile', title: 'Cancel compile', category: 'Run', when: () => activeCompiles(useStore.getState().server).length > 0, run: cancelCompile },
    { id: 'run.openPreview', title: 'Open preview in new tab', category: 'Run', run: openPreview },
    {
      id: 'run.togglePreview',
      title: 'Turn preview off / on',
      category: 'Run',
      description: 'Stop the app running in the Preview panel (e.g. while it is open in another window), or start it again',
      // like the toolbar toggle: nothing to turn off before the first build (a silent, invisible switch otherwise)
      when: () => canShowPreview(useStore.getState().server, usePreviewUi.getState().build),
      run: togglePreview,
    },
    // Agent
    { id: 'agent.message', title: 'Message the agent…', category: 'Agent', run: messageAgent },
    {
      id: 'agent.clearProblems',
      title: 'Clear agent problems',
      category: 'Agent',
      when: () => (useStore.getState().server?.diagnostics ?? []).some((d) => d.source === 'agent'),
      run: () => useStore.getState().clearAgentDiagnostics(),
    },
    // Attachments (M3, spec §12) — the node ones act on the one selected node
    {
      id: 'attachments.attachFile',
      title: 'Attach file…',
      category: 'Attachments',
      description: 'Attach files to the selected node',
      when: hasAttachmentTarget,
      run: () => runForSelected('file'),
    },
    {
      id: 'attachments.recordAudio',
      title: 'Record audio…',
      category: 'Attachments',
      description: 'Record a sound and attach it to the selected node',
      when: hasAttachmentTarget,
      run: () => runForSelected('audio'),
    },
    {
      id: 'attachments.takePhoto',
      title: 'Take photo…',
      category: 'Attachments',
      description: 'Take a webcam photo and attach it to the selected node',
      when: hasAttachmentTarget,
      run: () => runForSelected('photo'),
    },
    {
      id: 'attachments.sketch',
      title: 'Sketch…',
      category: 'Attachments',
      description: 'Draw a sketch and attach it to the selected node',
      when: hasAttachmentTarget,
      run: () => runForSelected('sketch'),
    },
    {
      id: 'attachments.cleanup',
      title: 'Clean up unused attachments…',
      category: 'File',
      description: 'Remove files in assets/ that no node uses (one commit)',
      when: () => useStore.getState().ready,
      run: cleanupUnusedAttachments,
    },
    // Help
    { id: 'help.tutorial', title: 'Tutorial', category: 'Help', run: startChatTutorial },
    // it points at the panels of the full editor, which a phone does not have
    { id: 'help.tour', title: 'Hands-on tour', category: 'Help', visible: () => useView.getState().form !== 'phone', run: () => startTutorial() },
    { id: 'help.docs', title: 'Documentation', category: 'Help', run: () => workbench.openDocs() },
    // (atto view, spec §15.4) in the palette only: a project without programs looks as before
    { id: 'help.attoExample', title: 'Open an example atto program', category: 'Help', run: () => workbench.openAtto(`${EXAMPLE_PREFIX}same`) },
    { id: 'help.shortcuts', title: 'Keyboard shortcuts', category: 'Help', keys: 'Ctrl+/', run: openShortcuts },
    { id: 'help.about', title: `About ${BRAND.name}`, category: 'Help', run: about },
  ];
}

/** Register every built-in command; returns a function that unregisters them. */
export function registerBuiltinCommands(): () => void {
  const offs = builtinCommands().map(registerCommand);
  return () => {
    for (const off of offs) off();
  };
}
