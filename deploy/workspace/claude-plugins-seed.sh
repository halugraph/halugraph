#!/usr/bin/env bash
# deploy/workspace/claude-plugins-seed.sh — Claude Code's plugin seed of the workspace image (spec §13.4 (plugins)).
# deploy/workspace/Dockerfile runs it as root, after the agent CLIs and the browser wrappers:
#
#   bash claude-plugins-seed.sh <seed dir> <skeleton dir> <catalogue> <official pin> <skills pin>
#
# The pins are versions.env's CLAUDE_PLUGINS_OFFICIAL_COMMIT and CLAUDE_AGENT_SKILLS_COMMIT and must be the catalogue's
# (templates/claude-plugins-catalog.json) commits. Both "none": no seed and no skeleton registry (the escape hatch: an
# upstream that moved, broke or went private never blocks a release); one "none" alone stops the build.
# Of each marketplace only the catalogue's "imagePaths" minus its "imageExcludes" at the pin, and the manifest folder
# and the root's files of its default branch's tip, are ever downloaded (the document skills and claude-security are
# proprietary, doc-coauthoring and the third-party stubs have no licence: none of their bytes reaches the build host):
#   1. Per marketplace, its partial clone at the pin, fetched first: `git fetch --depth 1 --filter=blob:none` and no
#      checkout, so trees only. Each "imagePaths" entry must be a file or a folder of that tree.
#   2. `claude plugin marketplace add <repo> --sparse .claude-plugin` for each (no ref): the only way to the reserved
#      names. Claude Code clones the default branch's tip into <seed>/marketplaces/<name>, partially (blob:none) and
#      sparsely (cone mode): only the manifest's folder and the root's files are downloaded. Then what it downloaded is
#      read (its tree and its object store, never fetching): a blob that no file of the tip in that cone has stops the
#      build, naming its files, or its id when no file of the tip has it (a Claude Code whose --sparse fetched more);
#      the files it did download are printed.
#   3. `--sparse` is recorded as "sparsePaths" in the seed's registry and in the throw-away home's user declaration;
#      both lose it, so the source is the plain GitHub source a plain `marketplace add` records (the state measured
#      end to end; spec §13.4). Both: a declaration that differs from the registry makes Claude Code ignore the
#      marketplace "everywhere", and the install fails (measured).
#   4. Each add's clone is replaced by the partial clone of step 1, checked out sparsely at its pin with only the
#      catalogue's "imagePaths" minus its "imageExcludes" (sparse-checkout --no-cone), and its remote is removed:
#      nothing can fetch another blob later.
#   5. `claude plugin install` of each catalogue plugin (no marketplace refresh: no nonessential traffic): Claude Code
#      copies it to <seed>/cache/<marketplace>/<plugin>/<the pin's first 12>/.
#   6. In each copy, an empty folder for every skill path the plugin's entry in the pinned marketplace.json lists and
#      the image leaves out (doc-coauthoring): a missing one is a plugin error in every session ("Skill path … not
#      found", /plugin › Errors (1)); an empty one loads no skill and no error (measured with 2.1.287).
#   7. <skeleton dir>/.claude/plugins/known_marketplaces.json = the seed's registry with "autoUpdate": false on each
#      entry, readable by all: what Claude Code writes into a home in its first session, so a new home (a workspace's
#      first start copies /etc/skel into it, spec §13.4) loads the plugins from its first session on.
#   8. safe.directory for both clones (git config --system: the check runs as nobody in release.sh's smoke), the seed
#      root-owned and read-only for everyone else; last, claude-plugins-check.cjs --seed-only (next to this script):
#      the build fails on a HEAD off its pin, a remote, an excluded path or blob, a cache folder of another name, and
#      any copied file whose licence is not Apache-2.0 or MIT — but the one manifest without a licence,
#      anthropics/skills' .claude-plugin/marketplace.json, which Claude Code needs to register the marketplace: the
#      check's exemption by name; the owner accepted the exemption on 2026-10-09.
# Claude Code runs with a throw-away HOME, from an empty folder (both removed at the end, also on a failure): nothing
# lands in the build's home, and no project settings around it install anything. Its environment is the step's own,
# for every call (the image's ENV comes after this step): CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1,
# CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1, DISABLE_AUTOUPDATER=1, DISABLE_TELEMETRY=1, DISABLE_ERROR_REPORTING=1, and
# no CLAUDE_CODE_PLUGIN_SEED_DIR (a seed still being built is no seed).
# Network: one partial fetch per pin (trees, then the allowlisted blobs) and the two marketplace adds (GitHub).
set -euo pipefail

if [[ $# -ne 5 ]]; then
  echo "usage: bash claude-plugins-seed.sh <seed dir> <skeleton dir> <catalogue> <official pin> <skills pin>" >&2
  exit 2
fi
seed=$1 skel=$2 catalog=$3 official_pin=$4 skills_pin=$5
here=$(cd "$(dirname "$0")" && pwd)

fail() {
  echo "claude-plugins-seed: $*" >&2
  exit 1
}

[[ "$seed" == /* && "$skel" == /* && "$catalog" == /* ]] \
  || fail "the seed folder, the skeleton and the catalogue must be absolute paths ($seed, $skel, $catalog)"

if [[ "$official_pin" == none && "$skills_pin" == none ]]; then
  echo 'claude plugins: none (no seed; both pins are "none")'
  exit 0
fi
if [[ ! "$official_pin" =~ ^[0-9a-f]{40}$ || ! "$skills_pin" =~ ^[0-9a-f]{40}$ ]]; then
  fail "CLAUDE_PLUGINS_OFFICIAL_COMMIT ($official_pin) and CLAUDE_AGENT_SKILLS_COMMIT ($skills_pin) must both be commits (40 hex) or both \"none\""
fi
[[ ! -e "$seed" ]] || fail "$seed exists already"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/home" "$work/clones"
# Claude Code reads the project settings of its working folder, and `marketplace add` installs at once, from the tip,
# any plugin of that marketplace a project there enables (measured with 2.1.294 run from inside a project): run it from
# the empty work folder
cd "$work"

# The catalogue: one line "<name> <repository> <pin>" per marketplace, its "imagePaths" (one per line; the manifest
# among them), its sparse patterns ("/<path>" per imagePath, "!/<path>" per imageExclude: no trailing slash, so a
# pattern fits a file or a folder) and the plugin ids. Each pin must be the catalogue's commit of its marketplace.
node - "$catalog" "$work" "$official_pin" "$skills_pin" <<'EOF'
'use strict';
const fs = require('node:fs');
const [catalogFile, work, officialPin, skillsPin] = process.argv.slice(2);
const fail = (message) => {
  process.stderr.write(`claude-plugins-seed: ${message}\n`);
  process.exit(1);
};
let c;
try {
  c = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
} catch (err) {
  fail(`cannot read the catalogue ${catalogFile}: ${err.message}`);
}
const pins = { 'claude-plugins-official': ['CLAUDE_PLUGINS_OFFICIAL_COMMIT', officialPin], 'anthropic-agent-skills': ['CLAUDE_AGENT_SKILLS_COMMIT', skillsPin] };
const names = Object.keys(c.marketplaces || {});
if (names.join(' ') !== Object.keys(pins).join(' ')) fail(`the catalogue's marketplaces are ${names.join(', ') || 'none'}, not ${Object.keys(pins).join(', ')} (${catalogFile})`);
const relative = (p) => /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(p) && !p.split('/').some((s) => s === '.' || s === '..');
const lines = [];
for (const name of names) {
  const m = c.marketplaces[name];
  const [key, pin] = pins[name];
  if (m.commit !== pin) fail(`${key}=${pin} is not the catalogue's commit of ${name} (${m.commit}, ${catalogFile})`);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(m.repository))) fail(`${name}: not a GitHub owner/repository: ${m.repository} (${catalogFile})`);
  const paths = m.imagePaths || [];
  const excludes = m.imageExcludes || [];
  if (paths.length === 0 || ![...paths, ...excludes].every(relative)) fail(`${name}: imagePaths / imageExcludes must be repo-relative paths (${catalogFile})`);
  if (!paths.some((p) => p === '.claude-plugin/marketplace.json' || p === '.claude-plugin')) fail(`${name}: the catalogue's imagePaths must keep .claude-plugin/marketplace.json (Claude Code reads the marketplace from it) (${catalogFile})`);
  fs.writeFileSync(`${work}/${name}.paths`, `${paths.join('\n')}\n`);
  fs.writeFileSync(`${work}/${name}.sparse`, `${[...paths.map((p) => `/${p}`), ...excludes.map((p) => `!/${p}`)].join('\n')}\n`);
  lines.push(`${name} ${m.repository} ${m.commit}`);
}
const ids = Object.keys(c.plugins || {});
if (ids.length === 0 || !ids.every((id) => /^[a-z0-9-]+@[a-z0-9-]+$/.test(id) && names.includes(id.split('@')[1]))) fail(`the catalogue's plugins must be <plugin>@<one of its marketplaces> (${catalogFile})`);
fs.writeFileSync(`${work}/marketplaces`, `${lines.join('\n')}\n`);
fs.writeFileSync(`${work}/plugins`, `${ids.join('\n')}\n`);
EOF
mapfile -t marketplaces < "$work/marketplaces"
mapfile -t plugins < "$work/plugins"

# Claude Code's environment for the build: the throw-away home, the seed as its plugin folder, GitHub over HTTPS, and
# the step's own guards for every call (see the header). The image's ENV (CLAUDE_CODE_PLUGIN_SEED_DIR …) comes after
# this step: a seed still being built is no seed.
export HOME="$work/home" CLAUDE_CODE_PLUGIN_CACHE_DIR="$seed" CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1 GIT_TERMINAL_PROMPT=0 \
  CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 \
  DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1
unset CLAUDE_CODE_PLUGIN_SEED_DIR

# 1. each pin's trees (no blob yet); each "imagePaths" entry a file or a folder of them (git ls-tree reads trees only)
for line in "${marketplaces[@]}"; do
  read -r name repo pin <<< "$line"
  pinned="$work/clones/$name"
  mkdir "$pinned"
  git -C "$pinned" init --quiet --template=
  git -C "$pinned" remote add origin "https://github.com/$repo.git"
  git -C "$pinned" fetch --quiet --depth 1 --filter=blob:none origin "$pin"
  while IFS= read -r p; do
    type=$(GIT_NO_LAZY_FETCH=1 git -C "$pinned" ls-tree "$pin" -- "$p" | awk '{ print $2 }')
    [[ "$type" == tree || "$type" == blob ]] || fail "$p (an imagePaths entry of $name) is neither a file nor a folder of $repo at $pin"
  done < "$work/$name.paths"
done

# What an add downloaded (its tree and object store, read without fetching: it still has its remote): of its tip only
# files in the cone (the manifest's folder, the root's files), else the build stops naming each file; printed.
added() {
  node - "$@" <<'EOF'
'use strict';
const { spawnSync } = require('node:child_process');
const [dir, repo, ...cones] = process.argv.slice(2);
const git = (args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } });
  if (r.status !== 0) {
    process.stderr.write(`claude-plugins-seed: cannot read what the add of ${repo} downloaded (git ${args[0]}: ${r.stderr.trim().split('\n')[0]})\n`);
    process.exit(1);
  }
  return r.stdout;
};
// the tip's files by blob; a path is in the cone when it is a root file or lies under one of the cones
const pathsOf = new Map();
for (const entry of git(['ls-tree', '-r', '-z', '--full-tree', 'HEAD']).split('\0')) {
  const tab = entry.indexOf('\t');
  if (tab < 0) continue;
  const [, type, oid] = entry.slice(0, tab).split(' ');
  if (type === 'blob') pathsOf.set(oid, [...(pathsOf.get(oid) || []), entry.slice(tab + 1)]);
}
const inCone = (p) => !p.includes('/') || cones.some((c) => p.startsWith(`${c}/`));
const problems = [];
const downloaded = [];
for (const line of git(['cat-file', '--batch-all-objects', '--unordered', '--batch-check=%(objectname) %(objecttype)']).split('\n')) {
  const [oid, type] = line.split(' ');
  if (type !== 'blob') continue;
  const paths = (pathsOf.get(oid) || []).sort();
  if (paths.length === 0) problems.push(`the add of ${repo} downloaded the blob ${oid}, which no file of its tip has`);
  else if (!paths.some(inCone)) problems.push(`the add of ${repo} downloaded ${paths.join(', ')} (outside ${cones.join(', ')} and the root's files)`);
  else downloaded.push(...paths.filter(inCone));
}
if (problems.length) {
  for (const p of problems.sort()) process.stderr.write(`claude-plugins-seed: ${p}\n`);
  process.exit(1);
}
process.stdout.write(`claude plugins: the add of ${repo} downloaded these files of its tip (its clone is deleted): ${downloaded.sort().join(', ')}\n`);
EOF
}

# 2. both marketplaces, partial and sparse: of the tip only the manifest's folder and the root's files
install -d -m 0755 "$seed"
for line in "${marketplaces[@]}"; do
  read -r name repo pin <<< "$line"
  claude plugin marketplace add "$repo" --sparse .claude-plugin </dev/null || fail "Claude Code could not add the marketplace $repo"
  [[ -d "$seed/marketplaces/$name/.git" ]] || fail "adding $repo made no clone at $seed/marketplaces/$name"
  added "$seed/marketplaces/$name" "$repo" .claude-plugin
done

# 3. the recorded sources made plain: no "sparsePaths" in the seed's registry or in the build home's declaration
unsparse() {
  node -e '
const fs = require("node:fs");
const [file, kind] = process.argv.slice(1);
if (kind === "declarations" && !fs.existsSync(file)) process.exit(0);
const json = JSON.parse(fs.readFileSync(file, "utf8"));
for (const entry of Object.values(kind === "declarations" ? json.extraKnownMarketplaces || {} : json)) {
  if (entry && entry.source) delete entry.source.sparsePaths;
}
fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
' "$1" "$2"
}
unsparse "$seed/known_marketplaces.json" registry
unsparse "$HOME/.claude/settings.json" declarations

# 4. each add's clone replaced by the partial clone of step 1, checked out sparsely at its pin, without a remote
for line in "${marketplaces[@]}"; do
  read -r name repo pin <<< "$line"
  dir="$seed/marketplaces/$name"
  rm -rf "$dir"
  mv "$work/clones/$name" "$dir"
  git -C "$dir" sparse-checkout set --no-cone --stdin < "$work/$name.sparse"
  git -C "$dir" checkout --quiet --detach "$pin"
  git -C "$dir" remote remove origin
  # should a git keep the removed remote's promisor setting (2.43, Ubuntu 24.04's, does not; the check refuses one)
  if git -C "$dir" config --local --get extensions.partialclone > /dev/null; then
    git -C "$dir" config --local --unset-all extensions.partialclone
  fi
done

# 5. the catalogue's plugins, copied by Claude Code into <seed>/cache/
for id in "${plugins[@]}"; do
  claude plugin install "$id" </dev/null || fail "claude plugin install $id failed"
done

# 6. an empty folder in each plugin's copy for each skill path its marketplace entry lists and the image leaves out
node - "$catalog" "$seed" <<'EOF'
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [catalogFile, seed] = process.argv.slice(2);
const fail = (message) => {
  process.stderr.write(`claude-plugins-seed: ${message}\n`);
  process.exit(1);
};
const c = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
const installed = JSON.parse(fs.readFileSync(path.join(seed, 'installed_plugins.json'), 'utf8')).plugins || {};
const under = (p, a) => p === a || p.startsWith(`${a}/`);
for (const [id, p] of Object.entries(c.plugins)) {
  const [plugin, name] = id.split('@');
  const m = c.marketplaces[name];
  const included = (rel) => m.imagePaths.some((a) => under(rel, a)) && !(m.imageExcludes || []).some((x) => under(rel, x));
  const manifestFile = path.join(seed, 'marketplaces', name, '.claude-plugin', 'marketplace.json');
  const entry = (JSON.parse(fs.readFileSync(manifestFile, 'utf8')).plugins || []).find((e) => e && e.name === plugin);
  if (!entry) fail(`${manifestFile} has no entry for ${plugin}`);
  const copy = ((installed[id] || [])[0] || {}).installPath;
  if (!copy || !copy.startsWith(`${path.join(seed, 'cache')}/`)) fail(`${id} is not installed into ${path.join(seed, 'cache')}`);
  const source = String(p.source).replace(/^\.\//, '').replace(/\/+$/, '').replace(/^\.$/, '');
  for (const s of [].concat(entry.skills || [])) {
    const rel = String(s).replace(/^\.\//, '').replace(/\/+$/, '');
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(rel) || rel.split('/').some((x) => x === '.' || x === '..')) fail(`${manifestFile}: ${plugin} lists the skill path ${s}, not a plain relative path`);
    if (!included(source ? `${source}/${rel}` : rel)) fs.mkdirSync(path.join(copy, rel), { recursive: true, mode: 0o755 });
  }
}
EOF

# 7. the home skeleton's registry
install -d -m 0755 "$skel/.claude" "$skel/.claude/plugins"
node -e '
const fs = require("node:fs");
const registry = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
for (const entry of Object.values(registry)) entry.autoUpdate = false;
fs.writeFileSync(process.argv[2], JSON.stringify(registry, null, 2) + "\n");
' "$seed/known_marketplaces.json" "$skel/.claude/plugins/known_marketplaces.json"
chmod 0644 "$skel/.claude/plugins/known_marketplaces.json"

# 8. git reads the clones as any user; root-owned, read-only for everyone else; then the check
for line in "${marketplaces[@]}"; do
  read -r name repo pin <<< "$line"
  git config --system --add safe.directory "$seed/marketplaces/$name"
done
chown -R root:root "$seed"
chmod -R a+rX,go-w "$seed"
node "$here/claude-plugins-check.cjs" --seed-only --seed "$seed" --skel "$skel" --catalog "$catalog"
