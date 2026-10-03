import type { AgentCli, AgentCliInfo, AgentPresence, TerminalInfo } from '../../shared/types';
import { makeRng } from '../../shared/testHelpers';
import {
  quickStartBlocker,
  AGENT_CLIS,
  AGENT_FILES_HIDE,
  AGENT_FILES_TUTORIAL,
  agentFilesNote,
  agentFilesNoteText,
  parseAgentFiles,
  AGENT_LABEL,
  CHOICE_LABEL,
  CHOICE_LIMIT,
  LAUNCHER_CHOICES,
  OPENCODE_MODEL_NOTE,
  OPENCODE_TYPE_PROMPT,
  LAUNCHER_KEY,
  LAUNCH_OPEN_TIMEOUT_MS,
  LAUNCH_SETTLE_MS,
  LAUNCH_SLOW_HELLO_MS,
  agentTerminals,
  autoChoice,
  cliStatus,
  installCommand,
  launchPhase,
  loadChoice,
  offeredChoices,
  outdatedSentence,
  parseAgentsAvailable,
  saveChoice,
  terminalsOf,
  type LaunchPending,
  type StorageLike,
} from './model';

function memStorage(init: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...init };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    },
  };
}

const cli = (id: AgentCli, patch: Partial<AgentCliInfo> = {}): AgentCliInfo => ({ id, found: true, version: '1.0.0', path: `/usr/bin/${id}`, ...patch });
const term = (id: string, patch: Partial<TerminalInfo> = {}): TerminalInfo => ({
  id,
  title: id,
  kind: 'agent',
  agent: 'claude',
  shell: 'default',
  cols: 80,
  rows: 24,
  running: true,
  createdAt: '2026-09-30T12:00:00.000Z',
  ...patch,
});
const none: AgentPresence = { connected: false, waiting: false };
const connected: AgentPresence = { connected: true, waiting: true, name: 'claude' };

describe('terminalsOf', () => {
  it('available only when the server says so', () => {
    expect(terminalsOf({ terminal: { available: true, backend: '@lydell/node-pty' } })).toEqual({ available: true });
  });
  it('unavailable with the server reason', () => {
    expect(terminalsOf({ terminal: { available: false, reason: '--no-terminal was given' } })).toEqual({ available: false, reason: '--no-terminal was given' });
  });
  it('unavailable with a generic reason when the server gives none or predates terminals', () => {
    expect(terminalsOf({ terminal: { available: false } }).reason).toMatch(/cannot open terminals/);
    expect(terminalsOf({}).available).toBe(false);
    expect(terminalsOf(undefined).available).toBe(false);
    expect(terminalsOf(null).reason).toMatch(/cannot open terminals/);
  });
  it('a blank reason counts as none', () => {
    expect(terminalsOf({ terminal: { available: false, reason: '   ' } }).reason).toMatch(/cannot open terminals/);
  });
});

describe('cliStatus', () => {
  it('checking while nothing is known', () => {
    expect(cliStatus(undefined, true)).toBe('checking');
  });
  it('unknown when the check failed (not loading, no info)', () => {
    expect(cliStatus(undefined, false)).toBe('unknown');
  });
  it('ready / missing / outdated', () => {
    expect(cliStatus(cli('claude'), false)).toBe('ready');
    expect(cliStatus(cli('claude', { found: false }), false)).toBe('missing');
    expect(cliStatus(cli('codex', { outdated: true, version: '0.1.2504251709' }), false)).toBe('outdated');
  });
  it('known info wins over a refresh in flight (no flicker to "checking")', () => {
    expect(cliStatus(cli('claude'), true)).toBe('ready');
  });
  it('not found beats outdated', () => {
    expect(cliStatus(cli('codex', { found: false, outdated: true }), false)).toBe('missing');
  });
});

describe('installCommand', () => {
  it('npm installs (halugraph runs on Node, so npm is always there)', () => {
    expect(installCommand('claude', 'missing')).toBe('npm install -g @anthropic-ai/claude-code');
    expect(installCommand('codex', 'missing')).toBe('npm i -g @openai/codex@latest');
  });
  it('the outdated Codex update command of spec §11', () => {
    expect(installCommand('codex', 'outdated')).toBe('npm i -g @openai/codex@latest');
  });
  it('an outdated Claude Code updates the same way', () => {
    expect(installCommand('claude', 'outdated')).toBe('npm install -g @anthropic-ai/claude-code@latest');
  });
  it('(OpenCode) one npm command for missing and outdated: npm runs its install script (spec §11.6)', () => {
    expect(installCommand('opencode', 'missing')).toBe('npm i -g opencode-ai@latest');
    expect(installCommand('opencode', 'outdated')).toBe('npm i -g opencode-ai@latest');
  });
});

describe('outdatedSentence (per agent, spec §11.6 Launcher UI)', () => {
  it('Codex: the old 2025 Codex', () => {
    expect(outdatedSentence('codex', '0.1.2504251709')).toBe('This is the old 2025 Codex (0.1.2504251709): it cannot follow AGENTS.md. Update it in a terminal:');
    expect(outdatedSentence('codex')).toBe('This is the old 2025 Codex: it cannot follow AGENTS.md. Update it in a terminal:');
  });
  it('(OpenCode) an old or different program, or a broken install', () => {
    expect(outdatedSentence('opencode', '0.0.55')).toBe(
      'This `opencode` (0.0.55) is an old or different program, or its installation did not finish: halugraph cannot use it. Install OpenCode again in a terminal:',
    );
    expect(outdatedSentence('opencode')).toBe(
      'This `opencode` is an old or different program, or its installation did not finish: halugraph cannot use it. Install OpenCode again in a terminal:',
    );
  });
  it('Claude Code: never the Codex sentence', () => {
    expect(outdatedSentence('claude', '0.2.0')).not.toMatch(/Codex/);
    expect(outdatedSentence('claude', '0.2.0')).toContain('Claude Code (0.2.0)');
  });
  it('a blank version reads like none', () => {
    expect(outdatedSentence('opencode', '  ')).toBe(outdatedSentence('opencode'));
  });
});

describe('(OpenCode) the texts of the model note and the type-the-prompt progress (spec "Constants and texts")', () => {
  it('the model note: before the first start, /connect, no first prompt until a model is seen, the free trial model', () => {
    expect(OPENCODE_MODEL_NOTE).toBe(
      '**Before the first start:** OpenCode asks no question, but it needs a model. Set one up once: type /connect in OpenCode, or run `opencode auth login` in a terminal tab. Until halugraph sees one, it starts OpenCode without the first prompt. Without a model of yours, OpenCode quietly uses a free trial model of OpenCode Zen, whose makers say they use this time to collect feedback and improve the model.',
    );
  });
  it('the type-the-prompt progress', () => {
    expect(OPENCODE_TYPE_PROMPT).toBe('OpenCode started without the first prompt. Set up a model in it (type /connect), then type:');
  });
});

describe('parseAgentsAvailable', () => {
  it('keeps well-formed entries in claude, codex order', () => {
    const r = parseAgentsAvailable({ agents: [cli('codex', { outdated: true, hint: 'update' }), cli('claude')] });
    expect(r.map((a) => a.id)).toEqual(['claude', 'codex']);
    expect(r[1]).toMatchObject({ outdated: true, hint: 'update', found: true });
  });
  it('drops unknown ids, duplicates and malformed entries', () => {
    const r = parseAgentsAvailable({ agents: [cli('claude'), cli('claude', { found: false }), { id: 'gemini', found: true }, null, 7, { id: 'codex' }, { id: 'codex', found: 'yes' }] });
    expect(r).toEqual([cli('claude')]);
  });
  it('drops non-string optional fields instead of trusting them', () => {
    const [a] = parseAgentsAvailable({ agents: [{ id: 'claude', found: true, version: 3, path: {}, hint: ['x'], outdated: 'no' }] });
    expect(a).toEqual({ id: 'claude', found: true });
  });
  it('(OpenCode) keeps opencode in claude, codex, opencode order, with firstPrompt', () => {
    const r = parseAgentsAvailable({ agents: [cli('opencode', { firstPrompt: false, hint: 'no model' }), cli('codex'), cli('claude'), { id: 'foo', found: true }] });
    expect(r.map((a) => a.id)).toEqual(['claude', 'codex', 'opencode']);
    expect(r[2]).toMatchObject({ id: 'opencode', firstPrompt: false, hint: 'no model' });
  });
  it('(OpenCode) firstPrompt is kept only as a boolean', () => {
    const [a, b] = parseAgentsAvailable({ agents: [{ id: 'opencode', found: true, firstPrompt: 'no' }, { id: 'claude', found: true, firstPrompt: true }] });
    expect(a).toEqual({ id: 'claude', found: true, firstPrompt: true });
    expect(b).toEqual({ id: 'opencode', found: true });
  });
  it('drops ids that only look like a CLI (case, prototype names)', () => {
    expect(parseAgentsAvailable({ agents: [{ id: 'OpenCode', found: true }, { id: 'constructor', found: true }, { id: '__proto__', found: true }] })).toEqual([]);
  });
  it('throws on a body that is not the contract', () => {
    for (const bad of [null, 1, 'x', {}, { agents: 'no' }, []]) expect(() => parseAgentsAvailable(bad), JSON.stringify(bad)).toThrow(/agents/);
  });
});

describe('remembered choice (per project root)', () => {
  it('round-trips per root, and roots do not leak into each other', () => {
    const s = memStorage();
    saveChoice('/home/ada/synth', 'codex', s);
    saveChoice('C:\\Users\\Ada\\my synth', 'manual', s);
    expect(loadChoice('/home/ada/synth', s)).toBe('codex');
    expect(loadChoice('C:\\Users\\Ada\\my synth', s)).toBe('manual');
    expect(loadChoice('/home/ada/other', s)).toBeNull();
  });
  it('unicode and odd roots are keys like any other (no prototype pollution, integer-like keys)', () => {
    const s = memStorage();
    for (const root of ['/tmp/σύνθ 🎹', '__proto__', 'constructor', '123', '']) saveChoice(root, 'claude', s);
    expect(loadChoice('/tmp/σύνθ 🎹', s)).toBe('claude');
    expect(loadChoice('__proto__', s)).toBe('claude');
    expect(loadChoice('toString', s)).toBeNull();
    expect(({} as Record<string, unknown>).claude).toBeUndefined();
  });
  it('(OpenCode) remembers OpenCode', () => {
    const s = memStorage();
    saveChoice('/home/ada/synth', 'opencode', s);
    expect(loadChoice('/home/ada/synth', s)).toBe('opencode');
  });
  it('no root → nothing remembered, nothing written', () => {
    const s = memStorage();
    saveChoice(undefined, 'codex', s);
    expect(s.data).toEqual({});
    expect(loadChoice(undefined, s)).toBeNull();
  });
  it('the newest choice wins and moves to the end', () => {
    const s = memStorage();
    saveChoice('/a', 'claude', s);
    saveChoice('/b', 'codex', s);
    saveChoice('/a', 'manual', s);
    expect(JSON.parse(s.data[LAUNCHER_KEY]).projects).toEqual([
      ['/b', 'codex'],
      ['/a', 'manual'],
    ]);
  });
  it(`keeps at most ${CHOICE_LIMIT} projects (the oldest go)`, () => {
    const s = memStorage();
    for (let i = 0; i < CHOICE_LIMIT + 5; i++) saveChoice(`/p${i}`, 'codex', s);
    expect(JSON.parse(s.data[LAUNCHER_KEY]).projects).toHaveLength(CHOICE_LIMIT);
    expect(loadChoice('/p0', s)).toBeNull();
    expect(loadChoice(`/p${CHOICE_LIMIT + 4}`, s)).toBe('codex');
  });
  it('malformed storage reads as nothing and is repaired by the next save', () => {
    for (const raw of ['{', 'null', '42', '{"projects":{}}', '{"projects":[["/a"],["/b","gemini"],[1,"codex"]]}']) {
      const s = memStorage({ [LAUNCHER_KEY]: raw });
      expect(loadChoice('/a', s), raw).toBeNull();
      expect(loadChoice('/b', s), raw).toBeNull();
      saveChoice('/a', 'codex', s);
      expect(loadChoice('/a', s), raw).toBe('codex');
    }
  });
  it('storage that throws (private mode, quota) never breaks the launcher', () => {
    const throwing: StorageLike = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(loadChoice('/a', throwing)).toBeNull();
    expect(() => saveChoice('/a', 'codex', throwing)).not.toThrow();
  });
  it('random save/load sequences behave like a bounded LRU map (seeded)', () => {
    const seed = 0x5eed1;
    const rng = makeRng(seed);
    const s = memStorage();
    const model = new Map<string, string>();
    const choices = ['claude', 'codex', 'opencode', 'manual'] as const;
    for (let i = 0; i < 400; i++) {
      const root = `/r${rng.int(70)}`;
      if (rng.next() < 0.6) {
        const c = rng.pick(choices);
        saveChoice(root, c, s);
        model.delete(root);
        model.set(root, c);
        while (model.size > CHOICE_LIMIT) model.delete(model.keys().next().value as string);
      }
      expect(loadChoice(root, s), `seed ${seed} step ${i}`).toBe(model.get(root) ?? null);
    }
  });
});

describe('autoChoice (what is selected before the user picks)', () => {
  it('manual when terminals are unavailable, whatever was remembered', () => {
    expect(autoChoice('codex', [cli('claude'), cli('codex')], false)).toBe('manual');
  });
  it('the remembered choice, even when that CLI is missing now (its install hint shows)', () => {
    expect(autoChoice('codex', [cli('claude'), cli('codex', { found: false })], true)).toBe('codex');
    expect(autoChoice('manual', [cli('claude')], true)).toBe('manual');
  });
  it('else the first ready CLI: Claude Code, then Codex', () => {
    expect(autoChoice(null, [cli('claude'), cli('codex')], true)).toBe('claude');
    expect(autoChoice(null, [cli('claude', { found: false }), cli('codex')], true)).toBe('codex');
    expect(autoChoice(null, [cli('claude', { found: false }), cli('codex', { outdated: true })], true)).toBe('claude');
  });
  it('Claude Code while the check runs or failed (the most common agent)', () => {
    expect(autoChoice(null, null, true)).toBe('claude');
    expect(autoChoice(null, [], true)).toBe('claude');
  });
  it('(OpenCode) the first ready of Claude Code, Codex, OpenCode — only OpenCode ready → OpenCode', () => {
    expect(autoChoice(null, [cli('claude', { found: false }), cli('codex', { found: false }), cli('opencode')], true)).toBe('opencode');
    expect(autoChoice(null, [cli('claude', { found: false }), cli('codex'), cli('opencode')], true)).toBe('codex');
    expect(autoChoice(null, [cli('claude'), cli('codex'), cli('opencode')], true)).toBe('claude');
    // an outdated OpenCode is not ready
    expect(autoChoice(null, [cli('claude', { found: false }), cli('codex', { found: false }), cli('opencode', { outdated: true, version: '0.0.55' })], true)).toBe('claude');
    // ready without a model is still ready (it starts without the first prompt)
    expect(autoChoice(null, [cli('claude', { found: false }), cli('opencode', { firstPrompt: false })], true)).toBe('opencode');
  });
  it('(OpenCode) a remembered CLI the server does not list (an older server) falls back to the automatic choice', () => {
    const older = [cli('claude', { found: false }), cli('codex')];
    expect(autoChoice('opencode', older, true)).toBe('codex');
    expect(autoChoice('opencode', [cli('claude'), cli('codex')], true)).toBe('claude');
    // before the list has loaded it stays (the server may know it)
    expect(autoChoice('opencode', null, true)).toBe('opencode');
    // listed but missing: stays, with its install hint (as for the other CLIs)
    expect(autoChoice('opencode', [cli('claude'), cli('codex'), cli('opencode', { found: false })], true)).toBe('opencode');
  });
  it('knows the three CLIs, in the order the launcher lists them', () => {
    expect(AGENT_CLIS).toEqual(['claude', 'codex', 'opencode']);
    expect(LAUNCHER_CHOICES).toEqual(['claude', 'codex', 'opencode', 'manual']);
    expect(AGENT_LABEL).toEqual({ claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' });
    expect(CHOICE_LABEL.opencode).toBe('OpenCode');
  });
});

describe('(OpenCode) offeredChoices — what the launcher lists', () => {
  it('all four before the list has loaded (checking, or the first check failed)', () => {
    expect(offeredChoices(null, false)).toEqual(['claude', 'codex', 'opencode', 'manual']);
  });
  it('after a load: the listed CLIs + Manual — an older server knows no OpenCode', () => {
    expect(offeredChoices([cli('claude'), cli('codex')], true)).toEqual(['claude', 'codex', 'manual']);
    expect(offeredChoices([cli('claude'), cli('codex', { found: false }), cli('opencode', { found: false })], true)).toEqual(['claude', 'codex', 'opencode', 'manual']);
  });
  it('a loaded list says nothing usable (empty): every option, rather than Manual alone', () => {
    expect(offeredChoices([], true)).toEqual(['claude', 'codex', 'opencode', 'manual']);
  });
  it('always in the launcher order, whatever order the list has', () => {
    expect(offeredChoices([cli('opencode'), cli('claude')], true)).toEqual(['claude', 'opencode', 'manual']);
  });
});

describe('agentTerminals', () => {
  it('only agent terminals, running first, newest first', () => {
    const ts = [term('t1', { running: false }), term('t2', { kind: 'shell', agent: undefined }), term('t3'), term('t4', { agent: 'codex' }), term('t5', { running: false })];
    expect(agentTerminals(ts).map((t) => t.id)).toEqual(['t4', 't3', 't5', 't1']);
  });
  it('filters by CLI', () => {
    expect(agentTerminals([term('t1'), term('t2', { agent: 'codex' })], 'codex').map((t) => t.id)).toEqual(['t2']);
  });
  it('no terminals → empty', () => {
    expect(agentTerminals(undefined)).toEqual([]);
    expect(agentTerminals([])).toEqual([]);
  });
});

describe('launchPhase', () => {
  const pending = (patch: Partial<LaunchPending> = {}): LaunchPending => ({ agent: 'claude', startedAt: 1000, knownIds: ['t1'], wasConnected: false, ...patch });

  it('idle without a pending launch', () => {
    expect(launchPhase(null, [], none, 5000)).toEqual({ phase: 'idle' });
  });
  it('opening: the terminal is not there yet (an older agent terminal does not count)', () => {
    expect(launchPhase(pending(), [term('t1')], none, 2000)).toEqual({ phase: 'opening' });
  });
  it('a new terminal for another CLI does not count', () => {
    expect(launchPhase(pending(), [term('t2', { agent: 'codex' })], none, 2000).phase).toBe('opening');
    expect(launchPhase(pending(), [term('t2', { agent: 'opencode' })], none, 2000).phase).toBe('opening');
  });
  it('(OpenCode) follows an OpenCode launch like any other', () => {
    const t2 = term('t2', { agent: 'opencode' });
    expect(launchPhase(pending({ agent: 'opencode', firstPrompt: false }), [t2], none, 2000)).toEqual({ phase: 'starting', terminal: t2, slow: false });
  });
  it('failed when no terminal opened in time', () => {
    expect(launchPhase(pending(), [], none, 1000 + LAUNCH_OPEN_TIMEOUT_MS - 1).phase).toBe('opening');
    expect(launchPhase(pending(), [], none, 1000 + LAUNCH_OPEN_TIMEOUT_MS).phase).toBe('failed');
  });
  it('starting: its terminal runs, no hello yet; slow after a while (trust dialog?)', () => {
    const t2 = term('t2');
    expect(launchPhase(pending(), [term('t1'), t2], none, 2000)).toEqual({ phase: 'starting', terminal: t2, slow: false });
    expect(launchPhase(pending(), [t2], none, 1000 + LAUNCH_SLOW_HELLO_MS)).toEqual({ phase: 'starting', terminal: t2, slow: true });
  });
  it('failed soon after the terminal request ended without a terminal (the request reported why)', () => {
    const p = pending({ requestEndedAt: 3000 });
    expect(launchPhase(p, [], none, 3000 + LAUNCH_SETTLE_MS - 1).phase).toBe('opening');
    expect(launchPhase(p, [], none, 3000 + LAUNCH_SETTLE_MS).phase).toBe('failed');
    // the terminal arrived with a late state broadcast after all: not failed
    expect(launchPhase(p, [term('t2')], none, 3000 + LAUNCH_SETTLE_MS * 5).phase).toBe('starting');
  });
  it('a found terminal never times out as "failed"', () => {
    expect(launchPhase(pending(), [term('t2')], none, 1000 + LAUNCH_OPEN_TIMEOUT_MS * 10).phase).toBe('starting');
  });
  it('connected once the agent says hello', () => {
    const t2 = term('t2');
    expect(launchPhase(pending(), [t2], connected, 2000)).toEqual({ phase: 'connected', terminal: t2 });
  });
  it('connected even before the terminal shows up in the state (hello raced the state broadcast)', () => {
    expect(launchPhase(pending(), [], connected, 2000)).toEqual({ phase: 'connected' });
  });
  it('exited: the terminal ended before the agent said hello', () => {
    const t2 = term('t2', { running: false, exitCode: 127 });
    expect(launchPhase(pending(), [t2], none, 2000)).toEqual({ phase: 'exited', terminal: t2 });
  });
  it('an agent that was already connected does not count as the new one saying hello', () => {
    const t2 = term('t2');
    expect(launchPhase(pending({ wasConnected: true }), [t2], connected, 2000)).toEqual({ phase: 'started', terminal: t2 });
    expect(launchPhase(pending({ wasConnected: true }), [], connected, 2000).phase).toBe('opening');
  });
  it('failed at once when the launch request failed or was refused as busy (no waiting)', () => {
    expect(launchPhase(pending({ failure: 'error', requestEndedAt: 1500 }), [], none, 1500)).toEqual({ phase: 'failed', failure: 'error' });
    expect(launchPhase(pending({ failure: 'busy' }), [], none, 1000)).toEqual({ phase: 'failed', failure: 'busy' });
  });
  it('the launch\'s own terminal (known from the request) wins over other new ones', () => {
    const mine = term('t2');
    const r = launchPhase(pending({ terminalId: 't2' }), [mine, term('t3')], none, 2000);
    expect(r).toEqual({ phase: 'starting', terminal: mine, slow: false });
    // not in the state yet (the broadcast is still on its way): opening, even though another new one is there
    expect(launchPhase(pending({ terminalId: 't9', requestEndedAt: 1100 }), [term('t3')], none, 1100 + LAUNCH_SETTLE_MS - 1).phase).toBe('opening');
  });
  it('its own terminal never showed up / was closed at once → failed ("gone"), not opening forever', () => {
    expect(launchPhase(pending({ terminalId: 't2', requestEndedAt: 1100 }), [], none, 1100 + LAUNCH_SETTLE_MS)).toEqual({ phase: 'failed', failure: 'gone' });
  });
  it('picks the newest new terminal of the CLI when several appeared', () => {
    const r = launchPhase(pending(), [term('t2'), term('t3')], none, 2000);
    expect(r.phase === 'starting' && r.terminal.id).toBe('t3');
  });
});

describe('quickStartBlocker (why one click cannot start the agent)', () => {
  it('names the reason in plain words and points at the Agent panel', () => {
    expect(quickStartBlocker('claude', 'missing', true)).toBe('Claude Code is not installed yet. The Agent panel shows how to install it.');
    expect(quickStartBlocker('codex', 'outdated', true)).toBe('Codex needs an update first. The Agent panel shows how.');
    expect(quickStartBlocker('manual', null, true)).toBe('You chose to start the agent yourself. The Agent panel shows how.');
    expect(quickStartBlocker('claude', 'unknown', true)).toBe('halugraph could not check which agents are installed. The Agent panel has more.');
    expect(quickStartBlocker('claude', 'ready', false)).toBe('halugraph cannot open a terminal here. The Agent panel shows how to start the agent yourself.');
  });
  it('(OpenCode) names OpenCode', () => {
    expect(quickStartBlocker('opencode', 'missing', true)).toBe('OpenCode is not installed yet. The Agent panel shows how to install it.');
    expect(quickStartBlocker('opencode', 'outdated', true)).toBe('OpenCode needs an update first. The Agent panel shows how.');
    expect(quickStartBlocker('opencode', 'ready', true)).toBeNull();
  });
  it('nothing to say when it can start', () => {
    expect(quickStartBlocker('claude', 'ready', true)).toBeNull();
    expect(quickStartBlocker('codex', 'checking', true)).toBeNull();
  });
});

// *(M7, zip; spec §11.6 Imported agent files, §13.15 Agent files)*
describe('imported agent files: the hosted note (spec §11.6)', () => {
  const info = { changed: ['.claude/settings.json', '.mcp.json', 'AGENTS.md', 'tools/cmd/x', 'opencode.json', 'process/a.md'], count: 9, source: 'upload' as const };

  it('parseAgentFiles: the field shape-checked (asAgentFilesInfo); none, malformed or empty → null', () => {
    expect(parseAgentFiles({ agents: [], agentFiles: info })).toEqual(info);
    expect(parseAgentFiles({ agents: [], agentFiles: { changed: [], count: 0, unknown: true } })).toEqual({ changed: [], count: 0, unknown: true });
    expect(parseAgentFiles({ agents: [] })).toBeNull();
    expect(parseAgentFiles({ agents: [], agentFiles: { changed: 'x', count: 1 } })).toBeNull();
    expect(parseAgentFiles({ agents: [], agentFiles: { changed: [], count: 0 } })).toBeNull();
    expect(parseAgentFiles({ agents: [], agentFiles: { changed: ['a'], count: 1, source: 'evil' } })).toEqual({ changed: ['a'], count: 1 });
    expect(parseAgentFiles(null)).toBeNull();
    expect(parseAgentFiles([])).toBeNull();
  });

  it('Claude Code and Codex: where it came from, up to five escaped paths and "and N more", the option to choose only if you trust them', () => {
    expect(agentFilesNoteText('claude', info)).toBe(
      "This project was imported from a .zip with agent files that differ from halugraph's own: `.claude/settings.json`, `.mcp.json`, `AGENTS.md`, `tools/cmd/x`, `opencode.json`, and 4 more. They decide what your agent may run without asking. Choose **Yes, I trust this folder** only if you trust them — for example, because you changed them yourself.",
    );
    expect(agentFilesNoteText('codex', { ...info, source: 'github', changed: ['.codex/config.toml'], count: 1 })).toBe(
      "This project was imported from GitHub with agent files that differ from halugraph's own: `.codex/config.toml`. They decide what your agent may run without asking. Choose **1. Trust and continue** only if you trust them — for example, because you changed them yourself.",
    );
    // never "It is your project"
    for (const cli of AGENT_CLIS) expect(agentFilesNoteText(cli, info)).not.toMatch(/It is your project/i);
  });

  it('OpenCode: it loads them without asking; the model note follows (rendered after it)', () => {
    expect(agentFilesNoteText('opencode', info)).toBe(
      "This project was imported from a .zip with agent files that differ from halugraph's own: `.claude/settings.json`, `.mcp.json`, `AGENTS.md`, `tools/cmd/x`, `opencode.json`, and 4 more. OpenCode loads them as it starts, without asking, and they decide what it may run. Start it only if you trust them — for example, because you changed them yourself.",
    );
  });

  it('unknown: the first sentence says halugraph could not read them; the rest is the same', () => {
    const unknown = { changed: [], count: 0, unknown: true as const };
    expect(agentFilesNoteText('claude', unknown)).toBe(
      "halugraph could not read which of this project's agent files differ from its own. They decide what your agent may run without asking. Choose **Yes, I trust this folder** only if you trust them — for example, because you changed them yourself.",
    );
    expect(agentFilesNoteText('opencode', unknown)).toBe(
      "halugraph could not read which of this project's agent files differ from its own. OpenCode loads them as it starts, without asking, and they decide what it may run. Start it only if you trust them — for example, because you changed them yourself.",
    );
  });

  it('a path from the workspace is escaped (control, bidi characters) and never breaks out of its code span', () => {
    const parts = agentFilesNote('claude', { changed: ['a‮b', 'x`y\nz'], count: 2 });
    expect(parts.paths).toEqual(['a\\u{202E}b', 'x`y\\u{000A}z']);
    expect(parts.lead).toBe("This project was imported with agent files that differ from halugraph's own: ");
    expect(AGENT_FILES_HIDE).toBe('Hide this note');
    expect(AGENT_FILES_TUTORIAL).toBe("this project was imported with agent files that differ from halugraph's own: read the Agent panel's note before you choose yes");
  });
});
