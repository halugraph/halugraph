/**
 * Test fixtures for UI tests: data factories, a fake API client (every method a vi.fn) and a fake
 * WebSocket connection that tests can drive.
 */
import type { AllResponse, WsMessage } from '../../shared/api';
import type {
  CompileRecord,
  DialogEntry,
  GraphDoc,
  GraphNode,
  NodeTypeDef,
  ProjectInfo,
  ServerState,
  StatusEntry,
  HlgFile,
} from '../../shared/types';
import { createApiClient, type ApiClient } from '../api/client';
import type { WsConnection, WsMessageOf, WsType } from '../api/ws';

export const T0 = '2026-09-28T12:00:00.000Z';

export function makeHlg(patch: Partial<HlgFile> = {}): HlgFile {
  return { halugraph: '0.1.0', name: 'demo', description: 'A demo project', main: 'main', ...patch };
}

export function makeProject(patch: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    root: '/tmp/my project',
    hlg: makeHlg(),
    version: '0.1.0',
    url: 'http://127.0.0.1:4747/',
    previewBaseUrl: 'http://127.0.0.1:4747/preview/',
    socket: null,
    pid: 123,
    ...patch,
  };
}

export function makeServerState(patch: Partial<ServerState> = {}): ServerState {
  return {
    project: makeProject(),
    agent: { connected: false, waiting: false },
    statuses: [],
    diagnostics: [],
    dialogs: [],
    compiles: [],
    notifications: [],
    log: [],
    pendingEvents: 0,
    head: 'a1b2c3d',
    ...patch,
  };
}

export function makeNode(id: string, type = 'ui/button', patch: Partial<GraphNode> = {}): GraphNode {
  return { id, type, action: '', inputs: [], outputs: [], position: { x: 0, y: 0 }, ...patch };
}

export function makeGraph(nodes: GraphNode[] = [], description = ''): GraphDoc {
  return { description, nodes };
}

export function makeNodeType(patch: Partial<NodeTypeDef> = {}): NodeTypeDef {
  return { function: 'does things', approach: '', deliverables: '', preconditions: '', ...patch };
}

export function makeStatus(key: string, patch: Partial<StatusEntry> = {}): StatusEntry {
  return { key, text: key, state: 'busy', updatedAt: T0, ...patch };
}

export function makeCompile(id: string, patch: Partial<CompileRecord> = {}): CompileRecord {
  return { id, graph: 'main', state: 'queued', requestedAt: T0, ...patch };
}

export function makeDialog(id: string, patch: Partial<DialogEntry> = {}): DialogEntry {
  return {
    id,
    title: `Dialog ${id}`,
    markdown: 'Is **this** ok?',
    actions: ['No', 'Yes'],
    input: null,
    source: 'agent',
    createdAt: T0,
    state: 'open',
    ...patch,
  };
}

/** An /api/all response with the given docs. */
export function makeAll(
  graphs: Record<string, GraphDoc> = { main: makeGraph([makeNode('app', 'output')]) },
  nodes: Record<string, NodeTypeDef> = { 'ui/button': makeNodeType() },
  hlg: HlgFile = makeHlg(),
): AllResponse {
  return {
    hlg,
    graphs: Object.fromEntries(
      Object.entries(graphs).map(([name, graph]) => [name, { file: `graphs/${name}.yml`, text: '', graph, diagnostics: [] }]),
    ),
    nodes: Object.fromEntries(
      Object.entries(nodes).map(([name, nodeType]) => [name, { file: `nodes/${name}.yaml`, text: '', nodeType, diagnostics: [] }]),
    ),
  };
}

export type FakeApi = { [K in keyof ApiClient]: ApiClient[K] & ReturnType<typeof vi.fn> };

/**
 * An ApiClient whose methods are all vi.fn() mocks. Defaults resolve with sensible empty responses;
 * pass overrides to customize.
 */
export function makeFakeApi(overrides: Partial<Record<keyof ApiClient, (...args: never[]) => unknown>> = {}): FakeApi {
  const shape = createApiClient({ fetch: async () => new Response('{}') });
  const defaults: Partial<Record<keyof ApiClient, (...args: never[]) => unknown>> = {
    getAll: async () => makeAll(),
    getState: async () => makeServerState(),
    history: async () => ({ commits: [] }),
    save: async () => ({ commit: 'c0ffee', message: 'Save', written: [], deleted: [] }),
    compile: async () => ({ compile: makeCompile('20260928-120000') }),
    getProject: async () => makeProject(),
  };
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(shape) as (keyof ApiClient)[]) {
    const impl = overrides[key] ?? defaults[key] ?? (async () => undefined);
    out[key] = vi.fn(impl);
  }
  return out as FakeApi; // every key of ApiClient was filled with a vi.fn above
}

/** A WsConnection driven by the test. */
export function makeFakeWs() {
  const typed = new Map<string, Set<(m: WsMessage) => void>>();
  const all = new Set<(m: WsMessage) => void>();
  const status = new Set<(c: boolean) => void>();
  let connected = false;
  let closed = false;
  const conn: WsConnection = {
    get connected() {
      return connected;
    },
    on<T extends WsType>(type: T, handler: (msg: WsMessageOf<T>) => void) {
      let set = typed.get(type);
      if (!set) typed.set(type, (set = new Set()));
      const h = handler as (m: WsMessage) => void;
      set.add(h);
      return () => set.delete(h);
    },
    onMessage(handler) {
      all.add(handler);
      return () => all.delete(handler);
    },
    onStatus(handler) {
      status.add(handler);
      return () => status.delete(handler);
    },
    close() {
      closed = true;
    },
  };
  return {
    conn,
    emit(msg: WsMessage) {
      for (const h of typed.get(msg.type) ?? []) h(msg);
      for (const h of all) h(msg);
    },
    setConnected(value: boolean) {
      connected = value;
      for (const h of status) h(value);
    },
    get closed() {
      return closed;
    },
  };
}

/** Let pending promise callbacks run. */
export async function flushPromises(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}
