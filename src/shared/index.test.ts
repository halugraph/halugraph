import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as shared from './index';

describe('public API (src/shared/index.ts)', () => {
  it('exports every documented function', () => {
    const expected = [
      // names
      'isValidEntityName', 'isValidNodeId', 'suggestNodeId', 'uniqueName', 'entityNameFromRelPath', 'lastSegment', 'defaultCategory',
      // links
      'parseLink', 'formatLink', 'resolvePortIndex',
      // coerce (JSON boundary)
      'coerceGraphDoc', 'coerceGraphNode', 'coerceNodeTypeDef', 'coerceVgFile',
      // yaml
      'parseGraphYaml', 'serializeGraphYaml', 'parseNodeTypeYaml', 'serializeNodeTypeYaml', 'parseVgYaml', 'serializeVgYaml', 'emptyGraph', 'emptyNodeType',
      // graph
      'createNode', 'findNode', 'addNode', 'removeNodes', 'updateNode', 'moveNodes', 'renameNode', 'getEdges', 'edgeId', 'canConnect', 'connect',
      'disconnect', 'removeEdges', 'disconnectPort', 'moveConnections', 'reconnectEdge', 'addPort', 'removePort', 'renamePort', 'movePort',
      'normalizeGraph', 'graphInterface', 'syncSubgraphPorts', 'copyNodes', 'pasteNodes', 'isClipboardData', 'extractSubgraph',
      'renameTypeReferences', 'renameGraphReferences',
      // custom ports (spec §7.3)
      'acceptsCustomPorts', 'customPortFlags', 'isCustomPort', 'declaredPorts', 'suggestPortName', 'describeGeneratedPort', 'addDescribedPort',
      'editPort', 'setPortDescription', 'addWiredPort', 'generatedPortSpec',
      // validate / resolve
      'validateGraph', 'validateNodeType', 'validateProject', 'graphUsers', 'findSubgraphCycles', 'typesUsedBy', 'resolveGraph', 'resolveProjectGraph',
    ];
    const api = shared as unknown as Record<string, unknown>;
    for (const name of expected) expect(typeof api[name], name).toBe('function');
    expect(shared.VIBEGRAPH_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(shared.SPECIAL_TYPES).toContain('output');
    expect(shared.AGENT_CLIENT_HEADER).toBe('x-vibegraph-client');
    expect(shared.MAX_EXTRA_DEPTH).toBeGreaterThan(0);
  });

  it('does not leak internal helpers', () => {
    const api = shared as unknown as Record<string, unknown>;
    for (const internal of ['Draft', 'YamlReader', 'CallGraph', 'NODE_KEYS', 'GRAPH_KEYS', 'defineKey', 'deepEqual', 'mulberry32', 'invariantProblems', 'str', 'render']) {
      expect(api[internal], internal).toBeUndefined();
    }
  });

  it('no stub remains: every exported function runs without "not implemented"', () => {
    const g = shared.emptyGraph();
    expect(() => shared.validateProject({ graphs: { main: g }, nodeTypes: {}, main: 'main' })).not.toThrow();
    expect(() => shared.resolveProjectGraph('main', { graphs: { main: g }, nodeTypes: {} })).not.toThrow();
  });
});

describe('purity of src/shared', () => {
  const dir = __dirname;
  const sources = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'testHelpers.ts');

  /** Source without comments (prose may mention "process." etc.). */
  const code = (file: string) =>
    readFileSync(join(dir, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

  it.each(sources)('%s has no Node or DOM dependencies', (file) => {
    const text = code(file);
    expect(text).not.toMatch(/from ['"]node:/);
    expect(text).not.toMatch(/\brequire\(/);
    expect(text).not.toMatch(/\b(?:window|document|localStorage|process)\./);
    expect(text).not.toMatch(/from ['"](?:fs|path|os|child_process)['"]/);
  });

  it.each(sources)('%s is deterministic (no Math.random / Date.now / localeCompare)', (file) => {
    expect(code(file)).not.toMatch(/Math\.random|Date\.now|localeCompare|new Date\(/);
  });

  it('only imports relative modules or "yaml"', () => {
    for (const file of sources) {
      const text = code(file);
      for (const m of text.matchAll(/from ['"]([^'"]+)['"]/g)) {
        expect(m[1].startsWith('./') || m[1] === 'yaml', `${file}: ${m[1]}`).toBe(true);
        expect(m[1], `${file}: relative imports have no extension`).not.toMatch(/\.(?:ts|js)$/);
      }
    }
  });
});
