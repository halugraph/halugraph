/**
 * *(brands, spec §13.18)* `halugraph-cloud brand check <dir> [--strict] [--json]`: reads a brand pack exactly as the gateway's
 * start does and names everything the gateway would leave out, make up or find hard to read. `--strict` is for a pack's own
 * tests: a gap is an error too, so an update of halugraph with a new text is noticed there and not by a visitor. It never
 * looks at the owner of the files (a pack is checked before it is installed; doctor checks the installed one).
 */
import path from 'node:path';
import { offerText } from '../shared/offeredAgents';
import { problemLevel, readBrandPack, type BrandProblem } from './brandPack';

const USAGE = [
  'usage: halugraph-cloud brand check <dir> [--strict] [--json]',
  '',
  "Checks a brand pack (cloud.yaml's brand:, spec §13.18): brand.yaml, its files, and the contrast of its colours.",
  '--strict: a text, colour or file the pack does not give, and a key that is not used, are errors as well.',
  'Exit 0 when the pack is good (warnings are allowed), 1 when it is not, 2 for a wrong command.',
].join('\n');

export interface BrandCliOptions {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export async function runBrandCli(argv: string[], o: BrandCliOptions = {}): Promise<number> {
  const out = o.stdout ?? ((l: string) => console.log(l));
  const err = o.stderr ?? ((l: string) => console.error(l));
  const usage = (problem: string) => {
    err(`halugraph-cloud brand: ${problem}`);
    err(USAGE);
    return 2;
  };
  if (argv.includes('--help') || argv.includes('-h')) {
    out(USAGE);
    return 0;
  }
  const [cmd, ...rest] = argv;
  if (cmd !== 'check') return usage(cmd === undefined ? 'a command is required' : `unknown command ${JSON.stringify(cmd)}`);
  let dir: string | null = null;
  let strict = false;
  let json = false;
  for (const a of rest) {
    if (a === '--strict') strict = true;
    else if (a === '--json') json = true;
    else if (a.startsWith('-')) return usage(`unknown option ${JSON.stringify(a)}`);
    else if (a === '' || dir !== null) return usage('check takes one folder');
    else dir = a;
  }
  if (dir === null) return usage('check needs a folder');

  const r = await readBrandPack(path.resolve(dir));
  if (!r.ok) {
    if (json) out(JSON.stringify({ ok: false, errors: [{ key: null, message: r.problem }], warnings: [] }, null, 2));
    else out(`brand: refused — ${r.problem}`);
    return 1;
  }
  const { brand, problems } = r.pack;
  // always said: a list that is not there offers every AI
  const offers = brand.agents ? offerText(brand.agents, brand.aiName) : 'all AIs (no agents list)';
  const of = (level: 'error' | 'warning') => problems.filter((p) => problemLevel(p, strict) === level);
  const [errors, warnings] = [of('error'), of('warning')];
  if (json) {
    const plain = ({ kind, key, message }: BrandProblem) => ({ kind, key, message });
    out(JSON.stringify({ ok: errors.length === 0, name: brand.name, modes: brand.look!.modes, ...(brand.agents ? { agents: brand.agents } : {}), errors: errors.map(plain), warnings: warnings.map(plain) }, null, 2));
  } else {
    for (const p of errors) out(`error    ${p.key} ${p.message}`);
    for (const p of warnings) out(`warning  ${p.key} ${p.message}`);
    out(`brand: ${errors.length === 0 ? 'ok' : 'refused'} — ${brand.name}, ${brand.look!.modes.join(' and ')}, offers ${offers}, ${errors.length} error(s), ${warnings.length} warning(s)`);
  }
  return errors.length === 0 ? 0 : 1;
}
