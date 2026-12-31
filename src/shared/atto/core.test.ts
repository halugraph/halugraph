import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FILES, HERE, MODULES, PROGRAMS, REPOSITORY, examples, sha256 } from '../../../scripts/atto-core.mjs';
import type { AttoExample } from './contract';
import { eachLine, eachPart, partsOf } from './shape';

const read = (file: string) => readFileSync(join(__dirname, file));
const source = JSON.parse(read('core/SOURCE.json').toString('utf8')) as { repository: string; path: string; commit: string; files: Record<string, string> };

describe('the copy of the checker (spec §15.2)', () => {
  it('is exactly the files that SOURCE.json names, byte for byte', () => {
    expect(source.repository).toBe(REPOSITORY);
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(source.files).sort()).toEqual(Object.keys(FILES).sort());
    for (const [file, hash] of Object.entries(source.files)) expect(sha256(read(file)), `${HERE}/${file} was edited here: mend it in its own repository, then run scripts/atto-core.mjs`).toBe(hash);
    expect(readdirSync(join(__dirname, 'core')).sort()).toEqual(['LICENSE', 'SOURCE.json', ...MODULES.map((m) => `${m}.ts`)].sort());
    expect(readdirSync(join(__dirname, 'programs')).sort()).toEqual(PROGRAMS.map((p) => `${p}.atto`).sort());
  });

  it('imports only itself, and nothing of Node or the page', () => {
    for (const m of MODULES) {
      const text = read(`core/${m}.ts`).toString('utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      for (const [, from] of text.matchAll(/from ['"]([^'"]+)['"]/g)) expect(MODULES.map((x) => `./${x}.ts`), `${m}: ${from}`).toContain(from);
      expect(text, m).not.toMatch(/\b(?:window|document|localStorage|process|globalThis|require)\b[.(]/);
      expect(text, m).not.toMatch(/Math\.random|new Function|\beval\(/);
    }
  });

  it('makes the examples that are stored', async () => {
    const made = await examples();
    expect(Object.keys(made).map((f) => f.slice('examples/'.length)).sort()).toEqual(readdirSync(join(__dirname, 'examples')).sort());
    for (const [file, text] of Object.entries(made)) expect(read(file).toString('utf8') === text, `${file} is old: run node scripts/atto-core.mjs --examples`).toBe(true);
  });
});

describe('the examples', () => {
  const all = readdirSync(join(__dirname, 'examples')).map((f): [string, AttoExample] => [f, JSON.parse(read(`examples/${f}`).toString('utf8')) as AttoExample]);

  it.each(all)('%s: every id of the report is in the shape, and every key is there once', (_, e) => {
    const ids = new Set<string>();
    const keys: string[] = [];
    const add = (x: { id?: string; key: string }) => {
      if (x.id) ids.add(x.id);
      keys.push(x.key);
    };
    for (const f of e.shape.functions) {
      add(f);
      f.params.forEach(add);
      eachLine(f.body, (l) => {
        add(l);
        l.blocks?.forEach(add);
        eachPart(partsOf(l), (p) => {
          add(p);
          p.params?.forEach(add);
        });
      });
    }
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every((k) => k !== '')).toBe(true);
    for (const w of e.shape.wires) expect([ids.has(w.from), ids.has(w.to)]).toEqual([true, true]);
    for (const x of [...e.report!.functions, ...e.report!.lambdas]) {
      expect(ids.has(x.node)).toBe(true);
      for (const p of x.places ?? []) expect(ids.has(p.node)).toBe(true);
      for (const n of x.needs ?? []) for (const id of [n.node, ...n.trail, ...n.ports!]) expect(ids.has(id), id).toBe(true);
      for (const u of x.instances) for (const p of [...u.places!, ...u.calls!]) expect(ids.has(p.node)).toBe(true);
    }
  });

  it('are programs without errors, but for the three that show errors', () => {
    expect(all.filter(([, e]) => e.report!.errors.length).map(([f]) => f)).toEqual(['broken.json', 'errors.json', 'no-header.json']);
  });

  it('change-after tells the two types that changed, on lines nobody edited', () => {
    const { changes } = all.find(([f]) => f === 'change-after.json')![1];
    expect(changes.map((c) => [c.what, c.label, c.before, c.after, c.edited])).toEqual([
      ['result', 'mix', 'int', 'float', false],
      ['name', 'sum', 'int', 'float', false],
    ]);
  });
});
