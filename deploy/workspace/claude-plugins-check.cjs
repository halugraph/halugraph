#!/usr/bin/env node
// deploy/workspace/claude-plugins-check.cjs — the check of Claude Code's plugin seed in the workspace image
// (spec §13.4 (plugins)). One implementation for the image build and the release smoke:
//
//   node claude-plugins-check.cjs --seed-only [--seed <dir>] [--skel <dir>] [--catalog <file>]
//       The static checks; claude-plugins-seed.sh runs them at the end of the image build. Prints
//       `claude plugins: seed ok (<n> plugins, <m> skills @ <pin7> <pin7>; every licence Apache-2.0 or MIT)`.
//   node claude-plugins-check.cjs --project <dir> [--seed <dir>] [--skel <dir>] [--catalog <file>] [--claude <program>]
//                                 [--timeout-ms <n>]
//       release.sh's smoke (no network, read-only root, user nobody, HOME=/tmp), on a project `halugraph init` made:
//       the static checks, then two `claude -p … --output-format stream-json --verbose` in the project, each with a
//       fresh home in the temp folder seeded from <skel>/.claude, a dummy key,
//       CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 and ANTHROPIC_BASE_URL at a stub on 127.0.0.1 this script serves
//       (never a model; none of the caller's credential, provider, proxy or Claude Code variables is passed on — of
//       CLAUDE_* only the image's CLAUDE_CODE_PLUGIN_SEED_DIR and CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL,
//       which it verifies first): the first with CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1 (halugraph's terminals), the second
//       without it (only the skeleton's registry makes such a new home's first session load the plugins' skills,
//       measured). Each init event must list every catalogue plugin from <seed>/cache/ (Claude Code's own `builtin`
//       plugins aside) and every image skill and `hlg-` skill of the project; afterwards the home's plugin cache must
//       be absent or empty and the registry the session wrote equal (as JSON) to the skeleton's. Prints
//       `claude plugins: ok (<n> plugins, <m> skills @ <pin7> <pin7>)`. Without a seed folder (both pins "none") one
//       session, which must load no plugin but Claude Code's `builtin` ones and list the project's `hlg-` skills:
//       `claude plugins: none (no seed), <k> skills`. Each session has --timeout-ms (60 s), then 5 s of grace for its
//       output to close: claude's process group is killed when claude ends and at the limit, and when the session is
//       judged every process that still carries the session's marker variable (HLG_PLUGINS_CHECK_SESSION; one
//       started in a session of its own escapes the group) — so one session takes at most its limit and the grace,
//       even when such a process holds claude's output open.
//
// The static checks (the owner's licence decision of 2026-10-08: Apache-2.0 or MIT only): the catalogue
// (templates/claude-plugins-catalog.json) lists per marketplace the paths the image keeps ("imagePaths", minus
// "imageExcludes"). For both clones (<seed>/marketplaces/<name>) and every plugin copy
// (<seed>/cache/<marketplace>/<plugin>/<pin's first 12>/, the name Claude Code gives it):
//   - every licence file (a name whose first word is LICENSE(S), LICENCE(S), COPYING, COPYRIGHT(S), UNLICENSE, EULA,
//     TERMS, NOTICE(S), PATENT(S) or LEGAL, or that has an OFL / LICENSE(S) / LICENCE(S) / COPYING / COPYRIGHT(S) /
//     EULA / NOTICE(S) word, its words split at CamelCase too: Serif-OFL.txt, ThirdPartyNotices.txt, TermsOfUse.md;
//     or any file in a LICENSE(S) / LICENCE(S) / COPYING / NOTICES folder, as REUSE's LICENSES/<SPDX id>.txt) is the
//     Apache License 2.0 or the MIT License: after its title and copyright lines (each the notice alone: years,
//     holders, All rights reserved), the whole canonical text and nothing else (whitespace, the quote marks, a BOM and
//     line ends aside; Apache's appendix may follow its terms, with any copyright lines in its place) — a text with a
//     condition added, a sentence taken out or anything before or after it is neither, and so is a NOTICE, an EULA or
//     a COPYRIGHT file (on a copyright line a condition shows only by its words and sentences: a heuristic, see
//     isCopyrightLine);
//   - every file lies in a folder that has such a licence file, itself or above (up to the clone or the copy), but
//     a root's .claude-plugin/marketplace.json: anthropics/skills' has no licence, and Claude Code needs it to
//     register the marketplace — the check's exemption by name; the owner accepted the exemption on 2026-10-09.
//     Each skill folder (SKILL.md) is under the licence the catalogue records for it ("skillLicenses"), each plugin
//     folder under its "license" (null: judged by its skills); a SKILL.md frontmatter "license:" says Apache-2.0, MIT
//     or "Complete terms in <its licence file>", a plugin.json "license" Apache-2.0, MIT or "SEE LICENSE IN <file>"
//     (the document skills' "Proprietary. LICENSE.txt has complete terms" never passes);
//   - every file is allowlisted and the pin's own (its git blob id), and every allowlisted file of the pin is there;
//   - each plugin copy holds an empty folder for every skill path the plugin's entry in the pinned marketplace.json
//     lists and the image leaves out (doc-coauthoring: Claude Code reports a missing one as a plugin error in every
//     session), and no other empty folder but Claude Code's own .in_use;
//   - each clone's HEAD is its pin, it has no remote or promisor setting, and its object store holds no blob but those
//     of allowlisted paths (an excluded path's blob only when an included path shares it, e.g. the empty file) — read
//     with GIT_NO_LAZY_FETCH=1, never fetched;
//   - the seed holds nothing else (Claude Code's known_marketplaces.json, installed_plugins.json and .last_inuse_sweep
//     aside), both registries name exactly the catalogue at these places (the plain GitHub source), and
//     <skel>/.claude/plugins/known_marketplaces.json is the seed's registry with "autoUpdate": false on each entry,
//     readable by all, as are its folders.
// Defaults: --seed /opt/claude-plugins, --skel /etc/skel, --catalog claude-plugins-catalog.json next to this file,
// --claude claude. Every failure is one line `claude-plugins-check: <path or cause>: <what>` on stderr; exit 1
// (usage: 2). CommonJS, node built-ins only; required as a module (its tests), it exports the licence classifier and
// runs nothing.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

/** The licences the image may ship. */
const FREE = ['Apache-2.0', 'MIT'];
/** The one file a root may hold without a licence above it. */
const MANIFEST = '.claude-plugin/marketplace.json';
/** Claude Code's own files at the seed's root. */
const SEED_METADATA = ['known_marketplaces.json', 'installed_plugins.json', '.last_inuse_sweep'];
const PROMPT = 'Reply with the single word ok.';
/** Not a key: the session's model address is this script's stub. */
const DUMMY_KEY = 'sk-ant-halugraph-plugins-check-not-a-key';
/**
 * Variables never passed on to the session: credentials and sign-ins, another provider, a proxy, another config or
 * plugin folder, any Claude Code setting or nested-session variable (every CLAUDE_*, as
 * src/cloud/testing/claudeGuards.ts drops them) — but PASSED.
 */
const WITHHELD = new RegExp(
  [
    '^(ANTHROPIC_|CLAUDE_|AWS_|GOOGLE_|VERTEX_|GCLOUD_|CLOUDSDK_|CLOUD_ML_|AZURE_|XDG_|GH_|GITHUB_)',
    '^(CLAUDECODE|USERPROFILE|NODE_OPTIONS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSH_AUTH_SOCK)$',
    '_API_KEY$',
    '_TOKEN$',
  ].join('|'),
  'i',
);
/** The image's two Claude Code variables a session keeps: main() checks both before any session. */
const PASSED = ['CLAUDE_CODE_PLUGIN_SEED_DIR', 'CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL'];
/** After claude ended, or at the time limit: how long the check still waits for its output to close. */
const GRACE_MS = 5000;
/** The variable that marks a session's processes (/proc/<pid>/environ), so the sweep finds those outside its group. */
const MARK = 'HLG_PLUGINS_CHECK_SESSION';

const USAGE = [
  'usage: node claude-plugins-check.cjs --seed-only [--seed <dir>] [--skel <dir>] [--catalog <file>]',
  '       node claude-plugins-check.cjs --project <dir> [--seed <dir>] [--skel <dir>] [--catalog <file>] [--claude <program>] [--timeout-ms <n>]',
];

function usage(message) {
  process.stderr.write(`claude-plugins-check: ${message}\n${USAGE.join('\n')}\n`);
  process.exit(2);
}

/** Print each problem as one line and exit 1. */
function fail(problems) {
  for (const p of problems) process.stderr.write(`claude-plugins-check: ${p}\n`);
  process.exit(1);
}

/** A failure thrown inside the session, so its home and stub are cleaned up first. */
class Failed extends Error {
  constructor(problems) {
    super(problems.join('; '));
    this.problems = problems;
  }
}

function parseArgs(argv) {
  const o = { seedOnly: false, seed: '/opt/claude-plugins', skel: '/etc/skel', catalog: path.join(__dirname, 'claude-plugins-catalog.json'), project: null, claude: 'claude', timeoutMs: 60000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v === '') usage(`${a} needs a value`);
      return v;
    };
    if (a === '--seed-only') o.seedOnly = true;
    else if (a === '--seed') o.seed = path.resolve(value());
    else if (a === '--skel') o.skel = path.resolve(value());
    else if (a === '--catalog') o.catalog = path.resolve(value());
    else if (a === '--project') o.project = path.resolve(value());
    else if (a === '--claude') o.claude = value();
    else if (a === '--timeout-ms') {
      o.timeoutMs = Number(value());
      if (!Number.isInteger(o.timeoutMs) || o.timeoutMs < 1) usage('--timeout-ms needs a whole number of milliseconds');
    } else usage(`unknown argument ${a}`);
  }
  if (!o.seedOnly && !o.project) usage('--project <dir> is required (or --seed-only)');
  return o;
}

// ---------------------------------------------------------------------------------------------------------------
// the catalogue
// ---------------------------------------------------------------------------------------------------------------

function loadCatalog(file) {
  let c;
  try {
    c = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    fail([`${file}: cannot read the catalogue (${err.message})`]);
  }
  const problems = [];
  const marketplaces = Object.entries(c.marketplaces || {}).map(([name, m]) => {
    if (!/^[0-9a-f]{40}$/.test(String(m.commit))) problems.push(`${file}: ${name} has no 40-hex commit`);
    if (!Array.isArray(m.imagePaths) || m.imagePaths.length === 0) problems.push(`${file}: ${name} has no imagePaths`);
    return { name, repository: m.repository, commit: String(m.commit), imagePaths: m.imagePaths || [], imageExcludes: m.imageExcludes || [] };
  });
  const plugins = Object.entries(c.plugins || {}).map(([id, p]) => {
    const [plugin, marketplace] = id.split('@');
    if (!marketplaces.some((m) => m.name === marketplace)) problems.push(`${file}: ${id} names no marketplace of the catalogue`);
    const skillLicenses = p.skillLicenses || {};
    return {
      id,
      plugin,
      marketplace,
      source: String(p.source || '').replace(/^\.\//, '').replace(/\/+$/, '').replace(/^\.$/, ''),
      license: p.license === undefined ? null : p.license,
      skillLicenses,
      // the skills the image holds: those under a licence it may ship
      skills: (p.skills || []).filter((s) => FREE.includes(skillLicenses[s])),
    };
  });
  if (marketplaces.length === 0 || plugins.length === 0) problems.push(`${file}: no marketplaces or no plugins`);
  if (problems.length) fail(problems);
  return { marketplaces, plugins };
}

const under = (p, a) => p === a || p.startsWith(`${a}/`);
/** Is the repo-relative path `p` one the image keeps of marketplace `m`? */
const included = (m, p) => m.imagePaths.some((a) => under(p, a)) && !m.imageExcludes.some((x) => under(p, x));
const pin12 = (m) => m.commit.slice(0, 12);
const pins7 = (cat) => cat.marketplaces.map((m) => m.commit.slice(0, 7)).join(' ');

// ---------------------------------------------------------------------------------------------------------------
// files, licences, git
// ---------------------------------------------------------------------------------------------------------------

const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const exists = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const entries = (dir) => (isDir(dir) ? fs.readdirSync(dir).sort() : []);

/**
 * The files under `root` (symbolic links count as files), relative with `/`, sorted; `skipGit`: not the root's .git.
 */
function walk(root, skipGit) {
  const out = [];
  const rec = (rel) => {
    for (const e of fs.readdirSync(rel ? path.join(root, rel) : root, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!(skipGit && r === '.git')) rec(r);
      } else out.push(r);
    }
  };
  rec('');
  return out.sort();
}
const dirOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

/** A file's git blob id (a symbolic link: its target), in the clone's object format. */
function blobId(file, format) {
  const st = fs.lstatSync(file);
  const data = st.isSymbolicLink() ? Buffer.from(fs.readlinkSync(file)) : fs.readFileSync(file);
  return crypto.createHash(format === 'sha256' ? 'sha256' : 'sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
}

/**
 * A file that states terms: the licence rule requires the canonical Apache-2.0 or MIT text of it. Its name's words
 * (split at anything but a letter and at CamelCase: ThirdPartyNotices.txt, TermsOfUse.md): a licence word first, or an
 * OFL / licence / copying / copyright / EULA / notice word anywhere (YoungSerif-OFL.txt, third-party-licenses.txt).
 */
function isLicenceFile(name) {
  const words = name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) || [];
  return (
    (words.length > 0 && /^(LICEN[CS]ES?|COPYING|COPYRIGHTS?|UNLICENSE|EULA|TERMS|NOTICES?|PATENTS?|LEGAL)$/i.test(words[0])) ||
    words.some((w) => /^(OFL|LICEN[CS]ES?|COPYING|COPYRIGHTS?|EULA|NOTICES?)$/i.test(w))
  );
}

/**
 * A licence file by its repo-relative path: such a name, or any file in a folder named for licences — REUSE keeps
 * each licence as LICENSES/<SPDX id>.txt (CC-BY-NC-4.0.txt), a name with no licence word in it.
 */
function isLicencePath(rel) {
  const parts = rel.split('/');
  return isLicenceFile(parts[parts.length - 1]) || parts.slice(0, -1).some((d) => /^(LICEN[CS]ES?|COPYING|NOTICES)$/i.test(d));
}

// The canonical texts, whitespace-collapsed, one entry per paragraph: the Apache License 2.0 as apache.org's
// LICENSE-2.0.txt has it (anthropics/claude-plugins-official's LICENSE at d182ca4: its terms from the title to END OF
// TERMS AND CONDITIONS, then the appendix around the boilerplate's copyright line), and the MIT License's three
// paragraphs as opensource.org and SPDX give them. The tests pin their SHA-256.
const APACHE_TERMS = [
  `Apache License Version 2.0, January 2004 http://www.apache.org/licenses/`,
  `TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION`,
  `1. Definitions.`,
  `"License" shall mean the terms and conditions for use, reproduction, and distribution as defined by Sections 1 through 9 of this document.`,
  `"Licensor" shall mean the copyright owner or entity authorized by the copyright owner that is granting the License.`,
  `"Legal Entity" shall mean the union of the acting entity and all other entities that control, are controlled by, or are under common control with that entity. For the purposes of this definition, "control" means (i) the power, direct or indirect, to cause the direction or management of such entity, whether by contract or otherwise, or (ii) ownership of fifty percent (50%) or more of the outstanding shares, or (iii) beneficial ownership of such entity.`,
  `"You" (or "Your") shall mean an individual or Legal Entity exercising permissions granted by this License.`,
  `"Source" form shall mean the preferred form for making modifications, including but not limited to software source code, documentation source, and configuration files.`,
  `"Object" form shall mean any form resulting from mechanical transformation or translation of a Source form, including but not limited to compiled object code, generated documentation, and conversions to other media types.`,
  `"Work" shall mean the work of authorship, whether in Source or Object form, made available under the License, as indicated by a copyright notice that is included in or attached to the work (an example is provided in the Appendix below).`,
  `"Derivative Works" shall mean any work, whether in Source or Object form, that is based on (or derived from) the Work and for which the editorial revisions, annotations, elaborations, or other modifications represent, as a whole, an original work of authorship. For the purposes of this License, Derivative Works shall not include works that remain separable from, or merely link (or bind by name) to the interfaces of, the Work and Derivative Works thereof.`,
  `"Contribution" shall mean any work of authorship, including the original version of the Work and any modifications or additions to that Work or Derivative Works thereof, that is intentionally submitted to Licensor for inclusion in the Work by the copyright owner or by an individual or Legal Entity authorized to submit on behalf of the copyright owner. For the purposes of this definition, "submitted" means any form of electronic, verbal, or written communication sent to the Licensor or its representatives, including but not limited to communication on electronic mailing lists, source code control systems, and issue tracking systems that are managed by, or on behalf of, the Licensor for the purpose of discussing and improving the Work, but excluding communication that is conspicuously marked or otherwise designated in writing by the copyright owner as "Not a Contribution."`,
  `"Contributor" shall mean Licensor and any individual or Legal Entity on behalf of whom a Contribution has been received by Licensor and subsequently incorporated within the Work.`,
  `2. Grant of Copyright License. Subject to the terms and conditions of this License, each Contributor hereby grants to You a perpetual, worldwide, non-exclusive, no-charge, royalty-free, irrevocable copyright license to reproduce, prepare Derivative Works of, publicly display, publicly perform, sublicense, and distribute the Work and such Derivative Works in Source or Object form.`,
  `3. Grant of Patent License. Subject to the terms and conditions of this License, each Contributor hereby grants to You a perpetual, worldwide, non-exclusive, no-charge, royalty-free, irrevocable (except as stated in this section) patent license to make, have made, use, offer to sell, sell, import, and otherwise transfer the Work, where such license applies only to those patent claims licensable by such Contributor that are necessarily infringed by their Contribution(s) alone or by combination of their Contribution(s) with the Work to which such Contribution(s) was submitted. If You institute patent litigation against any entity (including a cross-claim or counterclaim in a lawsuit) alleging that the Work or a Contribution incorporated within the Work constitutes direct or contributory patent infringement, then any patent licenses granted to You under this License for that Work shall terminate as of the date such litigation is filed.`,
  `4. Redistribution. You may reproduce and distribute copies of the Work or Derivative Works thereof in any medium, with or without modifications, and in Source or Object form, provided that You meet the following conditions:`,
  `(a) You must give any other recipients of the Work or Derivative Works a copy of this License; and`,
  `(b) You must cause any modified files to carry prominent notices stating that You changed the files; and`,
  `(c) You must retain, in the Source form of any Derivative Works that You distribute, all copyright, patent, trademark, and attribution notices from the Source form of the Work, excluding those notices that do not pertain to any part of the Derivative Works; and`,
  `(d) If the Work includes a "NOTICE" text file as part of its distribution, then any Derivative Works that You distribute must include a readable copy of the attribution notices contained within such NOTICE file, excluding those notices that do not pertain to any part of the Derivative Works, in at least one of the following places: within a NOTICE text file distributed as part of the Derivative Works; within the Source form or documentation, if provided along with the Derivative Works; or, within a display generated by the Derivative Works, if and wherever such third-party notices normally appear. The contents of the NOTICE file are for informational purposes only and do not modify the License. You may add Your own attribution notices within Derivative Works that You distribute, alongside or as an addendum to the NOTICE text from the Work, provided that such additional attribution notices cannot be construed as modifying the License.`,
  `You may add Your own copyright statement to Your modifications and may provide additional or different license terms and conditions for use, reproduction, or distribution of Your modifications, or for any such Derivative Works as a whole, provided Your use, reproduction, and distribution of the Work otherwise complies with the conditions stated in this License.`,
  `5. Submission of Contributions. Unless You explicitly state otherwise, any Contribution intentionally submitted for inclusion in the Work by You to the Licensor shall be under the terms and conditions of this License, without any additional terms or conditions. Notwithstanding the above, nothing herein shall supersede or modify the terms of any separate license agreement you may have executed with Licensor regarding such Contributions.`,
  `6. Trademarks. This License does not grant permission to use the trade names, trademarks, service marks, or product names of the Licensor, except as required for reasonable and customary use in describing the origin of the Work and reproducing the content of the NOTICE file.`,
  `7. Disclaimer of Warranty. Unless required by applicable law or agreed to in writing, Licensor provides the Work (and each Contributor provides its Contributions) on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied, including, without limitation, any warranties or conditions of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A PARTICULAR PURPOSE. You are solely responsible for determining the appropriateness of using or redistributing the Work and assume any risks associated with Your exercise of permissions under this License.`,
  `8. Limitation of Liability. In no event and under no legal theory, whether in tort (including negligence), contract, or otherwise, unless required by applicable law (such as deliberate and grossly negligent acts) or agreed to in writing, shall any Contributor be liable to You for damages, including any direct, indirect, special, incidental, or consequential damages of any character arising as a result of this License or out of the use or inability to use the Work (including but not limited to damages for loss of goodwill, work stoppage, computer failure or malfunction, or any and all other commercial damages or losses), even if such Contributor has been advised of the possibility of such damages.`,
  `9. Accepting Warranty or Additional Liability. While redistributing the Work or Derivative Works thereof, You may choose to offer, and charge a fee for, acceptance of support, warranty, indemnity, or other liability obligations and/or rights consistent with this License. However, in accepting such obligations, You may act only on Your own behalf and on Your sole responsibility, not on behalf of any other Contributor, and only if You agree to indemnify, defend, and hold each Contributor harmless for any liability incurred by, or claims asserted against, such Contributor by reason of your accepting any such warranty or additional liability.`,
  `END OF TERMS AND CONDITIONS`,
];
const APACHE_APPENDIX_HEAD = [
  `APPENDIX: How to apply the Apache License to your work.`,
  `To apply the Apache License to your work, attach the following boilerplate notice, with the fields enclosed by brackets "[]" replaced with your own identifying information. (Don't include the brackets!) The text should be enclosed in the appropriate comment syntax for the file format. We also recommend that a file or class name and description of purpose be included on the same "printed page" as the copyright notice for easier identification within third-party archives.`,
];
const APACHE_APPENDIX_TAIL = [
  `Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License. You may obtain a copy of the License at`,
  `http://www.apache.org/licenses/LICENSE-2.0`,
  `Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.`,
];
const MIT_TERMS = [
  `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:`,
  `The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.`,
  `THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`,
];
const CANONICAL = { apacheTerms: APACHE_TERMS, apacheAppendixHead: APACHE_APPENDIX_HEAD, apacheAppendixTail: APACHE_APPENDIX_TAIL, mitTerms: MIT_TERMS };

/**
 * Whitespace collapsed, the quote marks made one (MIT's "Software" / 'Software'): what the comparison sees of lines.
 */
const flatten = (lines) => lines.join(' ').replace(/[\u2018\u2019\u201c\u201d']/g, '"').replace(/\s+/g, ' ').trim();
const blank = (l) => l.trim() === '';
/** Words of a condition: a copyright line that holds one is a restriction (`(c) You may not use …`), not a notice. */
const CONDITION_WORD = new RegExp(
  '\\b(may|must|shall|should|not|only|except|unless|prohibit\\w*|forbid\\w*|restrict\\w*|permi\\w*|licen[cs]\\w*|use[ds]?|' +
    'using|commercial\\w*|noncommercial|sell\\w*|sales?|resale|distribut\\w*|redistribut\\w*|terms|conditions?|' +
    'agreements?|purposes?|grant\\w*|allow\\w*|requir\\w*)\\b',
  'i',
);
/**
 * A copyright line: the notice itself. `Copyright`, `(c)` or `©` (`Portions` or `Modifications` before it), then years
 * and holders, `All rights reserved` at the end at most. `(c)` or `©` alone need a year; no . ; : ! ? but a last full
 * stop and those of a corporate suffix (Inc., Ltd., Co., Corp., LLC, PBC …), an initial or an address (a URL, an
 * e-mail, a domain); no word of a condition. `Copyright 2024 Foo. Not for resale.` is no copyright line.
 */
function isCopyrightLine(line) {
  const m = /^\s*(?:(?:portions|modifications)\s+)?((?:(?:copyright\b|\(c\)|©)\s*)+)(.*)$/i.exec(line);
  if (!m || (!/copyright/i.test(m[1]) && !/^\d{4}\b/.test(m[2]))) return false;
  const notice = m[2]
    .replace(/\s*\ball rights reserved\.?\s*$/i, '')
    .replace(/\b(inc|ltd|llc|llp|plc|pbc|co|corp|gmbh|pty|[a-z])\./gi, '$1')
    .replace(/<[^<>\s]*>|\bhttps?:\/\/[^\s)]*|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\b[\w-]+(?:\.[\w-]+)+\b/g, ' ')
    .replace(/\.\s*$/, '');
  return /[\p{L}\p{N}]/u.test(notice) && !/[.;:!?]/.test(notice) && !CONDITION_WORD.test(notice);
}
/** What may stand above a licence's text: blank, copyright, `All rights reserved.`, a rule of - or =, an MIT title. */
const aboveOk = (lines, mit) =>
  lines.every((l) => blank(l) || isCopyrightLine(l) || /^\s*all rights reserved\.?\s*$/i.test(l) || /^\s*[-=]{3,}\s*$/.test(l) || (mit && /^\s*\(?\s*(the\s+)?mit\s+licen[cs]e(\s*\(mit\))?\s*\)?\s*$/i.test(l)));

/**
 * 'Apache-2.0', 'MIT' or null: the whole canonical text of one of them, after nothing but title and copyright lines,
 * with nothing after it (Apache's appendix aside, any copyright lines in its boilerplate's place).
 */
function licenceOfText(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  const a = lines.findIndex((l) => l.trim().startsWith('Apache License'));
  if (a >= 0 && aboveOk(lines.slice(0, a), false)) {
    const rest = lines.slice(a);
    const x = rest.findIndex((l) => l.trim().startsWith('APPENDIX:'));
    const terms = x < 0 ? rest : rest.slice(0, x);
    if (flatten(terms) === flatten(APACHE_TERMS)) {
      if (x < 0) return 'Apache-2.0';
      const appendix = rest.slice(x);
      const c = appendix.findIndex(isCopyrightLine);
      let d = c;
      while (d >= 0 && d < appendix.length && (isCopyrightLine(appendix[d]) || blank(appendix[d]))) d++;
      // (older copies of the appendix enclose its fields in "{}")
      const appx = (ls) => flatten(ls).replace('enclosed by brackets "{}"', 'enclosed by brackets "[]"');
      const head = c < 0 ? appendix : appendix.slice(0, c);
      const tail = c < 0 ? [] : appendix.slice(d);
      if (c < 0 ? appx(appendix) === flatten([...APACHE_APPENDIX_HEAD, ...APACHE_APPENDIX_TAIL]) : appx(head) === flatten(APACHE_APPENDIX_HEAD) && appx(tail) === flatten(APACHE_APPENDIX_TAIL)) return 'Apache-2.0';
    }
    return null;
  }
  const m = lines.findIndex((l) => l.trim().startsWith('Permission is hereby granted'));
  if (m >= 0 && aboveOk(lines.slice(0, m), true)) {
    const body = flatten(lines.slice(m));
    const want = flatten(MIT_TERMS);
    if (body === want || body === want.replace(/\.$/, '')) return 'MIT';
  }
  return null;
}

/** licenceOfText of a file; null when it cannot be read. */
function licenceOf(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  return licenceOfText(text);
}

/** A SKILL.md's frontmatter `license:` value (quotes taken off), or null without one. */
function frontmatterLicence(text) {
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\s*(\r?\n|$)/.exec(text);
  const line = fm && /^license:[ \t]*(.*?)[ \t]*$/m.exec(fm[1]);
  return line ? line[1].replace(/^(["'])(.*)\1$/, '$2') : null;
}

/** git in a seed clone: never a lazy fetch, never a lock file (the seed is read-only). */
function git(dir, args, input) {
  return spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    input,
    maxBuffer: 1 << 28,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
}

const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const sameJson = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
function readJson(file, problems) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    problems.push(`${file}: ${err.code === 'ENOENT' ? 'missing' : `not JSON (${err.message})`}`);
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// the static checks
// ---------------------------------------------------------------------------------------------------------------

/**
 * Licences in one tree (a clone or a plugin copy): every licence file Apache-2.0 / MIT, every file covered, every
 * skill folder under its catalogue licence. Returns the licence that covers a folder.
 */
function scanLicences(problems, root, files, skillLicences) {
  const covering = new Map();
  for (const f of files) {
    if (!isLicencePath(f)) continue;
    const l = licenceOf(path.join(root, f));
    if (!l) problems.push(`${path.join(root, f)}: a licence file that is not Apache-2.0 or MIT`);
    else if (!covering.has(dirOf(f))) covering.set(dirOf(f), l);
  }
  const licenceAt = (dir) => {
    for (let d = dir; ; d = dirOf(d)) {
      if (covering.has(d)) return covering.get(d);
      if (d === '') return null;
    }
  };
  for (const f of files) {
    if (f !== MANIFEST && !licenceAt(dirOf(f))) problems.push(`${path.join(root, f)}: no Apache-2.0 or MIT licence file in its folder or above`);
  }
  for (const f of files.filter((x) => path.posix.basename(x) === 'SKILL.md')) {
    const dir = dirOf(f);
    const name = path.posix.basename(dir || root);
    const want = skillLicences[name];
    const got = licenceAt(dir);
    const where = path.join(root, dir);
    if (want === undefined) problems.push(`${where}: a skill the catalogue does not list (${name})`);
    else if (!FREE.includes(want)) problems.push(`${where}: the skill ${name} is not under Apache-2.0 or MIT (the catalogue: ${want}) and must not be in the image`);
    else if (got !== want) problems.push(`${where}: the skill ${name} is under ${got || 'no licence'}, the catalogue says ${want}`);
    // what the skill says of itself (the document skills: "Proprietary. LICENSE.txt has complete terms")
    let said = null;
    try {
      said = frontmatterLicence(fs.readFileSync(path.join(root, f), 'utf8'));
    } catch {
      // unreadable: the file rules above name it
    }
    if (said !== null && !FREE.includes(said) && !/^Complete terms in (LICEN[CS]E[A-Za-z0-9._-]*)\.?$/i.test(said)) problems.push(`${path.join(root, f)}: its frontmatter says "license: ${said}", not Apache-2.0, MIT or "Complete terms in <its licence file>"`);
  }
  // what a plugin's manifest says of it
  for (const f of files.filter((x) => x === '.claude-plugin/plugin.json' || x.endsWith('/.claude-plugin/plugin.json'))) {
    let manifest = null;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
    } catch (err) {
      problems.push(`${path.join(root, f)}: not JSON (${err.message})`);
    }
    if (manifest && typeof manifest === 'object' && 'license' in manifest && !(FREE.includes(manifest.license) || /^SEE LICEN[CS]E IN \S+$/.test(String(manifest.license)))) {
      problems.push(`${path.join(root, f)}: its "license" is ${JSON.stringify(manifest.license)}, not Apache-2.0, MIT or "SEE LICENSE IN <file>"`);
    }
  }
  return licenceAt;
}

/** The files of the pin (path → blob id), or null. */
function pinnedTree(dir, m, problems) {
  const ls = git(dir, ['ls-tree', '-r', '-z', '--full-tree', m.commit]);
  if (ls.status !== 0) {
    problems.push(`${dir}: cannot list the files of the pin ${m.commit} (${ls.stderr.trim().split('\n')[0]})`);
    return null;
  }
  const tree = new Map();
  for (const entry of ls.stdout.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [, type, oid] = entry.slice(0, tab).split(' ');
    if (type === 'blob') tree.set(entry.slice(tab + 1), oid);
  }
  return tree;
}

function checkClone(problems, seed, m, plugins) {
  const dir = path.join(seed, 'marketplaces', m.name);
  if (!isDir(path.join(dir, '.git'))) {
    problems.push(`${dir}: not a git clone`);
    return null;
  }
  const head = git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).stdout.trim();
  if (head !== m.commit) problems.push(`${dir}: HEAD ${head || '(none)'} is not the pin ${m.commit}`);
  const format = git(dir, ['rev-parse', '--show-object-format']).stdout.trim() || 'sha1';
  const tree = pinnedTree(dir, m, problems);
  if (!tree) return null;
  const includedIds = new Set([...tree].filter(([p]) => included(m, p)).map(([, oid]) => oid));
  // no remote and no promisor setting: nothing can fetch an excluded blob later (and nothing does now)
  const remote = git(dir, ['config', '--local', '--get-regexp', '^(remote\\.|extensions\\.partialclone)']).stdout.trim();
  if (remote) problems.push(`${dir}: has a remote or a promisor setting (${remote.split('\n')[0]})`);
  else {
    const all = git(dir, ['cat-file', '--batch-all-objects', '--unordered', '--batch-check=%(objectname) %(objecttype)']);
    if (all.status !== 0) problems.push(`${dir}: cannot list its object store (${all.stderr.trim().split('\n')[0]})`);
    const pathsOf = new Map();
    for (const [p, oid] of tree) pathsOf.set(oid, [...(pathsOf.get(oid) || []), p]);
    for (const line of all.stdout.split('\n')) {
      const [oid, type] = line.split(' ');
      if (type !== 'blob' || includedIds.has(oid)) continue;
      const paths = pathsOf.get(oid);
      problems.push(paths ? `${dir}: the excluded blob ${oid} (${paths.join(', ')}) is in the object store` : `${dir}: a blob ${oid} that no file of the pin has is in the object store`);
    }
  }
  // the worktree: exactly the allowlisted files of the pin
  const files = walk(dir, true);
  const present = new Set(files);
  for (const f of files) {
    if (!included(m, f)) problems.push(`${path.join(dir, f)}: outside the allowlist`);
    else if (tree.get(f) !== blobId(path.join(dir, f), format)) problems.push(`${path.join(dir, f)}: not the file of the pin ${pin12(m)}`);
  }
  for (const p of tree.keys()) if (included(m, p) && !present.has(p)) problems.push(`${path.join(dir, p)}: allowlisted, but missing from the clone`);
  const mine = plugins.filter((p) => p.marketplace === m.name);
  const licenceAt = scanLicences(problems, dir, files, Object.assign({}, ...mine.map((p) => p.skillLicenses)));
  for (const p of mine) {
    if (p.license !== null && licenceAt(p.source) !== p.license) problems.push(`${path.join(dir, p.source)}: the plugin ${p.id} is under ${licenceAt(p.source) || 'no licence'}, the catalogue says ${p.license}`);
    for (const s of p.skills) if (!present.has(`${p.source ? `${p.source}/` : ''}skills/${s}/SKILL.md`)) problems.push(`${path.join(dir, p.source, 'skills', s)}: the skill ${s} is missing`);
  }
  return { tree, format };
}

/**
 * The skill paths (relative to the plugin's copy) that the plugin's entry in the pinned marketplace.json lists and the
 * image leaves out: Claude Code reports each missing one as a plugin error, so the seed keeps an empty folder for it.
 */
function leftOutSkills(problems, seed, m, p) {
  const file = path.join(seed, 'marketplaces', m.name, MANIFEST);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    problems.push(`${file}: cannot read the marketplace manifest (${err.message})`);
    return [];
  }
  const entry = (Array.isArray(manifest.plugins) ? manifest.plugins : []).find((e) => e && e.name === p.plugin);
  if (!entry) {
    problems.push(`${file}: no entry for ${p.plugin}`);
    return [];
  }
  const out = [];
  for (const s of [].concat(entry.skills || [])) {
    const rel = String(s).replace(/^\.\//, '').replace(/\/+$/, '');
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(rel) || rel.split('/').some((x) => x === '.' || x === '..')) problems.push(`${file}: ${p.plugin} lists the skill path ${s}, not a plain relative path`);
    else if (!included(m, p.source ? `${p.source}/${rel}` : rel)) out.push(rel);
  }
  return out;
}

/** Folders without any entry under `root`, relative with `/`, sorted. */
function emptyDirs(root) {
  const out = [];
  const rec = (rel) => {
    const here = fs.readdirSync(rel ? path.join(root, rel) : root, { withFileTypes: true });
    if (rel && here.length === 0) out.push(rel);
    for (const e of here) if (e.isDirectory()) rec(rel ? `${rel}/${e.name}` : e.name);
  };
  rec('');
  return out.sort();
}

function checkCache(problems, seed, m, p, clone) {
  const pdir = path.join(seed, 'cache', m.name, p.plugin);
  const versions = entries(pdir);
  if (versions.length !== 1 || versions[0] !== pin12(m)) problems.push(`${pdir}: holds ${versions.join(', ') || 'nothing'}, not ${pin12(m)} (the pin's first 12 characters, as Claude Code names it)`);
  const vdir = path.join(pdir, pin12(m));
  if (!isDir(vdir)) return 0;
  const files = walk(vdir, false);
  for (const f of files) {
    const repo = p.source ? `${p.source}/${f}` : f;
    if (!included(m, repo)) problems.push(`${path.join(vdir, f)}: outside the allowlist`);
    else if (clone && clone.tree.get(repo) !== blobId(path.join(vdir, f), clone.format)) problems.push(`${path.join(vdir, f)}: not the file of the pin ${pin12(m)}`);
  }
  // an empty folder for each left-out skill path, and no other empty folder but Claude Code's own .in_use
  const placeholders = leftOutSkills(problems, seed, m, p);
  for (const rel of placeholders) {
    const d = path.join(vdir, rel);
    if (!isDir(d)) problems.push(`${d}: missing (the empty folder of a left-out skill: ${p.id}'s entry in the pinned marketplace.json lists ./${rel}, the image leaves it out)`);
    else if (entries(d).length) problems.push(`${d}: not empty (${entries(d).join(', ')}): the folder of a left-out skill holds nothing`);
  }
  for (const d of emptyDirs(vdir)) if (d !== '.in_use' && !placeholders.includes(d)) problems.push(`${path.join(vdir, d)}: an empty folder that is neither a left-out skill's nor Claude Code's .in_use`);
  const licenceAt = scanLicences(problems, vdir, files, p.skillLicenses);
  if (p.license !== null && licenceAt('') !== p.license) problems.push(`${vdir}: the plugin ${p.id} is under ${licenceAt('') || 'no licence'}, the catalogue says ${p.license}`);
  let skills = 0;
  for (const s of p.skills) {
    if (files.includes(`skills/${s}/SKILL.md`)) skills++;
    else problems.push(`${path.join(vdir, 'skills', s)}: the skill ${s} is missing`);
  }
  return skills;
}

/** Exactly `names` in `dir` (entries may be files or folders). */
function expectEntries(problems, dir, names) {
  if (!isDir(dir)) {
    problems.push(`${dir}: missing`);
    return;
  }
  for (const e of entries(dir)) if (!names.includes(e)) problems.push(`${path.join(dir, e)}: unexpected in the seed`);
  for (const n of names) if (!exists(path.join(dir, n))) problems.push(`${path.join(dir, n)}: missing`);
}

/** The static checks; returns { problems, skills }. */
function checkSeed(o, cat) {
  const problems = [];
  const seed = o.seed;
  expectEntries(problems, seed, ['marketplaces', 'cache', ...SEED_METADATA]);
  expectEntries(problems, path.join(seed, 'marketplaces'), cat.marketplaces.map((m) => m.name));
  expectEntries(problems, path.join(seed, 'cache'), [...new Set(cat.plugins.map((p) => p.marketplace))]);
  for (const m of cat.marketplaces) expectEntries(problems, path.join(seed, 'cache', m.name), cat.plugins.filter((p) => p.marketplace === m.name).map((p) => p.plugin));
  let skills = 0;
  for (const m of cat.marketplaces) {
    const clone = isDir(path.join(seed, 'marketplaces', m.name)) ? checkClone(problems, seed, m, cat.plugins) : null;
    for (const p of cat.plugins.filter((x) => x.marketplace === m.name)) skills += checkCache(problems, seed, m, p, clone);
  }
  // Claude Code's registries: exactly the catalogue, at these places, from the plain GitHub source a plain
  // `marketplace add` records (the state measured end to end; spec §13.4)
  const knownFile = path.join(seed, 'known_marketplaces.json');
  const known = readJson(knownFile, problems);
  if (known) {
    for (const m of cat.marketplaces) {
      const e = known[m.name];
      if (!e) problems.push(`${knownFile}: no ${m.name}`);
      else {
        if (!sameJson(e.source, { source: 'github', repo: m.repository })) problems.push(`${knownFile}: ${m.name} is recorded from ${JSON.stringify(e.source)}, not the plain GitHub source ${m.repository}`);
        if (path.resolve(String(e.installLocation)) !== path.join(seed, 'marketplaces', m.name)) problems.push(`${knownFile}: ${m.name} is at ${e.installLocation}, not ${path.join(seed, 'marketplaces', m.name)}`);
      }
    }
    for (const k of Object.keys(known)) if (!cat.marketplaces.some((m) => m.name === k)) problems.push(`${knownFile}: ${k} is no marketplace of the catalogue`);
  }
  const installedFile = path.join(seed, 'installed_plugins.json');
  const installed = readJson(installedFile, problems);
  if (installed) {
    const list = installed.plugins || {};
    for (const p of cat.plugins) {
      const m = cat.marketplaces.find((x) => x.name === p.marketplace);
      const want = path.join(seed, 'cache', m.name, p.plugin, pin12(m));
      const got = Array.isArray(list[p.id]) ? list[p.id] : [];
      if (got.length !== 1 || path.resolve(String(got[0].installPath)) !== want || got[0].gitCommitSha !== m.commit) problems.push(`${installedFile}: ${p.id} is not installed once from ${want} at ${m.commit}`);
    }
    for (const k of Object.keys(list)) if (!cat.plugins.some((p) => p.id === k)) problems.push(`${installedFile}: ${k} is no plugin of the catalogue`);
  }
  // the home skeleton's registry: what Claude Code writes into a home in its first session
  const skelFile = path.join(o.skel, '.claude', 'plugins', 'known_marketplaces.json');
  const skeleton = readJson(skelFile, problems);
  if (known && skeleton) {
    const want = Object.fromEntries(Object.entries(known).map(([k, v]) => [k, Object.assign({}, v, { autoUpdate: false })]));
    if (!sameJson(skeleton, want)) problems.push(`${skelFile}: not the seed's registry with "autoUpdate": false on each entry`);
  }
  if (skeleton) {
    if ((fs.statSync(skelFile).mode & 0o444) !== 0o444) problems.push(`${skelFile}: not readable by all`);
    for (const d of [path.join(o.skel, '.claude'), path.join(o.skel, '.claude', 'plugins')]) if ((fs.statSync(d).mode & 0o555) !== 0o555) problems.push(`${d}: not readable by all`);
  }
  return { problems, skills };
}

// ---------------------------------------------------------------------------------------------------------------
// the session
// ---------------------------------------------------------------------------------------------------------------

/** The model's stand-in on 127.0.0.1: every message is answered "ok" (streamed when asked). */
function startStub() {
  let n = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const url = (req.url || '/').split('?')[0];
      const json = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (url === '/v1/messages/count_tokens') return json(200, { input_tokens: 1 });
      if (url === '/v1/models' || url.startsWith('/v1/models/')) return json(200, { data: [], has_more: false, first_id: null, last_id: null });
      if (req.method !== 'POST' || url !== '/v1/messages') return json(404, { type: 'error', error: { type: 'not_found_error', message: `no ${req.method} ${url} here` } });
      let b = {};
      try {
        b = JSON.parse(body) || {};
      } catch {
        // an empty or broken body still gets an answer
      }
      const message = {
        id: `msg_plugins_check_${++n}`,
        type: 'message',
        role: 'assistant',
        model: typeof b.model === 'string' ? b.model : 'stub',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      };
      if (b.stream !== true) return json(200, message);
      const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify(Object.assign({ type }, data))}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.end(
        ev('message_start', { message: Object.assign({}, message, { content: [], stop_reason: null, usage: Object.assign({}, message.usage, { output_tokens: 0 }) }) }) +
          ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
          ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } }) +
          ev('content_block_stop', { index: 0 }) +
          ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }) +
          ev('message_stop', {}),
      );
    });
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      }),
    );
  });
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, e.name);
    const to = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(from, to);
    else if (e.isFile()) fs.copyFileSync(from, to);
  }
}

/**
 * One `claude -p` in its own process group; the group is killed when claude ends and at the time limit. `sync`:
 * CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1 (halugraph's terminals), else none (a session started anywhere else).
 */
function runSession(o, home, url, sync) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!WITHHELD.test(k) || PASSED.includes(k)) env[k] = v;
  const mark = crypto.randomBytes(12).toString('hex');
  Object.assign(env, {
    [MARK]: mark,
    HOME: home,
    ANTHROPIC_API_KEY: DUMMY_KEY,
    ANTHROPIC_BASE_URL: url,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
  });
  if (sync) env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL = '1';
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(o.claude, ['-p', PROMPT, '--output-format', 'stream-json', '--verbose'], { cwd: o.project, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (err) {
      resolve({ error: err });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;
    let grace = null;
    const killGroup = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // gone already
      }
    };
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      killGroup();
      sweep(mark);
      resolve(Object.assign({ stdout, stderr, timedOut }, result));
    };
    // the output may stay open after claude ended or was killed: a process it started in a session of its own holds the
    // pipes (the group kill misses it). After the grace the check stops reading and judges what it has.
    const startGrace = (result) => {
      if (grace || done) return;
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(result);
      }, GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      startGrace({ code: null, signal: 'SIGKILL' });
    }, o.timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d) => {
      if (stdout.length < 64 * 1024 * 1024) stdout += d;
    });
    child.stderr.setEncoding('utf8').on('data', (d) => {
      stderr = (stderr + d).slice(-65536);
    });
    child.on('error', (err) => finish({ error: err }));
    // claude has ended (within the limit): what it left in its group goes now (an MCP server it started keeps the pipes
    // open otherwise), and its output gets the grace
    child.on('exit', (code, signal) => {
      if (!timedOut) clearTimeout(timer);
      killGroup();
      startGrace({ code, signal });
    });
    child.on('close', (code, signal) => finish({ code, signal }));
  });
}

/** SIGKILL to every process that carries the session's mark (Linux: /proc/<pid>/environ; elsewhere nothing to read). */
function sweep(mark) {
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid);
  } catch {
    return;
  }
  for (const pid of pids) {
    try {
      if (fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`${MARK}=${mark}`)) process.kill(Number(pid), 'SIGKILL');
    } catch {
      // gone meanwhile, or not ours to read
    }
  }
}

/**
 * One `claude -p` in a fresh home seeded from <skel>/.claude, judged: the init event's plugins and skills, the home's
 * plugin cache, the registry it wrote. Returns the number of skills it required; throws Failed.
 */
async function oneSession(o, cat, withSeed, hlg, sync) {
  const problems = [];
  const skelClaude = path.join(o.skel, '.claude');
  const skelFile = path.join(skelClaude, 'plugins', 'known_marketplaces.json');
  const who = sync ? 'the session' : 'the session without CLAUDE_CODE_SYNC_PLUGIN_INSTALL';
  const cmd = sync ? 'claude -p' : 'claude -p without CLAUDE_CODE_SYNC_PLUGIN_INSTALL';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-plugins-check-'));
  let run;
  try {
    if (isDir(skelClaude)) copyTree(skelClaude, path.join(home, '.claude'));
    const stub = await startStub();
    try {
      run = await runSession(o, home, stub.url, sync);
    } finally {
      await stub.close();
    }
    const secs = `${o.timeoutMs / 1000} s`;
    const lastErr = run.stderr ? run.stderr.trim().split('\n').pop() : '';
    if (run.error) throw new Failed([`cannot start ${o.claude}: ${run.error.message}`]);
    const events = [];
    for (const line of run.stdout.split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // not an event
      }
    }
    const init = events.find((e) => e && e.type === 'system' && e.subtype === 'init');
    if (!init) throw new Failed([run.timedOut ? `no init event from ${cmd} within ${secs} (killed)` : `${cmd} ended without an init event (exit ${run.code === null ? run.signal : run.code})${run.code === 0 ? '' : `: ${lastErr}`}`]);
    if (run.timedOut) throw new Failed([`${cmd} did not end within ${secs} (killed)`]);
    if (run.code !== 0) throw new Failed([`${cmd} exited with ${run.code === null ? run.signal : run.code}${lastErr ? `: ${lastErr}` : ''}`]);
    // Claude Code's own plugins (path "builtin") aside, exactly the catalogue's, from the seed's cache
    const loaded = (Array.isArray(init.plugins) ? init.plugins : []).filter((p) => p && p.path !== 'builtin');
    const skills = Array.isArray(init.skills) ? init.skills : [];
    let pluginSkills = [];
    if (withSeed) {
      for (const p of cat.plugins) {
        const m = cat.marketplaces.find((x) => x.name === p.marketplace);
        const dir = path.join(o.seed, 'cache', m.name, p.plugin, pin12(m));
        const e = loaded.find((x) => x.source === p.id);
        if (!e) problems.push(`${who} did not load ${p.id} (it loaded: ${loaded.map((x) => x.source).join(', ') || 'no plugin'})`);
        else if (path.resolve(String(e.path)) !== dir) problems.push(`${who} loaded ${p.id} from ${e.path}, not from ${dir}`);
        pluginSkills = pluginSkills.concat(p.skills.map((s) => `${p.plugin}:${s}`));
      }
      for (const e of loaded) if (!cat.plugins.some((p) => p.id === e.source)) problems.push(`${who} loaded ${e.source} from ${e.path}, a plugin the catalogue does not list`);
    } else {
      for (const e of loaded) problems.push(`the image has no seed, but ${who} loaded ${e.source} from ${e.path}`);
    }
    const want = hlg.concat(pluginSkills);
    if (!sync && pluginSkills.length && !pluginSkills.some((s) => skills.includes(s))) {
      // measured: without the variable a new home's first session lists the plugins' skills only through the
      // skeleton's registry (an empty home's lists none)
      problems.push(`${who} lists none of the plugins' ${pluginSkills.length} skills: a new home's first session would load none (the skeleton's ${skelFile} did not register the seed)`);
      for (const s of hlg) if (!skills.includes(s)) problems.push(`${who} does not list the skill ${s}`);
    } else for (const s of want) if (!skills.includes(s)) problems.push(`${who} does not list the skill ${s}`);
    // nothing installed into the home; the registry the session wrote is the skeleton's
    const homeCache = path.join(home, '.claude', 'plugins', 'cache');
    if (entries(homeCache).length) problems.push(`${who} wrote into ${homeCache} (${entries(homeCache).join(', ')}): a plugin was installed into the home instead of loaded from the seed`);
    if (withSeed) {
      const written = path.join(home, '.claude', 'plugins', 'known_marketplaces.json');
      if (!exists(written)) problems.push(`${who} left no ${written}`);
      else {
        const p2 = [];
        const a = readJson(written, p2);
        const b = readJson(skelFile, p2);
        if (p2.length) problems.push(...p2);
        else if (!sameJson(a, b)) problems.push(`${written}: the registry ${who} wrote differs from the skeleton's ${skelFile}`);
      }
    }
    if (problems.length) throw new Failed(problems);
    return want.length;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/**
 * With a seed: a session with CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1 (halugraph's terminals), then one without it in another
 * new home (a session started anywhere else: only the skeleton's registry makes its first one load the plugins'
 * skills); without a seed one session.
 */
async function checkSession(o, cat, withSeed) {
  const ownSkills = path.join(o.project, '.claude', 'skills');
  const hlg = entries(ownSkills).filter((n) => /^hlg-[a-z0-9-]+$/.test(n) && exists(path.join(ownSkills, n, 'SKILL.md')));
  if (hlg.length === 0) fail([`no hlg- skills in ${ownSkills} (a project halugraph init made has them)`]);
  const skills = await oneSession(o, cat, withSeed, hlg, true);
  if (!withSeed) return `claude plugins: none (no seed), ${skills} skills`;
  await oneSession(o, cat, withSeed, hlg, false);
  return `claude plugins: ok (${cat.plugins.length} plugins, ${skills} skills @ ${pins7(cat)})`;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const cat = loadCatalog(o.catalog);
  const withSeed = exists(o.seed);
  if (o.seedOnly && !withSeed) fail([`no seed at ${o.seed}`]);
  if (withSeed) {
    const { problems, skills } = checkSeed(o, cat);
    if (problems.length) fail(problems);
    if (o.seedOnly) {
      process.stdout.write(`claude plugins: seed ok (${cat.plugins.length} plugins, ${skills} skills @ ${pins7(cat)}; every licence Apache-2.0 or MIT)\n`);
      return;
    }
    // the image's ENV (the Dockerfile sets it after the seed step)
    const env = [];
    const seedVar = process.env.CLAUDE_CODE_PLUGIN_SEED_DIR;
    if (!seedVar || path.resolve(seedVar) !== o.seed) env.push(`CLAUDE_CODE_PLUGIN_SEED_DIR is ${JSON.stringify(seedVar || '')}, not ${o.seed} (the image's ENV)`);
    const auto = process.env.CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL;
    if (auto !== '1') env.push(`CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL is ${JSON.stringify(auto || '')}, not 1 (the image's ENV)`);
    if (env.length) fail(env);
  } else {
    const skelFile = path.join(o.skel, '.claude', 'plugins', 'known_marketplaces.json');
    if (exists(skelFile)) fail([`${skelFile}: a skeleton registry without a seed (${o.seed} is missing)`]);
  }
  process.stdout.write(`${await checkSession(o, cat, withSeed)}\n`);
}

if (require.main === module) main().catch((err) => fail(err instanceof Failed ? err.problems : [`unexpected: ${(err && err.message) || err}`]));
else module.exports = { licenceOf, licenceOfText, isLicenceFile, isLicencePath, CANONICAL };
