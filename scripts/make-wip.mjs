#!/usr/bin/env node
// Produce a self-contained work-in-progress build for manual testing:
//
//   wip/<YYYYMMDD-HHMMSS>/README.md    what this build contains + how to try it (from --notes)
//   wip/<YYYYMMDD-HHMMSS>/halugraph/   bin/ (halugraph.js + the Windows launcher halugraph.cmd), dist/ (bundled
//                                      server + UI + (M5) the terminal's PTY packages for all six platforms in
//                                      dist/server/node_modules; (M7) dist/server/cloud.mjs + dist/dashboard,
//                                      the cloud mode), templates/, docs/, (M7) deploy/
//
// Usage: npm run wip -- --notes path/to/notes.md [--skip-build] [--title "M1 headless core"]
// The bundled server needs no node_modules: `node wip/<ts>/halugraph/bin/halugraph.js <project>`
// (Windows cmd / PowerShell: `wip\<ts>\halugraph\bin\halugraph.cmd <project>`). A build made on Linux
// runs unchanged on Windows Node (verified with scripts/win-test.mjs).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { cp, copyFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    notes: { type: 'string' },
    title: { type: 'string', default: 'work in progress' },
    'skip-build': { type: 'boolean', default: false },
  },
});

/** Paths in the README are for the reader's shell, not for this machine: always / resp. \\. */
function posixJoin(...parts) {
  return parts.join('/');
}
function winJoin(...parts) {
  return parts.join('\\');
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function git(...args) {
  try {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

if (!values['skip-build']) {
  execFileSync(process.execPath, [join(repo, 'scripts/build.mjs')], { cwd: repo, stdio: 'inherit' });
}
for (const required of ['dist/server/cli.mjs', 'dist/server/cloud.mjs', 'dist/ui/index.html', 'dist/dashboard/index.html']) {
  if (!existsSync(join(repo, required))) {
    console.error(`make-wip: missing ${required} — run npm run build first`);
    process.exit(1);
  }
}
// (M5) the integrated terminal needs its native PTY packages for every OS the build may run on
const { ptyShipProblems } = await import(pathToFileURL(join(repo, 'scripts', 'build.mjs')).href);
const ptyProblems = ptyShipProblems(join(repo, 'dist'));
if (ptyProblems.length) {
  console.error(`make-wip: the terminal's PTY packages are incomplete in dist/server/node_modules:\n  ${ptyProblems.join('\n  ')}\nRun npm run build with network access once (the packages are cached afterwards).`);
  process.exit(1);
}

const ts = stamp();
const out = join(repo, 'wip', ts);
const app = join(out, 'halugraph');
mkdirSync(app, { recursive: true });

// fs.promises.cp, never cpSync: on Windows (Node 22.20) cpSync silently copies nothing into a folder
// whose path has non-ASCII characters, and ends the process (exit 9) for such a source
// only the build outputs from dist/ (never a stray file left there by a test or an old build); (M7) the cloud
// dashboard and the deployment files (deploy/: the workspace image, the ornio runbook)
for (const dir of ['bin', 'dist/server', 'dist/ui', 'dist/dashboard', 'templates', 'docs', 'deploy']) {
  await cp(join(repo, dir), join(app, dir), {
    recursive: true,
    // test files never ship; the project template must stay exactly as seeded
    filter: (src) => !/\.test\.(ts|tsx|mjs|js)$/.test(src),
  });
}
const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
writeFileSync(
  join(app, 'package.json'),
  JSON.stringify(
    { name: pkg.name, version: pkg.version, description: pkg.description, type: 'module', bin: pkg.bin, engines: pkg.engines, license: pkg.license },
    null,
    2,
  ) + '\n',
);
await copyFile(join(repo, 'README.md'), join(app, 'README.md'));
// (M7) version + commit of this build (release.sh reads it)
if (existsSync(join(repo, 'dist', 'build-info.json'))) await copyFile(join(repo, 'dist', 'build-info.json'), join(app, 'dist', 'build-info.json'));

const notes = values.notes ? readFileSync(resolve(values.notes), 'utf8').trim() : '_No notes given._';
const sha = git('rev-parse', '--short', 'HEAD');
const dirty = git('status', '--porcelain') ? ' (+ uncommitted changes)' : '';
const readme = `# halugraph wip build ${ts} — ${values.title}

Built from commit \`${sha || 'unknown'}\`${dirty} on ${new Date().toISOString()}.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (Windows: Git for Windows and Python from python.org — \`py\` or
\`python\` on PATH). No \`npm install\` needed — the server is a single bundled file.

\`\`\`bash
node ${posixJoin('wip', ts, 'halugraph', 'bin', 'halugraph.js')} ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
\`\`\`

Windows — Command Prompt (cmd.exe):

\`\`\`bat
${winJoin('wip', ts, 'halugraph', 'bin', 'halugraph.cmd')} "%USERPROFILE%\\halugraph-test\\my-project"
\`\`\`

PowerShell (\`%USERPROFILE%\` means nothing there); in Git Bash use the \`node …\` line above:

\`\`\`powershell
${winJoin('wip', ts, 'halugraph', 'bin', 'halugraph.cmd')} "$env:USERPROFILE\\halugraph-test\\my-project"
\`\`\`

Then open the printed URL. To attach the AI compiler, click **Start agent** (Agent panel or status bar):
it opens a terminal tab inside halugraph running Claude Code, Codex or OpenCode (whichever is installed;
the terminal works without extra installs on Windows, macOS and Linux). OpenCode needs a model: set one up
with \`/connect\` in OpenCode (or \`opencode auth login\`); until halugraph sees one it starts OpenCode without
the first prompt and the card says what to type. Or start it yourself in another
terminal (the server prints the exact line for the shell you started it from — on Windows e.g.
\`cd /d "<project>" && claude\` in cmd.exe or \`Set-Location -LiteralPath '<project>'; claude\` in PowerShell):

\`\`\`bash
cd ~/halugraph-test/my-project && claude      # or: codex, opencode
> Read AGENTS.md and strictly follow it.
\`\`\`

Codex asks once whether to trust the project folder: answer yes (its settings in \`.codex/\` let it reach
halugraph). OpenCode asks nothing; it reads the project's \`opencode.json\` (a project made before OpenCode
support gets it with \`halugraph init .\`).

Stop it with Ctrl+C (Windows: Ctrl+C or Ctrl+Break) or \`halugraph stop <project>\`.

## What's in this build

${notes}
`;
writeFileSync(join(out, 'README.md'), readme);

// wip/README.md: index of all builds, newest first
const builds = readdirSync(join(repo, 'wip'), { withFileTypes: true })
  .filter((e) => e.isDirectory() && /^\d{8}-\d{6}$/.test(e.name))
  .map((e) => e.name)
  .sort()
  .reverse();
const index = [
  '# wip builds',
  '',
  'Newest first. Each folder has a README with what it contains and how to run it.',
  '',
  'Only the newest build is kept on disk; the older folders hold just their README. To try an older build,',
  'check out the commit its README names and run `npm run wip` there.',
  '',
];
for (const b of builds) {
  // a build interrupted before its README was written is not listed (instead of failing the whole run)
  if (!existsSync(join(repo, 'wip', b, 'README.md'))) continue;
  const first = readFileSync(join(repo, 'wip', b, 'README.md'), 'utf8').split('\n')[0].replace(/^#\s*/, '');
  index.push(`- [${b}](${b}/README.md) — ${first}`);
}
writeFileSync(join(repo, 'wip', 'README.md'), index.join('\n') + '\n');

console.log(`wip build ready: ${out}`);
