import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Diagnostic, ProjectInfo } from '../shared/types';
import { AgentBridge } from './bridge';
import { compilePaths } from './compiles';
import { startServer } from './server';
import { removeTree } from './testSpawn';
import {
  CLIENT,
  MCP_PROCESS_NOTE,
  agentFamily,
  mcpCall,
  mcpServerInstructions,
  answerInstructions,
  cancelInstructions,
  compileInstructions,
  formatDiagnostic,
  formatDiagnosticList,
  helloInstructions,
  messageInstructions,
  shutdownInstructions,
  timeoutInstructions,
} from './instructions';

const ID = '20260928-181500';
const PREV = '20260928-170000';

function diag(i: number, severity: Diagnostic['severity'] = 'error', extra: Partial<Diagnostic> = {}): Diagnostic {
  return { id: `v:${i}`, severity, code: `code-${i}`, message: `problem ${i}`, source: 'validator', ...extra };
}

function compileText(extra: Partial<Parameters<typeof compileInstructions>[0]> = {}, url = 'http://127.0.0.1:4747/'): string {
  return compileInstructions(
    { compileId: ID, graph: 'synth/voice', paths: compilePaths(ID), diagnostics: [], previewUrl: `/preview/${ID}/`, ...extra },
    { url, root: '/home/artist/my synth' },
  );
}

describe('compile instructions', () => {
  it('names every command of the compile procedure with the concrete id and graph', () => {
    const text = compileText();
    expect(text).toContain(`${CLIENT} compile start ${ID}`);
    expect(text).toContain(`${CLIENT} graph synth/voice --resolved --compile ${ID}`);
    expect(text).toContain(`${CLIENT} compile progress ${ID}`);
    expect(text).toContain(`${CLIENT} compile done ${ID} --summary`);
    expect(text).toContain(`${CLIENT} compile done ${ID} --failed --summary`);
    expect(text).toContain(`${CLIENT} error`);
    expect(text).toContain(`--compile ${ID}`);
    expect(text).toContain(`${CLIENT} wait`);
    expect(text).toContain('process/compile.md');
    expect(text).toContain('process/review.md');
  });

  it('leaves the app layout and language to process/compile.md (no hard-coded module extension)', () => {
    // the spec moved generated apps from JavaScript to TypeScript; the event text must not contradict compile.md
    const text = compileText();
    expect(text).toContain('src/nodes/<graph>/<nodeId>');
    expect(text).not.toMatch(/<nodeId>\.(js|ts)\b/);
    expect(text).toMatch(/type/i); // type / build errors are fixed before compile done
  });

  it('type-checks with tsc before the build, with the command process/compile.md gives (Step 8 before Step 9)', () => {
    const text = compileText();
    const p = compilePaths(ID);
    const tsc = `node agents/compiles/node_modules/typescript/bin/tsc --noEmit -p ${p.app}`;
    expect(text).toContain(tsc);
    expect(text.indexOf(tsc)).toBeLessThan(text.indexOf('vite build'));
    const compileMd = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../templates/project/process/compile.md'), 'utf8');
    expect(compileMd).toContain(tsc.replace(ID, '<id>'));
    expect(compileMd.indexOf('### Step 8 — Type-check')).toBeLessThan(compileMd.indexOf('### Step 9 — Build'));
  });

  it('names the compile paths', () => {
    const text = compileText();
    const p = compilePaths(ID);
    for (const rel of [p.input, p.app, p.build, p.plan, p.log]) expect(text).toContain(rel);
    expect(text).toContain(`${p.build}/index.html`);
  });

  it('includes the absolute preview URL and the latest URL', () => {
    const text = compileText();
    expect(text).toContain(`http://127.0.0.1:4747/preview/${ID}/`);
    expect(text).toContain('http://127.0.0.1:4747/preview/latest/');
  });

  it('uses the preview origin (previewBaseUrl) for the preview URLs when given', () => {
    const text = compileInstructions(
      { compileId: ID, graph: 'main', paths: compilePaths(ID), diagnostics: [], previewUrl: `/preview/${ID}/` },
      { url: 'http://127.0.0.1:4747/', previewBaseUrl: 'http://127.0.0.1:4748/preview/', root: '/r' },
    );
    expect(text).toContain(`http://127.0.0.1:4748/preview/${ID}/`);
    expect(text).toContain('http://127.0.0.1:4748/preview/latest/');
    expect(text).not.toContain('http://127.0.0.1:4747/preview/');
  });

  it('falls back to the relative preview path without a base url', () => {
    const text = compileInstructions({ compileId: ID, graph: 'main', paths: compilePaths(ID), diagnostics: [], previewUrl: `/preview/${ID}/` });
    expect(text).toContain(`/preview/${ID}/`);
  });

  it('says there is no previous compile, or gives the reuse hint with its paths', () => {
    expect(compileText()).toMatch(/no previous successful compile/i);
    const text = compileText({ previous: PREV });
    expect(text).toContain(PREV);
    expect(text).toContain(compilePaths(PREV).input);
    expect(text).toContain(`${compilePaths(PREV).app}/src/nodes`);
    expect(text).toMatch(/reuse|copy/i);
  });

  it('a pre-seeded app (seededFrom): update it in place — keep, rewrite, delete stale, refresh the template only on a version change', () => {
    const text = compileText({ previous: PREV, seededFrom: PREV });
    expect(text).toMatch(/pre-seeded/);
    expect(text).toContain(`copied the app of compile ${PREV} into ${compilePaths(ID).app}/`);
    expect(text).toContain(`${compilePaths(PREV).input}/ against ${compilePaths(ID).input}/`);
    expect(text).toMatch(/KEEP the modules of unchanged nodes where they are/);
    expect(text).toMatch(/delete the modules and wiring files of nodes and graphs that no longer exist/);
    expect(text).toContain('HLG_RUNTIME_VERSION');
    expect(text).toContain(`Write ${compilePaths(ID).plan} fresh`);
    expect(text).toMatch(/Do not copy the template over it/);
    expect(text).toMatch(/6\. Update the Vite app/);
    expect(text).not.toMatch(/6\. Generate the Vite app/);
    // not seeded (no app to copy, or the copy failed): the template is copied as before
    const unseeded = compileText({ previous: PREV });
    expect(unseeded).not.toMatch(/pre-seeded/);
    expect(unseeded).toMatch(/6\. Generate the Vite app in .* from process\/templates\/vite-app/);
    expect(unseeded).toContain(`${compilePaths(PREV).app}/src/nodes`);
  });

  it('lists validator problems (errors first) or says there are none', () => {
    expect(compileText()).toMatch(/no problems/i);
    const text = compileText({ diagnostics: [diag(1, 'warning'), diag(2, 'error', { graph: 'main', node: 'osc1' })] });
    const errorAt = text.indexOf('problem 2');
    const warnAt = text.indexOf('problem 1');
    expect(errorAt).toBeGreaterThan(-1);
    expect(warnAt).toBeGreaterThan(errorAt);
    expect(text).toMatch(/1 error/);
    expect(text).toMatch(/1 warning/);
  });

  it('caps the problem list at 30 lines and says how many more there are', () => {
    const diagnostics = Array.from({ length: 45 }, (_, i) => diag(i));
    const text = compileText({ diagnostics });
    expect(text).toContain('problem 29');
    expect(text).not.toContain('problem 30\n');
    expect(text).not.toMatch(/problem 44\b/);
    expect(text).toContain('…and 15 more');
    // the full list is the snapshot's: in the event itself — `validate` would check the files on disk instead
    expect(text).toContain('"diagnostics" field');
    expect(text).not.toContain(`${CLIENT} validate --graph`);
  });
});

describe('compile instructions: attachments (M3, spec §12)', () => {
  const withAttachments = (attachments: { reference: number; embed: number }) =>
    compileInstructions({ compileId: ID, graph: 'main', paths: compilePaths(ID), diagnostics: [], previewUrl: `/preview/${ID}/` }, { url: 'http://127.0.0.1:4747/', attachments });

  it('says nothing about attachments when the snapshot has none', () => {
    expect(compileText()).not.toMatch(/attachment/i);
    expect(withAttachments({ reference: 0, embed: 0 })).not.toMatch(/attachment/i);
  });

  it('references: where they are, open every image / sketch, never ship them', () => {
    const text = withAttachments({ reference: 2, embed: 0 });
    expect(text).toContain('2 reference attachments');
    expect(text).toContain(`${compilePaths(ID).input}/assets/`);
    expect(text).toMatch(/open every reference image/i);
    expect(text).toMatch(/never copy.*reference/i);
    expect(text).not.toContain('ctx.attachment');
  });

  it('embeds: copied to app/public/assets/<nodeId>/<file name>, read with ctx.attachment(name)', () => {
    const text = withAttachments({ reference: 0, embed: 1 });
    expect(text).toContain('1 embedded attachment');
    expect(text).toContain(`${compilePaths(ID).app}/public/assets/<nodeId>/<file name>`);
    expect(text).toContain("ctx.attachment('<name>')");
    expect(text).toContain('process/compile.md');
  });

  it('both kinds', () => {
    const text = withAttachments({ reference: 1, embed: 3 });
    expect(text).toContain('1 reference attachment and 3 embedded attachments');
  });
});

describe('formatDiagnostic', () => {
  it('shows severity, code, location and message', () => {
    const line = formatDiagnostic(diag(1, 'error', { graph: 'main', node: 'osc1', port: { side: 'input', index: 0, name: 'frequency' }, file: 'graphs/main.yml', line: 12 }));
    expect(line).toContain('error');
    expect(line).toContain('code-1');
    expect(line).toContain('main');
    expect(line).toContain('osc1');
    expect(line).toContain('frequency');
    expect(line).toContain('graphs/main.yml:12');
    expect(line).toContain('problem 1');
    expect(line).not.toContain('\n');
  });

  it('flattens multi-line messages and handles node types / unnamed ports', () => {
    const line = formatDiagnostic(diag(2, 'warning', { message: 'a\nb', nodeType: 'audio/dac', port: { side: 'output', index: 3 } }));
    expect(line).not.toContain('\n');
    expect(line).toContain('audio/dac');
    expect(line).toContain('#3');
  });

  it('formatDiagnosticList respects a custom maximum', () => {
    const lines = formatDiagnosticList([diag(1), diag(2), diag(3)], 2);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('…and 1 more');
    expect(formatDiagnosticList([], 5)).toEqual([]);
  });
});

describe('message instructions', () => {
  it('quotes the text and names reply / edit / wait commands', () => {
    const text = messageInstructions({ text: 'make it pink ✨' });
    expect(text).toContain('make it pink ✨');
    expect(text).toContain(`${CLIENT} notify`);
    expect(text).toContain(`${CLIENT} dialog`);
    expect(text).toContain(`${CLIENT} ask`);
    expect(text).toContain(`${CLIENT} validate`);
    expect(text).toContain(`${CLIENT} wait`);
    expect(text).toMatch(/status agent/);
  });

  it('names the context graph, nodes and node type with their files', () => {
    const text = messageInstructions(
      { text: 'x', context: { graph: 'synth/voice', nodes: ['osc1', 'env'], nodeType: 'audio/dac' } },
      { files: { graph: 'graphs/synth/voice.yaml', nodeType: 'nodes/audio/dac.yaml' } },
    );
    expect(text).toContain('synth/voice');
    expect(text).toContain('graphs/synth/voice.yaml');
    expect(text).toContain('osc1, env');
    expect(text).toContain('nodes/audio/dac.yaml');
  });
});

describe('other event instructions', () => {
  it('answer: names the dialog, the chosen action and the text', () => {
    const text = answerInstructions({ dialogId: 'd-1', title: 'Pick a colour', action: 'Blue', text: 'navy please' });
    expect(text).toContain('Pick a colour');
    expect(text).toContain('Blue');
    expect(text).toContain('navy please');
    expect(text).toContain('d-1');
    expect(text).toContain(`${CLIENT} wait`);
  });

  it('cancel: stop, do not call compile done, then wait', () => {
    const text = cancelInstructions(ID);
    expect(text).toContain(ID);
    expect(text).toMatch(/do not call .*compile done/i);
    expect(text).toContain(`${CLIENT} wait`);
    expect(text).toContain('--state idle');
  });

  it('timeout: call wait again immediately', () => {
    expect(timeoutInstructions()).toContain(`${CLIENT} wait`);
    expect(timeoutInstructions()).toMatch(/again/);
  });

  it('(M5) timeout is agent-aware: Claude Code keeps the 600000 ms Bash timeout, Codex waits with --timeout 280, anyone else the way they waited before', () => {
    const claude = timeoutInstructions('Claude Code');
    expect(claude).toContain(`${CLIENT} wait`);
    expect(claude).toContain('600000');
    expect(claude).not.toMatch(/--timeout 280/);
    const codex = timeoutInstructions('Codex');
    expect(codex).toContain(`${CLIENT} wait --timeout 280`);
    expect(codex).not.toContain('600000'); // AGENTS.md §12: Codex never gets a 10-minute tool call
    expect(codex).toMatch(/session/i); // keep polling a running session, never a second wait
    for (const other of [undefined, '', 'Aider', 'my bot']) {
      const text = timeoutInstructions(other);
      expect(text, String(other)).toContain(`${CLIENT} wait`);
      expect(text, String(other)).not.toContain('600000'); // an unknown agent is not told Claude's rule as THE rule
      expect(text, String(other)).toMatch(/same (way|timeout)/i);
    }
  });

  it('shutdown: stop the loop and tell the user how to restart', () => {
    const text = shutdownInstructions({ root: '/home/artist/my synth' });
    expect(text).toMatch(/stop/i);
    expect(text).toMatch(/do not call .*wait/i);
    expect(text).toContain("halugraph '/home/artist/my synth'");
    expect(shutdownInstructions()).toContain('halugraph');
  });
});

describe('hello instructions', () => {
  const project: ProjectInfo = {
    root: '/home/artist/synth',
    hlg: { halugraph: '0.1.0', name: 'space-synth', description: 'A synth', main: 'main' },
    version: '0.1.0',
    url: 'http://127.0.0.1:4747/',
    previewBaseUrl: 'http://127.0.0.1:4747/preview/',
    socket: null,
    pid: 1,
  };

  it('explains the loop with concrete commands', () => {
    const text = helloInstructions({ project, pendingEvents: 0 });
    expect(text).toContain('space-synth');
    expect(text).toContain('AGENTS.md');
    expect(text).toContain(`${CLIENT} wait`);
    expect(text).toContain(`${CLIENT} status agent`);
    expect(text).toMatch(/no events/i);
  });

  it('(M5) agentFamily: the hello name tells Claude Code from Codex (AGENTS.md §1 / §12 names), anything else is unknown', () => {
    expect(agentFamily('Claude Code')).toBe('claude');
    expect(agentFamily('claude')).toBe('claude');
    expect(agentFamily('Claude ✨')).toBe('claude');
    expect(agentFamily('Codex')).toBe('codex');
    expect(agentFamily('  codex-cli 0.159 ')).toBe('codex');
    expect(agentFamily('OpenAI Codex')).toBe('codex');
    for (const other of [undefined, '', '   ', 'test', 'Aider', 'Claudette', 'codexy']) expect(agentFamily(other), String(other)).toBe('unknown');
  });

  it('(M5) Claude Code: wait with the Bash tool timeout 600000 ms; nothing about Codex', () => {
    const text = helloInstructions({ project, pendingEvents: 0, agentName: 'Claude Code' });
    expect(text).toContain(`${CLIENT} wait   (Bash tool timeout 600000 ms)`);
    expect(text).not.toMatch(/codex|--timeout 280/i);
  });

  it('(M5) Codex: wait --timeout 280 and keep polling the running session (AGENTS.md §12) — never the 600000 ms rule', () => {
    const text = helloInstructions({ project, pendingEvents: 2, agentName: 'Codex' });
    expect(text).toContain(`${CLIENT} wait --timeout 280`);
    expect(text).toContain('Process running with session ID');
    expect(text).toMatch(/never start a second wait/i);
    expect(text).toContain('AGENTS.md §12');
    expect(text).not.toContain('600000');
    expect(text).toContain('2 events');
  });

  it('(M5) an agent without a known name gets both rules, each named for its agent, so neither contradicts AGENTS.md', () => {
    for (const agentName of [undefined, 'test', '']) {
      const text = helloInstructions({ project, pendingEvents: 0, agentName });
      expect(text).toContain(`${CLIENT} wait`);
      expect(text).toMatch(/Claude Code[^\n]*600000/);
      expect(text).toMatch(/Codex[^\n]*--timeout 280/);
    }
  });

  it('mentions pending events and open dialogs', () => {
    const text = helloInstructions({ project, pendingEvents: 3, openDialogs: 2 });
    expect(text).toContain('3 events');
    expect(text).toContain('2 open dialogs');
    expect(helloInstructions({ project, pendingEvents: 1, openDialogs: 1 })).toContain('1 event ');
  });
});

describe('(M5) agent-aware instructions reach the agent (server wiring)', () => {
  it('the bridge\'s timeout event follows the name of the last hello', async () => {
    const b = new AgentBridge();
    try {
      expect((await b.wait(0).promise).instructions).not.toContain('600000');
      b.hello('Codex');
      expect((await b.wait(0).promise).instructions).toContain(`${CLIENT} wait --timeout 280`);
      b.hello('Claude Code');
      expect((await b.wait(0).promise).instructions).toContain('600000');
    } finally {
      b.dispose();
    }
  });

  it('POST /api/agent/hello answers with the instructions for the name it was given (a blank name keeps the previous one)', async () => {
    const base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-instr-')));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
    await fsp.writeFile(env.GIT_CONFIG_GLOBAL, '');
    const saved = process.env.HALUGRAPH_HOME;
    process.env.HALUGRAPH_HOME = path.join(base, 'home');
    const s = await startServer({ root: path.join(base, 'proj ✨'), port: 0, uiDir: null, open: false, git: { env }, terminal: { enabled: false } });
    try {
      const hello = async (body: object) =>
        ((await (await fetch(`${s.url}api/agent/hello`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-halugraph-client': 'agent' }, body: JSON.stringify(body) })).json()) as { instructions: string }).instructions;
      expect(await hello({})).toMatch(/Claude Code[^\n]*600000/);
      const codex = await hello({ name: 'Codex' });
      expect(codex).toContain(`${CLIENT} wait --timeout 280`);
      expect(codex).not.toContain('600000');
      expect(await hello({})).toContain(`${CLIENT} wait --timeout 280`); // still Codex
      expect(await hello({ name: 'Claude Code' })).toContain(`${CLIENT} wait   (Bash tool timeout 600000 ms)`);
    } finally {
      await s.close();
      if (saved === undefined) delete process.env.HALUGRAPH_HOME;
      else process.env.HALUGRAPH_HOME = saved;
      await removeTree(base);
    }
  }, 30_000);
});

/** Every `tool {json}` / bare tool call named in an MCP text, with its parsed arguments. */
function mcpCallsIn(text: string): { tool: string; args: Record<string, unknown> }[] {
  return [...text.matchAll(/\b([a-z]+(?:_[a-z]+)*) (\{"[^{}\n]*\})/g)].map((m) => ({ tool: m[1], args: JSON.parse(m[2]) as Record<string, unknown> }));
}

describe('(M6) the mcp dialect: the same steps, named as MCP tool calls', () => {
  const project: ProjectInfo = { root: '/home/artist/my synth', hlg: { name: 'Synth ✨' } as ProjectInfo['hlg'], version: '1.2.3', url: 'http://127.0.0.1:4747/', previewBaseUrl: 'http://127.0.0.1:4748/preview/', socket: null, pid: 1 };
  const mcpText = (extra: Partial<Parameters<typeof compileInstructions>[0]> = {}, attachments?: { reference: number; embed: number }) =>
    compileInstructions(
      { compileId: ID, graph: 'synth/voice', paths: compilePaths(ID), diagnostics: [diag(1)], previewUrl: `/preview/${ID}/`, ...extra },
      { url: 'http://127.0.0.1:4747/', root: '/r', attachments, dialect: 'mcp' },
    );
  const all = (): string[] => [
    mcpText(),
    mcpText({ previous: PREV }),
    mcpText({ previous: PREV, seededFrom: PREV }, { reference: 2, embed: 1 }),
    messageInstructions({ text: 'louder\nplease', context: { graph: 'main', nodes: ['a'] } }, { dialect: 'mcp', files: { graph: 'graphs/main.yml' } }),
    answerInstructions({ dialogId: 'dlg-1', title: 'Q', action: 'Yes', text: 'ok' }, { dialect: 'mcp' }),
    cancelInstructions(ID, { dialect: 'mcp' }),
    timeoutInstructions('Claude Code', { dialect: 'mcp' }),
    timeoutInstructions('Codex', { dialect: 'mcp' }),
    shutdownInstructions({ root: '/r', dialect: 'mcp' }),
    helloInstructions({ project, pendingEvents: 2, openDialogs: 1, agentName: 'Codex', dialect: 'mcp' }),
    helloInstructions({ project, pendingEvents: 0, dialect: 'mcp' }),
    mcpServerInstructions({ projectName: 'Synth ✨' }),
  ];

  it('mcpCall: the tool name and its JSON arguments (just the name without arguments)', () => {
    expect(mcpCall('compile_start', { id: 'x"y' })).toBe('compile_start {"id":"x\\"y"}');
    expect(mcpCall('wait_for_event')).toBe('wait_for_event');
    expect(mcpCall('list_events', {})).toBe('list_events');
  });

  it('never names a client command (except the note that maps process/*.md onto the tools)', () => {
    for (const text of all()) {
      const rest = text.split(MCP_PROCESS_NOTE).join('');
      expect(rest, text).not.toContain(CLIENT);
      expect(rest).not.toMatch(/--(state|compile|summary|failed|timeout|progress|resolved)\b/);
    }
  });

  it('the compile text: every step with the concrete id as JSON arguments, the note first, the same step numbers as the CLI text', () => {
    const text = mcpText();
    expect(text.split('\n')[1]).toBe(MCP_PROCESS_NOTE);
    const calls = mcpCallsIn(text);
    expect(calls).toContainEqual({ tool: 'compile_start', args: { id: ID } });
    expect(calls).toContainEqual({ tool: 'set_status', args: { key: 'agent', text: 'Compiling synth/voice', state: 'busy' } });
    expect(calls).toContainEqual({ tool: 'get_graph', args: { name: 'synth/voice', resolved: true, compile_id: ID } });
    expect(calls).toContainEqual({ tool: 'report_error', args: { message: '<what is wrong>', compile_id: ID, graph: '<graph>', node: '<nodeId>' } });
    expect(calls).toContainEqual({ tool: 'compile_progress', args: { id: ID, text: 'Generating modules', progress: 0.5 } });
    expect(calls).toContainEqual({ tool: 'compile_done', args: { id: ID, summary: '<one line: what you built>' } });
    expect(calls).toContainEqual({ tool: 'compile_done', args: { id: ID, failed: true, summary: '<why>' } });
    expect(calls).toContainEqual({ tool: 'set_status', args: { key: 'agent', text: 'Ready', state: 'idle' } });
    expect(text).toContain('call wait_for_event again');
    expect(text).toContain(`If list_events shows a cancel event for ${ID}, stop immediately and do not call compile_done.`);
    const steps = (t: string) => t.split('\n').filter((l) => /^\d+\. /.test(l)).map((l) => l.split('.')[0]);
    expect(steps(text)).toEqual(steps(compileInstructions({ compileId: ID, graph: 'synth/voice', paths: compilePaths(ID), diagnostics: [diag(1)], previewUrl: `/preview/${ID}/` })));
  });

  it('references are looked at with get_attachment (PDFs with the file viewer); embeds are copied as before', () => {
    const text = mcpText({}, { reference: 1, embed: 1 });
    expect(mcpCallsIn(text)).toContainEqual({ tool: 'get_attachment', args: { file: '<its file>', compile_id: ID } });
    expect(text).toContain('PDFs');
    expect(text).toContain(`${compilePaths(ID).app}/public/assets/<nodeId>/<file name>`);
  });

  it('message / answer / cancel / timeout / shutdown / hello in the mcp dialect', () => {
    const message = messageInstructions({ text: 'x' }, { dialect: 'mcp' });
    expect(mcpCallsIn(message).map((c) => c.tool)).toEqual(['set_status', 'ask_user', 'notify', 'show_dialog', 'set_status']);
    expect(message).toContain('check with validate.');
    expect(message).toContain('(add "choices": ["<label>", …] for buttons)');
    expect(answerInstructions({ dialogId: 'd', title: 't', action: 'a' }, { dialect: 'mcp' })).toContain('ask_user / show_dialog call had stopped waiting');
    const cancel = cancelInstructions(ID, { dialect: 'mcp' });
    expect(cancel).toContain('Do not call compile_done for it');
    expect(cancel).toContain('via list_events');
    // the server caps the wait per client: no agent-specific waiting rules
    expect(timeoutInstructions('Codex', { dialect: 'mcp' })).toBe(timeoutInstructions('Claude Code', { dialect: 'mcp' }));
    expect(timeoutInstructions(undefined, { dialect: 'mcp' })).toMatch(/^Nothing happened\. Call wait_for_event again right now/);
    expect(shutdownInstructions({ dialect: 'mcp' })).toContain('do not call wait_for_event again');
    const hello = helloInstructions({ project, pendingEvents: 1, openDialogs: 2, agentName: 'Codex', dialect: 'mcp' });
    expect(hello).toContain('2. wait_for_event');
    expect(hello).toContain('call wait_for_event now to get the oldest');
    expect(hello).toContain('dialog_cancel {"id":"<id>"} withdraws one');
    expect(hello).not.toContain('280');
    expect(hello).not.toContain('600000');
  });

  it('the MCP server instructions: the loop in under 1 KB, naming hello and wait_for_event', () => {
    const text = mcpServerInstructions({ projectName: 'Synth ✨' });
    expect(Buffer.byteLength(text)).toBeLessThan(1024);
    expect(text).toContain('"Synth ✨"');
    expect(text).toMatch(/hello first.*wait_for_event/s);
    expect(text).toContain('Never run two wait_for_event calls at once');
  });

  it('the cli dialect is the default and unchanged', () => {
    const t = (d?: 'cli') => compileInstructions({ compileId: ID, graph: 'g', paths: compilePaths(ID), diagnostics: [], previewUrl: '/p/' }, { dialect: d });
    expect(t('cli')).toBe(t());
    expect(cancelInstructions(ID, { dialect: 'cli' })).toBe(cancelInstructions(ID));
    expect(timeoutInstructions('Codex', { dialect: 'cli' })).toBe(timeoutInstructions('Codex'));
  });
});
