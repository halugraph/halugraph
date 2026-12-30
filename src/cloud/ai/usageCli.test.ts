/**
 * `halugraph-cloud ai usage [--day D] [--json]` (spec §13.17 The broker, Metering; the runbook's "A damaged usage
 * file"): reads one day's usage file of the broker's state folder — the totals, the per-user rows (the login from the
 * gateway's profiles, else the id), the used-up marks and the damage — and never writes anything. Root only, unless
 * `--state-dir` names another folder (tests, a copy).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAiUsage, type AiUsageIo } from './usageCli';

const linuxOnly = process.platform === 'win32';

function usageFile(day: string, over: Record<string, unknown> = {}) {
  return {
    schema: 1,
    day,
    total: { microUsd: 3_100_000, reservedMicroUsd: 120_000, requests: 212, chargedAsReserved: { requests: 3, microUsd: 390_000 }, estimateBelowActual: 1 },
    users: {
      '1001': { microUsd: 420_000, reservedMicroUsd: 0, requests: 12, inputTokens: 410_000, cachedTokens: 200_000, outputTokens: 23_000 },
      '4242': { microUsd: 2_680_000, reservedMicroUsd: 120_000, requests: 200, inputTokens: 3_600_000, cachedTokens: 1_800_000, outputTokens: 207_000 },
    },
    usedUp: { total: false, users: [4242] },
    summarized: false,
    damaged: false,
    ...over,
  };
}

describe.skipIf(linuxOnly)('halugraph-cloud ai usage (spec §13.17 The broker) — cloud mode is Linux-only (spec §13)', () => {
  let dir: string;
  let stateDir: string;
  let dataDir: string;
  let configPath: string;
  let out: string[];
  let err: string[];
  const io = (over: Partial<AiUsageIo> = {}): AiUsageIo => ({
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    getuid: () => 1000,
    clock: { now: () => Date.parse('2026-10-11T12:00:00.000Z') },
    ...over,
  });

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ai usage ü-'));
    stateDir = path.join(dir, 'state dir');
    dataDir = path.join(dir, 'data');
    await fsp.mkdir(stateDir, { mode: 0o700 });
    await fsp.mkdir(path.join(dataDir, 'users', '1001'), { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'users', '1001', 'profile.json'), JSON.stringify({ schema: 1, id: 1001, login: 'alice', seq: 1, createdAt: 'x', lastLoginAt: 'x', projects: {} }));
    configPath = path.join(dir, 'cloud.yaml');
    out = [];
    err = [];
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  /** A minimal process-backend cloud.yaml whose data_dir is the test's (only `data_dir` matters to the CLI). */
  async function writeConfig(): Promise<void> {
    await fsp.writeFile(
      configPath,
      [
        'public_url: http://hlg.localhost:0',
        'preview_domain: hlgpv.localhost',
        'preview_port: 0',
        'listen: 127.0.0.1:0',
        'insecure_dev: true',
        'backend: process',
        `data_dir: ${JSON.stringify(dataDir)}`,
        `acl: ${JSON.stringify(path.join(dir, 'acl.yaml'))}`,
        "github: { app_id: 1, app_slug: halugraph-dev, client_id: dev, api_url: 'http://127.0.0.1:9999/api', web_url: 'http://127.0.0.1:9999', git_url: 'http://127.0.0.1:9999' }",
        '',
      ].join('\n'),
    );
  }

  it("prints the day's totals and rows: the login from the profiles, else the id", async () => {
    await writeConfig();
    await fsp.writeFile(path.join(stateDir, 'usage-2026-10-11.json'), JSON.stringify(usageFile('2026-10-11')));
    expect(await runAiUsage(['usage', '--state-dir', stateDir, '--config', configPath], io())).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('2026-10-11');
    expect(text).toMatch(/\$3\.10/);
    expect(text).toMatch(/212 requests/);
    expect(text).toMatch(/charged as reserved: 3 requests, \$0\.39/);
    expect(text).toMatch(/input above the bound: 1/);
    expect(text).toMatch(/^\s*alice\s+\$0\.42\b/m);
    expect(text).toMatch(/^\s*4242\s+\$2\.68\b/m);
    expect(text).toMatch(/used up: .*4242/);
    expect(err).toEqual([]);
  });

  it('the use per model, only when the file has it; a name that is no Gemini id is never printed', async () => {
    const m = { microUsd: 1_240_000, requests: 9, inputTokens: 2_000_000, cachedTokens: 1_500_000, outputTokens: 30_000, chargedAsReserved: 1 };
    const file = path.join(stateDir, 'usage-2026-10-11.json');
    const args = ['usage', '--state-dir', stateDir, '--config', path.join(dir, 'missing.yaml')];
    await fsp.writeFile(file, JSON.stringify(usageFile('2026-10-11')));
    expect(await runAiUsage(args, io())).toBe(0);
    expect(out.join('\n')).not.toContain('by model');
    out = [];
    await fsp.writeFile(file, JSON.stringify(usageFile('2026-10-11', { models: { 'gemini-4-carbon': m, 'evil\u001b[31m': m } })));
    expect(await runAiUsage(args, io())).toBe(0);
    expect(out.join('\n')).toMatch(/^ {2}by model:\n {4}gemini-4-carbon: \$1\.24 · 9 requests · in .*cached .*out .* · charged as reserved: 1$/m);
    expect(out.join('\n')).not.toContain('evil');
    out = [];
    expect(await runAiUsage([...args, '--json'], io())).toBe(0);
    expect(JSON.parse(out.join('\n')).models).toEqual([{ model: 'gemini-4-carbon', ...m }]);
  });

  it("--json: the file as read, with each row's login (null when unknown) and the damaged copies", async () => {
    await writeConfig();
    await fsp.writeFile(path.join(stateDir, 'usage-2026-10-10.json'), JSON.stringify(usageFile('2026-10-10', { summarized: true })));
    await fsp.writeFile(path.join(stateDir, 'usage-2026-10-10.damaged-1.json'), 'garbage');
    expect(await runAiUsage(['usage', '--day', '2026-10-10', '--json', '--state-dir', stateDir, '--config', configPath], io())).toBe(0);
    const j = JSON.parse(out.join('\n'));
    expect(j).toMatchObject({ day: '2026-10-10', summarized: true, damaged: false, damagedCopies: ['usage-2026-10-10.damaged-1.json'] });
    expect(j.total).toEqual(usageFile('x').total);
    expect(j.users).toEqual([
      { userId: 1001, login: 'alice', ...usageFile('x').users['1001'] },
      { userId: 4242, login: null, ...usageFile('x').users['4242'] },
    ]);
  });

  it("the default day is today (UTC) on the clock; without a config the logins are unknown (the ids)", async () => {
    await fsp.writeFile(path.join(stateDir, 'usage-2026-10-11.json'), JSON.stringify(usageFile('2026-10-11')));
    expect(await runAiUsage(['usage', '--state-dir', stateDir, '--config', path.join(dir, 'missing.yaml')], io({ clock: { now: () => Date.parse('2026-10-11T23:59:59.999Z') } }))).toBe(0);
    expect(out.join('\n')).toMatch(/^\s*1001\s+\$0\.42/m);
    expect(err.join('\n')).toMatch(/logins/);
  });

  it('a damaged day: the fail-closed file says so, with the runbook section', async () => {
    await fsp.writeFile(path.join(stateDir, 'usage-2026-10-11.json'), JSON.stringify(usageFile('2026-10-11', { damaged: true, users: {} })));
    await fsp.writeFile(path.join(stateDir, 'usage-2026-10-11.damaged-1.json'), '{"schema":1,');
    expect(await runAiUsage(['usage', '--state-dir', stateDir], io())).toBe(0);
    expect(out.join('\n')).toMatch(/damaged/);
    expect(out.join('\n')).toMatch(/A damaged usage file/);
    expect(out.join('\n')).toContain('usage-2026-10-11.damaged-1.json');
  });

  it('a file name with terminal escapes in the state folder (the broker owns it) is never printed to the root operator', async () => {
    await fsp.writeFile(path.join(stateDir, 'usage-2026-10-11.json'), JSON.stringify(usageFile('2026-10-11', { damaged: true, users: {} })));
    await fsp.writeFile(path.join(stateDir, 'usage-2026-10-11.damaged-1.json'), 'x');
    const evil = 'usage-2026-10-11.damaged-1\u001b]0;owned\u0007\u001b[2J\u001b]52;c;ZWNobyBoaQ==\u0007.json';
    await fsp.writeFile(path.join(stateDir, evil), 'x');
    await fsp.writeFile(path.join(stateDir, 'usage-2026-10-11.damaged-x.json'), 'x');
    expect(await runAiUsage(['usage', '--state-dir', stateDir], io())).toBe(0);
    const text = out.join('\n');
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(text.match(/damaged copy: .*/g)).toEqual(['damaged copy: usage-2026-10-11.damaged-1.json']);
    out.length = 0;
    expect(await runAiUsage(['usage', '--state-dir', stateDir, '--json'], io())).toBe(0);
    expect(JSON.parse(out.join('\n')).damagedCopies).toEqual(['usage-2026-10-11.damaged-1.json']);
  });

  it('never writes: the folder and the file keep their times and bytes', async () => {
    const f = path.join(stateDir, 'usage-2026-10-11.json');
    await fsp.writeFile(f, JSON.stringify(usageFile('2026-10-11')));
    const before = { dir: fs.statSync(stateDir), file: fs.statSync(f), bytes: fs.readFileSync(f) };
    await new Promise((r) => setTimeout(r, 20));
    expect(await runAiUsage(['usage', '--state-dir', stateDir], io())).toBe(0);
    expect(await runAiUsage(['usage', '--json', '--state-dir', stateDir], io())).toBe(0);
    const after = { dir: fs.statSync(stateDir), file: fs.statSync(f) };
    expect(after.dir.mtimeMs).toBe(before.dir.mtimeMs);
    expect(after.dir.ctimeMs).toBe(before.dir.ctimeMs);
    expect(after.file.mtimeMs).toBe(before.file.mtimeMs);
    expect(fs.readFileSync(f).equals(before.bytes)).toBe(true);
    expect(fs.readdirSync(stateDir)).toEqual(['usage-2026-10-11.json']);
  });

  it.each([
    ['2026-13-01'],
    ['2026-02-30'],
    ['2026-1-1'],
    ['../usage-2026-10-11'],
    [''],
  ])('refuses the day %j (exit 2)', async (day) => {
    expect(await runAiUsage(['usage', '--day', day, '--state-dir', stateDir], io())).toBe(2);
    expect(err.join('\n')).toMatch(/--day/);
  });

  it('no file for the day → exit 1 naming it; a newer schema or a file that does not parse → exit 1', async () => {
    expect(await runAiUsage(['usage', '--day', '2026-01-01', '--state-dir', stateDir], io())).toBe(1);
    expect(err.join('\n')).toMatch(/no usage file for 2026-01-01/);
    await fsp.writeFile(path.join(stateDir, 'usage-2026-10-11.json'), JSON.stringify(usageFile('2026-10-11', { schema: 2 })));
    err = [];
    expect(await runAiUsage(['usage', '--state-dir', stateDir], io())).toBe(1);
    expect(err.join('\n')).toMatch(/newer halugraph/);
    await fsp.writeFile(path.join(stateDir, 'usage-2026-10-11.json'), '{"schema":');
    err = [];
    expect(await runAiUsage(['usage', '--state-dir', stateDir], io())).toBe(1);
    expect(err.join('\n')).toMatch(/cannot be read/);
  });

  it('a link at the file is not followed', async () => {
    const elsewhere = path.join(dir, 'elsewhere.json');
    await fsp.writeFile(elsewhere, JSON.stringify(usageFile('2026-10-11')));
    await fsp.symlink(elsewhere, path.join(stateDir, 'usage-2026-10-11.json'));
    expect(await runAiUsage(['usage', '--state-dir', stateDir], io())).toBe(1);
    expect(err.join('\n')).toMatch(/not a regular file/);
  });

  it('root only, unless --state-dir names the folder', async () => {
    expect(await runAiUsage(['usage'], io())).toBe(1);
    expect(err.join('\n')).toMatch(/root/);
  });

  it('usage texts: no verb, an unknown verb or option → exit 2; --help → 0', async () => {
    expect(await runAiUsage([], io())).toBe(2);
    expect(await runAiUsage(['usages'], io())).toBe(2);
    expect(await runAiUsage(['usage', '--days', '1'], io())).toBe(2);
    out = [];
    expect(await runAiUsage(['--help'], io())).toBe(0);
    expect(out.join('\n')).toMatch(/halugraph-cloud ai usage \[--day YYYY-MM-DD\] \[--json\]/);
  });
});
