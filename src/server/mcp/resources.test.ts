/**
 * Resource URIs (spec §6.5 "Resources"): the builders and the parser round-trip every valid name (with
 * slashes; names are ASCII, attachment file names may be unicode) and refuse everything else.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AssetInfo } from '../../shared/types';
import { removeTree } from '../testSpawn';
import { attachmentUri, compileUri, graphUri, halugraphResources, nodeUri, parseResourceUri, resolvedGraphUri } from './resources';
import { MAX_IMAGE_BYTES, type McpServices } from './tools';

describe('resource URIs', () => {
  it.each(['main', 'synth/voice', 'examples/lib/osc-2', 'A.b_c-d', 'x/resolved', '_x/9'])('graph %j round-trips (raw and resolved)', (name) => {
    expect(parseResourceUri(graphUri(name))).toEqual({ kind: 'graph', name, resolved: false });
    expect(parseResourceUri(resolvedGraphUri(name))).toEqual({ kind: 'graph', name, resolved: true });
  });

  it('names are one encoded segment; an unencoded name is accepted too (a last "resolved" then means resolved)', () => {
    expect(graphUri('synth/voice')).toBe('halugraph://graph/synth%2Fvoice');
    expect(parseResourceUri('halugraph://graph/synth/voice')).toEqual({ kind: 'graph', name: 'synth/voice', resolved: false });
    expect(parseResourceUri('halugraph://graph/synth/voice/resolved')).toEqual({ kind: 'graph', name: 'synth/voice', resolved: true });
    expect(parseResourceUri('halugraph://graph/resolved')).toEqual({ kind: 'graph', name: 'resolved', resolved: false });
    expect(parseResourceUri('halugraph://graph/x%2Fresolved')).toEqual({ kind: 'graph', name: 'x/resolved', resolved: false });
  });

  it('node types, compiles, attachments, the project', () => {
    expect(parseResourceUri(nodeUri('audio/dac'))).toEqual({ kind: 'node', name: 'audio/dac' });
    expect(parseResourceUri('halugraph://node/audio/dac')).toEqual({ kind: 'node', name: 'audio/dac' });
    expect(parseResourceUri(compileUri('20260928-181500-2'))).toEqual({ kind: 'compile', id: '20260928-181500-2' });
    expect(parseResourceUri('halugraph://project')).toEqual({ kind: 'project' });
    const file = 'assets/3cc0cd5b86f24ceb-tap-the-bell.sketch.png';
    expect(attachmentUri(file)).toBe('halugraph://attachment/3cc0cd5b86f24ceb-tap-the-bell.sketch.png');
    for (const uri of [attachmentUri(file), `halugraph://attachment/${encodeURIComponent(file)}`, `halugraph://attachment/${file}`]) {
      expect(parseResourceUri(uri), uri).toEqual({ kind: 'attachment', file });
    }
  });

  it.each([
    'halugraph://',
    'halugraph://project/',
    'halugraph://projects',
    'halugraph://graph/',
    'halugraph://graph//main',
    'halugraph://graph/..',
    'halugraph://graph/..%2F..%2Fetc',
    'halugraph://graph/%E0%A4%A',
    'halugraph://graph/with%20space',
    'halugraph://graph/%C3%BCnicode', // names are ASCII (src/shared/names.ts)
    'halugraph://graph/__proto__',
    'halugraph://node/',
    'halugraph://compile/a/b',
    'halugraph://attachment/../x',
    'halugraph://attachment/x.png',
    'halugraph://attachment/assets/sub/0123456789abcdef-x.png',
    'halugraph://other/x',
    'file:///etc/passwd',
    'HALUGRAPH://project',
    '',
  ])('%j is not a halugraph resource', (uri) => {
    expect(parseResourceUri(uri)).toBeNull();
  });
});

describe('halugraph://attachment/{file}: the bytes read are the ones checked', () => {
  const FILE = 'assets/0123456789abcdef-pic.png';
  let dir: string;
  beforeAll(async () => {
    dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-mcp-res-')));
  });
  afterAll(async () => {
    await removeTree(dir);
  });

  /** Resources whose asset index reports `info` for the file but whose disk has `abs` (a file swapped after the index looked). */
  function resourcesWith(abs: string, info: Partial<AssetInfo> = {}) {
    const facts = { file: FILE, name: 'pic.png', mime: 'image/png', size: 10, ...info } as AssetInfo;
    const services = { store: { assets: { open: async () => ({ abs, info: facts }) } } } as unknown as McpServices;
    return halugraphResources(services);
  }

  it('a file that grew past 4 MB after the index measured it is described, never read into a blob', async () => {
    const big = path.join(dir, 'big.png');
    await fsp.writeFile(big, Buffer.alloc(MAX_IMAGE_BYTES + 1, 7));
    const [contents] = (await resourcesWith(big).read(attachmentUri(FILE)))!;
    expect('blob' in contents).toBe(false);
    expect(JSON.parse((contents as { text: string }).text)).toMatchObject({ file: FILE, path: FILE, kind: expect.any(String) });
  });

  it('a folder swapped in for the file is described, not read', async () => {
    const folder = path.join(dir, 'folder.png');
    await fsp.mkdir(folder, { recursive: true });
    const [contents] = (await resourcesWith(folder).read(attachmentUri(FILE)))!;
    expect('blob' in contents).toBe(false);
  });

  it('a small image is the blob of exactly its bytes', async () => {
    const small = path.join(dir, 'small.png');
    await fsp.writeFile(small, Buffer.from([1, 2, 3]));
    const [contents] = (await resourcesWith(small, { size: 3 }).read(attachmentUri(FILE)))!;
    expect(contents).toEqual({ uri: attachmentUri(FILE), mimeType: 'image/png', blob: Buffer.from([1, 2, 3]).toString('base64') });
  });
});

describe('halugraph://project', () => {
  it('(M7, spec §13.7 Preview access) is ProjectInfo as JSON: in a hosted workspace with hosted.localPreviewBaseUrl next to the public previewBaseUrl', async () => {
    const info = {
      root: '/home/ada/projects/my-synth',
      hlg: { name: 'Synth ✨' },
      version: '1',
      url: 'http://127.0.0.1:41233/',
      previewBaseUrl: 'https://abcdefghijklmnop.hlgpv.example/preview/',
      socket: null,
      pid: 1,
      hosted: { publicUrl: 'https://halugraph.example/ada/my-synth/', localPreviewBaseUrl: 'http://127.0.0.1:41234/preview/' },
    };
    const services = { info: () => info, store: {}, compiles: {}, ops: {} } as unknown as McpServices;
    const [contents] = (await halugraphResources(services).read('halugraph://project'))!;
    expect(contents).toMatchObject({ uri: 'halugraph://project', mimeType: 'application/json' });
    const json = JSON.parse((contents as { text: string }).text);
    expect(json).toEqual(info);
    expect(json.hosted.localPreviewBaseUrl).toBe('http://127.0.0.1:41234/preview/');
    expect(json.previewBaseUrl).toBe('https://abcdefghijklmnop.hlgpv.example/preview/');
  });
});
