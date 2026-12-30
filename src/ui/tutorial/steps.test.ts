import type { GraphState } from '../state/store';
import { makeCompile, makeGraph, makeNode, makeProject, makeServerState } from '../test/fixtures';
import { resetTerminalShellForTests, useTerminalShellPref } from '../state/terminalShell';
import { useStore } from '../state/store';
import { workbench } from '../state/workbench';
import { resetPreviewUiForTests, usePreviewUi } from '../panels/preview/previewState';
import { NO_EVENTS, PROGRESS_DISMISSED, PROGRESS_DONE, isSatisfied, parseProgress, requiresAction, type StoreView } from './engine';
import { shellQuote as sharedShellQuote } from '../components/CopyButton';
import { AGENT_PROMPT, TUTORIAL_STEPS, agentCommand, shellQuote, stepIndex } from './steps';
import { resolveTargets } from './targets';
import { graphState } from './testing';

const ctx = { graph: 'tutorial' };

function view(nodes = [makeNode('app', 'output')], patch: Partial<StoreView> = {}): StoreView {
  const graphs: Record<string, GraphState> = { tutorial: graphState('tutorial', makeGraph(nodes)) };
  return { graphs, selection: { graph: null, nodes: [], edges: [] }, server: makeServerState(), ...patch };
}

const step = (id: string) => TUTORIAL_STEPS[stepIndex(id)];

describe('the tutorial steps (spec §7.8)', () => {
  it('are the 13 steps of the spec, in order, with unique ids', () => {
    expect(TUTORIAL_STEPS.map((s) => s.id)).toEqual([
      'welcome',
      'explorer',
      'add-button',
      'add-label',
      'wire-click',
      'label-action',
      'wire-app',
      'rewire-tip',
      'save',
      'agent',
      'compile',
      'watch',
      'finish',
    ]);
    expect(new Set(TUTORIAL_STEPS.map((s) => s.id)).size).toBe(13);
    expect(stepIndex('nope')).toBe(-1);
  });

  it('no step id collides with the reserved progress values (a reload on it would count as finished)', () => {
    for (const s of TUTORIAL_STEPS) {
      expect(parseProgress(s.id), s.id).toEqual({ kind: 'step', id: s.id });
      expect(s.id).toBe(s.id.trim());
    }
    expect([PROGRESS_DONE, PROGRESS_DISMISSED]).toEqual(['done', 'dismissed']);
  });

  it('the canvas steps keep the nodes clear of the card', () => {
    for (const id of ['add-button', 'add-label', 'wire-click', 'label-action', 'wire-app', 'rewire-tip']) expect(step(id).keepClear, id).toBeTypeOf('function');
  });

  it('writing the action does not jump ahead while the user is still typing, and the field is scrolled into view', () => {
    expect(step('label-action').holdWhileTyping).toBe(true);
    expect(step('label-action').revealTarget).toBe(true);
    expect(step('label-action').doneText).toMatch(/Next/);
    for (const s of TUTORIAL_STEPS.filter((x) => x.id !== 'label-action')) expect(s.holdWhileTyping, s.id).toBeFalsy();
  });

  it('every step has a title and a non-empty body', () => {
    for (const s of TUTORIAL_STEPS) {
      expect(s.title.trim(), s.id).not.toBe('');
      const body = typeof s.body === 'function' ? s.body(view(), ctx) : s.body;
      expect(body.trim(), s.id).not.toBe('');
    }
  });

  it('the graph steps block Next, can be done for the user and rewind on resume', () => {
    for (const id of ['add-button', 'add-label', 'wire-click', 'label-action', 'wire-app']) {
      expect(requiresAction(step(id)), id).toBe(true);
      expect(step(id).doIt, id).toBeTypeOf('function');
      expect(step(id).rewindOnResume, id).toBe(true);
    }
  });

  it('the info steps never block', () => {
    for (const id of ['welcome', 'explorer', 'rewire-tip', 'agent', 'watch', 'finish']) expect(requiresAction(step(id)), id).toBe(false);
  });

  it('save and compile wait for their UI events', () => {
    expect(isSatisfied(step('save'), view(), NO_EVENTS, ctx)).toBe(false);
    expect(isSatisfied(step('save'), view(), { ...NO_EVENTS, saved: 1 }, ctx)).toBe(true);
    expect(isSatisfied(step('compile'), view(), { ...NO_EVENTS, saved: 1 }, ctx)).toBe(false);
    expect(isSatisfied(step('compile'), view(), { ...NO_EVENTS, compileRequested: 1 }, ctx)).toBe(true);
  });

  it('the agent step is met once an agent is connected', () => {
    expect(isSatisfied(step('agent'), view(), NO_EVENTS, ctx)).toBe(false);
    const connected = view(undefined, { server: makeServerState({ agent: { connected: true, waiting: false } }) });
    expect(isSatisfied(step('agent'), connected, NO_EVENTS, ctx)).toBe(true);
    expect(isSatisfied(step('agent'), view(undefined, { server: null }), NO_EVENTS, ctx)).toBe(false);
  });

  it('adding a node rings the Library, the canvas and the node type to add in the Library', () => {
    document.body.innerHTML = `
      <div data-tour="library" id="library">
        <div data-item="e:cat:ui:ui/button" id="button"></div>
        <div data-item="e:cat:ui:ui/label" id="label"></div>
      </div>
      <div data-tour="graph:tutorial" id="canvas"></div>`;
    for (const el of document.querySelectorAll('[data-item]')) el.getBoundingClientRect = () => new DOMRect(0, 100, 240, 40);
    try {
      const ids = (id: string) => resolveTargets(step(id).target, { ...ctx, state: view(), doc: document }).map((e) => e.id);
      expect(ids('add-button')).toEqual(['library', 'canvas', 'button']);
      expect(ids('add-label')).toEqual(['library', 'canvas', 'label']);
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('look at the scratch graph only', () => {
    const other: StoreView = { ...view(), graphs: { main: graphState('main', makeGraph([makeNode('b', 'ui/button')])) } };
    expect(isSatisfied(step('add-button'), other, NO_EVENTS, ctx)).toBe(false);
    expect(isSatisfied(step('add-button'), view([makeNode('b', 'ui/button')]), NO_EVENTS, ctx)).toBe(true);
  });

  it('the agent step shows the command for the project folder and the prompt', () => {
    const body = step('agent').body;
    const text = typeof body === 'function' ? body(view(), ctx) : body;
    expect(text).toContain("cd '/tmp/my project'\nclaude");
    expect(text).toContain(AGENT_PROMPT);
    const noServer = typeof body === 'function' ? body(view(undefined, { server: null }), ctx) : body;
    expect(noServer).toContain('```\nclaude\n```');
  });

  it('(OpenCode) the agent step names the three agents; OpenCode\'s first-time note is about the model, not trust', async () => {
    const { makeHosted } = await import('../test/fixtures');
    const s = step('agent');
    const body = (server: ReturnType<typeof makeServerState>) => (typeof s.body === 'function' ? s.body(view(undefined, { server }), ctx) : s.body);
    const local = body(makeServerState({ project: makeProject({ root: '/tmp/my project', terminal: { available: true } }) }));
    const hosted = makeProject({ root: '/home/artist/projects/my-synth', platform: 'linux', hosted: makeHosted() });
    const cloud = body(makeServerState({ project: { ...hosted, terminal: { available: true } } }));
    const cloudManual = body(makeServerState({ project: { ...hosted, terminal: { available: false, reason: 'x' } } }));
    const manual = body(makeServerState({ project: makeProject({ root: '/tmp/my project', terminal: { available: false, reason: 'off' } }) }));
    for (const [what, b] of [['local', local], ['cloud', cloud], ['cloud manual', cloudManual]] as const) {
      expect(b, what).toContain('**Claude Code**, **Codex** or **OpenCode**');
      // the trust question is Claude Code's and Codex's; OpenCode asks nothing but needs a model
      const opencode = b.split('\n\n').find((p) => p.includes('OpenCode asks nothing'));
      expect(opencode, what).toBeTruthy();
      expect(opencode, what).toMatch(/needs a model/);
      expect(opencode, what).not.toMatch(/trust/i);
    }
    expect(local).toContain('/connect');
    // in the cloud: the sign-in in a terminal tab, and OpenCode by hand
    for (const b of [cloud, cloudManual]) {
      expect(b).toContain('`opencode auth login`');
      expect(b).toContain('Using OpenCode? Run `opencode` instead of `claude`.');
    }
    // without terminals (local): Claude Code's commands, and the other two in one line — (review) with OpenCode's model
    // first: by hand nothing holds the first prompt back
    expect(manual).toContain('Using Codex or OpenCode? Run `codex` or `opencode` instead of `claude`. OpenCode needs a model first: type `/connect` in it (or run `opencode auth login`) before you tell it the sentence.');
    for (const b of [local, cloud, cloudManual, manual]) expect(b).toMatch(/needs a model/);
  });

  // *(M7, zip; spec §11.6 Imported agent files)* hosted step 10, while the project's agent-files record exists
  it('(M7, zip) hosted with imported agent files: the trust sentence sends the user to the Agent panel’s note; without them, and locally, it is unchanged', async () => {
    const { makeHosted } = await import('../test/fixtures');
    const { resetLauncherForTests, useLauncher } = await import('../launcher/state');
    const s = step('agent');
    const body = (server: ReturnType<typeof makeServerState>) => (typeof s.body === 'function' ? s.body(view(undefined, { server }), ctx) : s.body);
    const hosted = makeProject({ root: '/home/artist/projects/my-synth', platform: 'linux', hosted: makeHosted(), terminal: { available: true } });
    const local = makeProject({ root: '/tmp/my project', terminal: { available: true } });
    const IMPORTED = "whether you trust this folder — this project was imported with agent files that differ from halugraph's own: read the Agent panel's note before you choose yes.";
    try {
      resetLauncherForTests();
      expect(body(makeServerState({ project: hosted }))).toContain('whether you trust this folder — it is your project, so choose yes.');
      useLauncher.setState({ agentFiles: { changed: ['.claude/settings.json'], count: 1, source: 'upload' } });
      const imported = body(makeServerState({ project: hosted }));
      expect(imported).toContain(IMPORTED);
      expect(imported).not.toMatch(/it is your project/i);
      // the unknown variant too
      useLauncher.setState({ agentFiles: { changed: [], count: 0, unknown: true } });
      expect(body(makeServerState({ project: hosted }))).toContain(IMPORTED);
      // locally a forged field changes nothing
      expect(body(makeServerState({ project: local }))).toContain('It is your project, so choose yes in that tab');
      expect(body(makeServerState({ project: local }))).not.toContain('imported');
    } finally {
      resetLauncherForTests();
    }
  });

  // *(halugraph AI, spec §13.17 The launcher)* hosted step 10 with `me.ai`
  it('(halugraph AI) hosted with me.ai: OpenCode needs a model — halugraph AI starts by itself (no sign-in, the budget), or your own with `opencode auth login`; without me.ai, and locally, unchanged', async () => {
    const { makeCloudMe, makeHosted } = await import('../test/fixtures');
    const { resetCloudMeForTests, useCloudMe } = await import('../cloud/usage');
    const s = step('agent');
    const body = (server: ReturnType<typeof makeServerState>) => (typeof s.body === 'function' ? s.body(view(undefined, { server }), ctx) : s.body);
    const hosted = makeProject({ root: '/home/artist/projects/my-synth', platform: 'linux', hosted: makeHosted(), terminal: { available: true } });
    const local = makeProject({ root: '/tmp/my project', terminal: { available: true } });
    const site = window.location.hostname;
    const AI_SENTENCE = `OpenCode needs a model: **halugraph AI** (no sign-in; Gemini paid for by ${site}, up to $5.00 a day) starts by itself when you open a project. To use your own instead, choose it in the Agent panel and sign in with \`opencode auth login\` in a terminal tab.`;
    const TODAY = 'OpenCode asks nothing, but it needs a model: sign in with `opencode auth login` in a terminal tab first.';
    try {
      resetCloudMeForTests();
      const before = body(makeServerState({ project: hosted }));
      expect(before).toContain(TODAY);
      expect(before).not.toContain('halugraph AI');
      useCloudMe.setState({ me: makeCloudMe({ ai: { model: 'gemini-3.8-flash', usedMicroUsd: 0, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' } }) });
      const withAi = body(makeServerState({ project: hosted }));
      expect(withAi).toContain(AI_SENTENCE);
      expect(withAi).not.toContain(TODAY);
      // the trust sentence of Claude Code and Codex stays; halugraph AI never with a capital H
      expect(withAi).toContain('whether you trust this folder — it is your project, so choose yes.');
      expect(withAi).not.toMatch(/Halugraph AI/);
      // another budget
      useCloudMe.setState({ me: makeCloudMe({ ai: { model: 'gemini-3.8-flash', usedMicroUsd: 0, budgetMicroUsd: 7_500_000, resetsAt: '2026-10-12T00:00:00.000Z' } }) });
      expect(body(makeServerState({ project: hosted }))).toContain('up to $7.50 a day');
      // locally a me (which a local page never has) changes nothing
      const localBody = body(makeServerState({ project: local }));
      expect(localBody).not.toContain('halugraph AI');
      expect(localBody).toContain('OpenCode asks nothing, but it needs a model: set one up in it with /connect (the Agent panel says how).');
    } finally {
      resetCloudMeForTests();
    }
  });

  it('the agent step speaks the Windows shell the user picked (PowerShell by default)', async () => {
    resetTerminalShellForTests();
    const winServer = makeServerState({ project: makeProject({ root: 'C:\\Users\\Ada\\my synth', platform: 'win32' }) });
    const win = view(undefined, { server: winServer });
    const s = step('agent');
    const text = () => (typeof s.body === 'function' ? s.body(win, ctx) : s.body);
    expect(text()).toContain("In **PowerShell**:\n\n```\nSet-Location -LiteralPath 'C:\\Users\\Ada\\my synth'\nclaude\n```");
    // the other shells are one click away, as quiet links; POSIX servers have none
    const links = (s.actions ?? []).filter((a) => a.id.startsWith('shell-'));
    expect(links.map((a) => a.variant)).toEqual(['link', 'link', 'link']);
    const visible = () => links.filter((a) => a.visible!(win, ctx)).map((a) => a.label);
    expect(visible()).toEqual(['Use Command Prompt', 'Use Git Bash']);
    expect(links.filter((a) => a.visible!(view(), ctx))).toEqual([]);
    await links.find((a) => a.id === 'shell-gitbash')!.run({ ...ctx, store: useStore, workbench });
    expect(useTerminalShellPref.getState().windows).toBe('gitbash');
    expect(text()).toContain("In **Git Bash**:\n\n```\ncd '/c/Users/Ada/my synth'\nclaude\n```");
    expect(visible()).toEqual(['Use PowerShell', 'Use Command Prompt']);
    resetTerminalShellForTests();
  });

  it('(M7) in the cloud the agent step says to run the POSIX line in a terminal tab', async () => {
    const { makeHosted } = await import('../test/fixtures');
    const project = makeProject({ root: '/home/artist/projects/my-synth', platform: 'linux', hosted: makeHosted() });
    const s = step('agent');
    const body = (server: ReturnType<typeof makeServerState>) => (typeof s.body === 'function' ? s.body(view(undefined, { server }), ctx) : s.body);
    // terminals available (the usual case): the launcher, or the line in a terminal tab
    const withTerminals = body(makeServerState({ project: { ...project, terminal: { available: true } } }));
    expect(withTerminals).toContain('Or run this in a terminal tab (Ctrl+Shift+`):\n\n```\ncd /home/artist/projects/my-synth && claude\n```');
    expect(withTerminals).toContain(AGENT_PROMPT);
    // no terminals: only the line
    const manual = body(makeServerState({ project: { ...project, terminal: { available: false, reason: 'x' } } }));
    expect(manual).toContain('Run this in a terminal tab (Ctrl+Shift+`):\n\n```\ncd /home/artist/projects/my-synth && claude\n```');
    expect(manual).not.toContain('In a terminal:');
    // (finding 45) Codex by hand: the same flag the launcher adds (the container is the sandbox, spec §13.4)
    for (const b of [withTerminals, manual]) expect(b).toContain('Using Codex? Run `codex --sandbox danger-full-access` instead of `claude`.');
    // the copy action copies that line
    const copy = (s.actions ?? []).find((x) => x.id === 'copy-command')!;
    expect(copy.visible!(view(undefined, { server: makeServerState({ project: { ...project, terminal: { available: true } } }) }), ctx)).toBe(true);
  });

  it('the last step offers keep / delete (finishing) plus docs and shortcuts', () => {
    const ids = (step('finish').actions ?? []).map((a) => a.id);
    expect(ids).toEqual(expect.arrayContaining(['docs', 'shortcuts', 'keep-graph', 'delete-graph']));
    expect(
      step('finish')
        .actions!.filter((a) => a.finish)
        .map((a) => a.id),
    ).toEqual(['delete-graph', 'keep-graph']);
  });

  it('compiling: the main call to action builds the tutorial graph (F5 builds the main graph)', () => {
    const compile = step('compile');
    const primary = (compile.actions ?? []).filter((a) => a.primary);
    expect(primary.map((a) => a.id)).toEqual(['compile-tutorial']);
    const body = typeof compile.body === 'function' ? compile.body(view(), ctx) : compile.body;
    expect(body).toMatch(/Compile this graph/);
    expect(body).toMatch(/F5/);
    expect(body).toMatch(/main/);
  });

  it('watching: the text follows the graph that was compiled', () => {
    const watch = step('watch');
    const text = (v: StoreView) => (typeof watch.body === 'function' ? watch.body(v, ctx) : watch.body);
    const withCompile = (graph: string) =>
      view(undefined, { server: makeServerState({ compiles: [makeCompile('c2', { graph }), makeCompile('c1', { graph: 'tutorial' })] }) });
    const again = (watch.actions ?? []).find((a) => a.id === 'compile-tutorial');
    expect(again).toBeDefined();
    // the tutorial graph was built: go and click the button
    expect(text(withCompile('tutorial'))).toMatch(/click/i);
    expect(again!.visible!(withCompile('tutorial'), ctx)).toBe(false);
    // F5 built the main graph: say so, and offer to build the click counter
    expect(text(withCompile('main'))).toMatch(/main/);
    expect(again!.visible!(withCompile('main'), ctx)).toBe(true);
    // nothing compiled (step skipped)
    expect(text(view())).not.toBe('');
    expect(again!.visible!(view(), ctx)).toBe(true);
  });

  it('watching: entering the step (or "Show me") turns a Preview that was left off on — it asks you to click the running app', () => {
    const show = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    try {
      usePreviewUi.getState().setEnabled(false);
      step('watch').onEnter!({ ...ctx, store: useStore, workbench });
      expect(usePreviewUi.getState().enabled).toBe(true);
      expect(show).toHaveBeenCalledWith('preview');
      // already on: stays on
      step('watch').onEnter!({ ...ctx, store: useStore, workbench });
      expect(usePreviewUi.getState().enabled).toBe(true);
    } finally {
      show.mockRestore();
      resetPreviewUiForTests();
    }
  });
});

describe('shell quoting', () => {
  it('leaves simple paths alone and single-quotes the rest', () => {
    expect(shellQuote('/home/me/my-project_2')).toBe('/home/me/my-project_2');
    expect(shellQuote('/tmp/my project')).toBe("'/tmp/my project'");
    expect(shellQuote("/tmp/it's ✨")).toBe("'/tmp/it'\\''s ✨'");
    // the same quoting as the Agent connect card (one helper); Windows shells: agentCommand(root, shell)
    expect(shellQuote('C:\\Users\\me')).toBe("'C:\\Users\\me'");
    expect(shellQuote).toBe(sharedShellQuote);
  });

  it('builds the agent command', () => {
    expect(agentCommand('/tmp/my project')).toBe("cd '/tmp/my project' && claude");
    expect(agentCommand(undefined)).toBe('claude');
    expect(agentCommand('')).toBe('claude');
  });

  it('builds the agent command for each Windows shell', () => {
    expect(agentCommand('C:\\a b', 'cmd')).toBe('cd /d "C:\\a b" && claude');
    expect(agentCommand('C:\\a b', 'powershell')).toBe("Set-Location -LiteralPath 'C:\\a b'; claude");
    expect(agentCommand('C:\\a b', 'gitbash')).toBe("cd '/c/a b' && claude");
  });
});
