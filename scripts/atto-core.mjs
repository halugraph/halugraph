#!/usr/bin/env node
/**
 * The copy of atto's checker in `src/shared/atto/core/` (docs/spec.md §15.2): takes it from a checkout of its repository, compares
 * it, and makes the example reports of `src/shared/atto/examples/` again. Nobody edits the copy: a fault is mended in its own
 * repository, then this runs. No network, and nothing is written into the checkout.
 *
 *   node scripts/atto-core.mjs --from <checkout> [--commit <id>]   take the files as they are in a commit (default: HEAD)
 *   node scripts/atto-core.mjs --from <checkout> --working-tree    take them as they are on disk; SOURCE.json says `uncommitted`.
 *                                                                  Only until the commit is there: then run it without this flag
 *   … --check                                                      change nothing; exit 1 when something differs
 *   node scripts/atto-core.mjs --examples                          only the example reports, from the copy that is here
 *
 * Copied: the seven files that read, check and report (not the interpreter, not the generator: nothing runs here), the license,
 * and the language's example programs as `programs/`. `SOURCE.json` holds where they are from and the sha256 of each.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HERE = 'src/shared/atto';
export const REPOSITORY = 'https://github.com/nilware-io/orgasm';
export const CORE = 'atto2/core';
export const MODULES = ['syntax', 'number', 'names', 'solve', 'check', 'print', 'report'];
export const PROGRAMS = ['same', 'tour', 'errors', 'clock', 'curves', 'mandelbrot', 'primes', 'root', 'synth'];

/** Copied file (below `src/shared/atto/`) → its place in the other repository. */
export const FILES = {
  'core/LICENSE': 'LICENSE',
  ...Object.fromEntries(MODULES.map((m) => [`core/${m}.ts`, `${CORE}/src/${m}.ts`])),
  ...Object.fromEntries(PROGRAMS.map((p) => [`programs/${p}.atto`, `${CORE}/examples/${p}.atto`])),
};

export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** The files and `SOURCE.json` as they should be here: relative path → bytes. */
export function take({ from, commit = 'HEAD', workingTree = false }) {
  const git = (...args) => execFileSync('git', ['-C', from, ...args], { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const id = git('rev-parse', '--verify', `${workingTree ? 'HEAD' : commit}^{commit}`).toString().trim();
  const out = {};
  for (const [to, source] of Object.entries(FILES)) out[to] = workingTree ? fs.readFileSync(path.join(from, source)) : git('show', `${id}:${source}`);
  const source = { repository: REPOSITORY, path: CORE, commit: id, ...(workingTree ? { uncommitted: true } : {}), files: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, sha256(v)])) };
  out['core/SOURCE.json'] = Buffer.from(`${JSON.stringify(source, null, 2)}\n`);
  return out;
}

/** The example files as the copy that is in `repo` makes them: relative path → text. */
export async function examples(repo = REPO) {
  const { tsImport } = await import('tsx/esm/api');
  const { makeExamples } = await tsImport(pathToFileURL(path.join(repo, HERE, 'makeExamples.ts')).href, import.meta.url);
  const read = (file) => fs.readFileSync(path.join(repo, HERE, file), 'utf8');
  return makeExamples((name) => read(`programs/${name}.atto`));
}

async function main(argv) {
  const at = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const from = at('--from');
  const check = argv.includes('--check');
  const only = argv.includes('--examples');
  if (!from && !only) {
    console.error('usage: node scripts/atto-core.mjs --from <checkout> [--commit <id> | --working-tree] [--check]\n       node scripts/atto-core.mjs --examples [--check]');
    return 2;
  }
  let differs = 0;
  const put = (files) => {
    for (const [rel, bytes] of Object.entries(files)) {
      const file = path.join(REPO, HERE, rel);
      const old = fs.existsSync(file) ? fs.readFileSync(file) : null;
      if (old?.equals(Buffer.from(bytes))) continue;
      differs++;
      console.log(`${check ? 'differs' : 'written'}: ${HERE}/${rel}`);
      if (check) continue;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
    }
  };
  if (from) put(take({ from: path.resolve(from), commit: at('--commit'), workingTree: argv.includes('--working-tree') }));
  put(await examples());
  if (!differs) console.log('nothing to change');
  return check && differs ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
