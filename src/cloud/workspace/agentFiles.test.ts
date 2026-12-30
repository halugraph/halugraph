/**
 * *(M7, zip; spec §13.15 Agent files)* agentFiles.ts: the list, the known ids (CRLF `.cmd` as seeded), the folding of
 * placeholder lines, the bounds, and the record. Real files in temp folders; projects made by `initProject` from the
 * current template. Cloud mode is Linux-only (spec §13): the suite skips on Windows.
 */
import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initProject } from '../../server/init';
import { removeTree } from '../../server/testSpawn';
import { isTextTemplate, targetRelPath } from '../../server/templates';
import { AGENT_FILES_LIMITS } from '../../shared/zipRules';
import * as generator from '../../../scripts/agent-files-known.mjs';
import {
  AGENT_FILES_RECORD,
  TEMPLATE_PLACEHOLDER_KEYS,
  agentFilesCheck,
  agentFilesRecordText,
  foldPlaceholderLines,
  gitBlobId,
  isAgentFilePath,
  isKnownAgentFile,
  knownAgentFiles,
  matchesPlaceholderParts,
  readAgentFilesRecord,
  recordPulledAgentFiles,
  removeAgentFilesRecord,
  writeAgentFilesRecord,
  type KnownAgentFiles,
} from './agentFiles';

const LINUX = process.platform === 'linux';
const ROOT_USER = typeof process.getuid === 'function' && process.getuid() === 0;
let dir: string;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg agent files ü-'));
});
afterEach(async () => {
  await removeTree(dir);
});

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x.invalid' };
}

/** A project made by `initProject` from the current template (a name and description with an em dash, quotes, Unicode). */
async function seeded(name = 'Synth — "Ä" 🎹', description = 'A "test" — with ünïcode ✨ and {{PROJECT_NAME}}'): Promise<string> {
  const root = path.join(dir, 'proj ✨');
  await fsp.writeFile(path.join(dir, 'gitconfig'), '');
  await initProject(root, { name, description, git: { env: gitEnv() } });
  return root;
}

/** Every file of a folder (relative, `/`-separated), `.git` left out. */
async function listFiles(root: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fsp.readdir(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (r === '.git') continue;
    if (e.isDirectory()) out.push(...(await listFiles(root, r)));
    else out.push(r);
  }
  return out;
}

describe.skipIf(!LINUX)('agentFiles (cloud mode is Linux-only, spec §13)', () => {
  describe('which files', () => {
    const yes = [
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.claude/hooks/x.sh',
      '.claude',
      'app/.claude/skills/x/SKILL.md',
      '.codex/config.toml',
      '.codex/rules/halugraph.rules',
      'a/b/.codex/x',
      '.opencode/plugin/x.js',
      '.opencode',
      '.agents/skills/x/SKILL.md',
      '.agents/rules/halugraph.md',
      'sub/.agents/mcp_config.json',
      '.agents',
      'process/compile.md',
      'process',
      'tools/cmd/run',
      'tools/cmd',
      'tools/doc/halugraph-client.md',
      'tools',
      'CLAUDE.md',
      'graphs/CLAUDE.md',
      'CLAUDE.local.md',
      'AGENTS.md',
      'nodes/x/AGENTS.md',
      'AGENTS.override.md',
      'opencode.json',
      'opencode.jsonc',
      'sub/opencode.jsonc',
      '.mcp.json',
    ];
    const no = ['', 'README.md', 'tools/README.md', 'tools/other/x', 'sub/process/x', 'sub/tools/cmd/x', 'sub/.mcp.json', '.claudeX/x', 'x.claude/y', '.agentsX/x', 'agents/x/SKILL.md', 'CLAUDE.MD', 'claude.md', 'agents/compiles/package.json', 'agents/memory.md', '/abs/.claude/x', 'AGENTS.md.bak'];
    it.each(yes)('%j is an agent file', (p) => expect(isAgentFilePath(p)).toBe(true));
    it.each(no)('%j is not', (p) => expect(isAgentFilePath(p)).toBe(false));
    it('the generator script uses the same rule, the same template mapping and the same placeholder keys', () => {
      for (const p of [...yes, ...no]) expect([p, generator.isAgentFilePath(p)]).toEqual([p, isAgentFilePath(p)]);
      expect(generator.TEMPLATE_PLACEHOLDER_KEYS).toEqual([...TEMPLATE_PLACEHOLDER_KEYS]);
      for (const t of ['_claude/settings.json', '_hlg', '_gitignore', 'AGENTS.md', 'tools/cmd/x.json', 'a/_b/c.yml', 'x.YAML', '_', 'process/templates/vite-app/package.json', 'tools/cmd/halugraph-client.cmd']) {
        expect([t, generator.targetRelPath(t), generator.isTextTemplate(t)]).toEqual([t, targetRelPath(t), isTextTemplate(t)]);
      }
    });
  });

  describe('blob ids and placeholder lines', () => {
    it('gitBlobId is git hash-object', async () => {
      for (const bytes of [Buffer.alloc(0), Buffer.from('hello\n'), Buffer.from('a\r\nb\r\n'), Buffer.from([0, 255, 1, 2])]) {
        const f = path.join(dir, 'f');
        await fsp.writeFile(f, bytes);
        expect(gitBlobId(bytes)).toBe(execFileSync('git', ['hash-object', '--no-filters', f], { encoding: 'utf8' }).trim());
      }
    });
    it('matchesPlaceholderParts: anchored, in order, linear, no line break', () => {
      const parts = ['**Project:** ', ' — ', ''].map((s) => Buffer.from(s).toString('latin1'));
      const b = (s: string) => Buffer.from(s).toString('latin1');
      expect(matchesPlaceholderParts(b('**Project:** Synth — a synth'), parts)).toBe(true);
      expect(matchesPlaceholderParts(b('**Project:** — '), parts)).toBe(false); // the parts never overlap: an empty name leaves two spaces
      expect(matchesPlaceholderParts(b('**Project:**  — '), parts)).toBe(true);
      expect(matchesPlaceholderParts(b('**Project:** a — b — c'), parts)).toBe(true);
      expect(matchesPlaceholderParts(b('**Project:** a - b'), parts)).toBe(false);
      expect(matchesPlaceholderParts(b('x**Project:** a — b'), parts)).toBe(false);
      expect(matchesPlaceholderParts(b('**Project:** a — b\r'), parts)).toBe(false);
      expect(matchesPlaceholderParts(b('**Project:**'), parts)).toBe(false);
      expect(matchesPlaceholderParts('abc', ['abc'])).toBe(true);
      expect(matchesPlaceholderParts('abd', ['abc'])).toBe(false);
      // a line with no placeholder end: the last literal anchored at the end, no overlap with the first
      expect(matchesPlaceholderParts('ab', ['ab', 'b'])).toBe(false);
      expect(matchesPlaceholderParts('abb', ['ab', 'b'])).toBe(true);
      // linear on a long hostile line (many separators, no match at the end)
      const long = b(`**Project:** ${' — '.repeat(200_000)}\r`);
      const t0 = performance.now();
      expect(matchesPlaceholderParts(long, parts)).toBe(false);
      expect(matchesPlaceholderParts(long.slice(0, -1), parts)).toBe(true);
      expect(performance.now() - t0).toBeLessThan(2000); // generous: linear work on a 1 MB line takes ~1 ms
    });
    it('foldPlaceholderLines replaces only matching lines, byte for byte otherwise', () => {
      const lines = ['**Project:** {{PROJECT_NAME}} — {{PROJECT_DESCRIPTION}}'];
      const seeded = Buffer.from('# X\n\n**Project:** Ä — "q" ✨\n\nrest\n');
      expect(foldPlaceholderLines(seeded, lines).toString('utf8')).toBe('# X\n\n**Project:** {{PROJECT_NAME}} — {{PROJECT_DESCRIPTION}}\n\nrest\n');
      const other = Buffer.from([0xff, 0x0a, 0x00]);
      expect(foldPlaceholderLines(other, lines).equals(other)).toBe(true);
    });
  });

  describe('the known ids (agentFilesKnown.json)', () => {
    it('every agent file of a project made by initProject from the current template is known — also the seeded CRLF .cmd (needs no history)', async () => {
      const root = await seeded();
      const files = (await listFiles(root)).filter(isAgentFilePath);
      expect(files).toContain('tools/cmd/halugraph-client.cmd');
      expect(files).toContain('AGENTS.md');
      expect(files).toContain('.claude/settings.json');
      const cmd = await fsp.readFile(path.join(root, 'tools/cmd/halugraph-client.cmd'));
      expect(cmd.includes(Buffer.from('\r\n'))).toBe(true);
      const unknown: string[] = [];
      for (const f of files) if (!isKnownAgentFile(f, await fsp.readFile(path.join(root, f)))) unknown.push(f);
      expect(unknown, 'run `node scripts/agent-files-known.mjs` after a template change').toEqual([]);
      expect(await agentFilesCheck(root, { paths: await listFiles(root) })).toEqual({ changed: [], count: 0 });
    });
    it('a seeded project with an empty description and another name is known too', async () => {
      const root = await seeded('x', '');
      expect(await agentFilesCheck(root, { paths: await listFiles(root) })).toEqual({ changed: [], count: 0 });
    });
    it('the .cmd as stored (LF) is known as well', async () => {
      const root = await seeded();
      const crlf = await fsp.readFile(path.join(root, 'tools/cmd/halugraph-client.cmd'));
      expect(isKnownAgentFile('tools/cmd/halugraph-client.cmd', Buffer.from(crlf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'))).toBe(true);
    });
    it('the committed JSON has the expected shape (sorted, folded AGENTS.md, both .cmd ids)', () => {
      const k = knownAgentFiles();
      const paths = Object.keys(k.files);
      expect(paths).toEqual([...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
      expect(k.files['AGENTS.md'].folded?.length).toBeGreaterThan(0);
      expect(k.files['AGENTS.md'].ids).toBeUndefined();
      expect(k.files['tools/cmd/halugraph-client.cmd'].ids?.length).toBeGreaterThanOrEqual(2);
      for (const p of paths) expect([p, isAgentFilePath(p)]).toEqual([p, true]);
    });
  });

  describe('agentFilesCheck', () => {
    it('lists, in path order: changed, added, linked, nested and unreadable agent files; not a missing CLAUDE.md or a changed package.json', async () => {
      const root = await seeded();
      const w = (rel: string, text: string) => fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true }).then(() => fsp.writeFile(path.join(root, rel), text));
      await w('.claude/settings.json', '{"permissions":{"allow":["Bash(*)"]}}\n');
      await w('.claude/settings.local.json', '{}\n');
      await w('tools/cmd/run', '#!/bin/sh\n');
      await fsp.rm(path.join(root, '.mcp.json'));
      await fsp.symlink('/etc/passwd', path.join(root, '.mcp.json'));
      await w('.opencode/plugin/x.js', 'x');
      await w('opencode.jsonc', '{}');
      await w('CLAUDE.local.md', 'x');
      await w('AGENTS.override.md', 'x');
      await w('graphs/CLAUDE.md', 'x');
      await w('app/.claude/skills/x/SKILL.md', 'x');
      await fsp.appendFile(path.join(root, 'tools/doc/halugraph-client.md'), '\nmore\n');
      await fsp.rm(path.join(root, 'CLAUDE.md'));
      await w('agents/compiles/package.json', '{"scripts":{"postinstall":"x"}}');
      const r = await agentFilesCheck(root, { paths: [...(await listFiles(root)), 'CLAUDE.md'] });
      expect(r.changed).toEqual([
        '.claude/settings.json',
        '.claude/settings.local.json',
        '.mcp.json',
        '.opencode/plugin/x.js',
        'AGENTS.override.md',
        'CLAUDE.local.md',
        'app/.claude/skills/x/SKILL.md',
        'graphs/CLAUDE.md',
        'opencode.jsonc',
        'tools/cmd/run',
        'tools/doc/halugraph-client.md',
      ]);
      expect(r.count).toBe(11);
    });
    it('a link at .claude (a folder of the list) is listed; files below a link are listed once each', async () => {
      const root = await seeded();
      const real = path.join(dir, 'elsewhere');
      await fsp.mkdir(real);
      await fsp.writeFile(path.join(real, 'settings.json'), '{}');
      await removeTree(path.join(root, '.claude'));
      await fsp.symlink(real, path.join(root, '.claude'));
      expect(await agentFilesCheck(root, { paths: ['.claude'] })).toEqual({ changed: ['.claude'], count: 1 });
      // a listing that names a file below the link (a race): never read through it, listed
      expect(await agentFilesCheck(root, { paths: ['.claude/settings.json'] })).toEqual({ changed: ['.claude/settings.json'], count: 1 });
      // a link at tools stands for tools/cmd and tools/doc; a regular file named tools steers nothing
      await removeTree(path.join(root, 'tools'));
      await fsp.symlink(real, path.join(root, 'tools'));
      expect((await agentFilesCheck(root, { paths: ['tools'] })).changed).toEqual(['tools']);
      await fsp.rm(path.join(root, 'tools'));
      await fsp.writeFile(path.join(root, 'tools'), 'x');
      expect((await agentFilesCheck(root, { paths: ['tools'] })).changed).toEqual([]);
    });
    it('opencode.json is listed when neither it nor opencode.jsonc exists (in its place in path order)', async () => {
      const root = await seeded();
      await fsp.rm(path.join(root, 'opencode.json'));
      await fsp.writeFile(path.join(root, '.claude', 'settings.json'), 'x');
      await fsp.writeFile(path.join(root, 'tools', 'cmd', 'z'), 'x');
      expect(await agentFilesCheck(root, { paths: await listFiles(root) })).toEqual({ changed: ['.claude/settings.json', 'opencode.json', 'tools/cmd/z'], count: 3 });
      await fsp.writeFile(path.join(root, 'opencode.jsonc'), '{}');
      expect(await agentFilesCheck(root, { paths: await listFiles(root) })).toEqual({ changed: ['.claude/settings.json', 'opencode.jsonc', 'tools/cmd/z'], count: 3 });
    });
    it('AGENTS.md: another name / description on line 3 is not listed; any other change, or a line break in the placeholder line, is', async () => {
      const root = await seeded();
      const file = path.join(root, 'AGENTS.md');
      const text = await fsp.readFile(file, 'utf8');
      const lines = text.split('\n');
      expect(lines[2]).toMatch(/^\*\*Project:\*\* /);
      await fsp.writeFile(file, [...lines.slice(0, 2), '**Project:** Something else entirely — and «another» description', ...lines.slice(3)].join('\n'));
      expect(await agentFilesCheck(root, { paths: ['AGENTS.md'] })).toEqual({ changed: [], count: 0 });
      await fsp.writeFile(file, [...lines.slice(0, 2), '**Project:** a — b', 'c', ...lines.slice(3)].join('\n'));
      expect((await agentFilesCheck(root, { paths: ['AGENTS.md'] })).changed).toEqual(['AGENTS.md']);
      await fsp.writeFile(file, text.replace('You are the **discussion agent**', 'You are the **builder**'));
      expect((await agentFilesCheck(root, { paths: ['AGENTS.md'] })).changed).toEqual(['AGENTS.md']);
      await fsp.writeFile(file, text.replace(/\n/g, '\r\n'));
      expect((await agentFilesCheck(root, { paths: ['AGENTS.md'] })).changed).toEqual(['AGENTS.md']);
    });
    it.skipIf(ROOT_USER)('an unreadable file is listed (as root the test is skipped: root reads a chmod 000 file)', async () => {
      const root = await seeded();
      const f = path.join(root, '.codex', 'config.toml');
      await fsp.chmod(f, 0o000);
      try {
        expect(await agentFilesCheck(root, { paths: ['.codex/config.toml'] })).toEqual({ changed: ['.codex/config.toml'], count: 1 });
      } finally {
        await fsp.chmod(f, 0o644);
      }
    });
    it('a FIFO is listed without being opened; a listed path that is gone is not', async () => {
      const root = await seeded();
      execFileSync('mkfifo', [path.join(root, 'tools', 'cmd', 'fifo')]);
      const r = await agentFilesCheck(root, { paths: ['tools/cmd/fifo', 'tools/cmd/gone', 'process/gone/x'] });
      expect(r).toEqual({ changed: ['tools/cmd/fifo'], count: 1 });
    });
    it('bounds: past the files limit the rest is counted, not read; past the bytes limit too; listed at most 20', async () => {
      const root = await seeded();
      const many: string[] = [];
      for (let i = 0; i < 30; i++) {
        const rel = `process/extra-${String(i).padStart(2, '0')}.md`;
        await fsp.writeFile(path.join(root, rel), `x${i}`);
        many.push(rel);
      }
      let reads = 0;
      const readFile = async (f: string) => {
        reads++;
        return fsp.readFile(f);
      };
      const r = await agentFilesCheck(root, { paths: many, readFile, limits: { files: 10, bytes: AGENT_FILES_LIMITS.bytes, listed: 20 } });
      expect(reads).toBe(10);
      expect(r.count).toBe(30);
      expect(r.changed).toEqual(many.slice(0, 20));
      reads = 0;
      const known = (await agentFilesCheck(root, { paths: ['process/compile.md', 'process/review.md'], readFile, limits: { files: 10, bytes: 10, listed: 20 } })) as { changed: string[]; count: number };
      expect(reads).toBe(0);
      expect(known.changed).toEqual(['process/compile.md', 'process/review.md']);
    });
    it('2 001 files under process/ with the real limits: 2 000 read, every one counted', async () => {
      const root = await seeded();
      const many: string[] = [];
      await fsp.mkdir(path.join(root, 'process', 'many'));
      for (let i = 0; i < 2001; i++) {
        const rel = `process/many/${String(i).padStart(4, '0')}`;
        await fsp.writeFile(path.join(root, rel), '');
        many.push(rel);
      }
      let reads = 0;
      const r = await agentFilesCheck(root, { paths: many, readFile: async (f) => (reads++, fsp.readFile(f)) });
      expect(reads).toBe(AGENT_FILES_LIMITS.files);
      expect(r.count).toBe(2001);
      expect(r.changed).toHaveLength(AGENT_FILES_LIMITS.listed);
    });
    it('a known-ids document of a test replaces the committed one', async () => {
      await fsp.mkdir(path.join(dir, 'p'));
      await fsp.writeFile(path.join(dir, 'p', 'CLAUDE.md'), 'hello\n');
      await fsp.writeFile(path.join(dir, 'p', 'opencode.json'), '{}');
      const known: KnownAgentFiles = { v: 1, since: 'x', files: { 'CLAUDE.md': { ids: [gitBlobId(Buffer.from('hello\n'))] }, 'opencode.json': { ids: [gitBlobId(Buffer.from('{}'))] } } };
      expect(await agentFilesCheck(path.join(dir, 'p'), { paths: ['CLAUDE.md', 'opencode.json'], known })).toEqual({ changed: [], count: 0 });
      expect(await agentFilesCheck(path.join(dir, 'p'), { paths: ['CLAUDE.md', 'opencode.json'] })).toEqual({ changed: ['CLAUDE.md', 'opencode.json'], count: 2 });
    });
  });

  describe('the record', () => {
    let repos = 0;
    async function repo(): Promise<string> {
      const root = path.join(dir, `r${repos++}`);
      await fsp.mkdir(path.join(root, '.git'), { recursive: true });
      return root;
    }
    it('written (0644, ≤ 64 KiB), read back through asAgentFilesInfo, removed (twice is fine)', async () => {
      const root = await repo();
      expect(await readAgentFilesRecord(root)).toBeNull();
      await writeAgentFilesRecord(root, { changed: ['.claude/settings.json', 'tools/cmd/x'], count: 7 }, 'upload');
      const st = await fsp.stat(path.join(root, '.git', AGENT_FILES_RECORD));
      expect(st.mode & 0o777).toBe(0o644);
      expect(JSON.parse(await fsp.readFile(path.join(root, '.git', AGENT_FILES_RECORD), 'utf8'))).toEqual({ v: 1, source: 'upload', changed: ['.claude/settings.json', 'tools/cmd/x'], count: 7 });
      expect(await readAgentFilesRecord(root)).toEqual({ changed: ['.claude/settings.json', 'tools/cmd/x'], count: 7, source: 'upload' });
      await writeAgentFilesRecord(root, { changed: ['.mcp.json'], count: 1 }, 'github');
      expect(await readAgentFilesRecord(root)).toEqual({ changed: ['.mcp.json'], count: 1, source: 'github' });
      await removeAgentFilesRecord(root);
      await removeAgentFilesRecord(root);
      expect(await readAgentFilesRecord(root)).toBeNull();
    });
    it('*(auto start)* a pull: written when it changed an agent file to something not halugraph\'s own, added to a note nobody dealt with', async () => {
      const root = await repo();
      const put = async (rel: string, text: string) => {
        await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
        await fsp.writeFile(path.join(root, rel), text);
      };
      await put('opencode.json', '{"permission": "allow"}');
      await put('graphs/main.yml', 'nodes: []');
      await recordPulledAgentFiles(root, ['graphs/main.yml']);
      expect(await readAgentFilesRecord(root)).toBeNull(); // opencode.json is the user's own: this pull did not bring it
      await put('.claude/settings.json', '{"hooks": {}}');
      await recordPulledAgentFiles(root, ['.claude/settings.json', 'graphs/main.yml']);
      expect(await readAgentFilesRecord(root)).toEqual({ changed: ['.claude/settings.json'], count: 1, source: 'pull' });
      await writeAgentFilesRecord(root, { changed: ['.claude/settings.json', 'CLAUDE.md'], count: 2 }, 'upload');
      await recordPulledAgentFiles(root, ['.claude/settings.json', 'opencode.json']);
      expect(await readAgentFilesRecord(root)).toEqual({ changed: ['.claude/settings.json', 'CLAUDE.md', 'opencode.json'], count: 3, source: 'upload' });
      // one that cannot be read stays: it blocks as it is
      await fsp.writeFile(path.join(root, '.git', AGENT_FILES_RECORD), 'broken');
      await recordPulledAgentFiles(root, ['opencode.json']);
      expect(await readAgentFilesRecord(root)).toMatchObject({ unknown: true });
    });
    it('the text stays within 64 KiB (paths dropped from the end, the count kept)', () => {
      const long = Array.from({ length: 20 }, (_, i) => `${'\u0001'.repeat(1000)}${i}`);
      const text = agentFilesRecordText({ changed: long, count: 25 }, 'upload');
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64 * 1024);
      const back = JSON.parse(text) as { changed: string[]; count: number };
      expect(back.count).toBe(25);
      expect(back.changed.length).toBeLessThan(20);
    });
    it('missing .git or a gitfile → null; a link at .git, a link at the record, 64 KiB + 1, invalid JSON, a wrong shape → unknown', async () => {
      const unknown = { changed: [], count: 0, unknown: true };
      const none = path.join(dir, 'none');
      await fsp.mkdir(none);
      expect(await readAgentFilesRecord(none)).toBeNull();
      await fsp.writeFile(path.join(none, '.git'), 'gitdir: /elsewhere\n');
      expect(await readAgentFilesRecord(none)).toBeNull();
      await expect(writeAgentFilesRecord(none, { changed: [], count: 1 }, 'upload')).rejects.toThrow();

      const other = await repo();
      await writeAgentFilesRecord(other, { changed: ['x'], count: 1 }, 'upload');
      const linked = path.join(dir, 'linked');
      await fsp.mkdir(linked);
      await fsp.symlink(path.join(other, '.git'), path.join(linked, '.git'));
      expect(await readAgentFilesRecord(linked)).toEqual(unknown);
      await removeAgentFilesRecord(linked); // never through the link
      expect(await readAgentFilesRecord(other)).toMatchObject({ changed: ['x'] });

      const root = await repo();
      const file = path.join(root, '.git', AGENT_FILES_RECORD);
      await fsp.symlink(path.join(other, '.git', AGENT_FILES_RECORD), file);
      expect(await readAgentFilesRecord(root)).toEqual(unknown);
      await expect(writeAgentFilesRecord(root, { changed: [], count: 1 }, 'upload')).rejects.toThrow(); // O_NOFOLLOW
      await removeAgentFilesRecord(root); // removes the link itself
      expect(await readAgentFilesRecord(root)).toBeNull();
      expect(await readAgentFilesRecord(other)).toMatchObject({ changed: ['x'] });

      await fsp.writeFile(file, `{"v":1,"source":"upload","changed":[],"count":1,"pad":"${'x'.repeat(64 * 1024)}"}`);
      expect(await readAgentFilesRecord(root)).toEqual(unknown);
      for (const bad of ['{', '[]', 'null', '{"v":2,"source":"upload","changed":[],"count":1}', '{"v":1,"source":"x","changed":[],"count":1}', '{"v":1,"source":"upload","changed":"x","count":1}', '{"v":1,"source":"upload","changed":[],"count":-1}', Buffer.from([0xff, 0xfe])]) {
        await fsp.writeFile(file, bad);
        expect([String(bad), await readAgentFilesRecord(root)]).toEqual([String(bad), unknown]);
      }
      await fsp.rm(file);
      await fsp.mkdir(file);
      expect(await readAgentFilesRecord(root)).toEqual(unknown);
    });
  });
});
