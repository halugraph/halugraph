#!/usr/bin/env node
/**
 * Mock halugraph server for eyeballing a UI build without the real server/agent.
 *
 *   npx vite build --outDir /tmp/hlg-ui-xyz
 *   node src/ui/test/mock-server.mjs /tmp/hlg-ui-xyz [basic|busy|dialog|empty] [--port 0]
 *
 * Serves the build at "/", fake /api/* responses and a /ws that sends one `state` message.
 * Prints "PORT <n>" once listening. Not used by unit tests; see src/ui/PROCESS.md.
 */
import http from 'node:http';
import express from 'express';
import { WebSocketServer } from 'ws';

const [uiDir, scenario = 'basic', ...rest] = process.argv.slice(2);
if (!uiDir) {
  console.error('usage: mock-server.mjs <uiDir> [basic|busy|dialog|empty] [--port N]');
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
  agent: scenario === 'busy' ? { connected: true, waiting: false, name: 'claude' } : scenario === 'empty' ? { connected: false, waiting: false } : { connected: true, waiting: true },
  statuses: scenario === 'busy' ? [{ key: 'compile', text: 'Compiling main…', state: 'busy', progress: 0.42, updatedAt: now }] : [],
  diagnostics: [{ id: 'agent:1', severity: 'warning', code: 'suspicious', message: 'Oscillator output is not connected', source: 'agent', graph: 'main', node: 'osc1' }],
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
  compiles: scenario === 'busy' ? [{ id: '20260928-120000', graph: 'main', state: 'running', requestedAt: now }] : [],
  notifications: [],
  log: [],
  pendingEvents: 0,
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
