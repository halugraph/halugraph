/**
 * The App node (`nodes/output.yaml`, spec §3.4) tells the compiler how the app presents itself when shared:
 * page metadata, Open Graph / Twitter card tags, icons and a preview picture, with absolute URLs from the App's
 * `url` input, else an address the action names, else the project's publish URL (`hosted.publishUrl` of the
 * project info, where the user may publish), else relative URLs and one info problem per project. The pictures come
 * from the shipped helper `tools/cmd/halugraph-picture.mjs` (halugraph-picture.test.ts), run with `node` after a
 * good build (process/compile.md Step 11) — never from a tool the agent would have to install or ask for.
 * The texts name contract fields, commands and files that must exist; every command they give is pre-approved.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNodeTypeYaml } from '../src/shared/yaml';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const OUTPUT = read(HERE, 'project', 'nodes', 'output.yaml');
const COMPILE_MD = read(HERE, 'project', 'process', 'compile.md');
const VITE_README = read(HERE, 'project', 'process', 'templates', 'vite-app', 'README.md');
const INDEX_HTML = read(HERE, 'project', 'process', 'templates', 'vite-app', 'index.html');
const STYLE_CSS = read(HERE, 'project', 'process', 'templates', 'vite-app', 'src', 'style.css');
const CLIENT_DOC = read(HERE, 'project', 'tools', 'doc', 'halugraph-client.md');
const SETTINGS = JSON.parse(read(HERE, 'project', '_claude', 'settings.json')) as { permissions: { allow: string[] } };
const SPEC = read(ROOT, 'docs', 'spec.md');
const TYPES = read(ROOT, 'src', 'shared', 'types.ts');
const USER_DOC = read(ROOT, 'docs', 'user', 'compiling-and-preview.md');
const AGENTS_MD = read(HERE, 'project', 'AGENTS.md');
const DOCKERFILE = read(ROOT, 'deploy', 'workspace', 'Dockerfile');
const VERSIONS_ENV = read(ROOT, 'deploy', 'workspace', 'versions.env');

/** The text from `start` up to (not including) `end`. */
function between(text: string, start: string, end: string): string {
  const i = text.indexOf(start);
  expect(i, start).toBeGreaterThanOrEqual(0);
  const j = text.indexOf(end, i + start.length);
  return text.slice(i, j < 0 ? undefined : j);
}
const flat = (s: string) => s.replace(/\s+/g, ' ');
/** A user-doc section: from its heading to the next heading of the same level. */
const section = (text: string, heading: string) => between(text, heading, '\n## ');
/** AGENTS.md's browser rule (§8): the paragraph that starts with **Browsers.** */
const browsersRule = () => between(between(AGENTS_MD, '## 8. Tools', '\n## 9.'), '**Browsers.**', '\n\n');

describe('the App node: sharing metadata and social previews', () => {
  const parsed = parseNodeTypeYaml(OUTPUT, 'output');
  const def = parsed.value!;
  const approach = flat(def.approach!);
  const sharing = flat(between(def.approach!, 'Sharing —', 'Search engines —'));

  it('parses cleanly and keeps its ports, plus url and description', () => {
    expect(parsed.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect((def.inputs ?? []).map((p) => p.name)).toEqual(['content', 'title', 'style', 'url', 'description']);
    for (const p of def.inputs ?? []) expect(p.description?.trim(), p.name).toBeTruthy();
    expect(def.outputs).toEqual([]);
    // a sketch on the App node stays a design reference by default (spec §12)
    expect(def.attachments?.role).toBe('reference');
  });

  it('asks for static tags in index.html: description, canonical, Open Graph (property=), Twitter (name=), icons', () => {
    const text = `${def.function}\n${def.approach}\n${def.deliverables}`;
    for (const tag of ['og:title', 'og:description', 'og:url', 'og:image', 'og:type', 'og:site_name', 'twitter:card', 'summary_large_image', 'rel="canonical"', 'name="description"', 'theme-color', 'apple-touch-icon', 'icon.svg']) {
      expect(text, tag).toContain(tag);
    }
    expect(sharing).toMatch(/<meta property="og:…">/);
    expect(sharing).toMatch(/<meta name="twitter:…">/);
    expect(sharing).toMatch(/`og:site_name` and `og:title` = the app's name/);
    expect(sharing).toMatch(/do(es)? not run JavaScript/i);
    expect(sharing).toMatch(/1200 × 630/);
    expect(def.deliverables).toContain('og-image.png');
  });

  it('takes every picture with the shipped helper run by `node` — no tool to install, probe or ask for', () => {
    expect(sharing).toContain('node tools/cmd/halugraph-picture.mjs app <id>');
    expect(sharing).toMatch(/`… icon <id>`|node tools\/cmd\/halugraph-picture\.mjs icon <id>/);
    expect(sharing).toMatch(/process\/compile\.md Step 11/);
    for (const banned of [/rsvg-convert/i, /ImageMagick|\bmagick\b|\bconvert\b/, /http\.server/, /command -v/, /\bsleep\b/, /\bkill\b/, /4173/, /playwright screenshot/, /in the background/]) {
      expect(sharing, String(banned)).not.toMatch(banned);
    }
    expect(sharing).toMatch(/Never install tools and never ask for permission for this: skip it instead\./);
  });

  it('without a picture: no picture tags, `twitter:card` = `summary`, no touch icon — icon.svg (written as text) always stays', () => {
    expect(sharing).toMatch(/`public\/icon\.svg`, always: write it as text/);
    expect(sharing).toMatch(/Without one: none of these, and `twitter:card` = `summary`/);
    expect(sharing).toMatch(/touch icon only when its file is there/);
  });

  it('retakes the picture only when the page changed; else keeps the seeded file (the repository does not grow per compile)', () => {
    expect(sharing).toMatch(/only when its source changed \(the page: this node or a node wired into `content` was regenerated; icon\.svg\)/);
    expect(sharing).toMatch(/else keep the seeded files/);
  });

  it('looks at the screenshot and drops a start overlay, an error banner or a blank page', () => {
    expect(sharing).toMatch(/open the PNG \(Read\)/);
    for (const want of ['start overlay', 'error banner', 'blank page', 'node tools/cmd/halugraph-picture.mjs remove <id>']) expect(sharing, want).toContain(want);
  });

  it('an embedded picture is used as it is: its path, its real size and MIME type, no conversion', () => {
    expect(sharing).toMatch(/`og:image` = `assets\/<nodeId>\/<file name>`/);
    expect(sharing).toMatch(/the attachment's `width`, `height` and `mime`; no conversion/);
  });

  it('the address: the url input, else the action, else the publish URL (where the user may publish), else relative — always ending with /', () => {
    const a = between(def.approach!, '- The address', '- No address');
    const order = ['the `url` input', 'an address the action names', 'hosted.publishUrl', 'relative'].map((s) => flat(a).indexOf(s));
    for (const i of order) expect(i).toBeGreaterThanOrEqual(0);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(flat(a)).toMatch(/ends with `\/` \(add it\)/);
    expect(flat(a)).toMatch(/set on halugraph\.com where you may publish/);
    // the input beats the action, and a difference is reported
    expect(flat(a)).toMatch(/The input beats the action: when they differ, report a `contradiction`/);
  });

  it('no address: one mode-appropriate info problem per project, remembered in agents/memory.md, pointing at the url port', () => {
    const block = flat(between(def.approach!, '- No address', '- The `title` input'));
    expect(block).toMatch(/once per project/);
    expect(block).toContain('agents/memory.md');
    const cmd = /`(tools\/cmd\/halugraph-client error [^`]+)`/.exec(block)![1];
    expect(cmd).toContain('"No public address for the link preview: wire the app\'s public address into the App node\'s url input"');
    expect(cmd).not.toMatch(/publish/i); // only on halugraph.com:
    expect(block).toMatch(/when the project info has `hosted`, end the message with ", or publish the project on halugraph\.com"/);
    for (const flag of ['--severity info', '--code suggestion', '--graph <graph>', '--node <nodeId>', '--port url', '--side input', '--compile <id>']) expect(cmd, flag).toContain(flag);
    expect(cmd).not.toMatch(/--node <id>/);
  });

  it('`<id>` is always the compile id (as in compile.md): the node is `<nodeId>` — the seeded App node is called `app`, so `app <id>` must never read as the node', () => {
    expect(def.approach).toContain('src/nodes/<graph>/<nodeId>.ts');
    expect(def.approach).not.toMatch(/src\/nodes\/<graph>\/<id>\.ts|assets\/<id>\//);
  });

  it('url and description are build-time inputs: the module gives them empty handlers', () => {
    expect(approach).toMatch(/`url` and `description` are build-time inputs/);
    expect(approach).toMatch(/empty handlers/);
  });

  it('asks for search-engine content that never flickers: static, outside #app, styled from <head>, js class first', () => {
    const a = def.approach!;
    for (const want of ['hlg-seo', 'hlg-js', '#app', 'application/ld+json', 'WebApplication', '<h1>', 'lang']) expect(a, want).toContain(want);
    expect(a).toMatch(/never (removes|re-renders|hides)/);
    expect(a).toMatch(/first paint/);
    expect(def.deliverables).toMatch(/hlg-seo/);
  });

  it('a seeded app made before the hlg-js script gets it, with the CSS rule the vite-app README quotes', () => {
    expect(approach).toMatch(/A seeded app made before this lacks both: add the script right after `<meta charset>` and the `\.hlg-js \.hlg-seo` rule of `process\/templates\/vite-app\/README\.md` to `src\/style\.css`/);
  });

  it('the vite-app template ships the no-flicker skeleton: js class right after the charset, the SEO header outside #app', () => {
    const head = INDEX_HTML.slice(INDEX_HTML.indexOf('<head>'), INDEX_HTML.indexOf('</head>'));
    // the inline classic script runs before anything can paint: right after <meta charset>, before every other tag
    const firstTags = [...head.matchAll(/<(meta|script|title|link)\b[^>]*>/g)].map((m) => m[0]);
    expect(firstTags[0]).toMatch(/<meta charset/i);
    expect(firstTags[1]).toBe('<script>');
    expect(head).toContain("<script>document.documentElement.classList.add('hlg-js')</script>");
    // the static SEO header sits before and outside the mount point, with the page's one <h1>
    const body = INDEX_HTML.slice(INDEX_HTML.indexOf('<body>'));
    const header = /<header class="hlg-seo">([\s\S]*?)<\/header>/.exec(body);
    expect(header).not.toBeNull();
    expect(header![1].match(/<h1>/g)).toHaveLength(1);
    expect(body.indexOf('<header class="hlg-seo">')).toBeLessThan(body.indexOf('<div id="app"></div>'));
    // visually hidden (not display:none) once JS runs, from the bundled stylesheet; readable without JS
    const hidden = /\.hlg-js \.hlg-seo \{([^}]*)\}/.exec(STYLE_CSS);
    expect(hidden).not.toBeNull();
    expect(hidden![1]).toMatch(/clip/);
    expect(hidden![1]).not.toMatch(/display:\s*none|visibility:\s*hidden/);
  });

  it('the vite-app README quotes the script and the CSS rule exactly as the template has them (for seeded apps)', () => {
    const part = between(VITE_README, '## Link previews and search engines', '\n## ');
    const rule = /\.hlg-js \.hlg-seo \{[^}]*\}/.exec(STYLE_CSS)![0];
    expect(part).toContain(rule);
    expect(part).toContain("<script>document.documentElement.classList.add('hlg-js')</script>");
    expect(part).toContain('<meta charset');
  });

  it('the publish URL it names is a field of HostedInfo (additive, optional, set when the user may publish)', () => {
    const hosted = /export interface HostedInfo \{([\s\S]*?)\n\}/.exec(TYPES)![1];
    expect(hosted).toMatch(/\n\s*publishUrl\?: string;/);
    expect(flat(hosted)).toMatch(/Set when the user may publish there \(spec §13\.13/);
  });

  it("the client reference's info example shows a hosted project with hosted.publishUrl", () => {
    const info = between(CLIENT_DOC, '### `info` / `project` — project info', '### `ping`');
    const blocks = [...info.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]) as { hosted?: { publishUrl?: string; publicUrl?: string } });
    const hosted = blocks.find((b) => b.hosted);
    expect(hosted?.hosted?.publishUrl).toMatch(/^https:\/\/.+\/$/);
    expect(hosted?.hosted?.publicUrl).toMatch(/^https:\/\/.+\/$/);
  });

  it('spec §3.4 lists the five inputs and the helper; compile.md writes the tags in Step 7 and takes the pictures in Step 11', () => {
    const row = SPEC.split('\n').find((l) => l.startsWith('| `output` | The application.'))!;
    for (const p of ['content', 'title', 'style', 'url', 'description']) expect(row, p).toContain(`\`${p}\``);
    expect(row).toContain('tools/cmd/halugraph-picture.mjs');
    expect(row).toMatch(/`HostedInfo\.publishUrl` where the user may publish, §13\.13/);
    const step7 = between(COMPILE_MD, '### Step 7', '### Step 8');
    expect(flat(step7)).toMatch(/`index\.html`: `<title>`, the App node's sharing tags and `public\/icon\.svg`/);
    expect(step7).not.toContain('og-image.png'); // no picture before a build exists
  });
});

describe('process/compile.md: the App picture after a good build, and absolute sharing URLs', () => {
  const step11 = flat(between(COMPILE_MD, '### Step 11', '### Step 12'));

  it('Step 11 takes the pictures after a good build, then builds again and judges build.log again', () => {
    expect(step11).toMatch(/\*\*App picture\*\* \(after a good build\)/);
    expect(step11).toContain('node tools/cmd/halugraph-picture.mjs app <id>');
    expect(step11).toContain('nodes/output.yaml');
    expect(step11).toMatch(/then run the build of Step 9 again \(the build command alone, no update\) and judge `build\.log` again/);
    expect(step11.indexOf('**App picture**')).toBeLessThan(step11.indexOf('Every `src`/`href`'));
  });

  it('Step 11 keeps every src/href relative except the canonical link (the og: / twitter: URLs are content=, absolute on purpose)', () => {
    expect(step11).toMatch(/Every `src`\/`href` in it is relative \(`\.\/assets\/…`\) — except `<link rel="canonical">`/);
    expect(step11).toMatch(/`og:` \/ `twitter:` .*absolute/);
  });

  it('Step 7 gives a seeded app the hlg-js script and the .hlg-js .hlg-seo rule when it lacks them', () => {
    const step7 = flat(between(COMPILE_MD, '### Step 7', '### Step 8'));
    expect(step7).toMatch(/hlg-js/);
    expect(step7).toMatch(/\.hlg-js \.hlg-seo/);
    expect(step7).toContain('process/templates/vite-app/README.md');
  });
});

describe('every command the App node and compile.md give is pre-approved (.claude/settings.json) — a local Claude Code never stalls on a prompt', () => {
  const rules = SETTINGS.permissions.allow.filter((r) => r.startsWith('Bash(')).map((r) => r.slice(5, -1));
  const matches = (cmd: string) =>
    rules.some((rule) => new RegExp(`^${rule.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's').test(cmd));
  /** A shell line → its simple commands (split at |, &&, ||, ; outside quotes). */
  const parts = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let quote: string | null = null;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        if (c === quote) quote = null;
        cur += c;
      } else if (c === "'" || c === '"') {
        quote = c;
        cur += c;
      } else if (c === '|' || c === ';' || (c === '&' && line[i + 1] === '&')) {
        if (line[i + 1] === c) i++;
        out.push(cur.trim());
        cur = '';
      } else cur += c;
    }
    out.push(cur.trim());
    return out.filter(Boolean);
  };
  const COMMAND = /^(node|npm|npx|tools\/cmd\/|\.\/tools\/|python3?|playwright|rsvg-convert|magick|convert|sleep|kill|command|cp|mkdir|ls|grep|tail|head|cat|diff|find|rm|mv|curl|wget|git|chmod|tee) /;
  const commands = (text: string): string[] => {
    const out: string[] = [];
    for (const block of text.matchAll(/```bash\n([\s\S]*?)```/g)) out.push(...block[1].split('\n').map((l) => l.replace(/\s+#.*$/, '').trim()).filter((l) => l && !l.startsWith('#')));
    // inline spans may wrap (YAML block text, markdown paragraphs)
    for (const span of text.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`]+)`/g)) if (COMMAND.test(flat(span[1]))) out.push(flat(span[1]));
    return out;
  };

  it('the matcher works like Claude Code’s prefix rules', () => {
    expect(matches('node tools/cmd/halugraph-picture.mjs app 1')).toBe(true);
    expect(matches('playwright screenshot x y')).toBe(false);
    expect(matches('python3 -m http.server 4173')).toBe(false);
    expect(matches('ls')).toBe(true);
    expect(parts(`a 'x | y' | node -e "1 || 2" && tee f`)).toEqual([`a 'x | y'`, `node -e "1 || 2"`, 'tee f']);
  });

  it.each([
    ['nodes/output.yaml (approach)', parseNodeTypeYaml(OUTPUT, 'output').value!.approach!],
    ['process/compile.md', COMPILE_MD],
    ['tools/doc/halugraph-picture.md', read(HERE, 'project', 'tools', 'doc', 'halugraph-picture.md')],
  ])('%s', (_name, text) => {
    const found = commands(text);
    expect(found.length).toBeGreaterThan(0);
    const unapproved = found.flatMap((line) => parts(line).filter((p) => !matches(p)).map((p) => `${p}   (in: ${line.slice(0, 80)})`));
    expect(unapproved).toEqual([]);
  });

  it('AGENTS.md §8 Browsers: every check and install it names is pre-approved; what it marks optional is not (Claude Code would ask)', () => {
    const rule = flat(browsersRule());
    const at = rule.indexOf('optional (not pre-approved)');
    expect(at, rule).toBeGreaterThan(0);
    const spans = (s: string) => [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const approved = spans(rule.slice(0, at));
    const optional = spans(rule.slice(at));
    expect(approved).toEqual([
      'command -v playwright chromium',
      'ls "$PLAYWRIGHT_BROWSERS_PATH"',
      'node tools/cmd/halugraph-picture.mjs',
      'npm install --save-dev "@playwright/test@$HALUGRAPH_PLAYWRIGHT_VERSION"',
    ]);
    for (const cmd of approved) expect(matches(cmd), cmd).toBe(true);
    expect(optional).toEqual(['playwright screenshot …', 'chromium --headless …']);
    for (const cmd of optional) expect(matches(cmd), cmd).toBe(false);
  });

  it('settings.json pre-approves no screenshot server or image tool of its own (node covers the helper), and spec §2 says so', () => {
    for (const rule of SETTINGS.permissions.allow) expect(rule, rule).not.toMatch(/playwright|http\.server|rsvg|magick|convert|sleep|kill|python3? -m/);
    expect(SETTINGS.permissions.allow).toContain('Bash(node *)');
    const s2 = flat(between(SPEC, 'The seeded `.claude/settings.json` pre-approves', '*(M3)* It allows `Read(assets/**)`'));
    expect(s2).toMatch(/the App node's picture helper runs as `node tools\/cmd\/halugraph-picture\.mjs`/);
    expect(s2).not.toMatch(/Bash\(playwright|http\.server/);
  });
});

describe('the user documentation (docs/user/compiling-and-preview.md)', () => {
  const part = flat(section(USER_DOC, '## Link previews, search engines and icons'));

  it('says where the address comes from on halugraph.com (Publish), and how pictures are made (or not)', () => {
    expect(part).toMatch(/on halugraph\.com the agent uses the address \*\*Publish\*\* puts the app at \(\[Publishing\]\(cloud\.md#publishing\)\)/);
    expect(part).toMatch(/Playwright/);
    expect(part).not.toMatch(/a card in the app's colours/);
  });

  it('tells how an older project gets it: the node type, compile.md, the template files — and the new ports with +', () => {
    for (const f of ['nodes/output.yaml', 'process/compile.md', 'process/templates/vite-app/', 'tools/cmd/halugraph-picture.mjs']) expect(part, f).toContain(f);
    expect(part).toMatch(/\*\*\+\*\*/);
    expect(part).toMatch(/`url` and `description`/);
  });

  it('the file tree lists the pictures and icons', () => {
    const tree = between(USER_DOC, '## Where everything goes', '\n## ');
    for (const f of ['public/og-image.png', 'public/icon.svg', 'public/apple-touch-icon.png']) expect(tree, f).toContain(f);
  });
});

describe('AGENTS.md §8 Browsers: look before saying there is no browser (an agent on halugraph.com once did; spec §13.4)', () => {
  // read in each test (a missing paragraph fails the tests, not the file)
  const text = () => flat(browsersRule());

  it('is short (2–4 lines) and sits in §8 Tools', () => {
    const rule = browsersRule();
    const lines = rule.trimEnd().split('\n');
    expect(lines.length, rule).toBeGreaterThanOrEqual(2);
    expect(lines.length, rule).toBeLessThanOrEqual(4);
    for (const l of lines) expect(l.length, l).toBeLessThanOrEqual(120);
  });

  it('says where to look first: the playwright command on the PATH and $PLAYWRIGHT_BROWSERS_PATH (not ~/.cache/ms-playwright, not which chromium)', () => {
    expect(text()).toMatch(/^\*\*Browsers\.\*\* Before saying there is none, run `command -v playwright chromium` and `ls "\$PLAYWRIGHT_BROWSERS_PATH"`\./);
    expect(text()).not.toMatch(/\.cache\/ms-playwright|\bwhich\b/);
  });

  it('names what halugraph.com has — the image\'s Playwright version (versions.env) with its three browsers — and how to use it', () => {
    const pin = /^PLAYWRIGHT_VERSION=(\d+)\.(\d+)\.\d+$/m.exec(VERSIONS_ENV);
    expect(pin, 'versions.env pins PLAYWRIGHT_VERSION').not.toBeNull();
    expect(text()).toContain(`halugraph.com has Playwright ${pin![1]}.${pin![2]} with Chromium, Firefox and WebKit`);
    // what the rule relies on is in the image: the environment and the wrappers on the PATH
    expect(DOCKERFILE).toMatch(/ENV PLAYWRIGHT_BROWSERS_PATH=\/opt\/ms-playwright/);
    expect(DOCKERFILE).toContain('HALUGRAPH_PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}');
    for (const b of ['chromium', 'firefox']) expect(DOCKERFILE).toContain(`/usr/local/bin/${b}`);
    expect(text()).toMatch(/`node tools\/cmd\/halugraph-picture\.mjs` \(App picture\)/);
    expect(text()).toMatch(/"@playwright\/test@\$HALUGRAPH_PLAYWRIGHT_VERSION"` in an app folder/);
  });

  it('never installs browsers or another Playwright version', () => {
    expect(text()).toMatch(/Never install browsers or another Playwright version\.$/);
    expect(text()).not.toMatch(/playwright install|npx playwright|apt(-get)? install/);
  });
});

// (spec §13.13 App storage of published projects) one user's published projects share one origin, so the app's storage
// name carries the project too: `hlgapp:<project>/<graph>:` never meets another project's keys
describe('the app name is <project>/<graph> (its storage namespace; spec §13.13 App storage)', () => {
  const MAIN_TS = read(HERE, 'project', 'process', 'templates', 'vite-app', 'src', 'main.ts');
  const step7 = flat(between(COMPILE_MD, '### Step 7', '### Step 8'));

  it('compile.md Step 7 item 4 names the app `<project>/<graph>`, says what <project> is and why', () => {
    expect(step7).toContain('the app `name`: `<project>/<graph>`');
    expect(step7).toContain('`<project>` is the name of the project folder');
    expect(step7).toContain('`basename "$PWD"`');
    expect(step7).toMatch(/published side by side/);
  });

  it("the template's main.ts says the same where the agent edits it", () => {
    const head = flat(MAIN_TS.slice(0, MAIN_TS.indexOf('*/')));
    expect(head).toContain('the app `name` → `<project>/<graph>`');
    expect(head).toMatch(/namespaces localStorage keys/);
  });

  it("the vite-app README's createApp row and the spec (§3.4, the app's file tree, §13.13) agree", () => {
    expect(flat(VITE_README)).toContain('`name`: `<project>/<graph>`');
    const row = SPEC.split('\n').find((l) => l.startsWith('| `output` | The application.'))!;
    expect(row).toContain('`<project>/<graph>`');
    expect(SPEC).toMatch(/src\/main\.ts {2,}bootstraps the entry graph, mounts the Output node, names the app `<project>\/<graph>`/);
    expect(flat(between(SPEC, '**App storage of published projects.**', '\n\n'))).toContain('`<project>/<graph>`');
  });
});
