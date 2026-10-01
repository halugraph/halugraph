/**
 * The halugraph MCP resources (spec §6.5 "Resources and prompts"):
 *
 *   | URI                                   | contents                                                  |
 *   |---------------------------------------|-----------------------------------------------------------|
 *   | `halugraph://project`                 | ProjectInfo (JSON, like `project_info`)                   |
 *   | `halugraph://graph/{name}`            | the graph file (YAML)                                     |
 *   | `halugraph://graph/{name}/resolved`   | the resolved graph (JSON, like `get_graph` resolved)      |
 *   | `halugraph://node/{name}`             | the node type file (YAML)                                 |
 *   | `halugraph://compile/{id}`            | the CompileRecord (JSON)                                  |
 *   | `halugraph://attachment/{file}`       | a PNG / JPEG / GIF / WebP ≤ 4 MB as a blob, else its facts (JSON) |
 *
 * Names are one percent-encoded segment (`synth%2Fvoice`, what RFC 6570 `{name}` expands to); an
 * unencoded `synth/voice` is accepted too (a last segment `resolved` then means the resolved graph — a
 * graph really named `…/resolved` must be encoded). `{file}` is the asset's file name (`<hash16>-<name>`;
 * `assets/` in front is accepted). Unknown entities → null (the core answers -32002); a URI that is not
 * one of these → McpError -32602.
 *
 * `resources/list` lists the project, every graph, node type, compile and attachment. Change
 * notifications are decided by the hub (endpoint.ts) from the store / watcher / compile / asset events.
 */
import { attachmentKind, isAssetPath } from '../../shared/attachments';
import { isValidEntityName } from '../../shared/names';
import { ASSETS_DIR } from '../../shared/types';
import { isStoreError } from '../paths';
import { ERR, McpError, type McpResources, type ResourceContents, type ResourceInfo, type ResourceTemplateInfo } from './protocol';
import { IMAGE_MIME_TYPES, MAX_IMAGE_BYTES, readNoFollow, type McpServices } from './tools';

export const SCHEME = 'halugraph://';
export const PROJECT_URI = 'halugraph://project';
const YAML = 'application/yaml';
const JSON_MIME = 'application/json';

export type ResourceRef =
  | { kind: 'project' }
  | { kind: 'graph'; name: string; resolved: boolean }
  | { kind: 'node'; name: string }
  | { kind: 'compile'; id: string }
  | { kind: 'attachment'; file: string };

export const graphUri = (name: string): string => `${SCHEME}graph/${encodeURIComponent(name)}`;
export const resolvedGraphUri = (name: string): string => `${graphUri(name)}/resolved`;
export const nodeUri = (name: string): string => `${SCHEME}node/${encodeURIComponent(name)}`;
export const compileUri = (id: string): string => `${SCHEME}compile/${encodeURIComponent(id)}`;
/** `file`: the asset path (`assets/<hash16>-<name>`) or its file name. */
export const attachmentUri = (file: string): string => `${SCHEME}attachment/${encodeURIComponent(file.startsWith(`${ASSETS_DIR}/`) ? file.slice(ASSETS_DIR.length + 1) : file)}`;

function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** What a halugraph resource URI addresses, or null when it is not one (see the module header). */
export function parseResourceUri(uri: string): ResourceRef | null {
  if (typeof uri !== 'string' || !uri.startsWith(SCHEME)) return null;
  const rest = uri.slice(SCHEME.length);
  if (rest === 'project') return { kind: 'project' };
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  const kind = rest.slice(0, slash);
  const parts = rest.slice(slash + 1).split('/').map(decode);
  if (parts.some((p) => p === null || p === '')) return null;
  const segments = parts as string[];
  switch (kind) {
    case 'graph': {
      const resolved = segments.length > 1 && segments[segments.length - 1] === 'resolved';
      const name = (resolved ? segments.slice(0, -1) : segments).join('/');
      return isValidEntityName(name) ? { kind: 'graph', name, resolved } : null;
    }
    case 'node': {
      const name = segments.join('/');
      return isValidEntityName(name) ? { kind: 'node', name } : null;
    }
    case 'compile':
      return segments.length === 1 ? { kind: 'compile', id: segments[0] } : null;
    case 'attachment': {
      const joined = segments.join('/');
      const file = joined.startsWith(`${ASSETS_DIR}/`) ? joined : `${ASSETS_DIR}/${joined}`;
      return isAssetPath(file) ? { kind: 'attachment', file } : null;
    }
    default:
      return null;
  }
}

function foreign(uri: string): McpError {
  return new McpError(ERR.INVALID_PARAMS, `not a halugraph resource URI: ${uri}`, {
    uri,
    hint: 'Use halugraph://project, halugraph://graph/{name}[/resolved], halugraph://node/{name}, halugraph://compile/{id} or halugraph://attachment/{file} (list them with resources/list).',
  });
}

/** null for "not found" StoreErrors (400 invalid / 404 unknown); anything else propagates. */
async function orNull<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (err) {
    if (isStoreError(err) && (err.status === 404 || err.status === 400)) return null;
    throw err;
  }
}

const json = (uri: string, value: unknown): ResourceContents[] => [{ uri, mimeType: JSON_MIME, text: JSON.stringify(value, null, 2) }];

export function halugraphResources(services: McpServices): McpResources {
  const { store, compiles, ops } = services;
  return {
    async list(): Promise<ResourceInfo[]> {
      const [graphs, nodes, assets] = await Promise.all([store.listGraphs(), store.listNodes({ category: true }), store.assets.list()]);
      const out: ResourceInfo[] = [{ uri: PROJECT_URI, name: 'project', title: `Project "${services.info().hlg.name}"`, mimeType: JSON_MIME }];
      for (const g of graphs) out.push({ uri: graphUri(g.name), name: `graph:${g.name}`, title: `Graph ${g.name}`, description: g.file, mimeType: YAML });
      for (const n of nodes) out.push({ uri: nodeUri(n.name), name: `node:${n.name}`, title: `Node type ${n.name}`, description: n.file, mimeType: YAML });
      for (const c of compiles.list()) out.push({ uri: compileUri(c.id), name: `compile:${c.id}`, title: `Compile ${c.id} of ${c.graph} (${c.state})`, mimeType: JSON_MIME });
      for (const a of assets) out.push({ uri: attachmentUri(a.file), name: `attachment:${a.file}`, title: `Attachment ${a.file}`, description: attachmentKind(a), mimeType: a.mime, size: a.size });
      return out;
    },
    templates(): ResourceTemplateInfo[] {
      return [
        { uriTemplate: `${SCHEME}graph/{name}`, name: 'graph', title: 'A graph (YAML)', mimeType: YAML },
        { uriTemplate: `${SCHEME}graph/{name}/resolved`, name: 'resolved-graph', title: 'A resolved graph (JSON)', mimeType: JSON_MIME },
        { uriTemplate: `${SCHEME}node/{name}`, name: 'node-type', title: 'A node type (YAML)', mimeType: YAML },
        { uriTemplate: `${SCHEME}compile/{id}`, name: 'compile', title: 'A compile record (JSON)', mimeType: JSON_MIME },
        { uriTemplate: `${SCHEME}attachment/{file}`, name: 'attachment', title: 'An attachment (an image, or its facts as JSON)' },
      ];
    },
    async read(uri: string): Promise<ResourceContents[] | null> {
      const ref = parseResourceUri(uri);
      if (!ref) throw foreign(uri);
      switch (ref.kind) {
        case 'project':
          return json(uri, services.info());
        case 'graph': {
          if (ref.resolved) {
            const resolved = await orNull(ops.resolvedGraph(ref.name));
            return resolved && json(uri, resolved);
          }
          const graph = await orNull(store.readGraph(ref.name));
          return graph && [{ uri, mimeType: YAML, text: graph.text }];
        }
        case 'node': {
          const node = await orNull(store.readNode(ref.name));
          return node && [{ uri, mimeType: YAML, text: node.text }];
        }
        case 'compile': {
          const record = compiles.get(ref.id);
          return record ? json(uri, record) : null;
        }
        case 'attachment': {
          const found = await store.assets.open(ref.file.slice(ASSETS_DIR.length + 1));
          if (!found) return null;
          const { info, abs } = found;
          if (IMAGE_MIME_TYPES.includes(info.mime) && info.size <= MAX_IMAGE_BYTES) {
            // the open handle decides (a file swapped since the index looked: a folder, grown past 4 MB → facts)
            const bytes = await readNoFollow(abs, MAX_IMAGE_BYTES).catch(() => null);
            if (bytes) return [{ uri, mimeType: info.mime, blob: bytes.toString('base64') }];
          }
          return json(uri, { ...info, path: info.file, kind: attachmentKind(info) });
        }
      }
    },
    subscribeProblem(uri: string): string | null {
      return parseResourceUri(uri) ? null : `not a halugraph resource URI: ${uri}`;
    },
  };
}
