#!/usr/bin/env node
// Produce a self-contained work-in-progress build for manual testing:
//
//   wip/<YYYYMMDD-HHMMSS>/README.md    what this build contains + how to try it (from --notes)
//   wip/<YYYYMMDD-HHMMSS>/halugraph/   bin/ (halugraph.js + the Windows launcher halugraph.cmd), dist/ (bundled
//                                      server + UI + (M5) the terminal's PTY packages for all six platforms in
//                                      dist/server/node_modules; (M7) dist/server/cloud.mjs + dist/dashboard,
//                                      the cloud mode; (installers) dist/downloads/ — the desktop packages, when
//                                      `npm run package` made them, test-key signed), templates/, docs/, (M7) deploy/
//
// Usage: npm run wip -- --notes path/to/notes.md [--skip-build] [--title "M1 headless core"] [--test-key <file>]
//                      [--update-set <dir>]
//   --test-key <file>   the unencrypted test key dist/downloads/ was signed with (`npm run package -- --signing-key`):
//                       its public key goes into the README's "Try the desktop packages" (spec §14.9, §14.10)
//   --update-set <dir>  a second `npm run package` output (same test key, higher seq, another release name): laid
//                       out as wip/<ts>/halugraph/update-test/_/dl/… for a static server on 127.0.0.1 — the manual
//                       update check (spec §14.10; the gateway answers only its own host name)
//   --dist <dir>, --wip-root <dir>   tests: another dist/ and another wip/ folder (default the repository's)
// The bundled server needs no node_modules: `node wip/<ts>/halugraph/bin/halugraph.js <project>`
// (Windows cmd / PowerShell: `wip\<ts>\halugraph\bin\halugraph.cmd <project>`). A build made on Linux
// runs unchanged on Windows Node (verified with scripts/win-test.mjs).
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { cp, copyFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The CLI's flags. Throws on an unknown one. */
export function parseWipArgs(argv) {
  const o = { title: 'work in progress', skipBuild: false, dist: join(repo, 'dist'), wipRoot: join(repo, 'wip') };
  const value = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--notes') o.notes = value(i++, a);
    else if (a === '--title') o.title = value(i++, a);
    else if (a === '--skip-build') o.skipBuild = true;
    else if (a === '--dist') o.dist = resolve(value(i++, a));
    else if (a === '--wip-root') o.wipRoot = resolve(value(i++, a));
    else if (a === '--test-key') o.testKey = resolve(value(i++, a));
    else if (a === '--update-set') o.updateSet = resolve(value(i++, a));
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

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

// ---------------------------------------------------------------------------------------------------
// The desktop packages (installers; spec §14.9, §14.10)
// ---------------------------------------------------------------------------------------------------

let shared = null;
async function desktop() {
  if (!shared) {
    const pkg = await import(pathToFileURL(join(repo, 'scripts', 'package.mjs')).href);
    shared = await pkg.importShared('src/shared/desktop.ts');
  }
  return shared;
}

/**
 * `dist/downloads/` as `npm run package` wrote it, checked: `{dir, release, seq, keyId, files}` (`keyId` null when
 * there is no latest.json.sig), or null when the folder does not exist. Throws on a broken set, naming the file.
 */
export async function wipDownloads(dir) {
  if (!existsSync(dir)) return null;
  const D = await desktop();
  let bytes;
  try {
    bytes = await readFile(join(dir, 'latest.json'));
  } catch {
    throw new Error(`${dir} has no latest.json — run npm run package again, or remove the folder`);
  }
  const parsed = D.parseManifest(bytes);
  if (!parsed.ok) throw new Error(`${join(dir, 'latest.json')}: ${parsed.error}`);
  for (const f of parsed.manifest.files) {
    const file = join(dir, f.name);
    if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error(`${dir}: ${f.name} is missing — run npm run package again`);
    const data = readFileSync(file);
    if (data.length !== f.size || createHash('sha256').update(data).digest('hex') !== f.sha256) throw new Error(`${dir}: ${f.name} is not the file latest.json names — run npm run package again`);
  }
  let keyId = null;
  if (existsSync(join(dir, 'latest.json.sig'))) {
    const sig = D.parseSignatureLine(readFileSync(join(dir, 'latest.json.sig'), 'utf8'));
    if (!sig.ok) throw new Error(`${join(dir, 'latest.json.sig')}: ${sig.error}`);
    keyId = sig.keyId;
  }
  const { release, seq, files } = parsed.manifest;
  return { dir, release, seq, keyId, files };
}

/**
 * Why `second` (`--update-set`) cannot be the update of the manual check after `first` (dist/downloads), or null: it
 * must be signed with the same test key, have a higher `seq` (else the updater keeps the first: a replay) and be
 * another release.
 */
export function updateSetProblem(first, second) {
  if (!second.keyId) return `${second.dir} is not signed — package it with --signing-key <the test key of dist/downloads>`;
  if (second.keyId !== first.keyId) return `${second.dir} is signed with the key ${second.keyId}, dist/downloads with ${first.keyId ?? 'none'}: an installed copy takes the update only with the key it was told`;
  if (!(second.seq > first.seq)) return `${second.dir} has seq ${second.seq}, not higher than dist/downloads' ${first.seq}: the updater would keep the first (a replay)`;
  if (second.release === first.release) return `${second.dir} is the same release ${first.release}: package it with another --release-name`;
  return null;
}

/**
 * The second set as the files of a download origin (spec §14.8): `<dest>/_/dl/latest.json`, `latest.json.sig` and
 * `<sha256[0:16]>/<name>` — what `python -m http.server` serves on 127.0.0.1 for the manual update check (the
 * gateway answers only its own host name, which Windows does not resolve for `*.localhost`). Returns the paths written.
 */
export async function updateTree(info, dest) {
  const dl = join(dest, '_', 'dl');
  await mkdir(dl, { recursive: true });
  const written = [];
  for (const name of ['latest.json', 'latest.json.sig']) {
    await copyFile(join(info.dir, name), join(dl, name));
    written.push(`_/dl/${name}`);
  }
  for (const f of info.files) {
    const hash = f.sha256.slice(0, 16);
    await mkdir(join(dl, hash), { recursive: true });
    await copyFile(join(info.dir, f.name), join(dl, hash, f.name));
    written.push(`_/dl/${hash}/${f.name}`);
  }
  return written;
}

/** Copy the set's files, latest.json and latest.json.sig (nothing else) into `dest`; returns the names. */
export async function copyDownloads(info, dest) {
  await mkdir(dest, { recursive: true });
  const names = [...info.files.map((f) => f.name), 'latest.json', ...(info.keyId ? ['latest.json.sig'] : [])];
  for (const name of names) await copyFile(join(info.dir, name), join(dest, name));
  return names;
}

/** The public key (base64 of the 32 raw bytes) and key id of an unencrypted ed25519 test key file. */
export function testPublicKey(file) {
  const raw = Buffer.from(createPublicKey(createPrivateKey(readFileSync(file))).export({ format: 'jwk' }).x, 'base64url');
  return { keyId: createHash('sha256').update(raw).digest('hex').slice(0, 16), publicKey: raw.toString('base64') };
}

/** The README section "Try the desktop packages" for a set copied into `wip/<ts>/halugraph/dist/downloads/`. */
export function downloadsSection({ ts, info, publicKey, update }) {
  const posixDir = posixJoin('wip', ts, 'halugraph', 'dist', 'downloads');
  const setup = info.files.find((f) => f.kind === 'windows-setup');
  const key = publicKey ?? '<the test public key>';
  const version = info.release.split('-')[0];
  const lines = [
    '## Try the desktop packages',
    '',
    `This build carries the desktop packages of spec §14 (release \`${info.release}\`, seq ${info.seq}) in \`${posixDir}/\`.`,
  ];
  if (info.keyId) {
    lines.push(
      `They are signed with a **test key** (key id \`${info.keyId}\`): the payloads say \`channel: "test"\`, so an installed copy`,
      'takes updates only from a loopback URL and a key you give it (`HALUGRAPH_UPDATE_URL`, `HALUGRAPH_UPDATE_KEYS`), never',
      'from halugraph.com. Nothing here is signed with the release key.',
    );
  } else {
    lines.push('The manifest is **not signed**: the development gateway and the updater refuse it. Package again with `--signing-key <test key>`.');
  }
  if (!publicKey && info.keyId) lines.push('', 'The test public key: run `npm run wip` with `--test-key <file>` to have it here (`npm run package` printed it too).');
  lines.push('', '| file | size | SHA-256 |', '|---|---|---|', ...info.files.map((f) => `| \`${f.name}\` | ${f.size} bytes | \`${f.sha256}\` |`));
  lines.push('', '### Windows', '');
  if (setup) {
    lines.push(
      'Run the installer from the wip folder (Explorer, or a terminal):',
      '',
      '```bat',
      winJoin('wip', ts, 'halugraph', 'dist', 'downloads', setup.name),
      '```',
      '',
      'The packages are not code-signed: the browser warning and SmartScreen ("Windows protected your PC" → *More info* →',
      '*Run anyway*) are expected. Then go through the checklist of spec §14.10 "By hand, Windows".',
    );
    if (update) {
      lines.push(
        '',
        'To try the update below without halugraph.com, install from a terminal with the update source given: the copy then',
        'never asks halugraph.com (its `install.json` records the loopback source; a test-key copy accepts one):',
        '',
        '```bat',
        `${winJoin('wip', ts, 'halugraph', 'dist', 'downloads', setup.name)} /SOURCE=http://127.0.0.1:8765`,
        '```',
      );
    }
  } else {
    lines.push('This set has no Windows installer (it was packaged with `--only`).');
  }
  lines.push(
    '',
    '### Linux (and macOS, a preview)',
    '',
    'Serve the packages with the development gateway, then run the one-liner against it, as your own user:',
    '',
    '```bash',
    `HALUGRAPH_UPDATE_KEYS=${key} npm run dev:cloud -- --downloads-dir ${posixDir}`,
    'curl -fsSL http://hlg.localhost:<port>/install.sh | HALUGRAPH_DOWNLOAD_URL=http://hlg.localhost:<port> sh',
    '```',
    '',
    '`<port>` is the one `npm run dev:cloud` prints. The development gateway serves a set signed with a test key only when',
    '`HALUGRAPH_UPDATE_KEYS` names that key (else its banner says `not served` and why). `halugraph check` lists what the',
    'computer has; `halugraph uninstall --yes` removes the install again (your projects stay).',
    '',
    '### An update (the manual check of spec §14.10)',
    '',
  );
  const tree = posixJoin('wip', ts, 'halugraph', 'update-test');
  const winTree = winJoin('wip', ts, 'halugraph', 'update-test');
  if (update) {
    lines.push(
      `\`halugraph/update-test/\` holds a second set (release \`${update.release}\`, seq ${update.seq}), signed with the same test key and laid out as`,
      "the `/_/dl/` files of a download origin. The development gateway answers only its own host name (`hlg.localhost`; any",
      'other Host gets 421), and Windows does not resolve `*.localhost`, so a plain static server on 127.0.0.1 stands in for',
      'it: a loopback URL, as the test channel requires (no SSH tunnel needed). Python is one of the things halugraph needs.',
      '',
      'Windows — installed with `/SOURCE=http://127.0.0.1:8765` (above) the copy never asks halugraph.com; without it, its',
      'first start asks halugraph.com. In the copied wip folder; desktop starts get the values through `setx` (Explorer',
      'passes them on after you sign out and in again):',
      '',
      '```bat',
      `py -m http.server 8765 --bind 127.0.0.1 --directory "${winTree}"`,
      'setx HALUGRAPH_UPDATE_URL http://127.0.0.1:8765',
      `setx HALUGRAPH_UPDATE_KEYS ${key}`,
      '```',
      '',
      'A start checks at most once a day — 24 hours after the last check, a failed one included (the first start after the',
      'install already checked) — so remove the state file first, or run `halugraph update` in a new terminal instead:',
      '',
      '```bat',
      'del "%LOCALAPPDATA%\\Programs\\halugraph\\update-state.json"',
      '```',
      '',
      `Start halugraph from its icon (or run \`halugraph update\`): it installs \`${update.release}\` next to the first release, and the`,
      'next start of a project runs it (File → Stop halugraph, then open it again).',
      "With two releases the first release's folder stays: it is the one `current` replaced, kept for a server that may still",
      'run it (a third release would remove it). Undo the two values afterwards:',
      '',
      '```bat',
      'reg delete HKCU\\Environment /v HALUGRAPH_UPDATE_URL /f',
      'reg delete HKCU\\Environment /v HALUGRAPH_UPDATE_KEYS /f',
      '```',
      '',
      'Linux — a copy installed with the one-liner above:',
      '',
      '```bash',
      `python3 -m http.server 8765 --bind 127.0.0.1 --directory ${tree} &`,
      `HALUGRAPH_UPDATE_URL=http://127.0.0.1:8765 HALUGRAPH_UPDATE_KEYS=${key} halugraph update`,
      '```',
    );
  } else {
    lines.push(
      'Make a second set with a higher seq, signed with the same test key. On Linux, serve it with the development gateway:',
      '',
      '```bash',
      `npm run package -- --allow-dirty --out /tmp/hlg-second --release-name ${version}-wip2 --seq ${info.seq + 1} --signing-key <the test key file>`,
      `HALUGRAPH_UPDATE_KEYS=${key} npm run dev:cloud -- --downloads-dir /tmp/hlg-second`,
      `HALUGRAPH_UPDATE_URL=http://hlg.localhost:<port> HALUGRAPH_UPDATE_KEYS=${key} halugraph update`,
      '```',
      '',
      'For Windows, make the wip build again with that set (`npm run wip -- … --test-key <the test key file> --update-set',
      '/tmp/hlg-second`): it lays the set out as the files a plain static server serves on 127.0.0.1, and this section then',
      'gives the lines (the gateway answers only its own host name, which Windows does not resolve for `*.localhost`).',
    );
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------
// The build
// ---------------------------------------------------------------------------------------------------

function readmeText({ ts, title, sha, dirty, notes, downloads }) {
  return `# halugraph wip build ${ts} — ${title}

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
${downloads ? `\n${downloads}` : ''}`;
}

async function main(argv) {
  let values;
  try {
    values = parseWipArgs(argv);
  } catch (err) {
    console.error(`make-wip: ${err.message}`);
    return 2;
  }
  const dist = values.dist;
  if (!values.skipBuild) {
    execFileSync(process.execPath, [join(repo, 'scripts/build.mjs'), '--outdir', dist], { cwd: repo, stdio: 'inherit' });
  }
  for (const required of ['server/cli.mjs', 'server/cloud.mjs', 'ui/index.html', 'dashboard/index.html']) {
    if (!existsSync(join(dist, required))) {
      console.error(`make-wip: missing dist/${required} — run npm run build first`);
      return 1;
    }
  }
  // (M5) the integrated terminal needs its native PTY packages for every OS the build may run on
  const { ptyShipProblems } = await import(pathToFileURL(join(repo, 'scripts', 'build.mjs')).href);
  const ptyProblems = ptyShipProblems(dist);
  if (ptyProblems.length) {
    console.error(`make-wip: the terminal's PTY packages are incomplete in dist/server/node_modules:\n  ${ptyProblems.join('\n  ')}\nRun npm run build with network access once (the packages are cached afterwards).`);
    return 1;
  }
  // (installers) the desktop packages, when npm run package made them
  let downloads = null;
  let publicKey;
  try {
    downloads = await wipDownloads(join(dist, 'downloads'));
    if (downloads && values.testKey) {
      const k = testPublicKey(values.testKey);
      if (k.keyId !== downloads.keyId) throw new Error(`--test-key ${values.testKey} is the key ${k.keyId}, but dist/downloads is signed with ${downloads.keyId ?? 'no key'}`);
      publicKey = k.publicKey;
    }
  } catch (err) {
    console.error(`make-wip: dist/downloads: ${err.message}`);
    return 1;
  }
  // (installers) the second set of the manual update check (spec §14.10), laid out for a static server
  let update = null;
  if (values.updateSet) {
    try {
      if (!downloads) throw new Error('there is no dist/downloads to update from — run npm run package first');
      update = await wipDownloads(values.updateSet);
      if (!update) throw new Error(`${values.updateSet} does not exist`);
      const problem = updateSetProblem(downloads, update);
      if (problem) throw new Error(problem);
    } catch (err) {
      console.error(`make-wip: --update-set: ${err.message}`);
      return 1;
    }
  }

  const ts = stamp();
  const out = join(values.wipRoot, ts);
  const app = join(out, 'halugraph');
  mkdirSync(app, { recursive: true });

  // fs.promises.cp, never cpSync: on Windows (Node 22.20) cpSync silently copies nothing into a folder
  // whose path has non-ASCII characters, and ends the process (exit 9) for such a source
  // only the build outputs from dist/ (never a stray file left there by a test or an old build); (M7) the cloud
  // dashboard and the deployment files (deploy/: the workspace image, the ornio runbook)
  const sources = [
    ['bin', join(repo, 'bin')],
    ['dist/server', join(dist, 'server')],
    ['dist/ui', join(dist, 'ui')],
    ['dist/dashboard', join(dist, 'dashboard')],
    ['templates', join(repo, 'templates')],
    ['docs', join(repo, 'docs')],
    ['deploy', join(repo, 'deploy')],
  ];
  for (const [dir, from] of sources) {
    await cp(from, join(app, dir), {
      recursive: true,
      // test files never ship; the project template must stay exactly as seeded
      filter: (src) => !/\.test\.(ts|tsx|mjs|js)$/.test(src),
    });
  }
  if (downloads) await copyDownloads(downloads, join(app, 'dist', 'downloads'));
  if (update) await updateTree(update, join(app, 'update-test'));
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
  if (existsSync(join(dist, 'build-info.json'))) await copyFile(join(dist, 'build-info.json'), join(app, 'dist', 'build-info.json'));

  const notes = values.notes ? readFileSync(resolve(values.notes), 'utf8').trim() : '_No notes given._';
  const sha = git('rev-parse', '--short', 'HEAD');
  const dirty = git('status', '--porcelain') ? ' (+ uncommitted changes)' : '';
  const section = downloads ? downloadsSection({ ts, info: downloads, publicKey, ...(update ? { update } : {}) }) : null;
  writeFileSync(join(out, 'README.md'), readmeText({ ts, title: values.title, sha, dirty, notes, downloads: section }));

  // wip/README.md: index of all builds, newest first
  const builds = readdirSync(values.wipRoot, { withFileTypes: true })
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
    if (!existsSync(join(values.wipRoot, b, 'README.md'))) continue;
    const first = readFileSync(join(values.wipRoot, b, 'README.md'), 'utf8').split('\n')[0].replace(/^#\s*/, '');
    index.push(`- [${b}](${b}/README.md) — ${first}`);
  }
  writeFileSync(join(values.wipRoot, 'README.md'), index.join('\n') + '\n');

  console.log(`wip build ready: ${out}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`make-wip: ${err?.stack ?? err}`);
      process.exit(1);
    },
  );
}
