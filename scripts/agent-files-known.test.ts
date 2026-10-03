/**
 * *(M7, zip; spec §13.15 Agent files)* `scripts/agent-files-known.mjs`: the committed `agentFilesKnown.json` equals the
 * generator's output, the output is deterministic, and it is not append-only (a reverted template edit leaves nothing
 * behind). The history back to d40f3a4 is needed: in a shallow clone those tests are skipped (their titles say so).
 * The edit runs in a scratch clone (`git clone --shared`), never in this working tree. The check that needs no history
 * (every agent file of a freshly seeded project is known) is in src/cloud/workspace/agentFiles.test.ts.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../src/server/testSpawn';
import { OUTPUT, REPO, generateKnown } from './agent-files-known.mjs';

const shallow = (() => {
  try {
    return execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: REPO, encoding: 'utf8' }).trim() !== 'false';
  } catch {
    return true;
  }
})();

describe('agent-files-known.mjs', () => {
  it.skipIf(shallow)('agentFilesKnown.json equals the generator output — run `node scripts/agent-files-known.mjs` after a template change (skipped when it needs the full history (shallow clone))', () => {
    const committed = fs.readFileSync(path.join(REPO, OUTPUT), 'utf8');
    expect(committed).toBe(generateKnown());
  });

  it.skipIf(shallow)('deterministic, and not append-only: a template edit in a scratch clone, regenerated, reverted and regenerated, leaves the JSON as it was (skipped when it needs the full history (shallow clone))', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg known ids '));
    try {
      const clone = path.join(dir, 'clone');
      const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
      execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', REPO, clone], { env });
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', 'HEAD', '--', 'templates', 'scripts', '.gitattributes'], { cwd: clone, env });
      const first = generateKnown({ repo: clone });
      expect(generateKnown({ repo: clone })).toBe(first);
      const settings = path.join(clone, 'templates', 'project', '_claude', 'settings.json');
      const original = await fsp.readFile(settings);
      await fsp.writeFile(settings, Buffer.concat([original, Buffer.from('\n')]));
      const added = path.join(clone, 'templates', 'project', 'process', 'new-procedure.md');
      await fsp.writeFile(added, '# new\n');
      const edited = generateKnown({ repo: clone });
      expect(edited).not.toBe(first);
      const parsed = JSON.parse(edited) as { files: Record<string, { ids?: string[] }> };
      expect(Object.keys(parsed.files)).toContain('process/new-procedure.md');
      await fsp.writeFile(settings, original);
      await fsp.rm(added);
      expect(generateKnown({ repo: clone })).toBe(first);
    } finally {
      await removeTree(dir);
    }
  }, 120_000);

  it('refuses a repository without the history back to d40f3a4', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg known ids '));
    try {
      const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' };
      execFileSync('git', ['init', '--quiet', dir], { env });
      execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: dir, env });
      expect(() => generateKnown({ repo: dir })).toThrow();
    } finally {
      await removeTree(dir);
    }
  });
});
