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
      'coerceGraphDoc', 'coerceGraphNode', 'coerceNodeTypeDef', 'coerceHlgFile',
      // yaml
      'parseGraphYaml', 'serializeGraphYaml', 'parseNodeTypeYaml', 'serializeNodeTypeYaml', 'parseHlgYaml', 'serializeHlgYaml', 'emptyGraph', 'emptyNodeType',
      // graph
      'createNode', 'findNode', 'addNode', 'removeNodes', 'updateNode', 'moveNodes', 'renameNode', 'getEdges', 'edgeId', 'canConnect', 'connect',
      'disconnect', 'removeEdges', 'disconnectPort', 'moveConnections', 'reconnectEdge', 'addPort', 'removePort', 'renamePort', 'movePort',
      'normalizeGraph', 'graphInterface', 'syncSubgraphPorts', 'copyNodes', 'pasteNodes', 'isClipboardData', 'extractSubgraph',
      'renameTypeReferences', 'renameGraphReferences', 'mergeGraph', 'applyGraphEdit',
      // custom ports (spec §7.3)
      'acceptsCustomPorts', 'customPortFlags', 'isCustomPort', 'declaredPorts', 'suggestPortName', 'describeGeneratedPort', 'addDescribedPort',
      'editPort', 'setPortDescription', 'addWiredPort', 'generatedPortSpec',
      // attachments (spec §12)
      'sanitizeAssetName', 'assetFileName', 'isAssetPath', 'attachmentKind', 'acceptsMime', 'defaultAttachmentRole', 'suggestAttachmentName',
      'addAttachments', 'updateAttachment', 'removeAttachment', 'moveAttachment', 'nodeTypeForMime', 'referencedAssets', 'unusedAssets',
      // validate / resolve
      'validateGraph', 'validateNodeType', 'validateProject', 'graphUsers', 'findSubgraphCycles', 'typesUsedBy', 'resolveGraph', 'resolveProjectGraph',
      // stored conversation (spec §6.7)
      'formatEntry', 'parseConversation', 'removeEntries',
    ];
    const api = shared as unknown as Record<string, unknown>;
    for (const name of expected) expect(typeof api[name], name).toBe('function');
    expect(shared.HALUGRAPH_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(shared.SPECIAL_TYPES).toContain('output');
    expect(shared.AGENT_CLIENT_HEADER).toBe('x-halugraph-client');
    expect(shared.MAX_EXTRA_DEPTH).toBeGreaterThan(0);
    expect(shared.ASSETS_DIR).toBe('assets');
    expect(shared.CONVERSATION_DIR).toBe('agents/conversation');
  });

  it('does not leak internal helpers', () => {
    const api = shared as unknown as Record<string, unknown>;
    for (const internal of ['Draft', 'YamlReader', 'CallGraph', 'NODE_KEYS', 'GRAPH_KEYS', 'ATTACHMENT_KEYS', 'defineKey', 'deepEqual', 'mulberry32', 'invariantProblems', 'str', 'render', 'parseRole', 'uniqueAttachmentName', 'HASH_PREFIX']) {
      expect(api[internal], internal).toBeUndefined();
    }
  });

  it('no stub remains: every exported function runs without "not implemented"', () => {
    const g = shared.emptyGraph();
    expect(() => shared.validateProject({ graphs: { main: g }, nodeTypes: {}, main: 'main' })).not.toThrow();
    expect(() => shared.resolveProjectGraph('main', { graphs: { main: g }, nodeTypes: {} })).not.toThrow();
    // the M3 attachment helpers were contract stubs that threw "not implemented yet"
    const node = shared.createNode('media/image', undefined, { id: 'img' });
    const withNode = shared.addNode(g, node);
    const file = shared.assetFileName('0'.repeat(64), 'a.png');
    const calls: [string, () => unknown][] = [
      ['sanitizeAssetName', () => shared.sanitizeAssetName('a.png')],
      ['assetFileName', () => file],
      ['isAssetPath', () => shared.isAssetPath(file)],
      ['attachmentKind', () => shared.attachmentKind({ file })],
      ['acceptsMime', () => shared.acceptsMime({ accepts: ['image/*'] }, 'image/png')],
      ['defaultAttachmentRole', () => shared.defaultAttachmentRole(null, 'image/png')],
      ['suggestAttachmentName', () => shared.suggestAttachmentName(node, 'a.png')],
      ['addAttachments', () => shared.addAttachments(withNode, 'img', [{ file, name: 'a', role: 'reference' }])],
      ['updateAttachment', () => shared.updateAttachment(withNode, 'img', 'a', { role: 'embed' })],
      ['removeAttachment', () => shared.removeAttachment(withNode, 'img', 'a')],
      ['moveAttachment', () => shared.moveAttachment(withNode, 'img', 'a', 0)],
      ['nodeTypeForMime', () => shared.nodeTypeForMime('image/png', {})],
      ['referencedAssets', () => shared.referencedAssets({ main: withNode })],
      ['unusedAssets', () => shared.unusedAssets({ main: withNode }, {})],
    ];
    for (const [name, call] of calls) expect(call, name).not.toThrow();
  });
});

describe('purity of src/shared', () => {
  const dir = __dirname;
  const sources = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'testHelpers.ts').concat(readdirSync(join(dir, 'brands')).map((f) => `brands/${f}`));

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
        expect(m[1].startsWith(file.startsWith('brands/') ? '../' : './') || m[1] === 'yaml', `${file}: ${m[1]}`).toBe(true);
        expect(m[1], `${file}: relative imports have no extension`).not.toMatch(/\.(?:ts|js)$/);
      }
    }
  });
});
