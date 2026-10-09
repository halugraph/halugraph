/**
 * *(plugins, spec §13.4 (plugins))* Claude Code's plugin seed of the workspace image: deploy/workspace/claude-plugins-seed.sh
 * (the Dockerfile's RUN) and deploy/workspace/claude-plugins-check.cjs (its `--seed-only` mode ends that RUN; release.sh's
 * smoke runs its session mode). The image is built on ornio only; here both run for real, under bash and node, against
 *  - local git repositories that mimic both upstreams, each at a pinned commit and a newer tip (git's
 *    `url.<file URL>.insteadOf` through GIT_CONFIG_COUNT maps https://github.com/anthropics/<repo>.git to them;
 *    `uploadpack.allowFilter`, so the partial clone really leaves blobs out; a global git config whose
 *    `uploadpack.packObjectsHook` keeps a copy of every pack they send, so a test sees each byte that reached the
 *    build): Apache-2.0 licence files (the canonical texts, as the check holds them), a proprietary LICENSE.txt in
 *    skills/docx and plugins/claude-security, OFL fonts in skills/canvas-design/canvas-fonts, web-artifacts-builder's
 *    shadcn-components.tar.gz, theme-factory's theme-showcase.pdf, an unlicensed external_plugins stub, the empty file and
 *    the Apache LICENSE at both an included and an excluded path, a file only the tip has inside an allowlisted folder;
 *    and variants of the pin that put another licence (or a near miss of Apache-2.0 / MIT) into an allowlisted folder;
 *  - a fake `claude` (node) that lays the files out the way the measured Claude Code 2.1.287 / 2.1.294 does:
 *    `plugin marketplace add <repo>` clones the tip into <cache dir>/marketplaces/<name> — with `--sparse <folders…>` a
 *    partial (blob:none) cone clone of those folders, recorded as "sparsePaths" in the registry and in the user
 *    declaration it writes into the home's settings —, `plugin install` refuses while the registry's source and that
 *    declaration differ ("ignored everywhere") and copies the plugin's source folder to
 *    <cache dir>/cache/<marketplace>/<plugin>/<commit12>/ (and an empty .in_use/), `-p … --output-format stream-json`
 *    prints an init event from the seed's registry (without CLAUDE_CODE_SYNC_PLUGIN_INSTALL the plugins' skills only
 *    when the home had a registry at the start: measured, a new home without the skeleton's lists none), writes the
 *    home's registry and asks the model address it was given. Its FAKE_CLAUDE_* variables make it misbehave as a
 *    changed Claude Code might (an add that downloads more, a session that hangs or leaves a process holding its output).
 * The check's licence classifier also runs on its own (the module exports it): canonical texts pass, near misses fail.
 * Opt-in (`HALUGRAPH_TEST_CLAUDE=<claude> HALUGRAPH_TEST_CLAUDE_PLUGINS=1 HALUGRAPH_TEST_CLAUDE_SESSION=1`): the REAL seed
 * script with the real claude builds the seed from GitHub at the catalogue's pins (as this user: only its chown is
 * skipped), then the check's `--seed-only` and session modes pass against it — the sessions inside an empty network
 * namespace, their model the check's own stub (never a model), with templates/claudeTestEnv.ts' guarded environment —,
 * and a session's debug log (`--debug-file`, against templates/claudeFakeApi.ts) names no missing skill path.
 * Every case gets its own temp folder; nothing it starts outlives it (the hung sessions are checked through /proc).
 * Linux only: the image's OS — the seed script needs bash ≥ 4 (mapfile), the check's process sweep reads /proc.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE_TEST_MARK, claudeTestEnv, networkNamespace, processesWithMark, resolveProgram, runClaudeIsolated } from '../../../templates/claudeTestEnv';
import { materializeTemplate } from '../../server/templates';
import { removeTree } from '../../server/testSpawn';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SEED_SCRIPT = path.join(ROOT, 'deploy', 'workspace', 'claude-plugins-seed.sh');
const CHECK = path.join(ROOT, 'deploy', 'workspace', 'claude-plugins-check.cjs');
const CATALOG_FILE = path.join(ROOT, 'templates', 'claude-plugins-catalog.json');
/** The line of the seed script the tests replace: they do not run as root. */
const CHOWN = 'chown -R root:root "$seed"';

interface Catalog {
  marketplaces: Record<string, { repository: string; commit: string; imagePaths: string[]; imageExcludes?: string[] }>;
  plugins: Record<string, { source: string; skills: string[]; skillLicenses: Record<string, string | null> }>;
}
const CATALOG = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8')) as Catalog;
const OFFICIAL = 'claude-plugins-official';
const SKILLS = 'anthropic-agent-skills';
/** The project's own skills (8): the `hlg-` folders of the template's `.claude/skills/`. */
const HLG_SKILLS = fs.readdirSync(path.join(ROOT, 'templates', 'project', '_claude', 'skills')).filter((n) => /^hlg-[a-z0-9-]+$/.test(n)).sort();
/** The plugins' skills the image holds, as Claude Code lists them (12): the catalogue's Apache-2.0 / MIT skills. */
const IMAGE_SKILLS = Object.entries(CATALOG.plugins).flatMap(([id, p]) => p.skills.filter((s) => ['Apache-2.0', 'MIT'].includes(p.skillLicenses[s] ?? '')).map((s) => `${id.split('@')[0]}:${s}`));
const EXAMPLE_SKILLS = CATALOG.plugins[`example-skills@${SKILLS}`].skills.filter((s) => s !== 'doc-coauthoring');

// ---------------------------------------------------------------------------------------------------------------
// licence texts (fixtures)
// ---------------------------------------------------------------------------------------------------------------

/** What the check exports for its tests (its `main` runs only as a program). */
interface CheckModule {
  licenceOf(file: string): 'Apache-2.0' | 'MIT' | null;
  licenceOfText(text: string): 'Apache-2.0' | 'MIT' | null;
  isLicenceFile(name: string): boolean;
  isLicencePath(rel: string): boolean;
  /** The canonical texts, whitespace-collapsed, one entry per paragraph. */
  CANONICAL: { apacheTerms: string[]; apacheAppendixHead: string[]; apacheAppendixTail: string[]; mitTerms: string[] };
}
const checkModule = createRequire(import.meta.url)(CHECK) as CheckModule;
const { CANONICAL } = checkModule;

/** Paragraphs wrapped at `width` columns with an indent: how licence files lay the canonical text out. */
function layout(paragraphs: string[], width = 76, indent = '   '): string {
  return paragraphs
    .map((p) => {
      const lines: string[] = [];
      let line = '';
      for (const word of p.split(' ')) {
        if (line && line.length + 1 + word.length > width) {
          lines.push(indent + line);
          line = word;
        } else line = line ? `${line} ${word}` : word;
      }
      if (line) lines.push(indent + line);
      return lines.join('\n');
    })
    .join('\n\n');
}
/** The Apache License 2.0 as LICENSE files carry it: the title lines, the terms, the appendix with a copyright line. */
function apacheFile(copyright = 'Copyright [yyyy] [name of copyright owner]', appendix = true, paragraphs = CANONICAL.apacheTerms): string {
  const [title, ...terms] = paragraphs;
  const head = title.replace(' Version 2.0, January 2004 ', '\n                           Version 2.0, January 2004\n                        ');
  const body = `\n                                 ${head}\n\n${layout(terms)}\n`;
  return appendix ? `${body}\n${layout(CANONICAL.apacheAppendixHead)}\n\n   ${copyright}\n\n${layout(CANONICAL.apacheAppendixTail)}\n` : body;
}
/** The MIT License as a project's LICENSE carries it: a title, a copyright line, the three paragraphs. */
const mitFile = (title = 'MIT License', copyright = 'Copyright (c) 2024 Fixture') => `${title}\n\n${copyright}\n\n${layout(CANONICAL.mitTerms, 78, '')}\n`;

const APACHE = apacheFile();
const MIT = mitFile();
const OFL = 'Copyright 2023 The Fixture Serif Project Authors\n\nThis Font Software is licensed under the SIL Open Font License, Version 1.1.\n\nSIL OPEN FONT LICENSE Version 1.1 - 26 February 2007\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof the Font Software, to use, study, copy, merge, embed, modify, redistribute.\n\nTHE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.\n';
/** An OFL text that also carries MIT's whole text word for word: only a whole-text comparison tells it apart. */
const OFL_WITH_MIT_PHRASES = `${OFL}\n${layout(CANONICAL.mitTerms, 78, '')}\n`;
const GPL = 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n\nCopyright (C) 2007 Free Software Foundation, Inc. <https://fsf.org/>\nEveryone is permitted to copy and distribute verbatim copies of this license document, but changing it is not allowed.\n';
const PROPRIETARY = '© 2025 Fixture, PBC. All rights reserved.\n\nLICENSE: Use of these materials is governed by your agreement with Fixture regarding use of its services.\n\nADDITIONAL RESTRICTIONS: users may not distribute, sublicense or transfer these materials to any third party.\n';
/** The Apache Software License 1.1 (its advertising clause): not the 2.0 the image allows. */
const APACHE_1_1 = '/* ====================================================================\n * The Apache Software License, Version 1.1\n *\n * Copyright (c) 2000 The Apache Software Foundation.  All rights reserved.\n *\n * Redistribution and use in source and binary forms, with or without modification, are permitted provided that the\n * following conditions are met:\n * 3. The end-user documentation included with the redistribution, if any, must include the following acknowledgment:\n *    "This product includes software developed by the Apache Software Foundation (http://www.apache.org/)."\n */\n';
/** An MIT-like text without the warranty paragraph. */
const MIT_WITHOUT_WARRANTY = mitFile().replace(/\nTHE SOFTWARE IS PROVIDED[\s\S]*$/, '');
/** The Apache-2.0 header notice alone (it names the licence, but is not its text). */
const APACHE_HEADER = 'Copyright 2026 Fixture\n\nLicensed under the Apache License, Version 2.0 (the "License");\nyou may not use this file except in compliance with the License.\nYou may obtain a copy of the License at\n\n    http://www.apache.org/licenses/LICENSE-2.0\n';

const skillMd = (name: string, license?: string) => `---\nname: ${name}\ndescription: the ${name} fixture skill\n${license === undefined ? '' : `license: ${license}\n`}---\n\n# ${name}\n`;

// ---------------------------------------------------------------------------------------------------------------
// the fixture upstreams
// ---------------------------------------------------------------------------------------------------------------

const tmpDirs: string[] = [];
afterAll(async () => {
  for (const d of tmpDirs) spawnSync('chmod', ['-R', 'u+w', d]);
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});
function tempDir(prefix: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}

/** git for the fixtures: no user or system configuration, fixed identities and dates. */
function gitEnv(home: string): Record<string, string> {
  return {
    PATH: '/usr/bin:/bin',
    HOME: home,
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2026-10-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-10-01T00:00:00Z',
  };
}
function git(cwd: string, args: string[], env: Record<string, string>): string {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${r.stderr}`);
  return r.stdout;
}
function writeFiles(dir: string, files: Record<string, string | Buffer | null>): void {
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(dir, rel);
    if (body === null) fs.rmSync(f, { force: true });
    else {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, body);
    }
  }
}

interface Upstream {
  dir: string;
  url: string;
  pin: string;
  tip: string;
  /** Commits on top of the pin (other branches): name → commit. */
  variants: Record<string, string>;
}
interface Fixtures {
  dir: string;
  official: Upstream;
  skills: Upstream;
  /** The folder of the fake `claude`. */
  bin: string;
  gitEnv: Record<string, string>;
  /**
   * The runs' global git config: `uploadpack.packObjectsHook` (protected configuration, so the upload-pack a file://
   * fetch starts honours it) keeps a copy of every pack the fixture upstreams send in `$HLG_PACK_LOG`.
   */
  gitGlobal: string;
}

function officialFiles(): Record<string, string | Buffer> {
  return {
    '.claude-plugin/marketplace.json': `${JSON.stringify({ name: OFFICIAL, owner: { name: 'Fixture' }, plugins: [{ name: 'frontend-design', source: './plugins/frontend-design' }, { name: 'code-review', source: './plugins/code-review' }, { name: 'claude-security', source: './plugins/claude-security' }, { name: 'context7', source: './external_plugins/context7' }] }, null, 2)}\n`,
    LICENSE: APACHE,
    'README.md': '# the official marketplace (fixture)\n',
    'plugins/frontend-design/.claude-plugin/plugin.json': '{\n  "name": "frontend-design"\n}\n',
    'plugins/frontend-design/LICENSE': APACHE,
    'plugins/frontend-design/README.md': '# frontend-design (fixture)\n',
    'plugins/frontend-design/skills/frontend-design/SKILL.md': skillMd('frontend-design'),
    'plugins/frontend-design/skills/frontend-design/LICENSE.txt': APACHE,
    // the same Apache LICENSE blob at an excluded path (allowed in the object store: an included path shares it)
    'plugins/code-review/LICENSE': APACHE,
    'plugins/code-review/commands/review.md': 'review this (fixture)\n',
    // proprietary: never in the image
    'plugins/claude-security/LICENSE': PROPRIETARY,
    'plugins/claude-security/skills/scan/SKILL.md': skillMd('scan'),
    // a third-party config stub without a licence
    'external_plugins/context7/.mcp.json': '{\n  "mcpServers": {}\n}\n',
  };
}

function skillsFiles(): Record<string, string | Buffer> {
  const files: Record<string, string | Buffer> = {
    '.claude-plugin/marketplace.json': `${JSON.stringify(
      {
        name: SKILLS,
        owner: { name: 'Fixture' },
        plugins: [
          { name: 'document-skills', source: './', strict: false, skills: ['./skills/xlsx', './skills/docx', './skills/pptx', './skills/pdf'] },
          { name: 'example-skills', source: './', strict: false, skills: CATALOG.plugins[`example-skills@${SKILLS}`].skills.map((s) => `./skills/${s}`) },
          { name: 'claude-api', source: './', strict: false, skills: ['./skills/claude-api'] },
        ],
      },
      null,
      2,
    )}\n`,
    'README.md': '# skills (fixture)\n',
    'THIRD_PARTY_NOTICES.md': 'FFmpeg (GPL-3), imageio (BSD-2), Pillow (HPND), fonts (OFL)\n',
    'spec/agent-skills-spec.md': 'the spec (fixture)\n',
    'template/SKILL.md': skillMd('template-skill'),
    // the empty file at an included and an excluded path
    'skills/skill-creator/scripts/__init__.py': '',
    'skills/pptx/scripts/__init__.py': '',
    // canvas-design's fonts: SIL Open Font License, left out of the image (imageExcludes)
    'skills/canvas-design/canvas-fonts/FixtureSerif-Regular.ttf': Buffer.from([0, 1, 0, 0, 0, 4, 0x80, 0, 3, 0, 0x70, 0x46, 0x46, 0x54, 0x4d]),
    'skills/canvas-design/canvas-fonts/FixtureSerif-OFL.txt': OFL,
    'skills/doc-coauthoring/SKILL.md': skillMd('doc-coauthoring'),
    'skills/claude-api/SKILL.md': skillMd('claude-api'),
    'skills/claude-api/LICENSE.txt': APACHE,
  };
  for (const s of EXAMPLE_SKILLS) {
    files[`skills/${s}/SKILL.md`] = skillMd(s, 'Complete terms in LICENSE.txt');
    files[`skills/${s}/LICENSE.txt`] = APACHE;
  }
  files['skills/algorithmic-art/templates/viewer.html'] = '<!doctype html>\n';
  // MIT sources packed without their notice inside an Apache-2.0 skill: the licence rule cannot look inside, so the
  // image leaves the archive out (imageExcludes)
  files['skills/web-artifacts-builder/scripts/shadcn-components.tar.gz'] = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 0x73, 0x68, 0x61, 0x64, 0x63, 0x6e]);
  files['skills/web-artifacts-builder/scripts/init-artifact.sh'] = '#!/bin/bash\n# unpacks shadcn-components.tar.gz (fixture)\n';
  // a PDF whose embedded fonts are GPL-3.0+ (FreeFont) and Bitstream Vera (DejaVu): left out (imageExcludes)
  files['skills/theme-factory/theme-showcase.pdf'] = Buffer.from('%PDF-1.4\n% FreeSans (GNU FreeFont, GPL-3.0+), DejaVuSans (Bitstream Vera) (fixture)\n%%EOF\n');
  for (const d of ['docx', 'pdf', 'pptx', 'xlsx']) {
    files[`skills/${d}/SKILL.md`] = skillMd(d, 'Proprietary. LICENSE.txt has complete terms');
    files[`skills/${d}/LICENSE.txt`] = PROPRIETARY;
    files[`skills/${d}/scripts/${d}_tool.py`] = `# the ${d} helper (fixture, proprietary)\n`;
  }
  return files;
}

/**
 * A fixture upstream: the pin, a newer tip on main (a new README.md and NEWER.md at the root, and `tip`: files only the
 * tip has, inside an allowlisted folder), and variants of the pin on other branches.
 */
function makeUpstream(dir: string, env: Record<string, string>, files: Record<string, string | Buffer>, variants: Record<string, Record<string, string | Buffer | null>>, tip: Record<string, string>): Upstream {
  fs.mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main'], env);
  // without it the partial clone's filter is silently ignored and every blob arrives (the measurement's gitlocal/)
  git(dir, ['config', 'uploadpack.allowFilter', 'true'], env);
  writeFiles(dir, files);
  git(dir, ['add', '-A'], env);
  git(dir, ['commit', '-q', '-m', 'the pin'], env);
  const pin = git(dir, ['rev-parse', 'HEAD'], env).trim();
  const out: Record<string, string> = {};
  for (const [name, change] of Object.entries(variants)) {
    git(dir, ['checkout', '-q', '-b', `variant-${name}`, pin], env);
    writeFiles(dir, change);
    git(dir, ['add', '-A'], env);
    git(dir, ['commit', '-q', '-m', `variant ${name}`], env);
    out[name] = git(dir, ['rev-parse', 'HEAD'], env).trim();
    git(dir, ['checkout', '-q', 'main'], env);
  }
  writeFiles(dir, { 'README.md': '# a newer tip (fixture)\n', 'NEWER.md': 'only at the tip\n', ...tip });
  git(dir, ['add', '-A'], env);
  git(dir, ['commit', '-q', '-m', 'the tip'], env);
  return { dir, url: `file://${dir}`, pin, tip: git(dir, ['rev-parse', 'HEAD'], env).trim(), variants: out };
}

/** The fake Claude Code (see the module header); its calls go to FAKE_CLAUDE_LOG as JSON lines. */
const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');
const args = process.argv.slice(2);
const env = process.env;
const NOW = '2026-10-09T00:00:00.000Z';
const KEYS = ['HOME', 'CLAUDE_CODE_PLUGIN_CACHE_DIR', 'CLAUDE_CODE_PLUGIN_SEED_DIR', 'CLAUDE_CODE_PLUGIN_PREFER_HTTPS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL', 'CLAUDE_CODE_SYNC_PLUGIN_INSTALL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'AWS_ACCESS_KEY_ID', 'DISABLE_AUTOUPDATER', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_API_BASE_URL', 'CLAUDE_CODE_PROXY_URL', 'CLAUDE_CODE_ENTRYPOINT', 'GH_TOKEN', 'NPM_TOKEN', 'GITLAB_TOKEN', 'GITHUB_PAT', 'GH_HOST', 'SSH_AUTH_SOCK', 'HLG_PLUGINS_CHECK_SESSION'];
const record = (extra) => {
  if (env.FAKE_CLAUDE_LOG) fs.appendFileSync(env.FAKE_CLAUDE_LOG, JSON.stringify({ args, cwd: process.cwd(), env: Object.fromEntries(KEYS.filter((k) => k in env).map((k) => [k, env[k]])), ...extra }) + '\n');
};
const fail = (msg) => {
  process.stderr.write(msg + '\n');
  process.exit(1);
};
const readJson = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);
const writeJson = (f, v) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(v, null, 2));
};
const pluginsDir = () => env.CLAUDE_CODE_PLUGIN_CACHE_DIR || path.join(env.HOME, '.claude', 'plugins');
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const git = (gitArgs) => execFileSync('git', gitArgs, { stdio: ['ignore', 'ignore', 'inherit'] });
function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  }
}

if (args[0] === '--version') {
  console.log('2.1.287 (Claude Code)');
} else if (args.slice(0, 3).join(' ') === 'plugin marketplace add') {
  record();
  const rest = args.slice(3);
  const at = rest.indexOf('--sparse');
  const repo = rest[0];
  const sparse = at < 0 ? null : rest.slice(at + 1);
  if (!repo || repo.startsWith('-') || (sparse && (sparse.length === 0 || sparse.some((p) => p.startsWith('-'))))) fail('fake claude: usage: plugin marketplace add <source> [--sparse <paths...>]');
  const root = pluginsDir();
  const tmp = path.join(root, 'marketplaces', '.add-' + process.pid);
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  const url = 'https://github.com/' + repo + '.git';
  if (env.FAKE_CLAUDE_FAIL_ADD === repo) fail('✘ Failed to add marketplace: the fixture says so');
  if (sparse && env.FAKE_CLAUDE_ADD !== 'full') {
    // as the measured --sparse add: a partial cone clone of the default branch — no blob outside the cones is fetched
    git(['clone', '--quiet', '--depth', '1', '--filter=blob:none', '--sparse', url, tmp]);
    git(['-C', tmp, 'sparse-checkout', 'set', '--cone', ...sparse]);
  } else if (sparse) {
    // a changed Claude Code: a whole clone, then sparse — every blob of the tip arrives
    git(['clone', '--quiet', '--depth', '1', '--no-checkout', url, tmp]);
    git(['-C', tmp, 'sparse-checkout', 'set', '--cone', ...sparse]);
    git(['-C', tmp, 'checkout', '--quiet']);
  } else git(['clone', '--quiet', '--depth', '1', url, tmp]);
  // a changed Claude Code that also reads the commit before the tip: its README.md (which the tip replaced) arrives, a
  // blob no file of the tip has
  if (env.FAKE_CLAUDE_ADD === 'history') {
    git(['-C', tmp, 'fetch', '--quiet', '--deepen', '1', 'origin']);
    git(['-C', tmp, 'cat-file', '-p', 'HEAD~1:README.md']);
  }
  const manifestFile = path.join(tmp, '.claude-plugin', 'marketplace.json');
  if (!fs.existsSync(manifestFile)) {
    fs.rmSync(tmp, { recursive: true, force: true });
    fail('✘ Failed to add marketplace: Marketplace file not found at .claude-plugin/marketplace.json');
  }
  const name = readJson(manifestFile).name;
  const dir = path.join(root, 'marketplaces', name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
  // a changed Claude Code that keeps its clone elsewhere
  if (env.FAKE_CLAUDE_ADD === 'noclone') fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
  const source = Object.assign({ source: 'github', repo }, sparse ? { sparsePaths: sparse } : {});
  const known = readJson(path.join(root, 'known_marketplaces.json'), {});
  known[name] = { source, installLocation: dir, lastUpdated: NOW };
  writeJson(path.join(root, 'known_marketplaces.json'), known);
  const settingsFile = path.join(env.HOME, '.claude', 'settings.json');
  const settings = readJson(settingsFile, {});
  settings.extraKnownMarketplaces = Object.assign({}, settings.extraKnownMarketplaces, { [name]: { source } });
  writeJson(settingsFile, settings);
  console.log('✔ Successfully added marketplace: ' + name);
  // as the real one (measured with 2.1.294): a plugin of this marketplace that the working folder's project enables is
  // installed right away, from the clone as it is (the tip)
  const project = readJson(path.join(process.cwd(), '.claude', 'settings.json'), {});
  for (const [id, on] of Object.entries(project.enabledPlugins || {})) if (on === true && id.endsWith('@' + name)) install(id);
} else if (args.slice(0, 2).join(' ') === 'plugin install') {
  record();
  install(args[2]);
} else if (args[0] === '-p') {
  session();
} else {
  fail('fake claude: unknown command ' + args.join(' '));
}

function install(id) {
  console.log('Installing plugin "' + id + '"...');
  if (env.FAKE_CLAUDE_FAIL_INSTALL === id) fail('✘ Failed to install plugin "' + id + '": the fixture says so');
  const [plugin, mkt] = id.split('@');
  const root = pluginsDir();
  const entry = readJson(path.join(root, 'known_marketplaces.json'), {})[mkt];
  if (!entry) fail('✘ Failed to install plugin "' + id + '": Marketplace "' + mkt + '" not found');
  // as measured (2.1.287): a user declaration whose source differs from the registry's makes Claude Code ignore the
  // marketplace, and the install fails
  const declared = ((readJson(path.join(env.HOME, '.claude', 'settings.json'), {}).extraKnownMarketplaces || {})[mkt] || {}).source;
  if (declared && JSON.stringify(canon(declared)) !== JSON.stringify(canon(entry.source))) {
    process.stderr.write('[WARN] Marketplace "' + mkt + '" is ignored everywhere: its source doesn\'t match its extraKnownMarketplaces entry in user or managed settings — re-add the marketplace from the source that entry lists, or change the entry.\n');
    fail('✘ Failed to install plugin "' + id + '": Plugin "' + plugin + '" not found in marketplace "' + mkt + '". Your local copy may be out of date — try \x60claude plugin marketplace update ' + mkt + '\x60.');
  }
  const manifest = readJson(path.join(entry.installLocation, '.claude-plugin', 'marketplace.json'));
  const p = manifest.plugins.find((x) => x.name === plugin);
  if (!p) fail('✘ Failed to install plugin "' + id + '": Plugin "' + plugin + '" not found in marketplace "' + mkt + '"');
  const src = path.join(entry.installLocation, p.source);
  if (!fs.existsSync(src)) fail('✘ Failed to install plugin "' + id + '": Source path does not exist: ' + src);
  const sha = execFileSync('git', ['-C', entry.installLocation, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const version = env.FAKE_CLAUDE_CACHE_VERSION || sha.slice(0, 12);
  const dest = path.join(root, 'cache', mkt, plugin, version);
  copyTree(src, dest);
  fs.mkdirSync(path.join(dest, '.in_use'), { recursive: true });
  const installed = readJson(path.join(root, 'installed_plugins.json'), { version: 2, plugins: {} });
  installed.plugins[id] = [{ scope: 'user', installPath: env.FAKE_CLAUDE_INSTALL_ELSEWHERE ? path.join(env.FAKE_CLAUDE_INSTALL_ELSEWHERE, plugin) : dest, version, installedAt: NOW, lastUpdated: NOW, gitCommitSha: sha }];
  writeJson(path.join(root, 'installed_plugins.json'), installed);
  fs.writeFileSync(path.join(root, '.last_inuse_sweep'), NOW);
  console.log('✔ Successfully installed plugin: ' + id + ' (scope: user)');
}

function session() {
  let mode = env.FAKE_CLAUDE_SESSION || 'ok';
  const out = (e) => process.stdout.write(JSON.stringify(e) + '\n');
  process.stderr.write('Ignoring 53 permissions.allow entries from .claude/settings.json: this workspace has not been trusted.\n');
  // a process in a session of its own (setsid: the check's group kill misses it) that holds claude's stdout and stderr
  if (mode.startsWith('detached-')) {
    const child = spawn('sleep', ['120'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
    child.unref();
    record({ grandchild: child.pid });
    mode = mode.slice('detached-'.length);
  }
  if (mode === 'hang') {
    const child = spawn('sleep', ['300'], { stdio: 'ignore' });
    record({ grandchild: child.pid });
    setInterval(() => {}, 1000);
    return;
  }
  const home = env.HOME;
  const seed = env.CLAUDE_CODE_PLUGIN_SEED_DIR;
  const pluginsHome = path.join(home, '.claude', 'plugins');
  const own = path.join(process.cwd(), '.claude', 'skills');
  const hlg = fs.existsSync(own) ? fs.readdirSync(own).filter((n) => n.startsWith('hlg-')).sort() : [];
  const sync = env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL === '1';
  // "nosync-<mode>": only the session without the variable misbehaves (the first, with it, is ok)
  if (mode.startsWith('nosync-')) mode = sync ? 'ok' : mode.slice('nosync-'.length);
  // a Claude Code that does not find the skeleton's registry in a new home (where it looks, or its format, changed)
  if (mode === 'skeleton-lost' && !sync) fs.rmSync(path.join(pluginsHome, 'known_marketplaces.json'), { force: true });
  // as measured (2.1.287, sessions s2 – s4): with the variable the seed's plugins load with their skills in a new home's
  // first session; without it their skills only when the home names the seed's marketplaces at the start (the
  // skeleton's registry) — an empty home's first session names both plugins but lists none of their skills
  const pluginSkills = sync || fs.existsSync(path.join(pluginsHome, 'known_marketplaces.json'));
  let plugins = [];
  let skills = [...hlg, 'deep-research'];
  if (seed && fs.existsSync(path.join(seed, 'installed_plugins.json'))) {
    for (const [id, entries] of Object.entries(readJson(path.join(seed, 'installed_plugins.json')).plugins)) {
      const name = id.split('@')[0];
      plugins.push({ name, path: entries[0].installPath, source: id });
      const dir = path.join(entries[0].installPath, 'skills');
      for (const s of fs.existsSync(dir) && pluginSkills ? fs.readdirSync(dir).sort() : []) if (fs.existsSync(path.join(dir, s, 'SKILL.md'))) skills.push(name + ':' + s);
    }
    const known = readJson(path.join(seed, 'known_marketplaces.json'));
    for (const v of Object.values(known)) v.autoUpdate = mode === 'registry';
    if (mode === 'no-registry') fs.rmSync(path.join(pluginsHome, 'known_marketplaces.json'), { force: true });
    else writeJson(path.join(pluginsHome, 'known_marketplaces.json'), known);
    writeJson(path.join(pluginsHome, 'installed_plugins.json'), { version: 2, plugins: {} });
  } else {
    // no seed: Claude Code tries to clone the project's marketplaces (offline: it fails) and goes on
    out({ type: 'system', subtype: 'plugin_install', status: 'started' });
    out({ type: 'system', subtype: 'plugin_install', status: 'failed', name: 'claude-plugins-official', error: 'Failed to clone marketplace repository: Could not resolve host: github.com' });
    out({ type: 'system', subtype: 'plugin_install', status: 'completed' });
    fs.mkdirSync(path.join(pluginsHome, 'marketplaces'), { recursive: true });
  }
  plugins.push({ name: 'cc-plugin-agents-md', path: 'builtin', source: 'cc-plugin-agents-md@builtin' }, { name: 'cc-plugin-plugin-authoring', path: 'builtin', source: 'cc-plugin-plugin-authoring@builtin' });
  if (mode === 'outside') plugins[0] = Object.assign({}, plugins[0], { path: path.join(pluginsHome, 'cache', 'claude-plugins-official', plugins[0].name, 'd182ca456ca0') });
  if (mode === 'missing-skill') skills = skills.filter((s) => s !== 'example-skills:webapp-testing');
  if (mode === 'missing-plugin') plugins = plugins.filter((p) => p.name !== 'example-skills');
  if (mode === 'extra-plugin') plugins.push({ name: 'context7', path: path.join(pluginsHome, 'cache', 'claude-plugins-official', 'context7', 'abc'), source: 'context7@claude-plugins-official' });
  if (mode === 'home-cache') {
    fs.mkdirSync(path.join(pluginsHome, 'cache', 'anthropic-agent-skills', 'example-skills', 'unknown'), { recursive: true });
    fs.writeFileSync(path.join(pluginsHome, 'cache', 'anthropic-agent-skills', 'example-skills', 'unknown', 'SKILL.md'), 'a copy in the home\n');
  }
  if (mode !== 'no-init') out({ type: 'system', subtype: 'init', cwd: process.cwd(), session_id: 'fake', plugins, skills, claude_code_version: '2.1.287' });
  // the init event, then no end
  if (mode === 'init-hang') {
    setInterval(() => {}, 1000);
    return;
  }
  const req = http.request(env.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY || '' } }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (d) => (body += d));
    res.on('end', () => {
      record({ status: res.statusCode, answer: body });
      out({ type: 'assistant', message: { id: (/"id":"([^"]+)"/.exec(body) || [])[1] || null } });
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
      process.exit(mode === 'exit1' ? 1 : 0);
    });
  });
  req.on('error', (err) => {
    record({ error: String(err) });
    process.exit(3);
  });
  req.end(JSON.stringify({ model: 'fake', stream: true, max_tokens: 8, messages: [{ role: 'user', content: 'Reply with the single word ok.' }] }));
}
`;

let fx: Fixtures;

function makeFixtures(): Fixtures {
  const dir = tempDir('hlg-plugins-fx-');
  const home = path.join(dir, 'git-home');
  fs.mkdirSync(home);
  const env = gitEnv(home);
  const official = makeUpstream(
    path.join(dir, 'official'),
    env,
    officialFiles(),
    {
      // a proprietary licence inside an allowlisted plugin (worktree and cache)
      proprietary: { 'plugins/frontend-design/skills/frontend-design/LICENSE.txt': PROPRIETARY },
      // the plugin's own licence MIT (an allowed one, but not what the catalogue records); its skill keeps Apache-2.0
      'mit-plugin': { 'plugins/frontend-design/LICENSE': MIT },
      // the plugin's manifest names a licence the image may not ship
      'plugin-json': { 'plugins/frontend-design/.claude-plugin/plugin.json': '{\n  "name": "frontend-design",\n  "license": "Proprietary"\n}\n' },
    },
    { 'plugins/frontend-design/TIP.md': 'only at the tip, inside frontend-design (fixture)\n' },
  );
  const skillsManifest = JSON.parse(String(skillsFiles()['.claude-plugin/marketplace.json'])) as { plugins: { name: string; skills: string[] }[] };
  const badSkillPath = JSON.parse(JSON.stringify(skillsManifest)) as typeof skillsManifest;
  badSkillPath.plugins.find((p) => p.name === 'example-skills')!.skills.push('./skills/../escape');
  const skills = makeUpstream(
    path.join(dir, 'skills'),
    env,
    skillsFiles(),
    {
      // fonts inside an allowlisted skill: plain OFL, and OFL followed by MIT's whole text (only a whole-text comparison rejects it)
      ofl: { 'skills/theme-factory/fonts/FixtureMono-OFL.txt': OFL, 'skills/theme-factory/fonts/FixtureSans-OFL.txt': OFL_WITH_MIT_PHRASES, 'skills/theme-factory/fonts/FixtureMono-Regular.ttf': Buffer.from([0, 1, 0, 0]) },
      gpl: { 'skills/webapp-testing/COPYING': GPL },
      proprietary: { 'skills/internal-comms/LICENSE.txt': PROPRIETARY },
      unlicensed: { 'skills/brand-guidelines/LICENSE.txt': null },
      // an allowed licence, but not the one the catalogue records
      'mit-skill': { 'skills/mcp-builder/LICENSE.txt': MIT },
      // a vendored MIT file inside an Apache skill: allowed
      'vendored-mit': { 'skills/algorithmic-art/vendor/LICENSE-p5.txt': MIT, 'skills/algorithmic-art/vendor/p5.min.js': '/* p5 (fixture) */\n' },
      // near misses: the Apache Software License 1.1, an MIT text without its warranty paragraph, the Apache-2.0 header alone
      'near-miss': { 'skills/webapp-testing/LICENSE.txt': APACHE_1_1, 'skills/internal-comms/LICENSE.txt': MIT_WITHOUT_WARRANTY, 'skills/frontend-design/LICENSE.txt': APACHE_HEADER },
      // files that carry terms of their own, beside the skill's Apache licence: a NOTICE, an EULA, a COPYRIGHT file
      // and a licence kept as REUSE keeps it (LICENSES/<SPDX id>.txt: no licence word in its name)
      notices: { 'skills/canvas-design/NOTICE': 'Fixture notice: additional terms apply.\n', 'skills/slack-gif-creator/EULA.txt': 'End-user licence agreement (fixture)\n', 'skills/skill-creator/COPYRIGHT': 'Copyright 2026 Fixture. All rights reserved.\n', 'skills/algorithmic-art/LICENSES/CC-BY-NC-4.0.txt': 'Attribution-NonCommercial 4.0 International (fixture)\n\nYou may not use the material for commercial purposes.\n' },
      // a skill whose frontmatter says it is proprietary (as the document skills' do), under an Apache LICENSE.txt
      'proprietary-frontmatter': { 'skills/brand-guidelines/SKILL.md': skillMd('brand-guidelines', 'Proprietary. LICENSE.txt has complete terms') },
      // the pinned manifest lists a skill path that leaves the plugin's folder
      'bad-skill-path': { '.claude-plugin/marketplace.json': `${JSON.stringify(badSkillPath, null, 2)}\n` },
    },
    { 'skills/theme-factory/TIP.md': 'only at the tip, inside theme-factory (fixture)\n' },
  );
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  // upload-pack runs `<hook> git pack-objects …`; the hook passes the pack on and keeps a copy
  const hook = path.join(dir, 'pack-hook.sh');
  fs.writeFileSync(hook, '#!/bin/bash\nset -o pipefail\n"$@" | tee "$HLG_PACK_LOG/$$-$RANDOM$RANDOM.pack"\n', { mode: 0o755 });
  const gitGlobal = path.join(dir, 'pack-hook.gitconfig');
  fs.writeFileSync(gitGlobal, `[uploadpack]\n\tpackObjectsHook = "\\"${hook}\\""\n`);
  return { dir, official, skills, bin, gitEnv: env, gitGlobal };
}

beforeAll(() => {
  if (process.platform !== 'win32') fx = makeFixtures();
});

// ---------------------------------------------------------------------------------------------------------------
// running the seed script and the check
// ---------------------------------------------------------------------------------------------------------------

const pin7 = (c: string) => c.slice(0, 7);
const pin12 = (c: string) => c.slice(0, 12);
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, unknown>;

/** The catalogue with other commits (the fixtures' pins). */
function catalogWith(official: string, skills: string): Catalog {
  const c = JSON.parse(JSON.stringify(CATALOG)) as Catalog;
  c.marketplaces[OFFICIAL].commit = official;
  c.marketplaces[SKILLS].commit = skills;
  return c;
}

interface FakeCall {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  answer?: string;
  status?: number;
  grandchild?: number;
}

/** One case's folders: the image's paths (with a space and a non-ASCII letter), the scripts, a temp folder. */
interface Box {
  base: string;
  /** The working folder of a run: a project that enables both plugins. */
  cwd: string;
  seed: string;
  skel: string;
  /** The seed script (its chown replaced: not root here) and the check, side by side as in the image. */
  script: string;
  check: string;
  catalog: string;
  tmp: string;
  home: string;
  gitconfig: string;
  log: string;
  /** Every pack the fixture upstreams sent during the box's runs (`uploadpack.packObjectsHook`). */
  packs: string;
  mark: string;
  calls(): FakeCall[];
}

/** One line of the seed script, replaced by `true` in a box: what a script without it does. */
function withoutLine(line: string): (text: string) => string {
  return (text) => {
    expect(text.split(`\n${line}\n`).length - 1, `the seed script has the line ${line}`).toBe(1);
    return text.replace(`\n${line}\n`, '\ntrue\n');
  };
}

function box(catalog: Catalog, edit: (text: string) => string = (t) => t): Box {
  const base = tempDir('hlg-plugins-seed-');
  const image = path.join(base, 'image ✨');
  const share = path.join(image, 'usr', 'local', 'share', 'halugraph');
  const seed = path.join(image, 'opt', 'claude-plugins');
  const skel = path.join(image, 'etc', 'skel');
  const [tmp, home, packs] = ['tmp', 'home', 'packs'].map((d) => path.join(base, d));
  for (const d of [share, skel, path.dirname(seed), tmp, home, packs]) fs.mkdirSync(d, { recursive: true });
  const text = fs.readFileSync(SEED_SCRIPT, 'utf8');
  expect(text.split(CHOWN).length - 1, 'the seed script has one chown').toBe(1);
  const script = path.join(share, 'claude-plugins-seed.sh');
  fs.writeFileSync(script, edit(text.replace(CHOWN, 'true')), { mode: 0o644 });
  const check = path.join(share, 'claude-plugins-check.cjs');
  fs.copyFileSync(CHECK, check);
  const catalogFile = path.join(share, 'claude-plugins-catalog.json');
  fs.writeFileSync(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`);
  const log = path.join(base, 'claude.log');
  // the folder the build runs from: a project that enables both plugins (the Docker build runs from /, but the seed
  // script must not depend on that: Claude Code installs what its working folder's project enables)
  const cwd = path.join(base, 'a project');
  writeFiles(cwd, { '.claude/settings.json': fs.readFileSync(path.join(ROOT, 'templates', 'project', '_claude', 'settings.json')) });
  return {
    base,
    cwd,
    seed,
    skel,
    script,
    check,
    catalog: catalogFile,
    tmp,
    home,
    gitconfig: path.join(base, 'gitconfig'),
    log,
    packs,
    mark: randomBytes(8).toString('hex'),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as FakeCall) : []),
  };
}

/** The environment of a run: the fake claude first on the PATH, git's URLs mapped to the fixtures, nothing of the runner's. */
function runEnv(b: Box, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${fx.bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: b.home,
    TMPDIR: b.tmp,
    LANG: 'C.UTF-8',
    GIT_CONFIG_SYSTEM: b.gitconfig,
    GIT_CONFIG_GLOBAL: fx.gitGlobal,
    HLG_PACK_LOG: b.packs,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `url.${fx.official.url}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/anthropics/claude-plugins-official.git',
    GIT_CONFIG_KEY_1: `url.${fx.skills.url}.insteadOf`,
    GIT_CONFIG_VALUE_1: 'https://github.com/anthropics/skills.git',
    FAKE_CLAUDE_LOG: b.log,
    [CLAUDE_TEST_MARK]: b.mark,
    ...extra,
  };
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  /** stderr's lines. */
  lines: string[];
}
const asRun = (r: ReturnType<typeof spawnSync>): Run => ({ status: r.status, stdout: String(r.stdout), stderr: String(r.stderr), lines: String(r.stderr).split('\n').filter(Boolean) });

/** The Dockerfile's RUN: `bash claude-plugins-seed.sh <seed> <skel> <catalogue> <official pin> <skills pin>`. */
function seedRun(b: Box, pins: [string, string], extra: Record<string, string> = {}): Run {
  return asRun(spawnSync('bash', [b.script, b.seed, b.skel, b.catalog, ...pins], { cwd: b.cwd, env: runEnv(b, extra), encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL' }));
}

/** A seed built from the fixtures (the official pin, and the skills pin or one of its variants). */
function built(opts: { skills?: string; official?: string; extra?: Record<string, string>; edit?: (text: string) => string } = {}): { b: Box; run: Run; official: string; skills: string } {
  const official = opts.official ?? fx.official.pin;
  const skills = opts.skills ?? fx.skills.pin;
  const b = box(catalogWith(official, skills), opts.edit);
  return { b, run: seedRun(b, [official, skills], opts.extra), official, skills };
}

/** `node claude-plugins-check.cjs <args>` with the box's seed, skeleton and catalogue. */
function checkRun(b: Box, args: string[], extra: Record<string, string> = {}, timeoutMs = 60_000): Run {
  const all = [...args, '--seed', b.seed, '--skel', b.skel, '--catalog', b.catalog];
  return asRun(spawnSync(process.execPath, [b.check, ...all], { cwd: b.cwd, env: runEnv(b, extra), encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' }));
}

const seedOkLine = (official: string, skills: string) => `claude plugins: seed ok (2 plugins, 12 skills @ ${pin7(official)} ${pin7(skills)}; every licence Apache-2.0 or MIT)`;
const okLine = (official: string, skills: string) => `claude plugins: ok (2 plugins, ${IMAGE_SKILLS.length + HLG_SKILLS.length} skills @ ${pin7(official)} ${pin7(skills)})`;

/** Files under `root`, relative, sorted (`.git` at the top level left out). */
function files(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (r !== '.git') walk(r);
      } else out.push(r);
    }
  };
  walk('');
  return out.sort();
}
/** The blobs of `commit` in a fixture repository: path → blob id. */
function treeOf(repo: string, commit: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit], fx.gitEnv).split('\0').filter(Boolean)) {
    const [meta, p] = line.split('\t');
    m.set(p, meta.split(' ')[2]);
  }
  return m;
}
const under = (p: string, a: string) => p === a || p.startsWith(`${a}/`);
const allowed = (name: string, p: string) => CATALOG.marketplaces[name].imagePaths.some((a) => under(p, a)) && !(CATALOG.marketplaces[name].imageExcludes ?? []).some((x) => under(p, x));
const upstreamOf = (name: string) => (name === OFFICIAL ? fx.official : fx.skills);
/**
 * The one folder `claude plugin marketplace add --sparse` gets for each marketplace: the manifest's (the root's files come
 * with any cone). Of the tip the add downloads nothing else; the pin's allowlisted files come from the seed script's own
 * partial fetch of the pin.
 */
const ADD_CONES = ['.claude-plugin'];
/** Is `p` in git's cone of `cones`: a root file, a file under a cone, or a file right inside a cone's parent folders? */
const inCones = (cones: string[], p: string) => {
  const dir = path.posix.dirname(p);
  return dir === '.' || cones.some((c) => under(p, c) || c.startsWith(`${dir}/`));
};
/** The object ids in every pack of `dir` (git index-pack in a scratch folder, then git show-index). */
function packedObjects(dir: string): Set<string> {
  const out = new Set<string>();
  const scratch = tempDir('hlg-plugins-packs-');
  for (const f of fs.readdirSync(dir)) {
    const pack = path.join(scratch, f);
    fs.copyFileSync(path.join(dir, f), pack);
    git(scratch, ['index-pack', pack], fx.gitEnv);
    const idx = spawnSync('git', ['show-index'], { input: fs.readFileSync(pack.replace(/\.pack$/, '.idx')), env: fx.gitEnv, encoding: 'utf8' });
    for (const line of idx.stdout.split('\n')) if (line) out.add(line.split(' ')[1]);
  }
  return out;
}
/** Folders without any entry under `root`, relative, sorted. */
function emptyDirs(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const here = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    if (here.length === 0 && rel) out.push(rel);
    for (const e of here) if (e.isDirectory() && !(rel === '' && e.name === '.git')) walk(rel ? `${rel}/${e.name}` : e.name);
  };
  walk('');
  return out.sort();
}
/**
 * The skill folders a catalogue plugin's entry in the pinned marketplace.json lists that the image leaves out, relative
 * to the plugin's cache copy (the fixture's: doc-coauthoring of example-skills).
 */
function leftOutSkills(id: string, commit: string): string[] {
  const [plugin, name] = id.split('@');
  const manifest = JSON.parse(git(upstreamOf(name).dir, ['show', `${commit}:.claude-plugin/marketplace.json`], fx.gitEnv)) as { plugins: { name: string; skills?: string[] }[] };
  const source = CATALOG.plugins[id].source.replace(/^\.\//, '').replace(/\/$/, '').replace(/^\.$/, '');
  return (manifest.plugins.find((e) => e.name === plugin)?.skills ?? []).map((s) => s.replace(/^\.\//, '')).filter((s) => !allowed(name, source ? `${source}/${s}` : s));
}
/** git in a seed clone, as the check runs it (never a lazy fetch). */
const seedGit = (dir: string, args: string[]) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...fx.gitEnv, GIT_NO_LAZY_FETCH: '1' } });

// ---------------------------------------------------------------------------------------------------------------
// the check's licence classifier (pure node: every OS)
// ---------------------------------------------------------------------------------------------------------------

describe('(plugins) the check\'s licence classifier: the whole canonical text of the Apache License 2.0 or the MIT License, with only title and copyright lines around it (spec §13.4)', () => {
  const { licenceOfText, isLicenceFile, isLicencePath } = checkModule;
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const crlfBom = (text: string) => `\uFEFF${text.replace(/\n/g, '\r\n')}`;

  it('holds the canonical texts word for word (whitespace collapsed): the Apache License 2.0 as anthropics/claude-plugins-official\'s LICENSE has it at d182ca4 (apache.org\'s LICENSE-2.0.txt), the MIT License as opensource.org / SPDX give it', () => {
    expect(sha256(CANONICAL.apacheTerms.join(' '))).toBe('59d8f0ba87ad9a2f1a431123c8d16646e5b89ba53653e818f16d136d77263c99');
    expect(sha256(CANONICAL.apacheAppendixHead.join(' '))).toBe('48b0b358c1f962b783d8d4619e7c361e4328e0ebb4b20beefa81045563acab81');
    expect(sha256(CANONICAL.apacheAppendixTail.join(' '))).toBe('a47b528194eb56fad3a7051c8a25e977005944be3d26741bde6f76a998681965');
    expect(sha256(CANONICAL.mitTerms.join(' '))).toBe('fe2a9817987f862eaced948f0468c7f51d2fedfc48c5c505b246a49a3870e9a5');
    expect(CANONICAL.apacheTerms[0]).toBe('Apache License Version 2.0, January 2004 http://www.apache.org/licenses/');
    expect(CANONICAL.apacheTerms.at(-1)).toBe('END OF TERMS AND CONDITIONS');
    expect(CANONICAL.apacheAppendixHead[0]).toBe('APPENDIX: How to apply the Apache License to your work.');
    expect(CANONICAL.mitTerms[0]).toMatch(/^Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files \(the "Software"\)/);
    expect(CANONICAL.mitTerms.at(-1)).toMatch(/OR OTHER DEALINGS IN THE SOFTWARE\.$/);
  });

  const MIT_BODY = layout(CANONICAL.mitTerms, 78, '');
  const passing: [string, string, 'Apache-2.0' | 'MIT'][] = [
    ['Apache-2.0 with the appendix\'s placeholder copyright line', APACHE, 'Apache-2.0'],
    ['Apache-2.0 with a real copyright line in the appendix', apacheFile('Copyright 2026 Anthropic, PBC.'), 'Apache-2.0'],
    ['Apache-2.0 with two copyright lines in the appendix', apacheFile('Copyright 2025 Fixture\n   Copyright 2026 Another Fixture'), 'Apache-2.0'],
    ['Apache-2.0 without the appendix', apacheFile(undefined, false), 'Apache-2.0'],
    ['Apache-2.0 with CRLF and a BOM', crlfBom(apacheFile('Copyright 2026 Anthropic, PBC.')), 'Apache-2.0'],
    ['Apache-2.0 under copyright lines', `Copyright (c) 2026 Fixture\n© 2026 Other\n\n${APACHE}`, 'Apache-2.0'],
    ['Apache-2.0 laid out at another width, its title on one line', `${layout(CANONICAL.apacheTerms, 60, '')}\n`, 'Apache-2.0'],
    ['MIT with its title and a copyright line', MIT, 'MIT'],
    ['MIT titled "The MIT License (MIT)", two copyright lines', `The MIT License (MIT)\n\nCopyright (c) 2019 Jöhn Dœ <j@example.com>\nCopyright (c) 2026 Another Contributor\n\n${MIT_BODY}\n`, 'MIT'],
    ['MIT titled "(The MIT License)", single quotes', mitFile('(The MIT License)').replace('(the "Software")', "(the 'Software')").replace('"AS IS"', "'AS IS'"), 'MIT'],
    ['MIT without a title, without the last full stop', `Copyright (c) 2024 Fixture. All rights reserved.\n\n${MIT_BODY.replace(/SOFTWARE\.$/, 'SOFTWARE')}\n`, 'MIT'],
    ['MIT with CRLF and a BOM', crlfBom(MIT), 'MIT'],
    // copyright lines as projects write them: addresses, initials, corporate suffixes, a year range, no year at all
    [
      'MIT under copyright lines with addresses, initials, corporate suffixes and All Rights Reserved',
      `MIT License\n\nCopyright (c) 2013-2014 Ralf S. Engelschall (http://engelschall.com)\nCopyright (c) 2015-present, Facebook, Inc. and its affiliates.\nCopyright Joyent, Inc. and other Node contributors.\nCopyright (c) Microsoft Corporation.\nPortions Copyright (C) 2007 Free Software Foundation, Inc. <https://fsf.org/>\nCopyright © 2006–2026, The MITRE Corporation. All Rights Reserved.\nCopyright 2024 Fixture S.A., Fixture GmbH and Fixture Co., Ltd.\n\n${MIT_BODY}\n`,
      'MIT',
    ],
    ['Apache-2.0 with copyright lines without a full stop and of a Ltd. holder in the appendix', apacheFile('Copyright 2026 Anthropic, PBC\n   Copyright (c) 2025 Fixture Ltd.'), 'Apache-2.0'],
  ];
  it.each(passing)('passes: %s', (_label, text, want) => {
    expect(licenceOfText(text)).toBe(want);
  });

  const failing: [string, string][] = [
    ['the Commons Clause before Apache-2.0', `"Commons Clause" License Condition v1.0\n\nThe Software is provided to you by the Licensor under the License, as defined below, subject to the following condition.\n\nWithout limiting other conditions in the License, the grant of rights under the License will not include, and the License does not grant to you, the right to Sell the Software.\n\nLicense: Apache 2.0\nLicensor: Fixture\n\n${APACHE}`],
    ['a proprietary text above a quoted Apache-2.0', `${PROPRIETARY}\n\nThird-party component foo.js is under the following licence:\n\n${APACHE}`],
    ['Apache-2.0 with the LLVM exception after it', `${APACHE}\n\n---- LLVM Exceptions to the Apache 2.0 License ----\n\nAs an exception, you may redistribute such embedded portions in such Object form without complying with the conditions of Sections 4(a), 4(b) and 4(d) of the License.\n`],
    ['Apache-2.0 with a sentence taken out', apacheFile(undefined, true, CANONICAL.apacheTerms.map((p) => p.replace('Unless required by applicable law or agreed to in writing, Licensor provides', 'Licensor provides')))],
    ['Apache-2.0 with a restriction in the appendix\'s copyright place', apacheFile('Copyright 2026 Fixture\n\n   Not for commercial use.')],
    ['the Apache-2.0 header alone', APACHE_HEADER],
    ['the Apache Software License 1.1', APACHE_1_1],
    ['the JSON licence: MIT and "Good, not Evil"', MIT.replace('The above copyright notice', 'The Software shall be used for Good, not Evil.\n\nThe above copyright notice')],
    ['MIT with a Hippocratic-style use restriction', MIT.replace('The above copyright notice', '* The Software may not be used by individuals, corporations, governments, or other groups for systems or activities that actively and knowingly endanger, harm, or otherwise threaten the physical, mental, economic, or general well-being of individuals or groups.\n\nThe above copyright notice')],
    ['MIT with a non-commercial restriction after it', `${MIT}\nADDITIONAL RESTRICTION: the Software may not be used for commercial purposes.\n`],
    ['MIT without its warranty paragraph', MIT_WITHOUT_WARRANTY],
    ['MIT without "and associated documentation files"', MIT.replace(' and associated documentation files', '').replace(' and associated\ndocumentation files', '')],
    ['MIT under a paragraph that is no title', `This component is free for non-commercial use only.\n\n${MIT}`],
    ['the SIL Open Font License', OFL],
    ['the OFL followed by MIT\'s whole text', OFL_WITH_MIT_PHRASES],
    ['the GPL', GPL],
    ['a proprietary text', PROPRIETARY],
    ['an empty file', ''],
    ['Apache-2.0 without the appendix, terms added after it', `${apacheFile(undefined, false)}\nADDITIONAL TERMS: you may not sell the Work.\n`],
    // a restriction where a copyright line stands: a copyright line is the notice itself (years, holders, All rights
    // reserved), never a sentence of terms
    ['MIT under a copyright line that carries a restriction', mitFile('MIT License', 'Copyright (c) 2024 Foo. Non-commercial use only; redistribution prohibited.')],
    ['MIT under a "(c)" line that is a restriction', mitFile('MIT License', '(c) You may not use this Software for commercial purposes.')],
    ['MIT under a "Copyright notice:" line that is a restriction', mitFile('MIT License', 'Copyright notice: this Software may not be redistributed.')],
    ['Apache-2.0 whose appendix copyright line carries a restriction', apacheFile('Copyright 2026 Foo. Not for commercial use.')],
    // each rule on its own: a sentence after the notice, a condition without punctuation, a "(c)" line without a year
    ['MIT under a copyright line with a sentence after the notice', mitFile('MIT License', 'Copyright 2024 Foo. Attribution to Foo on every page.')],
    ['MIT under a copyright line that names a condition', mitFile('MIT License', 'Copyright 2024 Foo, for non-commercial use only')],
    ['MIT under a "(c)" line without a year', mitFile('MIT License', '(c) Each recipient pays Fixture per seat')],
  ];
  it.each(failing)('fails: %s', (_label, text) => {
    expect(licenceOfText(text)).toBeNull();
    expect(licenceOfText(crlfBom(text))).toBeNull();
  });

  it('licence files by name, its words split at punctuation, digits and CamelCase: LICENSE / LICENCE / COPYING / COPYRIGHT(S) / UNLICENSE / EULA / TERMS / NOTICE(S) / PATENT(S) / LEGAL first, or an OFL / LICENSE(S) / COPYING / COPYRIGHT(S) / EULA / NOTICE(S) word', () => {
    for (const n of ['LICENSE', 'LICENSE.txt', 'license.md', 'LICENCE', 'LICENSES', 'licenses.txt', 'LICENSE2.txt', 'COPYING', 'COPYING.LESSER', 'UNLICENSE', 'YoungSerif-OFL.txt', 'OFL.txt', 'LICENSE-MIT', 'MIT-LICENSE', 'LICENSE-p5.txt', 'third-party-licenses.txt', 'THIRD_PARTY_NOTICES.md', 'ThirdPartyNotices.txt', 'NOTICE', 'NOTICE.md', 'COPYRIGHT', 'COPYRIGHT.txt', 'COPYRIGHTS', 'EULA.txt', 'TERMS.md', 'TermsOfUse.md', 'PATENTS', 'LEGAL.md', 'LegalNotice.md']) expect(isLicenceFile(n), n).toBe(true);
    for (const n of ['README.md', 'SKILL.md', 'AUTHORS', 'viewer.html', 'noticeboard.html', 'licensed-fonts.md', 'terminology.md', 'legalese.md', 'searchTerms.js', 'isLegalMove.js', 'copy.js', 'p5.min.js']) expect(isLicenceFile(n), n).toBe(false);
  });

  it('licence files by path: such a name, or any file in a folder named LICENSES / LICENCES / LICENSE / LICENCE / COPYING / NOTICES (REUSE keeps each licence as LICENSES/<SPDX id>.txt)', () => {
    for (const p of ['LICENSE', 'skills/x/LICENSE.txt', 'LICENSES/MIT.txt', 'skills/x/LICENSES/CC-BY-NC-4.0.txt', 'skills/x/licenses/OFL-1.1.txt', 'skills/x/LICENCES/a.md', 'skills/x/license/terms', 'skills/x/copying/GPL-3.0', 'skills/x/NOTICES/fonts.txt', 'skills/x/fonts/Serif-OFL.txt']) expect(isLicencePath(p), p).toBe(true);
    for (const p of ['README.md', 'skills/x/SKILL.md', 'skills/legal-review/SKILL.md', 'skills/license-checker/scripts/check.py', 'skills/terms/README.md', 'skills/x/licensed-fonts/a.ttf', 'skills/x/notice-board/index.html']) expect(isLicencePath(p), p).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// the seed script (the image build)
// ---------------------------------------------------------------------------------------------------------------

describe.skipIf(process.platform !== 'linux')('(plugins) claude-plugins-seed.sh builds the seed (bash, git, a fake claude; Linux: the workspace image\'s OS, spec §13 — the script needs bash ≥ 4)', () => {
  let good: ReturnType<typeof built>;
  /** The step's own environment for every claude call (the image's ENV comes after the step). */
  const STEP_ENV = { CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' };
  beforeAll(() => {
    // the caller's environment names a seed and turns every guard of the step off: the build's own claude must see the
    // step's own values (a seed still being built is no seed)
    good = built({ extra: { CLAUDE_CODE_PLUGIN_SEED_DIR: '/nonexistent/claude-plugins', ...Object.fromEntries(Object.keys(STEP_ENV).map((k) => [k, '0'])) } });
  });
  /** The files of a tip the add of `--sparse .claude-plugin` downloads: the manifest folder's and the root's. */
  const tipFilesOfAdd = (name: string) => [...treeOf(upstreamOf(name).dir, upstreamOf(name).tip).keys()].filter((p) => inCones(ADD_CONES, p)).sort();
  const addLine = (name: string) => `claude plugins: the add of ${CATALOG.marketplaces[name].repository} downloaded these files of its tip (its clone is deleted): ${tipFilesOfAdd(name).join(', ')}`;

  it('ends with the check\'s seed-ok line: 2 plugins, 12 skills at both pins, every licence Apache-2.0 or MIT', () => {
    const { run, official, skills } = good;
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trimEnd().split('\n').at(-1)).toBe(seedOkLine(official, skills));
    expect(run.stderr).not.toMatch(/claude-plugins-(seed|check):/);
  });

  it('adds both marketplaces with --sparse .claude-plugin only (of each tip: the manifest and the root\'s files), then installs both plugins — every claude call under a throw-away home, with the seed as Claude Code\'s plugin folder, no seed variable, and the step\'s own guards: the official autoinstall off, no nonessential traffic, no autoupdater, no telemetry or error reporting', () => {
    const { b, run } = good;
    const calls = b.calls();
    expect(calls.map((c) => c.args.join(' '))).toEqual([
      'plugin marketplace add anthropics/claude-plugins-official --sparse .claude-plugin',
      'plugin marketplace add anthropics/skills --sparse .claude-plugin',
      `plugin install frontend-design@${OFFICIAL}`,
      `plugin install example-skills@${SKILLS}`,
    ]);
    for (const c of calls) {
      expect(c.env.CLAUDE_CODE_PLUGIN_CACHE_DIR).toBe(b.seed);
      expect(c.env.CLAUDE_CODE_PLUGIN_PREFER_HTTPS).toBe('1');
      expect(c.env, 'a seed being built is no seed').not.toHaveProperty('CLAUDE_CODE_PLUGIN_SEED_DIR');
      expect(c.env, c.args.join(' ')).toMatchObject(STEP_ENV);
      expect(c.env.HOME.startsWith(`${b.tmp}/`), c.env.HOME).toBe(true);
    }
    // what each add downloaded of its tip, said once
    expect(tipFilesOfAdd(OFFICIAL)).toEqual(['.claude-plugin/marketplace.json', 'LICENSE', 'NEWER.md', 'README.md']);
    expect(tipFilesOfAdd(SKILLS)).toEqual(['.claude-plugin/marketplace.json', 'NEWER.md', 'README.md', 'THIRD_PARTY_NOTICES.md']);
    for (const name of [OFFICIAL, SKILLS]) expect(run.stdout.split('\n').filter((l) => l === addLine(name)), name).toHaveLength(1);
    // the build home (with what `marketplace add` declared in it) is gone; the caller's home is untouched
    expect(fs.existsSync(calls[0].env.HOME)).toBe(false);
    expect(fs.readdirSync(b.tmp)).toEqual([]);
    expect(fs.readdirSync(b.home)).toEqual([]);
  });

  it('each clone holds exactly the allowlisted files of its pin (canvas-design without its fonts), and each cache copy those of its plugin', () => {
    const { b, official, skills } = good;
    for (const [name, repo, commit] of [[OFFICIAL, fx.official.dir, official], [SKILLS, fx.skills.dir, skills]] as const) {
      const tree = treeOf(repo, commit);
      const want = [...tree.keys()].filter((p) => allowed(name, p)).sort();
      expect(files(path.join(b.seed, 'marketplaces', name)), name).toEqual(want);
      expect(want.some((p) => p.startsWith('skills/docx/') || p.startsWith('plugins/claude-security/') || p.includes('canvas-fonts') || p.endsWith('/shadcn-components.tar.gz') || p.endsWith('/theme-showcase.pdf') || p.endsWith('/TIP.md'))).toBe(false);
    }
    // the archive and the PDF are in the pin, inside allowlisted skills, and still left out (imageExcludes)
    for (const f of ['skills/web-artifacts-builder/scripts/shadcn-components.tar.gz', 'skills/theme-factory/theme-showcase.pdf']) expect(treeOf(fx.skills.dir, skills).has(f), f).toBe(true);
    expect(fs.existsSync(path.join(b.seed, 'marketplaces', SKILLS, 'skills/theme-factory/SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(b.seed, 'marketplaces', SKILLS, 'skills/web-artifacts-builder/scripts/init-artifact.sh'))).toBe(true);
    expect(fs.readdirSync(path.join(b.seed, 'cache')).sort()).toEqual([SKILLS, OFFICIAL]);
    for (const [id, p] of Object.entries(CATALOG.plugins)) {
      const [plugin, name] = id.split('@');
      const commit = name === OFFICIAL ? official : skills;
      const dir = path.join(b.seed, 'cache', name, plugin);
      // named as Claude Code names it: the first 12 characters of the clone's HEAD
      expect(fs.readdirSync(dir), id).toEqual([pin12(commit)]);
      const source = p.source.replace(/^\.\//, '').replace(/\/$/, '');
      const tree = [...treeOf(name === OFFICIAL ? fx.official.dir : fx.skills.dir, commit).keys()];
      const want = tree.filter((f) => allowed(name, f) && (source === '' || f.startsWith(`${source}/`))).map((f) => (source ? f.slice(source.length + 1) : f));
      expect(files(path.join(dir, pin12(commit))), id).toEqual(want.sort());
    }
  });

  it('the clones are at their pins, have no remote and no promisor setting, and their object stores hold no excluded blob (only those an included path shares)', () => {
    const { b, official, skills } = good;
    for (const [name, repo, commit] of [[OFFICIAL, fx.official.dir, official], [SKILLS, fx.skills.dir, skills]] as const) {
      const dir = path.join(b.seed, 'marketplaces', name);
      expect(seedGit(dir, ['rev-parse', 'HEAD']).stdout.trim(), name).toBe(commit);
      expect(seedGit(dir, ['remote']).stdout, name).toBe('');
      expect(seedGit(dir, ['config', '--local', '--get-regexp', '^(remote\\.|extensions\\.partialclone)']).stdout, name).toBe('');
      const tree = treeOf(repo, commit);
      const included = new Set([...tree].filter(([p]) => allowed(name, p)).map(([, oid]) => oid));
      const excluded = [...tree].filter(([p, oid]) => !allowed(name, p) && !included.has(oid));
      expect(excluded.length, name).toBeGreaterThan(3);
      for (const [p, oid] of excluded) expect(seedGit(dir, ['cat-file', '-e', oid]).status, `${name}: ${p} (${oid})`).not.toBe(0);
      // the shared ones are there (they are an included file's)
      const shared = [...tree].filter(([p, oid]) => !allowed(name, p) && included.has(oid));
      expect(shared.length, name).toBeGreaterThan(0);
      for (const [p, oid] of shared) expect(seedGit(dir, ['cat-file', '-e', oid]).status, `${name}: ${p}`).toBe(0);
    }
  });

  /**
   * The blobs of the pins and the tips that may not reach the build: all but the tip's files in the adds' cone (the
   * manifest's folder, the root's files) and the pin's allowlisted files — the proprietary licences and files of the
   * document skills and claude-security, doc-coauthoring, the other plugins, the left-out fonts, archive and PDF, and any
   * file the tip has in an allowlisted folder (only the pin's go into the image, so only the pin's are fetched).
   */
  function notToBeFetched(official: string, skills: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const [name, commit] of [[OFFICIAL, official], [SKILLS, skills]] as const) {
      const up = upstreamOf(name);
      const pin = treeOf(up.dir, commit);
      const tip = treeOf(up.dir, up.tip);
      const permitted = new Set([...[...tip].filter(([p]) => inCones(ADD_CONES, p)), ...[...pin].filter(([p]) => allowed(name, p))].map(([, oid]) => oid));
      for (const t of [pin, tip]) for (const [p, oid] of t) if (!permitted.has(oid)) out.set(oid, `${name}: ${p}`);
    }
    return out;
  }
  const blobOf = (text: string | Buffer) => spawnSync('git', ['hash-object', '--stdin'], { input: text, env: fx.gitEnv, encoding: 'utf8' }).stdout.trim();

  it('of each tip only the manifest and the root\'s files reach the build, of each pin only its allowlisted files: every pack the upstreams sent (both adds, the pinned fetches, their lazy fetches) holds none of the proprietary, left-out or tip-only blobs', () => {
    const { b, official, skills } = good;
    const forbidden = notToBeFetched(official, skills);
    // the proprietary licence (docx, pdf, pptx, xlsx, claude-security), the document skills' and claude-security's files,
    // doc-coauthoring, the other official plugins, theme-factory's PDF, and the files only the tips have in an allowlisted
    // folder (an add of the allowlist's folders would download those: no licence check sees a tip)
    const tipOnly = ['only at the tip, inside frontend-design (fixture)\n', 'only at the tip, inside theme-factory (fixture)\n'];
    const pdf = String(skillsFiles()['skills/theme-factory/theme-showcase.pdf']);
    for (const text of [PROPRIETARY, skillMd('docx', 'Proprietary. LICENSE.txt has complete terms'), skillMd('scan'), skillMd('doc-coauthoring'), 'review this (fixture)\n', pdf, ...tipOnly]) expect(forbidden.has(blobOf(text)), text).toBe(true);
    const packed = packedObjects(b.packs);
    // the hook saw the build: the allowlisted files of the pins and the tips' manifests arrived
    for (const p of ['plugins/frontend-design/skills/frontend-design/SKILL.md', 'skills/webapp-testing/SKILL.md']) {
      expect(packed.has(treeOf(p.startsWith('skills/') ? fx.skills.dir : fx.official.dir, p.startsWith('skills/') ? skills : official).get(p)!), p).toBe(true);
    }
    expect(packed.has(blobOf('# a newer tip (fixture)\n')), 'the tips\' README.md').toBe(true);
    expect([...forbidden].filter(([oid]) => packed.has(oid)).map(([, where]) => where)).toEqual([]);
  });

  it('(the control) adds without --sparse fetch them all — and the build stops right after the first add, naming what it downloaded outside the manifest\'s folder and the root\'s files', () => {
    const { b, run } = built({ edit: (t) => t.replace('claude plugin marketplace add "$repo" --sparse .claude-plugin <', 'claude plugin marketplace add "$repo" <') });
    expect(run.status).toBe(1);
    // the official tip arrived whole: claude-security's proprietary licence with it
    const packed = packedObjects(b.packs);
    expect(packed.has(blobOf(PROPRIETARY))).toBe(true);
    for (const [p, oid] of treeOf(fx.official.dir, fx.official.tip)) expect(packed.has(oid), p).toBe(true);
    expect(run.lines).toContain(`claude-plugins-seed: the add of anthropics/claude-plugins-official downloaded plugins/claude-security/LICENSE (outside .claude-plugin and the root's files)`);
    expect(b.calls().map((c) => c.args.join(' '))).toEqual(['plugin marketplace add anthropics/claude-plugins-official']);
  });

  it('an add that downloads more than the manifest\'s folder and the root\'s files (a changed Claude Code: a whole clone, then sparse) stops the build before anything is installed, naming each such file of the tip', () => {
    const { b, run } = built({ extra: { FAKE_CLAUDE_ADD: 'full' } });
    expect(run.status).toBe(1);
    expect(run.stdout).not.toMatch(/seed ok/);
    const tip = treeOf(fx.official.dir, fx.official.tip);
    const outside = [...tip].filter(([p]) => !inCones(ADD_CONES, p));
    const insideIds = new Set([...tip].filter(([p]) => inCones(ADD_CONES, p)).map(([, oid]) => oid));
    // one line per blob of the tip outside the cone (a blob an included path shares is fine: the Apache LICENSE)
    const byBlob = new Map<string, string[]>();
    for (const [p, oid] of outside) if (!insideIds.has(oid)) byBlob.set(oid, [...(byBlob.get(oid) ?? []), p]);
    expect(run.lines.filter((l) => l.startsWith('claude-plugins-seed: ')).sort()).toEqual([...byBlob.values()].map((ps) => `claude-plugins-seed: the add of anthropics/claude-plugins-official downloaded ${ps.sort().join(', ')} (outside .claude-plugin and the root's files)`).sort());
    expect(run.lines).toContain('claude-plugins-seed: the add of anthropics/claude-plugins-official downloaded plugins/frontend-design/TIP.md (outside .claude-plugin and the root\'s files)');
    expect(b.calls().map((c) => c.args.join(' '))).toEqual(['plugin marketplace add anthropics/claude-plugins-official --sparse .claude-plugin']);
    expect(fs.readdirSync(b.tmp)).toEqual([]);
  });

  it('an add that also downloads a blob no file of its tip has (a changed Claude Code that reads the commit before the tip) stops the build before anything is installed, naming the blob', () => {
    const { b, run } = built({ extra: { FAKE_CLAUDE_ADD: 'history' } });
    expect(run.status).toBe(1);
    expect(run.stdout).not.toMatch(/seed ok/);
    // the pin's README.md: the tip has another one
    const readme = treeOf(fx.official.dir, fx.official.pin).get('README.md')!;
    expect([...treeOf(fx.official.dir, fx.official.tip).values()]).not.toContain(readme);
    expect(run.lines.filter((l) => l.startsWith('claude-plugins-seed: '))).toEqual([`claude-plugins-seed: the add of anthropics/claude-plugins-official downloaded the blob ${readme}, which no file of its tip has`]);
    expect(b.calls().map((c) => c.args.join(' '))).toEqual(['plugin marketplace add anthropics/claude-plugins-official --sparse .claude-plugin']);
    expect(fs.readdirSync(b.tmp)).toEqual([]);
  });

  it('in each plugin\'s cache copy, an empty folder for every skill path its entry in the pinned marketplace.json lists and the image leaves out (doc-coauthoring); no other empty folder but Claude Code\'s .in_use', () => {
    const { b, official, skills } = good;
    expect(leftOutSkills(`example-skills@${SKILLS}`, skills)).toEqual(['skills/doc-coauthoring']);
    expect(leftOutSkills(`frontend-design@${OFFICIAL}`, official)).toEqual([]);
    for (const id of Object.keys(CATALOG.plugins)) {
      const [plugin, name] = id.split('@');
      const copy = path.join(b.seed, 'cache', name, plugin, pin12(name === OFFICIAL ? official : skills));
      const placeholders = leftOutSkills(id, name === OFFICIAL ? official : skills);
      expect(emptyDirs(copy), id).toEqual(['.in_use', ...placeholders].sort());
      for (const d of placeholders) expect(fs.readdirSync(path.join(copy, d)), d).toEqual([]);
    }
    // only in the cache copies: the clones hold exactly the pin's allowlisted files
    expect(emptyDirs(path.join(b.seed, 'marketplaces', SKILLS))).toEqual([]);
  });

  it('the recorded sources made plain: the seed\'s registry (the check requires it) and the build home\'s declaration both lose the adds\' sparsePaths — either alone, and Claude Code ignores the marketplace: the install fails', () => {
    const REGISTRY = 'unsparse "$seed/known_marketplaces.json" registry';
    const DECLARATIONS = 'unsparse "$HOME/.claude/settings.json" declarations';
    // a script that leaves them in both: the installs work, the check stops the build
    const kept = built({ edit: (t) => withoutLine(REGISTRY)(withoutLine(DECLARATIONS)(t)) });
    expect(kept.run.status).toBe(1);
    for (const [name, m] of Object.entries(CATALOG.marketplaces)) {
      expect(kept.run.lines).toContain(`claude-plugins-check: ${path.join(kept.b.seed, 'known_marketplaces.json')}: ${name} is recorded from ${JSON.stringify({ source: 'github', repo: m.repository, sparsePaths: ADD_CONES })}, not the plain GitHub source ${m.repository}`);
    }
    expect(kept.run.stdout).not.toMatch(/seed ok/);
    // a script that makes only one of them plain: the first install fails (measured with 2.1.287)
    for (const line of [REGISTRY, DECLARATIONS]) {
      const half = built({ edit: withoutLine(line) });
      expect(half.run.status, line).toBe(1);
      expect(half.run.stderr, line).toContain(`[WARN] Marketplace "${OFFICIAL}" is ignored everywhere`);
      expect(half.run.lines.at(-1), line).toBe(`claude-plugins-seed: claude plugin install frontend-design@${OFFICIAL} failed`);
    }
  });

  it('gives the skeleton the seed\'s registry with "autoUpdate": false on each entry, readable by all; the seed is read-only for everyone else; git may read both clones as any user', () => {
    const { b } = good;
    const known = readJson(path.join(b.seed, 'known_marketplaces.json'));
    expect(Object.keys(known)).toEqual([OFFICIAL, SKILLS]);
    for (const [name, m] of Object.entries(CATALOG.marketplaces)) {
      expect((known[name] as { source: unknown }).source, name).toEqual({ source: 'github', repo: m.repository });
    }
    const skelFile = path.join(b.skel, '.claude', 'plugins', 'known_marketplaces.json');
    const skeleton = readJson(skelFile);
    expect(skeleton).toEqual(Object.fromEntries(Object.entries(known).map(([k, v]) => [k, { ...(v as object), autoUpdate: false }])));
    for (const e of Object.values(skeleton)) expect((e as { autoUpdate?: unknown }).autoUpdate).toBe(false);
    expect(fs.statSync(skelFile).mode & 0o444).toBe(0o444);
    for (const d of [path.join(b.skel, '.claude'), path.join(b.skel, '.claude', 'plugins')]) expect(fs.statSync(d).mode & 0o555, d).toBe(0o555);
    // chmod -R a+rX,go-w (the chown is root's, skipped here)
    const all: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        all.push(path.join(d, e.name));
        if (e.isDirectory()) walk(path.join(d, e.name));
      }
    };
    walk(b.seed);
    for (const f of all) {
      const mode = fs.lstatSync(f).mode;
      expect(mode & 0o022, f).toBe(0);
      expect(mode & 0o004, f).toBe(0o004);
    }
    const sys = fs.readFileSync(b.gitconfig, 'utf8');
    for (const name of [OFFICIAL, SKILLS]) expect(sys).toContain(`directory = ${path.join(b.seed, 'marketplaces', name)}`);
  });

  it('runs Claude Code from its own empty folder: the project it is started from (which enables both plugins) installs nothing at a marketplace\'s tip', () => {
    const { b, official, skills } = good;
    expect(fs.existsSync(path.join(b.cwd, '.claude', 'settings.json'))).toBe(true);
    for (const c of b.calls()) expect(c.cwd.startsWith(`${b.tmp}/`), c.cwd).toBe(true);
    expect(fs.readdirSync(path.join(b.seed, 'cache', OFFICIAL, 'frontend-design'))).toEqual([pin12(official)]);
    expect(fs.readdirSync(path.join(b.seed, 'cache', SKILLS, 'example-skills'))).toEqual([pin12(skills)]);
    expect(fs.readdirSync(b.cwd)).toEqual(['.claude']);
  });

  it('takes absolute paths only (it runs from its own folder)', () => {
    const b = box(catalogWith(fx.official.pin, fx.skills.pin));
    const r = asRun(spawnSync('bash', [b.script, path.relative(b.cwd, b.seed), b.skel, b.catalog, fx.official.pin, fx.skills.pin], { cwd: b.cwd, env: runEnv(b), encoding: 'utf8', timeout: 60_000 }));
    expect(r.status).toBe(1);
    expect(r.lines).toEqual([`claude-plugins-seed: the seed folder, the skeleton and the catalogue must be absolute paths (${path.relative(b.cwd, b.seed)}, ${b.skel}, ${b.catalog})`]);
    expect(b.calls()).toEqual([]);
  });

  it('both pins "none": no seed, no skeleton registry, no claude or git call — the none line, exit 0', () => {
    const b = box(CATALOG);
    const r = seedRun(b, ['none', 'none']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('claude plugins: none (no seed; both pins are "none")\n');
    expect(fs.existsSync(b.seed)).toBe(false);
    expect(fs.readdirSync(b.skel)).toEqual([]);
    expect(b.calls()).toEqual([]);
    expect(fs.existsSync(b.gitconfig)).toBe(false);
  });

  it('one pin "none" alone, an empty or a malformed pin, or pins other than the catalogue\'s stop the build before anything is added', () => {
    const { official, skills } = { official: fx.official.pin, skills: fx.skills.pin };
    const b = box(catalogWith(official, skills));
    const cases: [string, [string, string], RegExp][] = [
      ['official none', ['none', skills], /must both be commits \(40 hex\) or both "none"/],
      ['skills none', [official, 'none'], /must both be commits \(40 hex\) or both "none"/],
      ['empty', [official, ''], /must both be commits \(40 hex\) or both "none"/],
      ['short', [pin7(official), skills], /must both be commits \(40 hex\) or both "none"/],
      ['upper case', [official.toUpperCase(), skills], /must both be commits \(40 hex\) or both "none"/],
      ['another commit', [official, fx.skills.tip], new RegExp(`CLAUDE_AGENT_SKILLS_COMMIT=${fx.skills.tip} is not the catalogue's commit of ${SKILLS} \\(${skills}`)],
      ['swapped', [skills, official], /CLAUDE_PLUGINS_OFFICIAL_COMMIT=[0-9a-f]{40} is not the catalogue's commit of claude-plugins-official/],
    ];
    for (const [label, pins, re] of cases) {
      const r = seedRun(b, pins);
      expect(r.status, label).toBe(1);
      expect(r.lines, label).toHaveLength(1);
      expect(r.lines[0], label).toMatch(/^claude-plugins-seed: /);
      expect(r.lines[0], label).toMatch(re);
      expect(fs.existsSync(b.seed), label).toBe(false);
      expect(fs.readdirSync(b.skel), label).toEqual([]);
    }
    expect(b.calls()).toEqual([]);
    expect(fs.readdirSync(b.tmp)).toEqual([]);
  });

  it('a catalogue the script cannot use stops the build before anything is added: each refusal one line, no claude call, no seed', () => {
    const { official, skills } = { official: fx.official.pin, skills: fx.skills.pin };
    const base = catalogWith(official, skills);
    const variant = (change: (c: Catalog) => void) => {
      const c = JSON.parse(JSON.stringify(base)) as Catalog;
      change(c);
      return c;
    };
    const cases: [string, Catalog | string, (catalog: string) => string][] = [
      ['an imagePaths entry the pin does not have', variant((c) => c.marketplaces[SKILLS].imagePaths.push('skills/webapp-testng')), () => `skills/webapp-testng (an imagePaths entry of ${SKILLS}) is neither a file nor a folder of anthropics/skills at ${skills}`],
      ['no manifest among the imagePaths', variant((c) => (c.marketplaces[OFFICIAL].imagePaths = ['LICENSE', 'plugins/frontend-design'])), (f) => `${OFFICIAL}: the catalogue's imagePaths must keep .claude-plugin/marketplace.json (Claude Code reads the marketplace from it) (${f})`],
      ['a path out of the repository', variant((c) => c.marketplaces[SKILLS].imagePaths.push('skills/../x')), (f) => `${SKILLS}: imagePaths / imageExcludes must be repo-relative paths (${f})`],
      ['an absolute exclude', variant((c) => (c.marketplaces[SKILLS].imageExcludes = ['/skills/canvas-design/canvas-fonts'])), (f) => `${SKILLS}: imagePaths / imageExcludes must be repo-relative paths (${f})`],
      ['a third marketplace', variant((c) => (c.marketplaces.other = { ...c.marketplaces[SKILLS] })), (f) => `the catalogue's marketplaces are ${OFFICIAL}, ${SKILLS}, other, not ${OFFICIAL}, ${SKILLS} (${f})`],
      ['a plugin of no catalogue marketplace', variant((c) => (c.plugins['context7@other'] = c.plugins[`frontend-design@${OFFICIAL}`])), (f) => `the catalogue's plugins must be <plugin>@<one of its marketplaces> (${f})`],
      ['a repository that is not owner/name', variant((c) => (c.marketplaces[OFFICIAL].repository = 'anthropics')), (f) => `${OFFICIAL}: not a GitHub owner/repository: anthropics (${f})`],
      ['not JSON', '{ "marketplaces": ', (f) => `cannot read the catalogue ${f}: `],
    ];
    for (const [label, catalog, line] of cases) {
      const b = box(typeof catalog === 'string' ? base : catalog);
      if (typeof catalog === 'string') fs.writeFileSync(b.catalog, catalog);
      const r = seedRun(b, [official, skills]);
      expect(r.status, label).toBe(1);
      expect(r.lines, label).toHaveLength(1);
      if (label === 'not JSON') expect(r.lines[0], label).toContain(`claude-plugins-seed: ${line(b.catalog)}`);
      else expect(r.lines[0], label).toBe(`claude-plugins-seed: ${line(b.catalog)}`);
      expect(b.calls(), label).toEqual([]);
      expect(fs.existsSync(b.seed), label).toBe(false);
      expect(fs.readdirSync(b.skel), label).toEqual([]);
      expect(fs.readdirSync(b.tmp), label).toEqual([]);
    }
  });

  it('an add that fails, or that leaves no clone, stops the build, naming the marketplace', () => {
    const failed = built({ extra: { FAKE_CLAUDE_FAIL_ADD: 'anthropics/skills' } });
    expect(failed.run.status).toBe(1);
    expect(failed.run.lines.at(-1)).toBe('claude-plugins-seed: Claude Code could not add the marketplace anthropics/skills');
    expect(failed.b.calls().map((c) => c.args[3])).toEqual(['anthropics/claude-plugins-official', 'anthropics/skills']);
    const noClone = built({ extra: { FAKE_CLAUDE_ADD: 'noclone' } });
    expect(noClone.run.status).toBe(1);
    expect(noClone.run.lines.at(-1)).toBe(`claude-plugins-seed: adding anthropics/claude-plugins-official made no clone at ${path.join(noClone.b.seed, 'marketplaces', OFFICIAL)}`);
    for (const { b } of [failed, noClone]) expect(fs.readdirSync(b.tmp)).toEqual([]);
  });

  it('an install that fails stops the build, naming the plugin', () => {
    const { run } = built({ extra: { FAKE_CLAUDE_FAIL_INSTALL: `example-skills@${SKILLS}` } });
    expect(run.status).toBe(1);
    expect(run.lines.at(-1)).toBe(`claude-plugins-seed: claude plugin install example-skills@${SKILLS} failed`);
    expect(run.stdout).not.toMatch(/seed ok/);
  });

  it('an install recorded outside the seed\'s cache, or a pinned manifest whose skill path leaves the plugin\'s folder, stops the build', () => {
    const elsewhere = built({ extra: { FAKE_CLAUDE_INSTALL_ELSEWHERE: '/elsewhere' } });
    expect(elsewhere.run.status).toBe(1);
    expect(elsewhere.run.lines.at(-1)).toBe(`claude-plugins-seed: frontend-design@${OFFICIAL} is not installed into ${path.join(elsewhere.b.seed, 'cache')}`);
    const bad = built({ skills: fx.skills.variants['bad-skill-path'] });
    expect(bad.run.status).toBe(1);
    expect(bad.run.lines.at(-1)).toBe(`claude-plugins-seed: ${path.join(bad.b.seed, 'marketplaces', SKILLS, '.claude-plugin', 'marketplace.json')}: example-skills lists the skill path ./skills/../escape, not a plain relative path`);
    for (const { run } of [elsewhere, bad]) expect(run.stdout).not.toMatch(/seed ok/);
  });

  it('a cache folder of another name than the pin\'s first 12 characters stops the build (the check)', () => {
    const { b, run, official, skills } = built({ extra: { FAKE_CLAUDE_CACHE_VERSION: 'unknown' } });
    expect(run.status).toBe(1);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'cache', OFFICIAL, 'frontend-design')}: holds unknown, not ${pin12(official)} (the pin's first 12 characters, as Claude Code names it)`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'cache', SKILLS, 'example-skills')}: holds unknown, not ${pin12(skills)} (the pin's first 12 characters, as Claude Code names it)`);
  });

  it('a licence file that is not Apache-2.0 or MIT inside an allowlisted folder stops the build: OFL fonts (also one followed by MIT\'s whole text), GPL, a proprietary text, the Apache License 1.1, an MIT text without its warranty, the Apache-2.0 header alone, a NOTICE, an EULA, a COPYRIGHT file, a non-commercial licence in a LICENSES folder — in the clone and in the cache', () => {
    const cases: [string, string, string, string][] = [
      ['ofl', SKILLS, 'example-skills', 'skills/theme-factory/fonts/FixtureMono-OFL.txt'],
      ['ofl', SKILLS, 'example-skills', 'skills/theme-factory/fonts/FixtureSans-OFL.txt'],
      ['gpl', SKILLS, 'example-skills', 'skills/webapp-testing/COPYING'],
      ['proprietary', SKILLS, 'example-skills', 'skills/internal-comms/LICENSE.txt'],
      ['proprietary', OFFICIAL, 'frontend-design', 'plugins/frontend-design/skills/frontend-design/LICENSE.txt'],
      ['near-miss', SKILLS, 'example-skills', 'skills/webapp-testing/LICENSE.txt'],
      ['near-miss', SKILLS, 'example-skills', 'skills/internal-comms/LICENSE.txt'],
      ['near-miss', SKILLS, 'example-skills', 'skills/frontend-design/LICENSE.txt'],
      ['notices', SKILLS, 'example-skills', 'skills/canvas-design/NOTICE'],
      ['notices', SKILLS, 'example-skills', 'skills/slack-gif-creator/EULA.txt'],
      ['notices', SKILLS, 'example-skills', 'skills/skill-creator/COPYRIGHT'],
      ['notices', SKILLS, 'example-skills', 'skills/algorithmic-art/LICENSES/CC-BY-NC-4.0.txt'],
    ];
    const runs = new Map<string, ReturnType<typeof built>>();
    for (const [variant, name, plugin, file] of cases) {
      const key = `${name} ${variant}`;
      if (!runs.has(key)) runs.set(key, name === SKILLS ? built({ skills: fx.skills.variants[variant] }) : built({ official: fx.official.variants[variant] }));
      const { b, run, official, skills } = runs.get(key)!;
      const commit = name === SKILLS ? skills : official;
      expect(run.status, key).toBe(1);
      expect(run.stdout, key).not.toMatch(/seed ok/);
      expect(run.lines, key).toContain(`claude-plugins-check: ${path.join(b.seed, 'marketplaces', name, file)}: a licence file that is not Apache-2.0 or MIT`);
      const inCache = name === SKILLS ? file : file.replace('plugins/frontend-design/', '');
      expect(run.lines, key).toContain(`claude-plugins-check: ${path.join(b.seed, 'cache', name, plugin, pin12(commit), inCache)}: a licence file that is not Apache-2.0 or MIT`);
    }
  });

  it('an allowlisted skill folder without a licence file stops the build: its files are covered by no Apache-2.0 / MIT licence', () => {
    const { b, run, skills } = built({ skills: fx.skills.variants.unlicensed });
    expect(run.status).toBe(1);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'marketplaces', SKILLS, 'skills/brand-guidelines/SKILL.md')}: no Apache-2.0 or MIT licence file in its folder or above`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'cache', SKILLS, 'example-skills', pin12(skills), 'skills/brand-guidelines/SKILL.md')}: no Apache-2.0 or MIT licence file in its folder or above`);
  });

  it('a skill under another licence than the catalogue records stops the build, even an allowed one (MIT for an Apache-2.0 skill)', () => {
    const { b, run, skills } = built({ skills: fx.skills.variants['mit-skill'] });
    expect(run.status).toBe(1);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'marketplaces', SKILLS, 'skills/mcp-builder')}: the skill mcp-builder is under MIT, the catalogue says Apache-2.0`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'cache', SKILLS, 'example-skills', pin12(skills), 'skills/mcp-builder')}: the skill mcp-builder is under MIT, the catalogue says Apache-2.0`);
  });

  it('a plugin under another licence than the catalogue records, a plugin manifest naming another licence, a skill whose frontmatter says it is proprietary: each stops the build, in the clone and in the cache', () => {
    const plugin = built({ official: fx.official.variants['mit-plugin'] });
    expect(plugin.run.status).toBe(1);
    expect(plugin.run.lines).toContain(`claude-plugins-check: ${path.join(plugin.b.seed, 'marketplaces', OFFICIAL, 'plugins/frontend-design')}: the plugin frontend-design@${OFFICIAL} is under MIT, the catalogue says Apache-2.0`);
    expect(plugin.run.lines).toContain(`claude-plugins-check: ${path.join(plugin.b.seed, 'cache', OFFICIAL, 'frontend-design', pin12(plugin.official))}: the plugin frontend-design@${OFFICIAL} is under MIT, the catalogue says Apache-2.0`);
    const manifest = built({ official: fx.official.variants['plugin-json'] });
    expect(manifest.run.status).toBe(1);
    for (const where of [path.join(manifest.b.seed, 'marketplaces', OFFICIAL, 'plugins/frontend-design'), path.join(manifest.b.seed, 'cache', OFFICIAL, 'frontend-design', pin12(manifest.official))]) {
      expect(manifest.run.lines).toContain(`claude-plugins-check: ${path.join(where, '.claude-plugin', 'plugin.json')}: its "license" is "Proprietary", not Apache-2.0, MIT or "SEE LICENSE IN <file>"`);
    }
    const front = built({ skills: fx.skills.variants['proprietary-frontmatter'] });
    expect(front.run.status).toBe(1);
    for (const where of [path.join(front.b.seed, 'marketplaces', SKILLS), path.join(front.b.seed, 'cache', SKILLS, 'example-skills', pin12(front.skills))]) {
      expect(front.run.lines).toContain(`claude-plugins-check: ${path.join(where, 'skills/brand-guidelines/SKILL.md')}: its frontmatter says "license: Proprietary. LICENSE.txt has complete terms", not Apache-2.0, MIT or "Complete terms in <its licence file>"`);
    }
  });

  it('a vendored MIT file inside an Apache-2.0 skill passes', () => {
    const { run, official, skills } = built({ skills: fx.skills.variants['vendored-mit'] });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trimEnd().split('\n').at(-1)).toBe(seedOkLine(official, skills));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// the check's static rules against a seed changed after its build
// ---------------------------------------------------------------------------------------------------------------

describe.skipIf(process.platform !== 'linux')('(plugins) claude-plugins-check.cjs --seed-only against a changed seed (git, node; Linux: the workspace image\'s OS, spec §13 — the seed script needs bash ≥ 4)', () => {
  /** A fresh good seed, changed by `change`, then checked. */
  function changed(change: (s: { b: Box; official: string; skills: string }) => void): { b: Box; run: Run; official: string; skills: string } {
    const s = built();
    expect(s.run.status, s.run.stderr).toBe(0);
    change(s);
    return { ...s, run: checkRun(s.b, ['--seed-only']) };
  }
  const clone = (b: Box, name: string) => path.join(b.seed, 'marketplaces', name);

  it('a HEAD off its pin', () => {
    const { b, run, skills } = changed(({ b }) => git(clone(b, SKILLS), ['commit', '-q', '--allow-empty', '-m', 'moved'], fx.gitEnv));
    const head = seedGit(clone(b, SKILLS), ['rev-parse', 'HEAD']).stdout.trim();
    expect(run.status).toBe(1);
    expect(run.lines).toContain(`claude-plugins-check: ${clone(b, SKILLS)}: HEAD ${head} is not the pin ${skills}`);
  });

  it('an excluded path in a clone or in a cache copy', () => {
    const { b, run, skills } = changed(({ b, skills }) => {
      writeFiles(clone(b, SKILLS), { 'skills/docx/SKILL.md': skillMd('docx') });
      writeFiles(path.join(b.seed, 'cache', SKILLS, 'example-skills', pin12(skills)), { 'skills/canvas-design/canvas-fonts/FixtureSerif-OFL.txt': OFL });
    });
    expect(run.status).toBe(1);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(clone(b, SKILLS), 'skills/docx/SKILL.md')}: outside the allowlist`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'cache', SKILLS, 'example-skills', pin12(skills), 'skills/canvas-design/canvas-fonts/FixtureSerif-OFL.txt')}: outside the allowlist`);
  });

  it('an excluded blob in an object store (git hash-object -w of the proprietary docx licence)', () => {
    let oid = '';
    const { b, run } = changed(({ b }) => {
      const file = path.join(b.base, 'docx-licence');
      fs.writeFileSync(file, PROPRIETARY);
      oid = git(clone(b, SKILLS), ['hash-object', '-w', file], fx.gitEnv).trim();
    });
    expect(run.status).toBe(1);
    expect(run.lines).toContain(`claude-plugins-check: ${clone(b, SKILLS)}: the excluded blob ${oid} (skills/docx/LICENSE.txt, skills/pdf/LICENSE.txt, skills/pptx/LICENSE.txt, skills/xlsx/LICENSE.txt) is in the object store`);
  });

  it('a remote left in a clone (it could fetch any blob later)', () => {
    const { b, run } = changed(({ b }) => git(clone(b, OFFICIAL), ['remote', 'add', 'origin', 'https://github.com/anthropics/claude-plugins-official.git'], fx.gitEnv));
    expect(run.status).toBe(1);
    expect(run.lines).toContain(`claude-plugins-check: ${clone(b, OFFICIAL)}: has a remote or a promisor setting (remote.origin.url https://github.com/anthropics/claude-plugins-official.git)`);
  });

  it('a cache file that is not the pin\'s, an unexpected entry in the seed, a registry recorded from another source', () => {
    const { b, run, official } = changed(({ b, official }) => {
      fs.appendFileSync(path.join(b.seed, 'cache', OFFICIAL, 'frontend-design', pin12(official), 'README.md'), 'changed\n');
      fs.writeFileSync(path.join(b.seed, 'notes.txt'), 'x\n');
      const file = path.join(b.seed, 'known_marketplaces.json');
      const known = readJson(file) as Record<string, { source: unknown }>;
      known[SKILLS].source = { source: 'github', repo: 'anthropics/skills', sparsePaths: ['skills'] };
      fs.writeFileSync(file, JSON.stringify(known, null, 2));
    });
    expect(run.status).toBe(1);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'cache', OFFICIAL, 'frontend-design', pin12(official), 'README.md')}: not the file of the pin ${pin12(official)}`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'notes.txt')}: unexpected in the seed`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'known_marketplaces.json')}: ${SKILLS} is recorded from {"source":"github","repo":"anthropics/skills","sparsePaths":["skills"]}, not the plain GitHub source anthropics/skills`);
  });

  it('a left-out skill\'s empty folder that is missing or holds a file, and another empty folder in a cache copy', () => {
    const copy = (b: Box, skills: string) => path.join(b.seed, 'cache', SKILLS, 'example-skills', pin12(skills));
    const gone = changed(({ b, skills }) => fs.rmdirSync(path.join(copy(b, skills), 'skills', 'doc-coauthoring')));
    expect(gone.run.status).toBe(1);
    expect(gone.run.lines).toEqual([`claude-plugins-check: ${path.join(copy(gone.b, gone.skills), 'skills', 'doc-coauthoring')}: missing (the empty folder of a left-out skill: example-skills@${SKILLS}'s entry in the pinned marketplace.json lists ./skills/doc-coauthoring, the image leaves it out)`]);
    const full = changed(({ b, skills }) => writeFiles(copy(b, skills), { 'skills/doc-coauthoring/SKILL.md': skillMd('doc-coauthoring') }));
    expect(full.run.status).toBe(1);
    expect(full.run.lines).toContain(`claude-plugins-check: ${path.join(copy(full.b, full.skills), 'skills', 'doc-coauthoring')}: not empty (SKILL.md): the folder of a left-out skill holds nothing`);
    expect(full.run.lines).toContain(`claude-plugins-check: ${path.join(copy(full.b, full.skills), 'skills', 'doc-coauthoring', 'SKILL.md')}: outside the allowlist`);
    const extra = changed(({ b, official }) => {
      fs.mkdirSync(path.join(b.seed, 'cache', OFFICIAL, 'frontend-design', pin12(official), 'skills', 'other'));
      fs.mkdirSync(path.join(b.seed, 'cache', OFFICIAL, 'frontend-design', pin12(official), 'agents'));
    });
    expect(extra.run.status).toBe(1);
    expect(extra.run.lines).toEqual(['agents', 'skills/other'].map((d) => `claude-plugins-check: ${path.join(extra.b.seed, 'cache', OFFICIAL, 'frontend-design', pin12(extra.official), d)}: an empty folder that is neither a left-out skill's nor Claude Code's .in_use`));
  });

  it('a blob no file of the pin has, an allowlisted file missing from a clone, a changed clone file, a promisor setting without a remote, a skill missing from a cache copy', () => {
    let oid = '';
    const { b, run, official, skills } = changed(({ b, skills }) => {
      const file = path.join(b.base, 'tip-only');
      fs.writeFileSync(file, 'only at the tip\n');
      oid = git(clone(b, SKILLS), ['hash-object', '-w', file], fx.gitEnv).trim();
      fs.rmSync(path.join(clone(b, SKILLS), 'skills/webapp-testing/LICENSE.txt'));
      fs.appendFileSync(path.join(clone(b, OFFICIAL), 'plugins/frontend-design/README.md'), 'changed\n');
      git(clone(b, OFFICIAL), ['config', 'extensions.partialclone', 'origin'], fx.gitEnv);
      fs.rmSync(path.join(b.seed, 'cache', SKILLS, 'example-skills', pin12(skills), 'skills', 'slack-gif-creator'), { recursive: true });
    });
    expect(run.status).toBe(1);
    expect(run.lines).toContain(`claude-plugins-check: ${clone(b, SKILLS)}: a blob ${oid} that no file of the pin has is in the object store`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(clone(b, SKILLS), 'skills/webapp-testing/LICENSE.txt')}: allowlisted, but missing from the clone`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(clone(b, OFFICIAL), 'plugins/frontend-design/README.md')}: not the file of the pin ${pin12(official)}`);
    expect(run.lines).toContain(`claude-plugins-check: ${clone(b, OFFICIAL)}: has a remote or a promisor setting (extensions.partialclone origin)`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'cache', SKILLS, 'example-skills', pin12(skills), 'skills', 'slack-gif-creator')}: the skill slack-gif-creator is missing`);
  });

  it('registries: an install path or commit that is not the pin\'s, a marketplace elsewhere, an unknown entry, a skeleton file or folder not readable by all', () => {
    const { b, run, official, skills } = changed(({ b }) => {
      const inst = path.join(b.seed, 'installed_plugins.json');
      const j = readJson(inst) as { plugins: Record<string, { gitCommitSha: string; installPath: string }[]> };
      // one plugin's commit, the other's install path
      j.plugins[`frontend-design@${OFFICIAL}`][0].gitCommitSha = fx.official.tip;
      j.plugins[`example-skills@${SKILLS}`][0].installPath = '/elsewhere/example-skills';
      j.plugins[`context7@${OFFICIAL}`] = j.plugins[`frontend-design@${OFFICIAL}`];
      fs.writeFileSync(inst, JSON.stringify(j, null, 2));
      for (const kf of [path.join(b.seed, 'known_marketplaces.json'), path.join(b.skel, '.claude', 'plugins', 'known_marketplaces.json')]) {
        const k = readJson(kf) as Record<string, { installLocation: string }>;
        k[SKILLS].installLocation = '/elsewhere';
        if (kf.startsWith(b.seed)) k.other = { ...k[SKILLS] };
        fs.writeFileSync(kf, JSON.stringify(k, null, 2));
      }
      fs.chmodSync(path.join(b.skel, '.claude', 'plugins', 'known_marketplaces.json'), 0o600);
      fs.chmodSync(path.join(b.skel, '.claude', 'plugins'), 0o700);
    });
    expect(run.status).toBe(1);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'installed_plugins.json')}: frontend-design@${OFFICIAL} is not installed once from ${path.join(b.seed, 'cache', OFFICIAL, 'frontend-design', pin12(official))} at ${official}`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'installed_plugins.json')}: example-skills@${SKILLS} is not installed once from ${path.join(b.seed, 'cache', SKILLS, 'example-skills', pin12(skills))} at ${skills}`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.skel, '.claude', 'plugins')}: not readable by all`);
    expect(run.lines).not.toContain(`claude-plugins-check: ${path.join(b.skel, '.claude')}: not readable by all`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'installed_plugins.json')}: context7@${OFFICIAL} is no plugin of the catalogue`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'known_marketplaces.json')}: ${SKILLS} is at /elsewhere, not ${path.join(b.seed, 'marketplaces', SKILLS)}`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.seed, 'known_marketplaces.json')}: other is no marketplace of the catalogue`);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.skel, '.claude', 'plugins', 'known_marketplaces.json')}: not readable by all`);
  });

  it('a skeleton registry that is not the seed\'s with "autoUpdate": false', () => {
    const { b, run } = changed(({ b }) => {
      const file = path.join(b.skel, '.claude', 'plugins', 'known_marketplaces.json');
      const known = readJson(file) as Record<string, Record<string, unknown>>;
      delete known[SKILLS].autoUpdate;
      fs.writeFileSync(file, JSON.stringify(known, null, 2));
    });
    expect(run.status).toBe(1);
    expect(run.lines).toContain(`claude-plugins-check: ${path.join(b.skel, '.claude', 'plugins', 'known_marketplaces.json')}: not the seed's registry with "autoUpdate": false on each entry`);
  });

  it('no seed at all, and a usage error', () => {
    const b = box(CATALOG);
    const none = checkRun(b, ['--seed-only']);
    expect(none.status).toBe(1);
    expect(none.lines).toEqual([`claude-plugins-check: no seed at ${b.seed}`]);
    const usage = asRun(spawnSync(process.execPath, [b.check, '--frobnicate'], { encoding: 'utf8', env: runEnv(b) }));
    expect(usage.status).toBe(2);
    expect(usage.lines[0]).toBe('claude-plugins-check: unknown argument --frobnicate');
    const noProject = asRun(spawnSync(process.execPath, [b.check], { encoding: 'utf8', env: runEnv(b) }));
    expect(noProject.status).toBe(2);
    expect(noProject.lines[0]).toBe('claude-plugins-check: --project <dir> is required (or --seed-only)');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// the check's session mode (release.sh's smoke) against a fake claude
// ---------------------------------------------------------------------------------------------------------------

describe.skipIf(process.platform !== 'linux')('(plugins) claude-plugins-check.cjs in session mode: two `claude -p` against its own stub (a fake claude; Linux: the workspace image\'s OS, spec §13 — /proc, bash ≥ 4)', () => {
  let s: ReturnType<typeof built>;
  let project: string;
  beforeAll(() => {
    s = built();
    expect(s.run.status, s.run.stderr).toBe(0);
    // a project as `halugraph init` makes it: the template's settings and its eight hlg- skills
    project = path.join(s.b.base, 'smoke project ✨');
    for (const n of HLG_SKILLS) writeFiles(project, { [`.claude/skills/${n}/SKILL.md`]: skillMd(n) });
    writeFiles(project, { '.claude/settings.json': fs.readFileSync(path.join(ROOT, 'templates', 'project', '_claude', 'settings.json')) });
  });
  /** The image's ENV and the session's mode. */
  const sessionEnv = (mode: string, extra: Record<string, string> = {}) => ({ CLAUDE_CODE_PLUGIN_SEED_DIR: s.b.seed, CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1', FAKE_CLAUDE_SESSION: mode, ...extra });
  const session = (mode: string, extra: Record<string, string> = {}, args: string[] = [], timeoutMs = 60_000) => {
    const before = s.b.calls().length;
    const run = checkRun(s.b, ['--project', project, ...args], sessionEnv(mode, extra), timeoutMs);
    return { run, calls: s.b.calls().slice(before) };
  };
  /** The fresh homes the check made under TMPDIR are gone. */
  const noHomesLeft = () => expect(fs.readdirSync(s.b.tmp).filter((e) => e.startsWith('hlg-plugins-check-'))).toEqual([]);

  it('ok: two sessions — with CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1, then without it in another new home from the skeleton — each with both plugins from the seed\'s cache, their 12 skills and the 8 hlg- skills; builtin plugins ignored, stderr ignored; the fresh homes are removed', () => {
    const { run, calls } = session('ok');
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(`${okLine(s.official, s.skills)}\n`);
    expect(run.stderr).toBe('');
    // two sessions: -p with stream-json, in the project, each under its own fresh home in TMPDIR, against the check's stub
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.args).toEqual(['-p', 'Reply with the single word ok.', '--output-format', 'stream-json', '--verbose']);
      expect(c.cwd).toBe(project);
      expect(c.env.HOME).toMatch(new RegExp(`^${s.b.tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/hlg-plugins-check-`));
      expect(c.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(c.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
      expect(c.env.DISABLE_AUTOUPDATER).toBe('1');
      expect(c.env.CLAUDE_CODE_PLUGIN_SEED_DIR).toBe(s.b.seed);
      // the stub answered (a streamed message)
      expect(c.status).toBe(200);
      expect(c.answer).toMatch(/event: message_start/);
      expect(c.answer).toMatch(/"text":"ok"|"text_delta","text":"ok"/);
    }
    expect(calls[0].env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL).toBe('1');
    // the second as a workspace's first interactive session (Start agent's terminal aside: halugraph's terminals set it)
    expect(calls[1].env).not.toHaveProperty('CLAUDE_CODE_SYNC_PLUGIN_INSTALL');
    expect(calls[1].env.HOME).not.toBe(calls[0].env.HOME);
    noHomesLeft();
  });

  it('fails, naming the cause, when a new home\'s session without CLAUDE_CODE_SYNC_PLUGIN_INSTALL lists none of the plugins\' skills (the skeleton\'s registry did not reach it: measured, such a home\'s first session loads none)', () => {
    const { run, calls } = session('skeleton-lost');
    expect(run.status, run.stdout).toBe(1);
    expect(run.stdout).toBe('');
    expect(calls).toHaveLength(2);
    expect(run.lines).toEqual([`claude-plugins-check: the session without CLAUDE_CODE_SYNC_PLUGIN_INSTALL lists none of the plugins' ${IMAGE_SKILLS.length} skills: a new home's first session would load none (the skeleton's ${path.join(s.b.skel, '.claude', 'plugins', 'known_marketplaces.json')} did not register the seed)`]);
    noHomesLeft();
  });

  it('never passes the runner\'s credentials, model address, proxies or Claude Code settings on (a dummy key and its own stub only; of CLAUDE_* only the image\'s two), to either session', () => {
    const runner = {
      ANTHROPIC_API_KEY: 'sk-ant-api03-REAL',
      ANTHROPIC_AUTH_TOKEN: 'token',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'fake-refresh',
      CLAUDE_CODE_API_BASE_URL: 'https://example.invalid',
      CLAUDE_CODE_PROXY_URL: 'http://example.invalid:3128',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CONFIG_DIR: '/elsewhere',
      AWS_ACCESS_KEY_ID: 'AKIA',
      GH_TOKEN: 'ghp_fake',
      // each of these only one rule withholds: *_TOKEN, GITHUB_, GH_, SSH_AUTH_SOCK
      NPM_TOKEN: 'npm_fake',
      GITLAB_TOKEN: 'glpat-fake',
      GITHUB_PAT: 'github_pat_fake',
      GH_HOST: 'github.example.invalid',
      SSH_AUTH_SOCK: '/tmp/ssh-fake/agent.1',
    };
    // the fake claude records each of them (else their absence would prove nothing)
    for (const k of Object.keys(runner)) expect(FAKE_CLAUDE, k).toContain(`'${k}'`);
    const { run, calls } = session('ok', runner);
    expect(run.status, run.stderr).toBe(0);
    expect(calls).toHaveLength(2);
    for (const { env } of calls) {
      expect(env.ANTHROPIC_API_KEY).not.toBe('sk-ant-api03-REAL');
      expect(env.ANTHROPIC_API_KEY).toMatch(/^sk-ant-/);
      expect(env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      for (const k of Object.keys(runner).filter((k) => !k.startsWith('ANTHROPIC_'))) expect(env, k).not.toHaveProperty(k);
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      // the image's two, which the check verified before the sessions
      expect(env.CLAUDE_CODE_PLUGIN_SEED_DIR).toBe(s.b.seed);
      expect(env.CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL).toBe('1');
    }
  });

  it('the runner\'s own CLAUDE_CODE_SYNC_PLUGIN_INSTALL never reaches the second session (it must run as a session started anywhere else)', () => {
    const { run, calls } = session('ok', { CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '1' });
    expect(run.status, run.stderr).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[0].env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL).toBe('1');
    expect(calls[1].env).not.toHaveProperty('CLAUDE_CODE_SYNC_PLUGIN_INSTALL');
  });

  it.each([
    ['nosync-outside', (home: string) => `the session without CLAUDE_CODE_SYNC_PLUGIN_INSTALL loaded frontend-design@${OFFICIAL} from ${path.join(home, '.claude', 'plugins', 'cache', OFFICIAL, 'frontend-design', 'd182ca456ca0')}, not from ${path.join(s.b.seed, 'cache', OFFICIAL, 'frontend-design', pin12(s.official))}`],
    ['nosync-home-cache', (home: string) => `the session without CLAUDE_CODE_SYNC_PLUGIN_INSTALL wrote into ${path.join(home, '.claude', 'plugins', 'cache')} (${SKILLS}): a plugin was installed into the home instead of loaded from the seed`],
    ['nosync-registry', (home: string) => `${path.join(home, '.claude', 'plugins', 'known_marketplaces.json')}: the registry the session without CLAUDE_CODE_SYNC_PLUGIN_INSTALL wrote differs from the skeleton's ${path.join(s.b.skel, '.claude', 'plugins', 'known_marketplaces.json')}`],
    ['nosync-missing-plugin', () => `the session without CLAUDE_CODE_SYNC_PLUGIN_INSTALL did not load example-skills@${SKILLS} (it loaded: frontend-design@${OFFICIAL})`],
  ])('the second session gets the same checks as the first: %s', (mode, message) => {
    const { run, calls } = session(mode);
    expect(run.status, run.stdout).toBe(1);
    expect(calls).toHaveLength(2);
    expect(run.lines).toContain(`claude-plugins-check: ${message(calls[1].env.HOME)}`);
    expect(run.lines.every((l) => l.includes('without CLAUDE_CODE_SYNC_PLUGIN_INSTALL')), run.lines.join('\n')).toBe(true);
    noHomesLeft();
  });

  it.each([
    ['outside', (home: string) => `the session loaded frontend-design@${OFFICIAL} from ${path.join(home, '.claude', 'plugins', 'cache', OFFICIAL, 'frontend-design', 'd182ca456ca0')}, not from ${path.join(s.b.seed, 'cache', OFFICIAL, 'frontend-design', pin12(s.official))}`],
    ['missing-plugin', () => `the session did not load example-skills@${SKILLS} (it loaded: frontend-design@${OFFICIAL})`],
    ['missing-skill', () => 'the session does not list the skill example-skills:webapp-testing'],
    ['extra-plugin', (home: string) => `the session loaded context7@${OFFICIAL} from ${path.join(home, '.claude', 'plugins', 'cache', OFFICIAL, 'context7', 'abc')}, a plugin the catalogue does not list`],
    ['home-cache', (home: string) => `the session wrote into ${path.join(home, '.claude', 'plugins', 'cache')} (${SKILLS}): a plugin was installed into the home instead of loaded from the seed`],
    ['registry', (home: string) => `${path.join(home, '.claude', 'plugins', 'known_marketplaces.json')}: the registry the session wrote differs from the skeleton's ${path.join(s.b.skel, '.claude', 'plugins', 'known_marketplaces.json')}`],
    ['no-registry', (home: string) => `the session left no ${path.join(home, '.claude', 'plugins', 'known_marketplaces.json')}`],
    ['exit1', () => 'claude -p exited with 1: Ignoring 53 permissions.allow entries from .claude/settings.json: this workspace has not been trusted.'],
    ['no-init', () => 'claude -p ended without an init event (exit 0)'],
  ])('fails, naming the cause: %s', (mode, message) => {
    const { run, calls } = session(mode);
    expect(run.status, run.stdout).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.lines).toContain(`claude-plugins-check: ${message(calls[0].env.HOME)}`);
    noHomesLeft();
  });

  /** No process of the box's runs is left (the fake claude and what it started carry the box's mark). */
  const nothingLeft = async () => {
    const until = Date.now() + 10_000;
    let left = processesWithMark(s.b.mark, []);
    while (left.length && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
      left = processesWithMark(s.b.mark, []);
    }
    expect(left, 'processes the session left behind').toEqual([]);
  };

  it('no init within the limit: claude and everything it started are killed, the check fails, nothing is left running', async () => {
    const { run, calls } = session('hang', {}, ['--timeout-ms', '3000'], 30_000);
    expect(run.status).toBe(1);
    expect(run.lines).toEqual(['claude-plugins-check: no init event from claude -p within 3 s (killed)']);
    expect(calls[0].grandchild).toBeGreaterThan(0);
    await nothingLeft();
    noHomesLeft();
  });

  it('the init event, then no end within the limit: the check fails naming it, nothing is left running', async () => {
    const { run } = session('init-hang', {}, ['--timeout-ms', '3000'], 30_000);
    expect(run.status).toBe(1);
    expect(run.lines).toEqual(['claude-plugins-check: claude -p did not end within 3 s (killed)']);
    await nothingLeft();
    noHomesLeft();
  });

  it('a process claude started in a session of its own holds its output open: the check still ends within the limit and its 5 s grace, and that process is gone too', async () => {
    // claude hangs before its init event: the time limit, then the grace for the pipes the other process holds
    let t0 = Date.now();
    const hung = session('detached-hang', {}, ['--timeout-ms', '2000'], 60_000);
    const hungMs = Date.now() - t0;
    expect(hung.run.status).toBe(1);
    expect(hung.run.lines).toEqual(['claude-plugins-check: no init event from claude -p within 2 s (killed)']);
    expect(hung.calls[0].grandchild).toBeGreaterThan(0);
    expect(hungMs, 'the check waited for the detached process (it sleeps 120 s)').toBeLessThan(30_000);
    await nothingLeft();
    // claude does its job and ends; the process it left holds the pipes: each session is judged after the grace, and passes
    t0 = Date.now();
    const done = session('detached-ok', {}, ['--timeout-ms', '20000'], 90_000);
    const doneMs = Date.now() - t0;
    expect(done.run.status, done.run.stderr).toBe(0);
    expect(done.run.stdout).toBe(`${okLine(s.official, s.skills)}\n`);
    expect(done.calls.filter((c) => c.grandchild)).toHaveLength(2);
    expect(doneMs).toBeLessThan(60_000);
    await nothingLeft();
    noHomesLeft();
  });

  it('the seed but not the image\'s ENV: fails before any session', () => {
    const { run, calls } = session('ok', { CLAUDE_CODE_PLUGIN_SEED_DIR: '', CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '0' });
    expect(run.status).toBe(1);
    expect(run.lines).toEqual([
      `claude-plugins-check: CLAUDE_CODE_PLUGIN_SEED_DIR is "", not ${s.b.seed} (the image's ENV)`,
      'claude-plugins-check: CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL is "0", not 1 (the image\'s ENV)',
    ]);
    expect(calls).toEqual([]);
  });

  it('runs the static checks first: a changed seed fails before any session', () => {
    const t = built();
    git(path.join(t.b.seed, 'marketplaces', OFFICIAL), ['remote', 'add', 'origin', 'https://example.invalid/x.git'], fx.gitEnv);
    const before = t.b.calls().length;
    const run = checkRun(t.b, ['--project', project], { CLAUDE_CODE_PLUGIN_SEED_DIR: t.b.seed, CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1' });
    expect(run.status).toBe(1);
    expect(run.lines).toEqual([`claude-plugins-check: ${path.join(t.b.seed, 'marketplaces', OFFICIAL)}: has a remote or a promisor setting (remote.origin.url https://example.invalid/x.git)`]);
    expect(t.b.calls().slice(before)).toEqual([]);
  });

  it('no seed, but a session that loads a plugin anyway: the check fails, naming it', () => {
    const b = box(CATALOG);
    const run = checkRun(b, ['--project', project], { CLAUDE_CODE_PLUGIN_SEED_DIR: b.seed, CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1', FAKE_CLAUDE_SESSION: 'extra-plugin' });
    expect(run.status).toBe(1);
    const home = b.calls()[0].env.HOME;
    expect(run.lines).toEqual([`claude-plugins-check: the image has no seed, but the session loaded context7@${OFFICIAL} from ${path.join(home, '.claude', 'plugins', 'cache', OFFICIAL, 'context7', 'abc')}`]);
  });

  it('no seed (both pins "none"): the none line with the 8 hlg- skills; Claude Code\'s failed clone of a marketplace is tolerated', () => {
    const b = box(CATALOG);
    const run = checkRun(b, ['--project', project], { CLAUDE_CODE_PLUGIN_SEED_DIR: b.seed, CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(`claude plugins: none (no seed), ${HLG_SKILLS.length} skills\n`);
    expect(HLG_SKILLS).toHaveLength(8);
    expect(b.calls()).toHaveLength(1);
    // a skeleton registry without a seed is a broken image
    writeFiles(b.skel, { '.claude/plugins/known_marketplaces.json': '{}\n' });
    const half = checkRun(b, ['--project', project], { CLAUDE_CODE_PLUGIN_SEED_DIR: b.seed });
    expect(half.status).toBe(1);
    expect(half.lines).toEqual([`claude-plugins-check: ${path.join(b.skel, '.claude', 'plugins', 'known_marketplaces.json')}: a skeleton registry without a seed (${b.seed} is missing)`]);
  });

  it('a project without hlg- skills fails', () => {
    const empty = path.join(s.b.base, 'not a project');
    fs.mkdirSync(empty, { recursive: true });
    const run = checkRun(s.b, ['--project', empty], sessionEnv('ok'));
    expect(run.status).toBe(1);
    expect(run.lines).toEqual([`claude-plugins-check: no hlg- skills in ${path.join(empty, '.claude', 'skills')} (a project halugraph init made has them)`]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// opt-in: the real seed with the real Claude Code
// ---------------------------------------------------------------------------------------------------------------

/**
 * `du -sb` of the seed the real script built at the catalogue's pins with 2.1.287 and 2.1.294 (the same seed; 1 880 621
 * bytes, MB = 10^6; the files: `find -type f | wc -l`).
 */
const SEED_SIZE = '1.9 MB, 195 files';
const REAL_CLAUDE = process.env.HALUGRAPH_TEST_CLAUDE;
const REAL = !!REAL_CLAUDE && process.env.HALUGRAPH_TEST_CLAUDE_PLUGINS === '1' && process.env.HALUGRAPH_TEST_CLAUDE_SESSION === '1';
const REAL_TITLE = REAL
  ? ''
  : ' (skipped: set HALUGRAPH_TEST_CLAUDE=<claude> HALUGRAPH_TEST_CLAUDE_PLUGINS=1 HALUGRAPH_TEST_CLAUDE_SESSION=1 — the seed clones from GitHub; the session runs offline against the check\'s own stub, never a model)';
/** `HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_<MARKETPLACE>` (a pin bump, templates/PROCESS.md), else the catalogue's commit. */
const realPin = (name: string) => process.env[`HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_${name.toUpperCase().replace(/-/g, '_')}`] || CATALOG.marketplaces[name].commit;

describe.skipIf(!REAL || process.platform !== 'linux')(`(plugins) opt-in: the real seed script with the real Claude Code, then both modes of the check (Linux: the image's OS, and the network namespace)${REAL_TITLE}`, () => {
  let base = '';
  let seed = '';
  let skel = '';
  let check = '';
  let catalog = '';
  let project = '';
  let env: Record<string, string> = {};
  let build: Run;
  let version = '';
  const mark = randomBytes(8).toString('hex');
  const official = realPin(OFFICIAL);
  const skills = realPin(SKILLS);

  beforeAll(async () => {
    base = tempDir('hlg-plugins-seed-real-');
    const share = path.join(base, 'share');
    seed = path.join(base, 'opt', 'claude-plugins');
    skel = path.join(base, 'etc', 'skel');
    for (const d of [share, path.dirname(seed), skel, path.join(base, 'tmp'), path.join(base, 'caller-home'), path.join(base, 'claude-bin')]) fs.mkdirSync(d, { recursive: true });
    // the real claude first on the PATH, by name (the seed script calls `claude`)
    const claude = resolveProgram(REAL_CLAUDE!);
    fs.symlinkSync(claude, path.join(base, 'claude-bin', 'claude'));
    const text = fs.readFileSync(SEED_SCRIPT, 'utf8');
    fs.writeFileSync(path.join(share, 'claude-plugins-seed.sh'), text.replace(CHOWN, 'true'));
    check = path.join(share, 'claude-plugins-check.cjs');
    fs.copyFileSync(CHECK, check);
    catalog = path.join(share, 'claude-plugins-catalog.json');
    fs.writeFileSync(catalog, `${JSON.stringify(catalogWith(official, skills), null, 2)}\n`);
    env = claudeTestEnv({ base, home: path.join(base, 'caller-home'), shims: path.join(base, 'claude-bin'), extra: { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_SYSTEM: path.join(base, 'gitconfig'), [CLAUDE_TEST_MARK]: mark } });
    version = spawnSync(claude, ['--version'], { env, encoding: 'utf8', timeout: 60_000 }).stdout.trim();
    // the build: GitHub (the two adds and the partial fetches), outside any namespace
    build = asRun(spawnSync('bash', [path.join(share, 'claude-plugins-seed.sh'), seed, skel, catalog, official, skills], { env, encoding: 'utf8', timeout: 600_000, killSignal: 'SIGKILL' }));
    // read-only, as in the image (root-owned there; here no one may write)
    spawnSync('chmod', ['-R', 'a-w', seed]);
    project = path.join(base, 'smoke project');
    await materializeTemplate(path.join(ROOT, 'templates', 'project'), project, { PROJECT_NAME: 'smoke', PROJECT_DESCRIPTION: 'the plugin seed smoke', HALUGRAPH_VERSION: '0.1.0', CREATED: '2026-10-09T00:00:00.000Z' });
  });

  it('the seed script builds the seed at the pins: the check\'s seed-ok line, small (no full clone kept)', () => {
    expect(build.status, `${version}: ${build.stderr.slice(-3000)}`).toBe(0);
    expect(build.stdout.trimEnd().split('\n').at(-1), version).toBe(seedOkLine(official, skills));
    const du = spawnSync('du', ['-sb', seed], { encoding: 'utf8' }).stdout;
    expect(Number(du.split('\t')[0]), `the seed (measured: ${SEED_SIZE})`).toBeLessThan(4 * 1024 * 1024);
    expect(fs.readdirSync(path.join(base, 'tmp')), 'the build home is gone').toEqual([]);
    // the left-out doc-coauthoring's empty folder in example-skills' copy
    expect(fs.readdirSync(path.join(seed, 'cache', SKILLS, 'example-skills', pin12(skills), 'skills', 'doc-coauthoring'))).toEqual([]);
    // of each tip, each add downloaded only the manifest's folder and the root's files (the script reads each add back)
    for (const repo of Object.values(CATALOG.marketplaces).map((m) => m.repository)) {
      const line = build.stdout.split('\n').find((l) => l.startsWith(`claude plugins: the add of ${repo} downloaded these files of its tip (its clone is deleted): `));
      expect(line, `${version}: ${repo}`).toBeDefined();
      const got = line!.slice(line!.indexOf('(its clone is deleted): ') + '(its clone is deleted): '.length).split(', ');
      expect(got, repo).toContain('.claude-plugin/marketplace.json');
      for (const f of got) expect(!f.includes('/') || f.startsWith('.claude-plugin/'), `${version}: ${repo}: ${f}`).toBe(true);
    }
    // the excluded files are in neither the clone nor the copy
    for (const f of ['skills/theme-factory/theme-showcase.pdf', 'skills/canvas-design/canvas-fonts', 'skills/web-artifacts-builder/scripts/shadcn-components.tar.gz']) {
      expect(fs.existsSync(path.join(seed, 'marketplaces', SKILLS, f)), f).toBe(false);
      expect(fs.existsSync(path.join(seed, 'cache', SKILLS, 'example-skills', pin12(skills), f)), f).toBe(false);
    }
  });

  it('a new home\'s session (from the skeleton) names no missing skill path in Claude Code\'s debug log: doc-coauthoring\'s empty folder loads no skill and no plugin error', async () => {
    const home = path.join(base, 'debug-home');
    function copy(from: string, to: string): void {
      fs.mkdirSync(to, { recursive: true });
      for (const e of fs.readdirSync(from, { withFileTypes: true })) {
        if (e.isDirectory()) copy(path.join(from, e.name), path.join(to, e.name));
        else fs.copyFileSync(path.join(from, e.name), path.join(to, e.name));
      }
    }
    copy(path.join(skel, '.claude'), path.join(home, '.claude'));
    const debugFile = path.join(base, 'session.debug.log');
    const sessionEnv = claudeTestEnv({ base, home, shims: path.join(base, 'claude-bin'), extra: { CLAUDE_CODE_PLUGIN_SEED_DIR: seed, CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1', CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '1', [CLAUDE_TEST_MARK]: mark } });
    const run = await runClaudeIsolated(
      { claude: path.join(base, 'claude-bin', 'claude'), args: ['-p', 'Reply with the single word ok.', '--output-format', 'stream-json', '--verbose', '--debug-file', debugFile], cwd: project, env: sessionEnv, steps: [{ text: 'ok' }], timeoutMs: 120_000 },
      networkNamespace(),
      path.join(base, 'debug-job'),
    );
    expect(run.status, `${version}: ${run.stderr.slice(-2000)}`).toBe(0);
    const log = fs.readFileSync(debugFile, 'utf8');
    const placeholder = path.join(seed, 'cache', SKILLS, 'example-skills', pin12(skills), 'skills', 'doc-coauthoring');
    // Claude Code looked at the folder (the log covers the plugins' loading) …
    expect(log, version).toContain(placeholder);
    // … and reports no missing path (without the folder: "[ERROR] Skill path ./skills/doc-coauthoring declared in
    // marketplace entry but not found at …", "Plugin loading errors: Path not found: …", measured with 2.1.287)
    expect(log.split('\n').filter((l) => /Skill path .* not found|Path not found|path-not-found|Plugin loading errors/.test(l)), version).toEqual([]);
    const init = run.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as { type?: string; subtype?: string; skills?: string[] }).find((e) => e.type === 'system' && e.subtype === 'init');
    for (const s of IMAGE_SKILLS) expect(init?.skills, s).toContain(s);
  });

  it('--seed-only passes on the read-only seed', () => {
    const r = asRun(spawnSync(process.execPath, [check, '--seed-only', '--seed', seed, '--skel', skel, '--catalog', catalog], { env, encoding: 'utf8', timeout: 120_000 }));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`${seedOkLine(official, skills)}\n`);
  });

  it('the session mode passes offline: two new homes from the skeleton, with and without CLAUDE_CODE_SYNC_PLUGIN_INSTALL — both plugins from the seed, 12 + 8 skills each, nothing in the homes\' plugin cache, the registry = the skeleton\'s', async () => {
    const ns = networkNamespace();
    const args = [check, '--project', project, '--seed', seed, '--skel', skel, '--catalog', catalog, '--claude', path.join(base, 'claude-bin', 'claude')];
    const sessionEnv = { ...env, CLAUDE_CODE_PLUGIN_SEED_DIR: seed, CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1' };
    const r = asRun('why' in ns ? spawnSync(process.execPath, args, { env: sessionEnv, encoding: 'utf8', timeout: 180_000 }) : spawnSync(ns.prefix[0], [...ns.prefix.slice(1), process.execPath, ...args], { env: sessionEnv, encoding: 'utf8', timeout: 180_000 }));
    expect(r.status, `${version} (${'why' in ns ? ns.why : ns.prefix[0]}): ${r.stderr}`).toBe(0);
    expect(r.stdout).toBe(`${okLine(official, skills)}\n`);
    const until = Date.now() + 10_000;
    let left = processesWithMark(mark, []);
    while (left.length && Date.now() < until) {
      await new Promise((res) => setTimeout(res, 200));
      left = processesWithMark(mark, []);
    }
    expect(left).toEqual([]);
  });
});
