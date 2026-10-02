#!/usr/bin/env node
/**
 * Mock halugraph server for eyeballing a UI build without the real server/agent.
 *
 *   npx vite build --outDir /tmp/hlg-ui-xyz
 *   node src/ui/test/mock-server.mjs /tmp/hlg-ui-xyz [basic|busy|dialog|empty|compile-updates] [--port 0]
 *
 * `compile-updates` (spec §7.5): the Agent panel's compile cards — a running compile with five updates (the
 * newest marked) and a message the artist sent meanwhile, a queued one, a succeeded, a failed one with two
 * problems and a cancelled one without updates.
 *
 * Serves the build at "/", fake /api/* responses and a /ws that sends one `state` message.
 * Prints "PORT <n>" once listening. Not used by unit tests; see src/ui/PROCESS.md.
 */
import http from 'node:http';
import express from 'express';
import { WebSocketServer } from 'ws';

const [uiDir, scenario = 'basic', ...rest] = process.argv.slice(2);
if (!uiDir) {
  console.error('usage: mock-server.mjs <uiDir> [basic|busy|dialog|empty|compile-updates] [--port N]');
  process.exit(1);
}
const portArg = rest.indexOf('--port');
const port = portArg >= 0 ? Number(rest[portArg + 1]) : 0;

const now = new Date().toISOString();
const port_ = (name, connection = []) => ({ name, connection });
const node = (id, type, action = '', extra = {}) => ({ id, type, action, inputs: [], outputs: [], position: { x: 0, y: 0 }, ...extra });

const hlg = { halugraph: '0.1.0', name: 'space-synth', description: 'A reactive synth with a psychedelic visualizer', main: 'main' };
const graphs =
  scenario === 'empty'
    ? {}
    : {
        main: {
          description: 'Tiny synth',
          nodes: [
            node('slider1', 'ui/slider', 'Frequency slider', { outputs: [port_('element'), port_('value', ['osc1.frequency'])] }),
            node('osc1', 'audio/oscillator', '', { inputs: [port_('frequency', ['slider1.value'])], outputs: [port_('signal')] }),
            node('app', 'output', 'A one-slider synth'),
          ],
        },
        'examples/voice': { description: '', nodes: [node('in1', 'graph-input'), node('out1', 'graph-output')] },
      };
const nodes = {
  'ui/slider': { function: 'A slider', approach: '', deliverables: '', preconditions: '', description: 'Horizontal slider', category: 'UI' },
  'audio/oscillator': { function: 'Oscillator', approach: '', deliverables: '', preconditions: '', description: 'Periodic signal', category: 'Audio' },
  output: { function: 'The app', approach: '', deliverables: '', preconditions: '' },
};
const all = {
  hlg,
  graphs: Object.fromEntries(Object.entries(graphs).map(([n, g]) => [n, { file: `graphs/${n}.yml`, text: '', graph: g, diagnostics: [] }])),
  nodes: Object.fromEntries(Object.entries(nodes).map(([n, d]) => [n, { file: `nodes/${n}.yaml`, text: '', nodeType: d, diagnostics: [] }])),
};

// ---- compile-updates: five compile cards in the Agent timeline (spec §7.5)
const T = Date.now();
const iso = (minutesAgo) => new Date(T - minutesAgo * 60_000).toISOString();
const C_OK = '20260928-110000';
const C_FAIL = '20260928-113000';
const C_CANCEL = '20260928-114500';
const C_RUN = '20260928-121500';
const C_QUEUED = '20260928-122000';
let logSeq = 0;
const line = (minutesAgo, text, extra = {}) => ({ id: `log-${++logSeq}`, level: 'info', text, source: 'agent', createdAt: iso(minutesAgo), ...extra });
const srv = (minutesAgo, text, extra = {}) => line(minutesAgo, text, { source: 'server', ...extra });
const updates =
  scenario === 'compile-updates'
    ? {
        log: [
          srv(95, 'Agent connected: Claude Code (MCP)'),
          srv(90, `Compile ${C_OK} of main requested`, { compileId: C_OK }),
          line(89.5, 'Read main: 9 nodes and a sketch of the page; reviewing it next', { compileId: C_OK }),
          line(88.8, 'Reviewed it: one warning, the filter has no cutoff; planning next', { compileId: C_OK }),
          line(88, 'Planned 9 nodes: 7 reused, 2 new; writing the 2 new ones next', { compileId: C_OK }),
          line(86.5, 'Wrote both new modules; checking the types now', { compileId: C_OK }),
          srv(85.8, `Build ${C_OK} ready — Built main: 9 nodes (7 reused), 2 assumptions — see plan.md`, { compileId: C_OK }),
          srv(60, `Compile ${C_FAIL} of main requested`, { compileId: C_FAIL }),
          line(59.5, 'Read main: 10 nodes; reviewing it next', { compileId: C_FAIL }),
          line(58, 'Planned 10 nodes: 9 reused, 1 new; writing the reverb next', { compileId: C_FAIL }),
          line(56, 'The build failed on a CSS error in the page style; fixing it (attempt 5 of 5)', { compileId: C_FAIL, level: 'warning' }),
          srv(55, `Build ${C_FAIL} failed: the page style does not build — see build.log`, { compileId: C_FAIL, level: 'error' }),
          srv(45, `Compile ${C_CANCEL} of examples/voice requested`, { compileId: C_CANCEL }),
          srv(44, `Compile ${C_CANCEL} cancelled by the user`, { compileId: C_CANCEL }),
          line(30, 'Can you make the reverb a bit shorter?', { source: 'user' }),
          line(29.5, 'Shortened the reverb tail from 3 s to 1.5 s in the main graph — save to keep it.'),
          srv(6, `Compile ${C_RUN} of main requested`, { compileId: C_RUN }),
          line(5.8, 'Read main: 12 nodes and 2 attachments; reviewing it next', { compileId: C_RUN }),
          line(5.2, 'Reviewed it: no problems; planning next', { compileId: C_RUN }),
          line(4.5, 'Planned 12 nodes: 9 reused, 3 new; writing the drum voices next', { compileId: C_RUN }),
          line(3, 'Make the kick drum punchier', { source: 'user' }),
          line(2.2, 'Wrote 2 of 3 modules (the kick and the snare); the hi-hat next', { compileId: C_RUN }),
          line(0.4, 'Wrote all 3 modules and the page; checking the types now — the kick gets more punch in the next compile', { compileId: C_RUN }),
          srv(0.2, `Compile ${C_QUEUED} of examples/voice requested`, { compileId: C_QUEUED }),
        ],
        notifications: [
          { id: 'n1', level: 'success', title: 'Compiled main', message: `Build ${C_OK} ready — Built main: 9 nodes (7 reused), 2 assumptions — see plan.md`, source: 'server', createdAt: iso(85.8) },
          { id: 'n2', level: 'error', title: 'Compile of main failed', message: `Build ${C_FAIL} failed: the page style does not build — see build.log`, source: 'server', createdAt: iso(55) },
        ],
        compiles: [
          { id: C_QUEUED, graph: 'examples/voice', state: 'queued', requestedAt: iso(0.2) },
          { id: C_RUN, graph: 'main', state: 'running', requestedAt: iso(6), startedAt: iso(5.7), progress: { text: 'Type-checking', value: 0.7 } },
          { id: C_CANCEL, graph: 'examples/voice', state: 'cancelled', requestedAt: iso(45), finishedAt: iso(44) },
          { id: C_FAIL, graph: 'main', state: 'failed', requestedAt: iso(60), startedAt: iso(59.6), finishedAt: iso(55), summary: 'the page style does not build — see build.log' },
          { id: C_OK, graph: 'main', state: 'succeeded', requestedAt: iso(90), startedAt: iso(89.7), finishedAt: iso(85.8), summary: 'Built main: 9 nodes (7 reused), 2 assumptions — see plan.md', previewUrl: `/preview/${C_OK}/` },
        ],
        diagnostics: [
          { id: 'agent:f1', severity: 'error', code: 'build-failed', message: 'The page style does not build', source: 'agent', graph: 'main', node: 'app', compileId: C_FAIL },
          { id: 'agent:f2', severity: 'warning', code: 'missing-value', message: 'The reverb has no decay time', source: 'agent', graph: 'main', node: 'osc1', compileId: C_FAIL },
        ],
        statuses: [
          { key: 'compile', text: 'Type-checking', state: 'busy', progress: 0.7, updatedAt: iso(0.4) },
          { key: 'agent', text: 'Compiling main…', state: 'busy', updatedAt: iso(5.7) },
        ],
      }
    : null;

const state = {
  project: {
    root: '/home/artist/art/space-synth',
    hlg,
    version: '0.1.0',
    url: 'http://127.0.0.1:4747/',
    previewBaseUrl: 'http://127.0.0.1:4747/preview/',
    socket: null,
    pid: process.pid,
  },
  agent:
    scenario === 'busy'
      ? { connected: true, waiting: false, name: 'claude' }
      : scenario === 'compile-updates'
        ? { connected: true, waiting: false, name: 'Claude Code', transport: 'mcp', lastSeen: iso(0.4) }
        : scenario === 'empty'
          ? { connected: false, waiting: false }
          : { connected: true, waiting: true },
  statuses: updates ? updates.statuses : scenario === 'busy' ? [{ key: 'compile', text: 'Compiling main…', state: 'busy', progress: 0.42, updatedAt: now }] : [],
  diagnostics: [{ id: 'agent:1', severity: 'warning', code: 'suspicious', message: 'Oscillator output is not connected', source: 'agent', graph: 'main', node: 'osc1' }, ...(updates?.diagnostics ?? [])],
  dialogs:
    scenario === 'dialog'
      ? [
          {
            id: 'd1',
            title: 'Which waveform should the oscillator use?',
            markdown: 'The graph says **"make it warm"**. Options:\n\n| option | sound |\n|---|---|\n| `sine` | soft |\n| `saw` | bright |',
            actions: ['Sine', 'Saw'],
            input: { placeholder: 'Anything else?' },
            source: 'agent',
            createdAt: now,
            state: 'open',
          },
        ]
      : [],
  compiles: updates ? updates.compiles : scenario === 'busy' ? [{ id: '20260928-120000', graph: 'main', state: 'running', requestedAt: now }] : [],
  notifications: updates ? updates.notifications : [],
  log: updates ? updates.log : [],
  pendingEvents: updates ? 1 : 0,
  head: 'a1b2c3d',
};

const app = express();
app.use(express.json());
app.get('/api/all', (_req, res) => res.json(all));
app.get('/api/state', (_req, res) => res.json(state));
app.get('/api/project', (_req, res) => res.json(state.project));
app.get('/api/history', (_req, res) => res.json({ commits: [{ sha: 'a1b2c3d4', short: 'a1b2c3d', message: 'halugraph: initialize project', author: 'halugraph', date: now }] }));
app.post('/api/save', (_req, res) => res.json({ commit: 'deadbeefcafe', message: 'Save', written: [], deleted: [] }));
app.post('/api/compile', (req, res) => res.json({ compile: { id: '20260928-120001', graph: req.body?.graph ?? 'main', state: 'queued', requestedAt: new Date().toISOString() } }));
app.post('/api/dialogs/:id/answer', (_req, res) => res.json({}));
app.use('/api', (_req, res) => res.status(404).json({ error: 'not mocked' }));
app.use(express.static(uiDir));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => ws.send(JSON.stringify({ type: 'state', state })));
server.listen(port, '127.0.0.1', () => console.log(`PORT ${server.address().port}`));
