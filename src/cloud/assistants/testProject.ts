/**
 * Test-only: a project server that answers what a test tells it, behind the kit's gateway, so that a test can say what a brief holds and
 * hold back or break an answer. The real one is in talk.test.ts. Never imported by production code.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { VIA_HEADER, parseVia } from '../../shared/assistants';
import { WORKSPACE_KEY_HEADER } from '../../shared/cloudApi';
import type { ProjectTarget } from '../contracts';
import type { AssistantsKit } from './testAssistants';

type Obj = Record<string, unknown>;
export const quietBrief = (over: Obj = {}): Obj => ({
  api: 2,
  project: 'x',
  agent: { state: 'waiting', name: 'Claude Code', quietMinutes: 0 },
  messages: [],
  replies: [],
  moreReplies: 0,
  questions: [],
  moreQuestions: 0,
  build: null,
  problems: 0,
  unsaved: false,
  pageOpen: false,
  cursor: '0a1b2c3d.4',
  changed: true,
  ...over,
});

export async function fakeProject(k: AssistantsKit, running: string[]) {
  const state = {
    brief: quietBrief(),
    items: {} as Record<string, Obj>,
    /** What was asked, "METHOD path" with the body behind it. */
    asked: [] as string[],
    headers: [] as http.IncomingHttpHeaders[],
    /** Instead of the usual answer; undefined: the usual one. */
    answer: undefined as ((method: string, path: string, res: http.ServerResponse) => boolean | Promise<boolean>) | undefined,
    marks: true,
  };
  let n = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const [method, url] = [req.method!, new URL(req.url!, 'http://x')];
        const path = url.pathname.replace(/^\/p\/[^/]+\/api/, '');
        state.asked.push(`${method} ${path}${url.search}${body === '' ? '' : ` ${body}`}`);
        state.headers.push(req.headers);
        const send = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(v));
        if (state.answer && (await state.answer(method, path, res))) return;
        if (req.headers[WORKSPACE_KEY_HEADER] !== 'key') return send(403, {});
        const via = state.marks ? { via: parseVia(req.headers[VIA_HEADER] as string | undefined) } : {};
        if (path === '/brief') return send(200, state.brief);
        if (path === '/brief/item') {
          const item = state.items[url.searchParams.get('id') ?? ''];
          return item ? send(200, { api: 2, item }) : send(404, { code: 'unknown-item' });
        }
        if (path === '/agent/message') return send(200, { event: { id: `ev-m${++n}`, ...via } });
        if (path.startsWith('/dialogs/')) return send(200, { dialog: { answer: { ...via } } });
        if (path === '/terminals') return send(200, { terminals: [] });
        send(404, {});
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const open = new Set(running);
  const { workspaces } = k.h.gateway.deps;
  const activity: number[] = [];
  workspaces.peekProject = (_user, slug): ProjectTarget | null =>
    open.has(slug) ? { host: '127.0.0.1', port, key: 'key', pathPrefix: `/p/${slug}`, previewPathPrefix: `/pv/${slug}`, terminalToken: 'tt', version: '1' } : null;
  const status = workspaces.status.bind(workspaces);
  workspaces.status = (id) => (open.size > 0 ? { ...status(id), status: 'running' } : status(id));
  workspaces.noteUserActivity = (id) => void activity.push(id);
  return {
    state,
    open,
    activity,
    posts: () => state.asked.filter((a) => a.startsWith('POST ')),
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
export type FakeProject = Awaited<ReturnType<typeof fakeProject>>;

export interface Said {
  status: number;
  speech: string;
  data: Obj & { [key: string]: any };
  isError: boolean;
}
/** Call a tool through the real address. */
export async function callTool(k: AssistantsKit, token: string, name: string, args: Obj = {}): Promise<Said> {
  const r = await k.mcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const result = (r.status === 200 ? r.json().result : undefined) as { content: { text: string }[]; isError?: boolean } | undefined;
  return { status: r.status, speech: result?.content[0]?.text ?? '', data: result?.content[1] ? (JSON.parse(result.content[1].text) as Obj) : {}, isError: result?.isError === true };
}
