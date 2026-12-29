import { describe, expect, it } from 'vitest';
import { runBrandCli } from './brandCli';
import { packCopy, SAMPLE_PACK } from './testing/samplePack';

async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runBrandCli(argv, { stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('halugraph-cloud brand check', () => {
  it('the sample pack is good, also with --strict', async () => {
    for (const more of [[], ['--strict']]) {
      const r = await run('check', SAMPLE_PACK, ...more);
      expect([r.code, r.err]).toEqual([0, '']);
      expect(r.out).toMatch(/\nbrand: ok — Sample Studio, dark and light, offers all AIs \(no agents list\), 0 error\(s\), 2 warning\(s\)$/);
    }
  });

  it('a gap is a warning, and with --strict an error; --json says the same', async () => {
    const c = await packCopy((y) => y.replace(/^  signIn\.h1:.*\n/m, ''));
    try {
      expect((await run('check', c.dir)).code).toBe(0);
      const strict = await run('check', '--strict', c.dir);
      expect(strict.code).toBe(1);
      expect(strict.out).toContain('error    texts.signIn.h1 is not given');
      const json = JSON.parse((await run('check', c.dir, '--strict', '--json')).out) as { ok: boolean; errors: { key: string }[] };
      expect([json.ok, json.errors.map((e) => e.key)]).toEqual([false, ['texts.signIn.h1']]);
    } finally {
      await c.close();
    }
  });

  it('a list of AIs is said in the last line and in --json; an AI this release does not know is an error', async () => {
    const c = await packCopy((y) => `${y}\nagents: [site, codex, later]\n`);
    try {
      const r = await run('check', c.dir);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/error    agents\.later is not an AI this release knows/);
      expect(r.out).toMatch(/\nbrand: .* — Sample Studio, dark and light, offers Sample AI or Codex, 1 error\(s\), 2 warning\(s\)$/);
      expect(JSON.parse((await run('check', c.dir, '--json')).out)).toMatchObject({ ok: false, agents: ['site', 'codex'] });
      expect(JSON.parse((await run('check', SAMPLE_PACK, '--json')).out)).not.toHaveProperty('agents');
    } finally {
      await c.close();
    }
  });

  it('a pack the gateway would not start with is refused', async () => {
    const c = await packCopy((y) => `${y}\nagents: []\n`);
    try {
      const r = await run('check', c.dir);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/^brand: refused — .*"agents" is empty: name at least one AI, or remove the line to offer all$/);
      expect(JSON.parse((await run('check', c.dir, '--json')).out)).toMatchObject({ ok: false, errors: [{ key: null }] });
    } finally {
      await c.close();
    }
  });

  it.each([[[]], [['render']], [['check']], [['check', 'a', 'b']], [['check', 'a', '--fast']]])('%j is a wrong command: exit 2 and the usage', async (argv) => {
    const r = await run(...argv);
    expect(r.code).toBe(2);
    expect(r.err).toContain('usage: halugraph-cloud brand check');
  });

  it('--help', async () => {
    expect(await run('--help')).toMatchObject({ code: 0, err: '' });
  });
});
