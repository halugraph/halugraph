#!/usr/bin/env node
/**
 * *(M7, zip; spec §13.15 Agent files)* Makes `src/cloud/workspace/agentFilesKnown.json`: every version of each agent file
 * of `templates/project/` since the rebrand (d40f3a4), as the project's path (`_claude` → `.claude`, src/server/
 * templates.ts `targetRelPath`), deterministically:
 *
 *   - the template at d40f3a4 and at every commit `git rev-list d40f3a4..HEAD -- templates/project` names: per agent
 *     file, the blob id of the stored blob (`git ls-tree`) and of the bytes `git cat-file --filters <commit>:<path>`
 *     gives — the line endings a checkout gets (CRLF for `*.cmd`, as `initProject` seeds them) — when they differ;
 *   - plus the template files the change itself modifies (`git diff --name-only HEAD -- templates/project`) and the new
 *     ones it adds (untracked, not ignored), hashed as on disk (and as git would store them, `git hash-object --path`).
 *
 * A text template (`isTextTemplate`) with placeholder lines (`{{PROJECT_NAME}}` …) is stored **folded**: the template
 * text's blob id and its placeholder lines (`agentFiles.ts` `foldPlaceholderLines`). Not append-only: the output
 * depends only on the history and the working tree, so a reverted experiment leaves nothing behind
 * (`scripts/agent-files-known.test.ts` pins that the JSON equals the output).
 *
 *   node scripts/agent-files-known.mjs           write the JSON
 *   node scripts/agent-files-known.mjs --check   exit 1 when the JSON differs from the output
 *
 * The rules below (`isAgentFilePath`, `targetRelPath`, `isTextTemplate`, the placeholder keys) copy agentFiles.ts' and
 * src/server/templates.ts' (a plain node script cannot import TypeScript); the test compares them.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SINCE = 'd40f3a4';
export const TEMPLATE_DIR = 'templates/project';
export const OUTPUT = 'src/cloud/workspace/agentFilesKnown.json';

export const AGENT_DIR_NAMES = ['.claude', '.codex', '.opencode', '.agents'];
export const AGENT_ROOT_DIRS = ['process', 'tools/cmd', 'tools/doc'];
export const AGENT_FILE_NAMES = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', 'opencode.json', 'opencode.jsonc'];
export const AGENT_ROOT_FILES = ['.mcp.json'];
const LINK_ONLY = ['tools'];
export const TEMPLATE_PLACEHOLDER_KEYS = ['PROJECT_NAME', 'PROJECT_DESCRIPTION', 'HALUGRAPH_VERSION', 'CREATED'];
const TEXT_EXTENSIONS = ['.md', '.yml', '.yaml', '.json'];
const TEXT_BASENAMES = ['_hlg', '_gitignore'];
const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'node_modules', '__pycache__', '.git']);
const EXECUTABLE_DIR = 'tools/cmd/';

/** agentFiles.ts `isAgentFilePath`. */
export function isAgentFilePath(rel) {
  if (rel === '' || rel.startsWith('/')) return false;
  const segs = rel.split('/');
  if (segs.some((s) => AGENT_DIR_NAMES.includes(s))) return true;
  for (const d of AGENT_ROOT_DIRS) if (rel === d || rel.startsWith(`${d}/`)) return true;
  if (AGENT_FILE_NAMES.includes(segs[segs.length - 1])) return true;
  return AGENT_ROOT_FILES.includes(rel) || LINK_ONLY.includes(rel);
}

/** src/server/templates.ts `targetRelPath`. */
export function targetRelPath(templateRel) {
  return templateRel
    .split('/')
    .map((segment) => (segment.length > 1 && segment.startsWith('_') ? `.${segment.slice(1)}` : segment))
    .join('/');
}

/** src/server/templates.ts `isTextTemplate`. */
export function isTextTemplate(templateRel) {
  const base = templateRel.slice(templateRel.lastIndexOf('/') + 1);
  if (templateRel.startsWith(EXECUTABLE_DIR)) return false;
  if (TEXT_BASENAMES.includes(base)) return true;
  const lower = base.toLowerCase();
  return TEXT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

const PLACEHOLDER_RE = new RegExp(`\\{\\{(?:${TEMPLATE_PLACEHOLDER_KEYS.join('|')})\\}\\}`);

/** git's blob id of `bytes`. */
export function gitBlobId(bytes) {
  return crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** The placeholder lines of a text template's bytes (UTF-8), in file order, without duplicates. */
export function placeholderLines(bytes) {
  const lines = [];
  for (const line of Buffer.from(bytes).toString('utf8').split('\n')) if (PLACEHOLDER_RE.test(line) && !lines.includes(line)) lines.push(line);
  return lines;
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function git(repo, args, input) {
  return execFileSync('git', args, { cwd: repo, input, maxBuffer: 512 * 1024 * 1024, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' }, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Parse `git cat-file --batch` output for the given count of requests → the contents in order (null when missing). */
function parseBatch(out, n) {
  const contents = [];
  let pos = 0;
  for (let i = 0; i < n; i++) {
    const nl = out.indexOf(0x0a, pos);
    if (nl < 0) throw new Error('git cat-file --batch: truncated answer');
    const header = out.subarray(pos, nl).toString('latin1');
    pos = nl + 1;
    if (header.endsWith(' missing')) {
      contents.push(null);
      continue;
    }
    const m = /^[0-9a-f]{40,64} (\w+) (\d+)$/.exec(header);
    if (!m) throw new Error(`git cat-file --batch: unexpected header ${JSON.stringify(header)}`);
    const size = Number(m[2]);
    contents.push(out.subarray(pos, pos + size));
    pos += size + 1;
  }
  return contents;
}

/** Record one version's bytes for a project path. */
function addVersion(files, rel, templateRel, bytes) {
  const entry = (files[rel] ??= { ids: new Set(), folded: new Map() });
  const lines = isTextTemplate(templateRel) ? placeholderLines(bytes) : [];
  if (lines.length > 0) entry.folded.set(gitBlobId(bytes), lines);
  else entry.ids.add(gitBlobId(bytes));
}

/**
 * The JSON text (with its trailing line break) for the repository at `repo`. Throws when the history does not reach
 * `SINCE` (a shallow clone).
 */
export function generateKnown({ repo = REPO } = {}) {
  const since = git(repo, ['rev-parse', '--verify', '--quiet', `${SINCE}^{commit}`]).toString('latin1').trim();
  const later = git(repo, ['rev-list', `${since}..HEAD`, '--', TEMPLATE_DIR]).toString('latin1').split('\n').filter(Boolean);
  const commits = [since, ...later];
  /** `${rel}\0${oid}` → { rel, templateRel, commit, oid } (one per distinct version). */
  const versions = new Map();
  for (const commit of commits) {
    const out = git(repo, ['ls-tree', '-r', '-z', commit, '--', `${TEMPLATE_DIR}/`]).toString('utf8');
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      const [mode, type, oid] = rec.slice(0, tab).split(' ');
      const full = rec.slice(tab + 1);
      if (type !== 'blob' || mode === '120000') continue;
      const templateRel = full.slice(TEMPLATE_DIR.length + 1);
      if (templateRel.split('/').some((s) => IGNORED_NAMES.has(s))) continue;
      const rel = targetRelPath(templateRel);
      if (!isAgentFilePath(rel)) continue;
      const key = `${rel}\0${oid}`;
      if (!versions.has(key)) versions.set(key, { rel, templateRel, commit, path: full, oid });
    }
  }
  const list = [...versions.values()].sort((a, b) => compare(a.rel, b.rel) || compare(a.oid, b.oid));
  const files = Object.create(null);
  if (list.length > 0) {
    const stored = parseBatch(git(repo, ['cat-file', '--batch'], `${list.map((v) => v.oid).join('\n')}\n`), list.length);
    // `cat-file --batch --filters` fails on git 2.43 ("missing path"): one `--filters` call per distinct version
    const filtered = list.map((v) => git(repo, ['cat-file', '--filters', `${v.commit}:${v.path}`]));
    list.forEach((v, i) => {
      if (stored[i] === null) throw new Error(`git cat-file: ${v.oid} is missing`);
      addVersion(files, v.rel, v.templateRel, stored[i]);
      if (filtered[i] !== null && !filtered[i].equals(stored[i])) addVersion(files, v.rel, v.templateRel, filtered[i]);
    });
  }
  // the change itself: modified and new template files, as on disk (and as git would store them)
  const changed = new Set([
    ...git(repo, ['diff', '--name-only', '-z', 'HEAD', '--', TEMPLATE_DIR]).toString('utf8').split('\0'),
    ...git(repo, ['ls-files', '-z', '--others', '--exclude-standard', '--', TEMPLATE_DIR]).toString('utf8').split('\0'),
  ]);
  for (const full of [...changed].filter(Boolean).sort(compare)) {
    const templateRel = full.slice(TEMPLATE_DIR.length + 1);
    if (!full.startsWith(`${TEMPLATE_DIR}/`) || templateRel.split('/').some((s) => IGNORED_NAMES.has(s))) continue;
    const rel = targetRelPath(templateRel);
    if (!isAgentFilePath(rel)) continue;
    const abs = path.join(repo, ...full.split('/'));
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st?.isFile()) continue; // deleted (or not a regular file): nothing to know
    const bytes = fs.readFileSync(abs);
    addVersion(files, rel, templateRel, bytes);
    if (placeholderLines(bytes).length === 0 || !isTextTemplate(templateRel)) {
      const storedId = git(repo, ['hash-object', `--path=${full}`, '--', full]).toString('latin1').trim();
      files[rel].ids.add(storedId);
    }
  }
  const out = { v: 1, since: SINCE, files: {} };
  for (const rel of Object.keys(files).sort(compare)) {
    const e = files[rel];
    const entry = {};
    if (e.ids.size > 0) entry.ids = [...e.ids].sort(compare);
    if (e.folded.size > 0) entry.folded = [...e.folded.entries()].sort((a, b) => compare(a[0], b[0])).map(([id, lines]) => ({ id, lines }));
    out.files[rel] = entry;
  }
  return `${JSON.stringify(out, null, 1)}\n`;
}

function main(argv) {
  const text = generateKnown();
  const file = path.join(REPO, OUTPUT);
  if (argv.includes('--check')) {
    const now = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (now !== text) {
      process.stderr.write(`${OUTPUT} is not current: run node scripts/agent-files-known.mjs\n`);
      return 1;
    }
    return 0;
  }
  fs.writeFileSync(file, text);
  process.stdout.write(`wrote ${OUTPUT} (${Object.keys(JSON.parse(text).files).length} paths)\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
