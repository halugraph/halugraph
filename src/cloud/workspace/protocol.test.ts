import { makeRng, TRICKY_STRINGS } from '../../shared/testHelpers';
import {
  MAX_BUNDLE_BYTES,
  asActivityResponse,
  asDiskState,
  MAX_DISK_STATE_BYTES,
  asGitOperation,
  asGitPullResult,
  asGitRemoteInfo,
  asStartOptions,
  asSupervisorActivity,
  asSupervisorProject,
  asSupervisorUsage,
  isSha,
  isValidWorkspaceKey,
  keyMatches,
  maxIso,
  noreplyEmail,
  parseListen,
  parseTrashEntryName,
  safeGitName,
  MAX_SITE_HEADER_BYTES,
  MAX_SITE_REFUSAL_BYTES,
  SITE_ARCHIVE_CONTENT_TYPE,
  SITE_ARCHIVE_VERSION,
  trashEntryName,
  MAX_ZIP_UPLOAD_BYTES,
  UPLOAD_ID_RE,
  asZipCheck,
} from './protocol';

const TOKEN = 'A'.repeat(43);
const HOSTED = {
  publicUrl: 'https://halugraph.com/skmp/my-synth/',
  basePath: '/skmp/my-synth',
  storageScope: '1234.abcdef012345',
  login: 'skmp',
  project: 'my-synth',
  dashboardUrl: 'https://halugraph.com/skmp/',
  signInUrl: 'https://halugraph.com/_/auth/login?return=%2Fskmp%2Fmy-synth%2F',
  version: '0.1.0',
};
const START = { hosted: HOSTED, previewBaseUrl: 'https://abcdefghijklmnop.halugraph-preview.com/preview/', publicOrigin: 'https://halugraph.com', maxAttachmentMb: 50, codexSandbox: 'none' };

describe('workspace key (spec §13.1)', () => {
  it('matches only the exact key, in constant time over hashes', () => {
    const key = 'k'.repeat(43);
    expect(keyMatches(key, key)).toBe(true);
    expect(keyMatches(key, `${key} `)).toBe(false);
    expect(keyMatches(key, key.slice(1))).toBe(false);
    expect(keyMatches(key, key.toUpperCase())).toBe(false);
    expect(keyMatches(key, undefined)).toBe(false);
    expect(keyMatches(key, '')).toBe(false);
    expect(keyMatches(key, [key, key])).toBe(false); // a repeated header
    expect(keyMatches(key, 'x'.repeat(5000))).toBe(false);
    expect(keyMatches('', '')).toBe(false); // an empty expected key never matches
  });
  it('accepts base64url keys of 32…256 characters only', () => {
    expect(isValidWorkspaceKey('a'.repeat(43))).toBe(true);
    expect(isValidWorkspaceKey('aZ09_-'.repeat(8))).toBe(true);
    expect(isValidWorkspaceKey('a'.repeat(31))).toBe(false);
    expect(isValidWorkspaceKey('a'.repeat(257))).toBe(false);
    expect(isValidWorkspaceKey('a'.repeat(42) + '=')).toBe(false);
    expect(isValidWorkspaceKey('a'.repeat(42) + '\n')).toBe(false);
    for (const s of TRICKY_STRINGS) if (!/^[A-Za-z0-9_-]{32,256}$/.test(s)) expect(isValidWorkspaceKey(s)).toBe(false);
  });
});

describe('the site archive (spec §13.13 Wire format)', () => {
  it('has the constants of the spec', () => {
    expect(SITE_ARCHIVE_CONTENT_TYPE).toBe('application/x-halugraph-site');
    expect(SITE_ARCHIVE_VERSION).toBe(1);
    expect(MAX_SITE_HEADER_BYTES).toBe(4096);
    expect(MAX_SITE_REFUSAL_BYTES).toBe(65536);
  });
});

describe('parseListen', () => {
  it('parses host:port, IPv6 in brackets, and refuses the rest', () => {
    expect(parseListen('0.0.0.0:7070')).toEqual({ host: '0.0.0.0', port: 7070 });
    expect(parseListen('127.0.0.1:0')).toEqual({ host: '127.0.0.1', port: 0 });
    expect(parseListen('[::1]:8080')).toEqual({ host: '::1', port: 8080 });
    for (const bad of ['', '7070', '127.0.0.1', '127.0.0.1:', '127.0.0.1:65536', '127.0.0.1:-1', '127.0.0.1:1e3', 'host name:1', ':1', '[::1]', 'a:b:c']) {
      expect(parseListen(bad), bad).toBeNull();
    }
  });
});

describe('trash names (spec §13.1)', () => {
  it('formats <slug>-<yyyymmddThhmmssZ> in UTC and parses it back', () => {
    const at = Date.UTC(2026, 9, 1, 7, 5, 9);
    expect(trashEntryName('my-synth', at)).toBe('my-synth-20261001T070509Z');
    expect(parseTrashEntryName('my-synth-20261001T070509Z')).toEqual({ slug: 'my-synth', at });
    expect(parseTrashEntryName('my-synth-20261001T070509Z-2')).toEqual({ slug: 'my-synth', at });
    expect(parseTrashEntryName('a-20261001T070509Z')).toEqual({ slug: 'a', at });
  });
  it('rejects anything else', () => {
    for (const bad of ['', 'my-synth', 'my-synth-20261001T070509', 'My-20261001T070509Z', '-20261001T070509Z', 'x-20261301T070509Z', 'x-20261001T250509Z', 'x-20261001T070509Z-', '../x-20261001T070509Z']) {
      expect(parseTrashEntryName(bad), bad).toBeNull();
    }
  });
});

describe('small rules', () => {
  it('isSha: 40 or 64 lower-case hex', () => {
    expect(isSha('a'.repeat(40))).toBe(true);
    expect(isSha('0'.repeat(64))).toBe(true);
    expect(isSha('A'.repeat(40))).toBe(false);
    expect(isSha('a'.repeat(41))).toBe(false);
    expect(isSha('-' + 'a'.repeat(39))).toBe(false);
  });
  it('noreplyEmail: <id>+<login>@users.noreply.github.com', () => {
    expect(noreplyEmail(1234567, 'skmp')).toBe('1234567+skmp@users.noreply.github.com');
  });
  it('safeGitName: one line, no control characters, at most 128 characters', () => {
    expect(safeGitName('Stefanos  K.\nM')).toBe('Stefanos K. M');
    expect(safeGitName('\u0000\u0007x\u007f')).toBe('x');
    expect(safeGitName('ä'.repeat(300))).toHaveLength(128);
    expect(safeGitName('   ')).toBe('');
  });
  it('maxIso: the latest of ISO times, ignoring nulls and garbage', () => {
    expect(maxIso([null, '2026-10-01T00:00:00.000Z', 'garbage', '2026-10-02T00:00:00.000Z'])).toBe('2026-10-02T00:00:00.000Z');
    expect(maxIso([null, undefined])).toBeNull();
  });
  it('the bundle limit is 2 GiB', () => {
    expect(MAX_BUNDLE_BYTES).toBe(2 * 1024 * 1024 * 1024);
  });
});

describe('untrusted answers are shape-checked', () => {
  it('asSupervisorProject', () => {
    const ok = { slug: 'my-synth', name: 'My Synth', running: true, port: 4000, previewPort: 4001, terminalToken: TOKEN, startedAt: '2026-10-01T00:00:00.000Z' };
    expect(asSupervisorProject(ok)).toEqual(ok);
    expect(asSupervisorProject({ slug: 'a', running: false })).toEqual({ slug: 'a', running: false });
    expect(asSupervisorProject({ ...ok, extra: 'dropped' })).toEqual(ok);
    for (const bad of [null, [], 'x', { slug: 'BAD', running: false }, { slug: 'a' }, { slug: 'a', running: 'yes' }, { ...ok, port: 0 }, { ...ok, port: 70000 }, { ...ok, port: 1.5 }, { ...ok, terminalToken: 'short' }, { ...ok, name: 5 }, { ...ok, startedAt: 'yesterday' }, { slug: 'con', running: false }]) {
      expect(asSupervisorProject(bad), JSON.stringify(bad)).toBeNull();
    }
  });
  it('asActivityResponse / asSupervisorActivity', () => {
    const act = { lastIoAt: '2026-10-01T00:00:00.000Z', lastAgentActivityAt: null, compileActive: false, uiClients: 2 };
    expect(asActivityResponse(act)).toEqual(act);
    expect(asActivityResponse({ ...act, uiClients: -1 })).toBeNull();
    expect(asActivityResponse({ ...act, lastIoAt: 'x' })).toBeNull();
    expect(asActivityResponse({ ...act, compileActive: 1 })).toBeNull();
    const sup = { lastActivityAt: null, projects: [{ slug: 'a', activity: act }] };
    expect(asSupervisorActivity(sup)).toEqual(sup);
    expect(asSupervisorActivity({ ...sup, projects: [{ slug: 'A', activity: act }] })).toBeNull();
    expect(asSupervisorActivity({ ...sup, projects: 'x' })).toBeNull();
  });
  it('asSupervisorUsage', () => {
    const u = { projects: [{ slug: 'a', bytes: 10, compilesBytes: 2 }], trashBytes: 0, measuredAt: '2026-10-01T00:00:00.000Z' };
    expect(asSupervisorUsage(u)).toEqual(u);
    expect(asSupervisorUsage({ ...u, trashBytes: -1 })).toBeNull();
    expect(asSupervisorUsage({ ...u, projects: [{ slug: 'a', bytes: 1.5, compilesBytes: 0 }] })).toBeNull();
  });
  it('asGitRemoteInfo / asGitPullResult / asGitOperation', () => {
    const info = { branch: 'main', head: 'a'.repeat(40), repoRoot: '/home/artist/projects/a', nested: false, remote: null, url: null, upstream: null, ahead: null, behind: null, uncommitted: 0 };
    expect(asGitRemoteInfo(info)).toMatchObject(info);
    expect(asGitRemoteInfo({ ...info, conversation: false })).toMatchObject({ conversation: false });
    expect(asGitRemoteInfo({ ...info, conversation: 1 })).not.toHaveProperty('conversation');
    expect(asGitRemoteInfo({ ...info, branch: 5 })).toBeNull();
    expect(asGitRemoteInfo({ ...info, uncommitted: -2 })).toBeNull();
    expect(asGitRemoteInfo({ ...info, head: 'zz' })).toBeNull();
    const pull = { merged: true, fastForward: false, head: 'b'.repeat(40) };
    expect(asGitPullResult(pull)).toEqual(pull);
    expect(asGitPullResult({ ...pull, head: 'nope' })).toBeNull();
    const op = { id: 'op1', kind: 'pull', state: 'done', startedAt: '2026-10-01T00:00:00.000Z', result: pull };
    expect(asGitOperation(op)).toMatchObject(op);
    expect(asGitOperation({ ...op, state: 'weird' })).toBeNull();
    expect(asGitOperation({ ...op, state: 'failed', error: { code: 'dirty', message: 'm' } })).toMatchObject({ error: { code: 'dirty', message: 'm' } });
    expect(asGitOperation({ ...op, state: 'failed', error: { code: 'not-a-code', message: 'm' } })).toMatchObject({ error: { code: 'failed' } });
  });
  it('asStartOptions checks every field and that the project is the slug', () => {
    expect(asStartOptions(START, 'my-synth')).toEqual({ ok: true, value: START });
    expect(asStartOptions({ ...START, maxRunningProjects: 3 }, 'my-synth')).toEqual({ ok: true, value: { ...START, maxRunningProjects: 3 } });
    const bad: [unknown, string][] = [
      [null, 'object'],
      [{ ...START, hosted: { ...HOSTED, project: 'other' } }, 'project'],
      [{ ...START, hosted: { ...HOSTED, login: 'Bad Login' } }, 'login'],
      [{ ...START, hosted: { ...HOSTED, basePath: 'skmp' } }, 'basePath'],
      [{ ...START, hosted: { ...HOSTED, publicUrl: 'javascript:alert(1)' } }, 'publicUrl'],
      [{ ...START, previewBaseUrl: 'ftp://x/' }, 'previewBaseUrl'],
      [{ ...START, publicOrigin: 'https://halugraph.com/path' }, 'publicOrigin'],
      [{ ...START, maxAttachmentMb: 0 }, 'maxAttachmentMb'],
      [{ ...START, maxAttachmentMb: 96 }, 'maxAttachmentMb'],
      [{ ...START, codexSandbox: 'off' }, 'codexSandbox'],
      [{ ...START, maxRunningProjects: 0 }, 'maxRunningProjects'],
      [{ ...START, hosted: { ...HOSTED, storageScope: 'a\nb' } }, 'storageScope'],
    ];
    for (const [value, field] of bad) {
      const r = asStartOptions(value, 'my-synth');
      expect(r.ok, field).toBe(false);
      if (!r.ok) expect(r.error).toContain(field);
    }
  });
  it('asStartOptions forwards the push mode, top level and in hosted, to the project server (auth: password, spec §13.8)', () => {
    const asWorkspace = { ...START, hosted: { ...HOSTED, push: 'workspace' }, push: 'workspace' };
    // the gateway sends both (gateway/workspaces.ts); either alone is enough, and both land in the result
    expect(asStartOptions(asWorkspace, 'my-synth')).toEqual({ ok: true, value: asWorkspace });
    expect(asStartOptions({ ...START, push: 'workspace' }, 'my-synth')).toEqual({ ok: true, value: asWorkspace });
    expect(asStartOptions({ ...START, hosted: { ...HOSTED, push: 'workspace' } }, 'my-synth')).toEqual({ ok: true, value: asWorkspace });
    const asGateway = { ...START, hosted: { ...HOSTED, push: 'gateway' }, push: 'gateway' };
    expect(asStartOptions({ ...START, push: 'gateway' }, 'my-synth')).toEqual({ ok: true, value: asGateway });
    // absent: no push field anywhere (the project server's default is the gateway)
    const plain = asStartOptions(START, 'my-synth');
    expect(plain.ok && 'push' in plain.value).toBe(false);
    expect(plain.ok && 'push' in plain.value.hosted).toBe(false);
    const bad: [unknown, string][] = [
      [{ ...START, push: 'cloud' }, 'push'],
      [{ ...START, push: null }, 'push'],
      [{ ...START, push: 1 }, 'push'],
      [{ ...START, push: 'Workspace' }, 'push'],
      [{ ...START, hosted: { ...HOSTED, push: 'local' } }, 'hosted.push'],
      [{ ...START, hosted: { ...HOSTED, push: ['workspace'] } }, 'hosted.push'],
      [{ ...START, hosted: { ...HOSTED, push: 'gateway' }, push: 'workspace' }, 'push'],
      [{ ...START, hosted: { ...HOSTED, push: 'workspace' }, push: 'gateway' }, 'push'],
    ];
    for (const [value, field] of bad) {
      const r = asStartOptions(value, 'my-synth');
      expect(r.ok, JSON.stringify(value)).toBe(false);
      if (!r.ok) expect(r.error).toContain(field);
    }
  });
  it('asStartOptions keeps hosted.publishUrl, an http(s) URL of at most 2048 characters (spec §13.13 HostedInfo.publishUrl)', () => {
    const url = 'https://skmp.halugraph.cc/my-synth/';
    const withUrl = { ...START, hosted: { ...HOSTED, publishUrl: url } };
    expect(asStartOptions(withUrl, 'my-synth')).toEqual({ ok: true, value: withUrl });
    // development: the http scheme and a port
    const dev = { ...START, hosted: { ...HOSTED, publishUrl: 'http://alice.hlgpub.localhost:8080/my-synth/' } };
    expect(asStartOptions(dev, 'my-synth')).toEqual({ ok: true, value: dev });
    const long = `https://skmp.halugraph.cc/${'a'.repeat(2048 - 'https://skmp.halugraph.cc/'.length)}`;
    expect(long).toHaveLength(2048);
    expect(asStartOptions({ ...START, hosted: { ...HOSTED, publishUrl: long } }, 'my-synth').ok).toBe(true);
    // absent stays absent
    const plain = asStartOptions(START, 'my-synth');
    expect(plain.ok && 'publishUrl' in plain.value.hosted).toBe(false);
    for (const bad of [`${long}a`, 'javascript:alert(1)', 'ftp://skmp.halugraph.cc/x/', 'skmp.halugraph.cc/x/', '', 7, null, ['https://a.b/'], { href: url }]) {
      const r = asStartOptions({ ...START, hosted: { ...HOSTED, publishUrl: bad } }, 'my-synth');
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      if (!r.ok) expect(r.error).toContain('hosted.publishUrl');
    }
  });
  it('(brands, spec §13.18) the offered AIs: known ids once and in order; an id only a newer gateway knows never becomes "all"; no list is a bad request', () => {
    const agents = (v: unknown) => {
      const r = asStartOptions({ ...START, agents: v }, 'my-synth');
      return r.ok ? r.value.agents : r.error;
    };
    expect(agents(['codex', 'site'])).toEqual(['codex', 'site']);
    expect(agents(['later', 'claude', 'claude'])).toEqual(['claude']);
    expect(agents(['later'])).toEqual([]);
    expect(agents([])).toEqual([]);
    for (const bad of [null, 'claude', { claude: true }, 1]) expect(agents(bad)).toContain('agents');
    const plain = asStartOptions(START, 'my-synth');
    expect(plain.ok && 'agents' in plain.value).toBe(false);
  });
  describe('(halugraph AI, spec §13.17 Start options) asStartOptions keeps a valid `ai` (the capability, from cloud.yaml)', () => {
    const AI = { model: 'gemini-3.8-flash', thinking: 'medium', contextTokens: 1048576, maxOutputTokens: 32000, price: { input: 0.75, output: 3.75, cachedInput: 0.075 } };
    it('kept as given (a fresh object with only the known fields); without a price too; absent stays absent', () => {
      expect(asStartOptions({ ...START, ai: AI }, 'my-synth')).toEqual({ ok: true, value: { ...START, ai: AI } });
      const { price: _p, ...noPrice } = AI;
      void _p;
      expect(asStartOptions({ ...START, ai: noPrice }, 'my-synth')).toEqual({ ok: true, value: { ...START, ai: noPrice } });
      const plain = asStartOptions(START, 'my-synth');
      expect(plain.ok && 'ai' in plain.value).toBe(false);
      // a newer gateway's extra field is dropped, never passed on
      const extra = asStartOptions({ ...START, ai: { ...AI, extra: 'x', price: { ...AI.price, audio: 1 } } }, 'my-synth');
      expect(extra).toEqual({ ok: true, value: { ...START, ai: AI } });
      // the edges of cloud.yaml's ranges (spec §13.17 Configuration)
      for (const ai of [
        { ...AI, thinking: 'low', contextTokens: 32768, maxOutputTokens: 1024 },
        { ...AI, thinking: 'high', contextTokens: 2097152, maxOutputTokens: 65536 },
        { ...AI, model: 'gemini-3-pro-preview', price: { input: 1000, output: 0.000001, cachedInput: 1 } },
      ]) {
        expect(asStartOptions({ ...START, ai }, 'my-synth'), JSON.stringify(ai)).toEqual({ ok: true, value: { ...START, ai } });
      }
    });
    it('several models: each with any of the five levels, price and note optional; only the known fields', () => {
      const models = [{ model: AI.model, thinking: 'xhigh', price: AI.price, note: 'n'.repeat(80) }, { model: 'gemini-helium', thinking: 'minimal' }];
      expect(asStartOptions({ ...START, ai: { ...AI, models } }, 'my-synth')).toEqual({ ok: true, value: { ...START, ai: { ...AI, models } } });
      expect(asStartOptions({ ...START, ai: { ...AI, models: models.map((m) => ({ ...m, extra: 1 })) } }, 'my-synth')).toEqual({ ok: true, value: { ...START, ai: { ...AI, models } } });
    });
    it('a local model: only the known fields; a malformed one is dropped and never stops the project', () => {
      const local = { model: 'local-test-35b', name: 'Test 35B', contextTokens: 524_288, maxOutputTokens: 32_000 };
      expect(asStartOptions({ ...START, ai: { ...AI, local: { ...local, extra: 1 } } }, 'my-synth')).toEqual({ ok: true, value: { ...START, ai: { ...AI, local } } });
      for (const bad of [null, [], 'x', { ...local, model: AI.model }, { ...local, model: "local-x'" }, { ...local, name: '' }, { ...local, name: 'a\nb' }, { ...local, contextTokens: 1 }, { ...local, maxOutputTokens: '32000' }]) {
        expect(asStartOptions({ ...START, ai: { ...AI, local: bad } }, 'my-synth'), JSON.stringify(bad)).toStrictEqual({ ok: true, value: { ...START, ai: AI } });
      }
      // never in the list of Gemini's
      expect(asStartOptions({ ...START, ai: { ...AI, models: [{ model: AI.model, thinking: 'medium' }, { model: local.model, thinking: 'medium' }] } }, 'my-synth').ok).toBe(false);
    });
    it('several models: the error names the entry and its field', () => {
      const first = { model: AI.model, thinking: 'medium' };
      const other = { model: 'gemini-helium', thinking: 'medium' };
      const five = [first, ...['a', 'b', 'c', 'd'].map((x) => ({ ...other, model: `gemini-${x}` }))];
      for (const [models, field] of [
        [null, 'ai.models'],
        [{}, 'ai.models'],
        [[], 'ai.models'],
        [five, 'ai.models'],
        [[first, null], 'ai.models[1]'],
        [[other, first], 'ai.models[0].model'],
        [[first, { ...other, model: 'x' }], 'ai.models[1].model'],
        [[first, first], 'ai.models[1].model'],
        [[first, { ...other, thinking: 'max' }], 'ai.models[1].thinking'],
        [[first, { ...other, price: { ...AI.price, output: 0 } }], 'ai.models[1].price'],
        [[first, { ...other, note: '' }], 'ai.models[1].note'],
        [[first, { ...other, note: 'n'.repeat(81) }], 'ai.models[1].note'],
        [[first, { ...other, note: 'a\nb' }], 'ai.models[1].note'],
      ] as const) {
        expect(asStartOptions({ ...START, ai: { ...AI, models } }, 'my-synth'), JSON.stringify(models)).toEqual({ ok: false, error: `invalid start options: ${field}` });
      }
      expect(asStartOptions({ ...START, ai: { ...AI, models: five.slice(0, 4) } }, 'my-synth').ok).toBe(true);
    });
    it('refuses each bad field (the supervisor answers 400 bad-request)', () => {
      const bad: unknown[] = [
        null,
        'gemini-3.8-flash',
        [],
        { ...AI, model: 'x' },
        { ...AI, model: 'models/gemini-3.8-flash' },
        { ...AI, model: `gemini-${'a'.repeat(58)}` },
        { ...AI, model: undefined },
        { ...AI, thinking: 'minimal' },
        { ...AI, thinking: 'MEDIUM' },
        { ...AI, contextTokens: 1 },
        { ...AI, contextTokens: 32767 },
        { ...AI, contextTokens: 2097153 },
        { ...AI, contextTokens: 1048576.5 },
        { ...AI, contextTokens: '1048576' },
        { ...AI, maxOutputTokens: 1023 },
        { ...AI, maxOutputTokens: 65537 },
        { ...AI, maxOutputTokens: Number.NaN },
        { ...AI, price: null },
        { ...AI, price: 'free' },
        { ...AI, price: { ...AI.price, input: 0 } },
        { ...AI, price: { ...AI.price, output: -1 } },
        { ...AI, price: { ...AI.price, cachedInput: Number.POSITIVE_INFINITY } },
        { ...AI, price: { ...AI.price, input: 1000.5 } },
        { ...AI, price: { input: 1, output: 1 } },
      ];
      for (const ai of bad) {
        const r = asStartOptions({ ...START, ai }, 'my-synth');
        expect(r.ok, JSON.stringify(ai)).toBe(false);
        if (!r.ok) expect(r.error).toMatch(/^invalid start options: ai\b/);
      }
    });
  });
  it('never throws on random JSON (seed 7)', () => {
    const rng = makeRng(7);
    const values: unknown[] = [null, true, 0, -1, 1e308, '', 'x', [], {}, { slug: 'a' }, ...TRICKY_STRINGS];
    for (let i = 0; i < 500; i++) {
      const v = { slug: values[rng.int(values.length)], running: values[rng.int(values.length)], port: values[rng.int(values.length)], projects: [values[rng.int(values.length)]] };
      expect(() => [asSupervisorProject(v), asSupervisorActivity(v), asSupervisorUsage(v), asGitRemoteInfo(v), asGitOperation(v), asStartOptions(v, 'a')]).not.toThrow();
      // (halugraph AI) a start with a random `ai` (and random fields inside it)
      const pick = () => values[rng.int(values.length)];
      const ai = rng.chance(0.3) ? pick() : { model: pick(), thinking: pick(), contextTokens: pick(), maxOutputTokens: pick(), price: rng.chance(0.5) ? pick() : { input: pick(), output: pick(), cachedInput: pick() } };
      expect(() => asStartOptions({ ...START, ai }, 'my-synth'), `seed 7, round ${i}`).not.toThrow();
    }
  });
});

describe('(M7, zip) asZipCheck — the supervisor\'s download check is untrusted (spec §13.15)', () => {
  const good = {
    tree: { entries: 143, bytes: 12_300_000 },
    history: { entries: 2274, bytes: 35_700_000 },
    limits: { entries: 200_000, bytes: 2_000_000_000 },
  };
  it('keeps the known fields of the right types', () => {
    const v = {
      ...good,
      reflogsOmitted: true,
      skipped: [{ path: 'app', why: 'nested-repository' }, { path: 'x\u0001', why: 'unsafe-name' }],
      skippedCount: 2,
      windowsNames: 3,
      agentFiles: { changed: ['.mcp.json'], count: 1 },
    };
    expect(asZipCheck(v)).toEqual(v);
    expect(asZipCheck({ ...good, history: null, historyProblem: 'no-git' })).toEqual({ ...good, history: null, historyProblem: 'no-git' });
  });
  it('drops unknown fields, wrong types, 21 skipped paths, a 1025-character path, configSecrets; agentFiles without source', () => {
    const skipped = Array.from({ length: 25 }, (_, i) => ({ path: `p${i}`, why: 'special-file' }));
    const r = asZipCheck({
      ...good,
      file: 'x.zip',
      configSecrets: ['token'],
      extra: 1,
      reflogsOmitted: 'yes',
      historyProblem: 'other',
      skipped: [{ path: 'a'.repeat(1025), why: 'special-file' }, { path: 'b', why: 'evil' }, ...skipped],
      skippedCount: 3,
      windowsNames: -1,
      agentFiles: { changed: ['a'], count: 2, source: 'upload' },
    })!;
    expect(Object.keys(r).sort()).toEqual(['agentFiles', 'history', 'limits', 'skipped', 'skippedCount', 'tree']);
    expect(r.skipped).toHaveLength(20);
    expect(r.skipped![0]).toEqual({ path: 'p0', why: 'special-file' });
    expect(r.skippedCount).toBe(20); // never fewer than listed
    expect(r.agentFiles).toEqual({ changed: ['a'], count: 2 });
    expect(asZipCheck({ ...good, agentFiles: { changed: [], count: 0 } })).not.toHaveProperty('agentFiles');
    expect(asZipCheck({ ...good, agentFiles: { changed: [], count: 0, unknown: true } })).not.toHaveProperty('agentFiles');
  });
  it('a missing or malformed tree, limits or history is no answer', () => {
    for (const bad of [null, [], 'x', { ...good, tree: undefined }, { ...good, limits: { entries: 1 } }, { ...good, history: undefined }, { ...good, history: { entries: -1, bytes: 0 } }, { ...good, tree: { entries: 1.5, bytes: 0 } }, { ...good, tree: { entries: 2 ** 53, bytes: 0 } }]) {
      expect(asZipCheck(bad)).toBeNull();
    }
  });
  it('the upload rules', () => {
    expect(MAX_ZIP_UPLOAD_BYTES).toBe(95 * 1024 * 1024);
    for (const ok of ['upload-AbC123', 'upload-zzzzzz']) expect(UPLOAD_ID_RE.test(ok)).toBe(true);
    for (const bad of ['upload-abc12', 'upload-abc1234', 'upload-ab/123', 'bundle-abcdef', '../upload-abcdef', 'upload-abc-12']) expect(UPLOAD_ID_RE.test(bad)).toBe(false);
  });
});

describe('(agent compiles) asDiskState — the gateway\'s view of the disk, as PUT /control/disk and disk.json carry it (spec §13.5)', () => {
  const GIB = 1024 ** 3;
  const state = { level: 'full', usedBytes: 49.5 * GIB, quotaBytes: 50 * GIB, hostLow: false, measuredAt: '2026-10-01T10:00:00.000Z' };

  it('accepts a measured state and returns a fresh object with only the known fields', () => {
    const input = { ...state, extra: 'x', __proto__: { polluted: true } } as Record<string, unknown>;
    const out = asDiskState(input);
    expect(out).toEqual(state);
    expect(out).not.toBe(input);
    expect(Object.keys(out!)).toEqual(['level', 'usedBytes', 'quotaBytes', 'hostLow', 'measuredAt']);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    for (const level of ['ok', 'warn', 'critical', 'full']) expect(asDiskState({ ...state, level })?.level).toBe(level);
    expect(asDiskState({ ...state, hostLow: true })?.hostLow).toBe(true);
    expect(asDiskState({ ...state, usedBytes: 0, quotaBytes: 0 })).toMatchObject({ usedBytes: 0, quotaBytes: 0 });
    expect(asDiskState({ ...state, usedBytes: 97.5 })?.usedBytes).toBe(97.5); // a plain-dir walk / a fake: not always whole
  });
  it('accepts a state without a volume measurement yet (all four null): the host rule alone', () => {
    const none = { level: null, usedBytes: null, quotaBytes: null, hostLow: true, measuredAt: null };
    expect(asDiskState(none)).toEqual(none);
  });
  it.each([
    ['not an object', null],
    ['an array', [state]],
    ['a string', JSON.stringify(state)],
    ['no hostLow', { ...state, hostLow: undefined }],
    ['hostLow not a boolean', { ...state, hostLow: 'true' }],
    ['hostLow 1', { ...state, hostLow: 1 }],
    ['an unknown level', { ...state, level: 'nearly' }],
    ['level in upper case', { ...state, level: 'FULL' }],
    ['a negative size', { ...state, usedBytes: -1 }],
    ['NaN', { ...state, quotaBytes: Number.NaN }],
    ['Infinity', { ...state, usedBytes: Infinity }],
    ['above 2^53', { ...state, quotaBytes: 2 ** 60 }],
    ['a size as text', { ...state, usedBytes: '1' }],
    ['no measuredAt', { ...state, measuredAt: undefined }],
    ['measuredAt not ISO', { ...state, measuredAt: 'yesterday' }],
    ['measuredAt too long', { ...state, measuredAt: `2026-10-01T10:00:00.000Z${' '.repeat(100)}` }],
    ['a level without numbers', { ...state, usedBytes: null }],
    ['numbers without a level', { ...state, level: null }],
    ['no level, a time', { level: null, usedBytes: null, quotaBytes: null, hostLow: false, measuredAt: state.measuredAt }],
  ])('refuses %s', (_why, v) => {
    expect(asDiskState(v)).toBeNull();
  });
  it('never throws on tricky input (seeded)', () => {
    const seed = 5150;
    const rng = makeRng(seed);
    const values: unknown[] = [undefined, 0, true, [], {}, ...TRICKY_STRINGS];
    for (let i = 0; i < 500; i++) {
      const v: Record<string, unknown> = { ...state };
      for (const k of Object.keys(state)) if (rng.chance(0.4)) v[k] = rng.pick(values);
      expect(() => asDiskState(v), `seed ${seed}`).not.toThrow();
    }
  });
  it('a disk state file is small: 4 KiB', () => {
    expect(MAX_DISK_STATE_BYTES).toBe(4096);
    expect(Buffer.byteLength(JSON.stringify(state))).toBeLessThan(MAX_DISK_STATE_BYTES);
  });
});
