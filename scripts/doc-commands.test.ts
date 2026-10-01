/**
 * Commands the documentation tells a Windows user to type (M4, spec §10) must survive a user folder with
 * a space in it (`C:\Users\Ada Lovelace`): a `halugraph` / `halugraph.cmd` argument built from
 * `%USERPROFILE%` (cmd.exe) or `$env:USERPROFILE` (PowerShell) is double-quoted. Unquoted, cmd.exe and
 * PowerShell split it and halugraph stops with "too many arguments" (seen on real Windows).
 *
 * Scans the user-facing docs and the generator of the wip READMEs (scripts/make-wip.mjs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function docFiles(): string[] {
  const out = ['README.md', 'AGENTS.md', 'PROCESS.md', 'CHANGELOG.md', 'scripts/make-wip.mjs', 'templates/project/AGENTS.md'];
  for (const dir of ['docs', 'docs/user']) {
    for (const f of fs.readdirSync(path.join(REPO, dir))) if (f.endsWith('.md')) out.push(`${dir}/${f}`);
  }
  return out.filter((f) => fs.existsSync(path.join(REPO, f)));
}

/**
 * The launcher (possibly the end of a template expression: `…'halugraph.cmd')}`), then an argument that
 * starts with the user's profile folder but not with a quote.
 */
const UNQUOTED_PROFILE_ARG = /\bhalugraph(?:\.cmd|\.js)?['")}]*\s+(?:init\s+)?(?:%USERPROFILE%|\$env:USERPROFILE)/;

function unquotedProfileArgs(text: string): string[] {
  return text.split('\n').filter((l) => UNQUOTED_PROFILE_ARG.test(l));
}

describe('documented Windows commands', () => {
  it('the rule catches an unquoted profile folder and accepts a quoted one', () => {
    expect(unquotedProfileArgs('bin\\halugraph.cmd %USERPROFILE%\\art\\x')).toHaveLength(1);
    expect(unquotedProfileArgs('halugraph init $env:USERPROFILE\\art\\x')).toHaveLength(1);
    expect(unquotedProfileArgs('bin\\halugraph.cmd "%USERPROFILE%\\art\\x"')).toEqual([]);
    expect(unquotedProfileArgs('.\\bin\\halugraph.cmd "$env:USERPROFILE\\art\\x"')).toEqual([]);
    expect(unquotedProfileArgs("${winJoin('bin', 'halugraph.cmd')} %USERPROFILE%\\x")).toHaveLength(1);
    expect(unquotedProfileArgs('"C:\\hlg\\bin\\halugraph.cmd" "%USERPROFILE%\\x"')).toEqual([]);
    expect(unquotedProfileArgs('syncs the tree to %USERPROFILE%\\halugraph-win-<key>')).toEqual([]);
  });

  it.each(docFiles())('%s: every USERPROFILE argument of halugraph is quoted', (file) => {
    expect(unquotedProfileArgs(fs.readFileSync(path.join(REPO, file), 'utf8'))).toEqual([]);
  });
});
