/**
 * Spec §13.14: the contract module of halugraph.com's public pages — texts, robots.txt (and an RFC 9309 evaluator for
 * doctor), sitemap.xml, JSON-LD, the share tags and the og picture's content-addressed path. Pure: no I/O.
 */
import fs from 'node:fs';
import path from 'node:path';
import { cpuMs, makeRng } from '../../shared/testHelpers';
import {
  downloadsDataBlock,
  escapeXml,
  jsonLd,
  LANDING_TEXT,
  landingHowText,
  NOINDEX,
  OG_IMAGE_ALT,
  OG_MAX_BYTES,
  OG_PATH_RE,
  OG_SIZES,
  OG_WARN_BYTES,
  ogImagePath,
  PREVIEW_ROBOTS_TXT,
  robotsSitemaps,
  robotsTxt,
  robotsVerdict,
  scriptSafeJson,
  shareTags,
  signupMeta,
  SITE_DESCRIPTION,
  SITE_NAME,
  SITE_TITLE,
  sitemapXml,
  THEME_COLORS,
} from './site';

const P = 'https://halugraph.com';
const DEV = 'http://hlg.localhost:4321';
const H = '0123456789abcdef';
const H2 = 'fedcba9876543210';
const OG = `${P}/_/og/editor-${H}.png`;

const TITLE = 'halugraph — patch nodes, let an AI agent be the compiler';
const DESCRIPTION =
  'A node editor for apps: wire nodes, describe each in plain words, and an AI coding agent turns the graph into a working web app.';
const ALT =
  "The halugraph editor: the conversation with the agent on the left, nodes wired together on a dark canvas, and the Inspector on the right with the selected node's action in plain words.";
/** The same texts as they appear inside an HTML attribute (escapeHtml). */
const ALT_ATTR = ALT.replace("'", '&#39;');

/** The agents doctor's `e2e-public` evaluates robots.txt for (spec §13.14 doctor). */
const DOCTOR_AGENTS = ['*', 'Googlebot', 'Twitterbot', 'LinkedInBot', 'Slackbot-LinkExpanding', 'facebookexternalhit', 'Discordbot'];

/**
 * What Cloudflare's managed robots.txt puts in front of the origin's file (its `User-agent: *` group allows `/`, then
 * groups that keep AI crawlers out), as served in 2025–2026.
 */
const CLOUDFLARE_MANAGED = `# As a condition of accessing this website, you agree to abide by the following
# content signals:
# (a)  If a content-signal = yes, you may collect content for the corresponding use.
User-Agent: *
Content-signal: search=yes,ai-train=no
Allow: /

User-agent: Amazonbot
Disallow: /

User-agent: Applebot-Extended
Disallow: /

User-agent: Bytespider
Disallow: /

User-agent: CCBot
Disallow: /

User-agent: ClaudeBot
Disallow: /

User-agent: Google-Extended
Disallow: /

User-agent: GPTBot
Disallow: /

User-agent: meta-externalagent
Disallow: /

# END Cloudflare Managed Content

`;

const repoFile = (...p: string[]) => fs.readFileSync(path.join(__dirname, '..', '..', '..', ...p), 'utf8');

describe('the texts and constants (spec §13.14 Texts)', () => {
  it('are exactly the approved ones', () => {
    expect(SITE_NAME).toBe('halugraph');
    expect(SITE_TITLE).toBe(TITLE);
    expect(SITE_DESCRIPTION).toBe(DESCRIPTION);
    expect(OG_IMAGE_ALT).toBe(ALT);
    expect(NOINDEX).toBe('noindex, nofollow');
    expect(THEME_COLORS).toEqual({ dark: '#1e1e1e', light: '#fafafa' });
  });

  it('the title fits a search result (≤ 60 characters: 56) and so does the description (≤ 155: 128)', () => {
    expect([...SITE_TITLE].length).toBe(56);
    expect([...SITE_TITLE].length).toBeLessThanOrEqual(60);
    expect([...SITE_DESCRIPTION].length).toBe(128);
    expect([...SITE_DESCRIPTION].length).toBeLessThanOrEqual(155);
  });

  it('the picture sizes, caps and the WhatsApp warning', () => {
    expect(OG_SIZES).toEqual({ x1: [1200, 630], x2: [2400, 1260] });
    expect(OG_MAX_BYTES).toEqual({ x1: 4 * 1024 * 1024, x2: 8 * 1024 * 1024 });
    expect(OG_WARN_BYTES).toBe(300_000);
    // 2× is exactly twice 1× in both directions, and keeps the 1.91:1 card ratio
    expect(OG_SIZES.x2).toEqual(OG_SIZES.x1.map((n) => n * 2));
  });

  it('the theme colours are the plain pages\' --bg tokens (dark, then light)', () => {
    const pages = repoFile('src', 'cloud', 'gateway', 'pages.ts');
    expect(pages).toContain(`:root { color-scheme: dark light; --bg: ${THEME_COLORS.dark};`);
    expect(pages).toContain(`@media (prefers-color-scheme: light) { :root { --bg: ${THEME_COLORS.light};`);
  });

  it('nothing shared by both modes says "GitHub"', () => {
    for (const s of [SITE_NAME, SITE_TITLE, SITE_DESCRIPTION, OG_IMAGE_ALT]) expect(s).not.toMatch(/github/i);
  });
});

describe('LANDING_TEXT (spec §13.14 Texts)', () => {
  const shared = {
    lede: 'halugraph is a node editor for apps. Wire nodes on a canvas and say in plain words what each one does; an AI coding agent — Claude Code, Codex or OpenCode — writes the code, builds the app and shows it in the Preview.',
    signInNote: 'For invited users only.',
    howTitle: 'How it works',
    how: [
      { term: 'Patch.', text: 'Drop nodes from the Library — buttons, sliders, sound, canvases, shaders — and wire them together.' },
      { term: 'Describe.', text: 'Say in plain words what each node does, and attach a sketch, a screenshot or a sound where a picture says more.' },
      { term: 'Compile.', text: 'Your agent writes the code and builds the app; the Preview shows it at once.' },
    ],
    workspaceTitle: 'Your own workspace',
    notice:
      "Your projects live in an isolated workspace; the host's operator (root) can technically read every workspace's data, including the agents' credentials. halugraph.com keeps no backups — Push or Download .zip is your backup.",
  };

  it('(installers) the lede is spec §13.14\'s row word for word: it names OpenCode too', () => {
    const row = /^\| lede \| `([^`]+)` \| same \|$/m.exec(repoFile('docs', 'spec.md'));
    expect(row).not.toBeNull();
    expect(LANDING_TEXT.github.lede).toBe(row![1]);
    expect(LANDING_TEXT.password.lede).toBe(row![1]);
    expect(row![1]).toContain('— Claude Code, Codex or OpenCode —');
  });

  it('the footer notice is spec §13.14\'s row word for word: the owner\'s backups sentence (M7, zip)', () => {
    const spec = repoFile('docs', 'spec.md');
    const row = /^\| footer notice \| `([^`]+)` \| same \|$/m.exec(spec);
    expect(row).not.toBeNull();
    expect(LANDING_TEXT.github.notice).toBe(row![1]);
    expect(LANDING_TEXT.password.notice).toBe(row![1]);
    expect(row![1].endsWith('halugraph.com keeps no backups — Push or Download .zip is your backup.')).toBe(true);
  });

  it('auth: github', () => {
    expect(LANDING_TEXT.github).toEqual({
      ...shared,
      signIn: 'Sign in with GitHub',
      workspace:
        'Each invited account gets a private workspace in the cloud: your projects, terminals, Claude Code and Codex, and browsers to test with. Push sends a project to your own GitHub repository.',
    });
  });

  it('auth: password, which never says "GitHub"', () => {
    expect(LANDING_TEXT.password).toEqual({
      ...shared,
      signIn: 'Sign in',
      workspace:
        'Each account gets a private workspace in the cloud: your projects, terminals, Claude Code and Codex, and browsers to test with. Push sends a project to a git repository of yours.',
    });
    expect(JSON.stringify(LANDING_TEXT.password)).not.toMatch(/github/i);
  });

  it('"how 3" is the owner\'s shortened text: previews are owner-only, so no phone; Publish only where the site publishes', () => {
    for (const mode of ['github', 'password'] as const) {
      const how3 = LANDING_TEXT[mode].how[2];
      expect(`${how3.term} ${how3.text}`).toBe('Compile. Your agent writes the code and builds the app; the Preview shows it at once.');
      expect(JSON.stringify(LANDING_TEXT[mode])).not.toMatch(/phone|Publish/);
    }
    // (spec §13.14 Texts: once Publish ships, "how 3" appends the clause — only where the site has a publish domain)
    expect(landingHowText(LANDING_TEXT.github.how[2].text, true)).toBe('Your agent writes the code and builds the app; the Preview shows it at once, and Publish puts it online for everyone.');
    expect(landingHowText(LANDING_TEXT.github.how[2].text, false)).toBe(LANDING_TEXT.github.how[2].text);
    expect(landingHowText(LANDING_TEXT.github.how[0].text, true)).toBe(LANDING_TEXT.github.how[0].text);
  });

  it('no heading text but the h1 (SITE_TITLE) contains "halugraph" (the e2e tests find the page by it)', () => {
    expect(SITE_TITLE).toMatch(/halugraph/);
    for (const mode of ['github', 'password'] as const) {
      expect(LANDING_TEXT[mode].howTitle).not.toMatch(/halugraph/i);
      expect(LANDING_TEXT[mode].workspaceTitle).not.toMatch(/halugraph/i);
    }
  });

  it('is plain text (the page escapes it): no markup, no entity, no line break', () => {
    const strings = (v: unknown): string[] =>
      typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : typeof v === 'object' && v ? Object.values(v).flatMap(strings) : [];
    const all = strings(LANDING_TEXT);
    expect(all.length).toBe(2 * 13);
    for (const s of all) {
      expect(s).not.toMatch(/[<>&\n]/);
      expect(s.trim()).toBe(s);
      expect(s).not.toBe('');
    }
  });
});

describe('ogImagePath / OG_PATH_RE (spec §13.14 The editor screenshot)', () => {
  it('round-trip', () => {
    expect(ogImagePath(H)).toBe('/_/og/editor-0123456789abcdef.png');
    expect(OG_PATH_RE.exec(ogImagePath(H))?.[1]).toBe(H);
    const seed = 9309;
    const rng = makeRng(seed);
    for (let i = 0; i < 200; i++) {
      let h = '';
      for (let j = 0; j < 16; j++) h += '0123456789abcdef'[rng.int(16)];
      expect(OG_PATH_RE.exec(ogImagePath(h))?.[1], `seed ${seed}, step ${i}: ${h}`).toBe(h);
    }
  });

  it('matches nothing else', () => {
    for (const p of [
      `/_/og/editor-${H.toUpperCase()}.png`,
      `/_/og/editor-0123456789ABCDEF.png`,
      `/_/og/editor-${H.slice(1)}.png`,
      `/_/og/editor-${H}0.png`,
      `/_/og/editor-${H}.png.map`,
      `/_/og/editor-${H}.PNG`,
      `/_/og/editor-${H}.png/`,
      `/_/og/editor-${H}.png?x=1`,
      `/_/og/editor-${H}.png\n`,
      `/_/og/editor-${H}png`,
      `/_/og/editor@2x-${H}.png`,
      `/_/og/editor-../${H}.png`,
      `/_/og/editor-../x.png`,
      `/_/og/../og/editor-${H}.png`,
      `//_/og/editor-${H}.png`,
      `/_/og/editor-.png`,
      `/_/og/`,
      `/_/og`,
      `/_/OG/editor-${H}.png`,
      `/_/og/editor-${H.slice(0, 15)}g.png`,
      ` /_/og/editor-${H}.png`,
      `${P}/_/og/editor-${H}.png`,
      '',
    ]) {
      expect(OG_PATH_RE.test(p), p).toBe(false);
    }
  });

  it('the pattern is stateless (no g / y flag) and anchored', () => {
    expect(OG_PATH_RE.flags).toBe('');
    expect(OG_PATH_RE.source.startsWith('^')).toBe(true);
    expect(OG_PATH_RE.source.endsWith('$')).toBe(true);
    // the same answer every time
    for (let i = 0; i < 3; i++) expect(OG_PATH_RE.test(ogImagePath(H))).toBe(true);
  });

  it('refuses a name that is not 16 lower-case hex digits (it never builds a path the route would not serve)', () => {
    for (const bad of ['', H.toUpperCase(), H.slice(1), `${H}0`, '../../etc/passwd', `${H.slice(0, 15)}g`, `${H}\n`, ' '.repeat(16)]) {
      expect(() => ogImagePath(bad), JSON.stringify(bad)).toThrow(/16/);
    }
  });
});

describe('robotsTxt (spec §13.14 robots.txt and sitemap.xml)', () => {
  const GITHUB = `# halugraph: the landing page and its picture are public; everything else needs a sign-in.
User-agent: *
Allow: /_/og/
Disallow: /_/

Sitemap: https://halugraph.com/sitemap.xml
`;
  const PASSWORD = `# halugraph: the landing page and its picture are public; everything else needs a sign-in.
User-agent: *
Allow: /_/og/
Allow: /_/signin
Disallow: /_/

Sitemap: https://halugraph.com/sitemap.xml
`;

  it('is exactly the spec\'s text in both modes (github by default)', () => {
    expect(robotsTxt({ publicUrl: P, auth: 'github' })).toBe(GITHUB);
    expect(robotsTxt({ publicUrl: P })).toBe(GITHUB);
    expect(robotsTxt({ publicUrl: P, auth: 'password' })).toBe(PASSWORD);
  });

  it('(sign-up) allows /_/signup too, only with passwords and signup:', () => {
    expect(robotsTxt({ publicUrl: P, auth: 'password', signup: true })).toBe(PASSWORD.replace('Allow: /_/signin\n', 'Allow: /_/signin\nAllow: /_/signup\n'));
    expect(robotsTxt({ publicUrl: P, auth: 'password', signup: false })).toBe(PASSWORD);
    expect(robotsTxt({ publicUrl: P, auth: 'github', signup: true })).toBe(GITHUB);
  });

  it('Allow: /_/og/ comes before Disallow: /_/ (first-match bots), and the sign-in page only with passwords', () => {
    for (const auth of ['github', 'password'] as const) {
      const lines = robotsTxt({ publicUrl: P, auth }).split('\n');
      expect(lines.indexOf('Allow: /_/og/')).toBeGreaterThan(-1);
      expect(lines.indexOf('Allow: /_/og/')).toBeLessThan(lines.indexOf('Disallow: /_/'));
      expect(lines).not.toContain('Disallow: /');
      if (auth === 'password') {
        expect(lines.indexOf('Allow: /_/signin')).toBe(lines.indexOf('Allow: /_/og/') + 1);
      } else {
        expect(robotsTxt({ publicUrl: P, auth })).not.toContain('signin');
      }
    }
  });

  it('the Sitemap line uses public_url: an http dev URL with a port, and never a double slash', () => {
    expect(robotsTxt({ publicUrl: DEV })).toContain('\nSitemap: http://hlg.localhost:4321/sitemap.xml\n');
    expect(robotsTxt({ publicUrl: `${P}/` })).toBe(GITHUB);
    expect(robotsSitemaps(robotsTxt({ publicUrl: DEV, auth: 'password' }))).toEqual(['http://hlg.localhost:4321/sitemap.xml']);
  });

  it('a line break in public_url cannot add a rule (defence in depth; the config only takes URLs)', () => {
    const t = robotsTxt({ publicUrl: 'https://x.test\nDisallow: /\r\nUser-agent: evil' });
    expect(t.split('\n')).toHaveLength(GITHUB.split('\n').length);
    expect(t.split('\n')).not.toContain('Disallow: /');
    expect(t).not.toMatch(/\r/);
    expect(robotsVerdict(t, 'Googlebot', '/')).toBe('allow');
  });

  it('means what the spec says, for every agent doctor checks', () => {
    for (const auth of ['github', 'password'] as const) {
      const t = robotsTxt({ publicUrl: P, auth });
      for (const agent of [...DOCTOR_AGENTS, 'GPTBot', 'some-new-bot']) {
        const v = (p: string) => robotsVerdict(t, agent, p);
        expect(v('/'), `${auth} ${agent}`).toBe('allow');
        expect(v(ogImagePath(H)), `${auth} ${agent}`).toBe('allow');
        expect(v(OG), `${auth} ${agent} (an absolute URL)`).toBe('allow');
        expect(v('/_/api/me'), `${auth} ${agent}`).toBe('disallow');
        expect(v('/_/auth/login?return=%2F'), `${auth} ${agent}`).toBe('disallow');
        expect(v('/_/dash/index.js'), `${auth} ${agent}`).toBe('disallow');
        expect(v('/_/health'), `${auth} ${agent}`).toBe('disallow');
        expect(v('/_/signin?return=%2Falice%2F'), `${auth} ${agent}`).toBe(auth === 'password' ? 'allow' : 'disallow');
        expect(v('/sitemap.xml'), `${auth} ${agent}`).toBe('allow');
        expect(v('/favicon.ico'), `${auth} ${agent}`).toBe('allow');
        expect(v('/robots.txt'), `${auth} ${agent}`).toBe('allow');
        // user paths are not listed: they answer a 302 to a disallowed URL, plus noindex
        expect(v('/alice/'), `${auth} ${agent}`).toBe('allow');
      }
      expect(robotsSitemaps(t)).toEqual([`${P}/sitemap.xml`]);
    }
  });

  it('PREVIEW_ROBOTS_TXT disallows everything for everyone (but robots.txt itself), also behind Cloudflare\'s managed groups', () => {
    // `Disallow: /` for parsers without wildcards; `Disallow: /*` (2 octets) outranks the `Allow: /` (1 octet) that
    // Cloudflare's managed robots.txt puts in front — a plain `Disallow: /` would tie with it, and Allow wins a tie
    expect(PREVIEW_ROBOTS_TXT).toBe('User-agent: *\nDisallow: /\nDisallow: /*\n');
    for (const [label, text] of [
      ['ours', PREVIEW_ROBOTS_TXT],
      ['behind Cloudflare', CLOUDFLARE_MANAGED + PREVIEW_ROBOTS_TXT],
    ] as const) {
      for (const agent of [...DOCTOR_AGENTS, 'GPTBot', 'some-new-bot']) {
        for (const p of ['/', '/x', '/index.html?x=1', '/preview/abc/', '/_/api/me', '/_/preview-auth?h=1']) {
          expect(robotsVerdict(text, agent, p), `${label} ${agent} ${p}`).toBe('disallow');
        }
        expect(robotsVerdict(text, agent, '/robots.txt'), `${label} ${agent}`).toBe('allow');
      }
      expect(robotsSitemaps(text)).toEqual([]);
    }
    // the reason for the second line: Cloudflare's Allow: / ties with Disallow: / alone, and Allow wins the tie
    expect(robotsVerdict(`${CLOUDFLARE_MANAGED}User-agent: *\nDisallow: /\n`, 'Twitterbot', '/')).toBe('allow');
  });

  it('spec §13.14 "Preview hosts" quotes PREVIEW_ROBOTS_TXT exactly, and no longer asks to keep managed robots.txt off', () => {
    const spec = repoFile('docs', 'spec.md');
    const at = spec.indexOf('\n#### Preview hosts\n');
    expect(at).toBeGreaterThan(0);
    const section = spec.slice(at, spec.indexOf('\n#### ', at + 1));
    const block = /^( *)```text\n([\s\S]*?)^\1```/m.exec(section);
    expect(block).not.toBeNull();
    expect(block![2].split('\n').map((l) => l.slice(block![1].length)).join('\n')).toBe(PREVIEW_ROBOTS_TXT);
    expect(spec).not.toMatch(/managed robots\.txt stays (\*\*)?off(\*\*)? in the preview zone/);
  });
});

describe('robotsVerdict (RFC 9309)', () => {
  // RFC 9309 §5.1 "Simple Example"
  const RFC_5_1 = `User-Agent: *
Disallow: *.gif$
Disallow: /example/
Allow: /publications/

User-Agent: foobot
Disallow:/
Allow:/example/page.html
Allow:/example/allowed.gif

User-Agent: barbot
User-Agent: bazbot
Disallow: /example/page.html

User-Agent: quxbot

EOF`;

  it('RFC 9309 §5.1: the * group, foobot, barbot / bazbot sharing a group, and quxbot\'s empty group', () => {
    const v = (agent: string, p: string) => robotsVerdict(RFC_5_1, agent, p);
    // every crawler without a group of its own: the * group
    expect(v('otherbot', '/')).toBe('allow');
    expect(v('otherbot', '/a.gif')).toBe('disallow');
    expect(v('otherbot', '/pics/a.gif')).toBe('disallow');
    expect(v('otherbot', '/a.gif?size=2')).toBe('allow'); // "$": the pattern ends the path
    expect(v('otherbot', '/a.gifx')).toBe('allow');
    expect(v('otherbot', '/example/')).toBe('disallow');
    expect(v('otherbot', '/example/page.html')).toBe('disallow');
    expect(v('otherbot', '/example')).toBe('allow');
    expect(v('otherbot', '/publications/')).toBe('allow');
    // foobot: only its own two pages
    expect(v('foobot', '/')).toBe('disallow');
    expect(v('foobot', '/example/page.html')).toBe('allow');
    expect(v('foobot', '/example/allowed.gif')).toBe('allow');
    expect(v('foobot', '/example/other.html')).toBe('disallow');
    expect(v('foobot', '/publications/')).toBe('disallow'); // the * group does not apply to foobot
    // barbot and bazbot share one group
    for (const agent of ['barbot', 'bazbot']) {
      expect(v(agent, '/example/page.html')).toBe('disallow');
      expect(v(agent, '/example/')).toBe('allow');
      expect(v(agent, '/a.gif')).toBe('allow');
      expect(v(agent, '/')).toBe('allow');
    }
    // quxbot: a group with no rules allows everything (and the * group does not apply)
    for (const p of ['/', '/example/', '/a.gif', '/example/page.html']) expect(v('quxbot', p)).toBe('allow');
  });

  it('RFC 9309 §5.1: a .gif under /publications/ is allowed (the longest match wins)', () => {
    // "/publications/" is 14 octets, "*.gif$" 6
    expect(robotsVerdict(RFC_5_1, 'otherbot', '/publications/a.gif')).toBe('allow');
  });

  it('RFC 9309 §5.2 "Longest Match": the longer Disallow wins inside an allowed folder', () => {
    const t = 'User-Agent: foobot\nAllow: /example/page/\nDisallow: /example/page/disallowed.gif\n';
    expect(robotsVerdict(t, 'foobot', '/example/page/')).toBe('allow');
    expect(robotsVerdict(t, 'foobot', '/example/page/x.html')).toBe('allow');
    expect(robotsVerdict(t, 'foobot', '/example/page/disallowed.gif')).toBe('disallow');
    expect(robotsVerdict(t, 'foobot', '/example/page/disallowed.gif?v=1')).toBe('disallow');
  });

  it('RFC 9309 §2.2.1: groups for the same agent merge', () => {
    const t = 'user-agent: ExampleBot\ndisallow: /foo\ndisallow: /bar\n\nuser-agent: ExampleBot\ndisallow: /baz\n';
    for (const p of ['/foo', '/bar', '/baz', '/baz/x']) expect(robotsVerdict(t, 'ExampleBot', p)).toBe('disallow');
    expect(robotsVerdict(t, 'ExampleBot', '/qux')).toBe('allow');
  });

  it('RFC 9309 §2.2.1: the * groups (merged) apply when no group names the agent; with no * group nothing applies', () => {
    const t = 'User-agent: *\nDisallow: /foo\n\nUser-agent: BazBot\nDisallow: /baz\n\nUser-agent: *\nDisallow: /bar\n';
    expect(robotsVerdict(t, 'BazBot', '/baz')).toBe('disallow');
    expect(robotsVerdict(t, 'BazBot', '/foo')).toBe('allow');
    expect(robotsVerdict(t, 'BazBot', '/bar')).toBe('allow');
    expect(robotsVerdict(t, 'OtherBot', '/foo')).toBe('disallow');
    expect(robotsVerdict(t, 'OtherBot', '/bar')).toBe('disallow');
    expect(robotsVerdict(t, 'OtherBot', '/baz')).toBe('allow');
    expect(robotsVerdict(t, '*', '/foo')).toBe('disallow');
    expect(robotsVerdict(t, '*', '/baz')).toBe('allow');
    const noStar = 'User-agent: BazBot\nDisallow: /\n';
    expect(robotsVerdict(noStar, 'OtherBot', '/')).toBe('allow');
    expect(robotsVerdict(noStar, '*', '/')).toBe('allow');
  });

  it('agent names match the product token case-insensitively (and a version after it is ignored)', () => {
    const t = 'User-agent: ExampleBot/3.1\nDisallow: /a\n\nUser-agent: twitterbot\nDisallow: /b\n\nUser-agent: *\nDisallow: /c\n';
    for (const agent of ['ExampleBot', 'examplebot', 'EXAMPLEBOT', 'ExampleBot/3.1']) {
      expect(robotsVerdict(t, agent, '/a'), agent).toBe('disallow');
      expect(robotsVerdict(t, agent, '/c'), agent).toBe('allow');
    }
    expect(robotsVerdict(t, 'Twitterbot', '/b')).toBe('disallow');
    expect(robotsVerdict(t, 'Twitterbot', '/c')).toBe('allow');
    // a different token, even a longer one sharing the start, is another agent
    expect(robotsVerdict(t, 'ExampleBot-Image', '/a')).toBe('allow');
    expect(robotsVerdict(t, 'ExampleBot-Image', '/c')).toBe('disallow');
    expect(robotsVerdict(t, 'Example', '/a')).toBe('allow');
    expect(robotsVerdict('User-agent: Slackbot\nDisallow: /\n', 'Slackbot-LinkExpanding', '/')).toBe('allow');
  });

  it('"*" and "$" in patterns; "$" only anchors at the end', () => {
    const v = (rule: string, p: string) => robotsVerdict(`User-agent: *\nDisallow: ${rule}\n`, 'x', p);
    expect(v('/*.php$', '/index.php')).toBe('disallow');
    expect(v('/*.php$', '/a/b/index.php')).toBe('disallow');
    expect(v('/*.php$', '/index.php?x=1')).toBe('allow');
    expect(v('/*.php$', '/index.php5')).toBe('allow');
    expect(v('/*.php', '/index.php?x=1')).toBe('disallow');
    expect(v('/fish*', '/fish')).toBe('disallow');
    expect(v('/fish*', '/fishheads/x')).toBe('disallow');
    expect(v('/fish*', '/Fish')).toBe('allow'); // matching is case-sensitive
    expect(v('/fish', '/fish.html')).toBe('disallow'); // a prefix
    expect(v('/fish$', '/fish')).toBe('disallow');
    expect(v('/fish$', '/fish/')).toBe('allow');
    expect(v('/*', '/')).toBe('disallow');
    expect(v('*', '/anything')).toBe('disallow');
    expect(v('/a**b', '/axxb')).toBe('disallow');
    expect(v('/a*b*c$', '/a-b-c')).toBe('disallow');
    expect(v('/a*b*c$', '/a-b-c-d')).toBe('allow');
    expect(v('/$', '/')).toBe('disallow');
    expect(v('/$', '/x')).toBe('allow');
    // "$" before the end is an ordinary character
    expect(v('/a$b', '/a$b')).toBe('disallow');
    expect(v('/a$b', '/ab')).toBe('allow');
    expect(v('/price$$', '/price$')).toBe('disallow');
    expect(v('/price$$', '/price$x')).toBe('allow');
  });

  it('the longest match wins (pattern length in octets), and Allow wins a tie', () => {
    const t = (...rules: string[]) => `User-agent: *\n${rules.join('\n')}\n`;
    expect(robotsVerdict(t('Disallow: /', 'Allow: /$'), 'x', '/')).toBe('allow');
    expect(robotsVerdict(t('Disallow: /', 'Allow: /$'), 'x', '/x')).toBe('disallow');
    expect(robotsVerdict(t('Allow: /p', 'Disallow: /'), 'x', '/page')).toBe('allow');
    expect(robotsVerdict(t('Allow: /folder', 'Disallow: /folder/page'), 'x', '/folder/page')).toBe('disallow');
    expect(robotsVerdict(t('Allow: /img/', 'Disallow: /*.gif'), 'x', '/img/a.gif')).toBe('disallow');
    expect(robotsVerdict(t('Allow: /img/x', 'Disallow: /*.gif'), 'x', '/img/x.gif')).toBe('allow');
    // a tie: the same pattern, or another pattern of the same length
    expect(robotsVerdict(t('Disallow: /page', 'Allow: /page'), 'x', '/page')).toBe('allow');
    expect(robotsVerdict(t('Allow: /page', 'Disallow: /page'), 'x', '/page')).toBe('allow');
    expect(robotsVerdict(t('Disallow: /ab', 'Allow: /a*'), 'x', '/abc')).toBe('allow');
    // the order of the lines does not matter
    expect(robotsVerdict(t('Disallow: /_/', 'Allow: /_/og/'), 'x', ogImagePath(H))).toBe('allow');
  });

  it('empty rules, no rules, no file', () => {
    expect(robotsVerdict('', 'Googlebot', '/')).toBe('allow');
    expect(robotsVerdict('\n\n# just a comment\n', 'Googlebot', '/x')).toBe('allow');
    expect(robotsVerdict('User-agent: *\nDisallow:\n', 'Googlebot', '/x')).toBe('allow');
    expect(robotsVerdict('User-agent: *\nAllow:\nDisallow: /x\n', 'Googlebot', '/x')).toBe('disallow');
    expect(robotsVerdict('User-agent: *\n', 'Googlebot', '/x')).toBe('allow');
    // rules before any user-agent line belong to no group
    expect(robotsVerdict('Disallow: /\nUser-agent: *\nDisallow: /x\n', 'Googlebot', '/')).toBe('allow');
    expect(robotsVerdict('Disallow: /\n', 'Googlebot', '/')).toBe('allow');
  });

  it('/robots.txt itself is always allowed', () => {
    expect(robotsVerdict('User-agent: *\nDisallow: /\nDisallow: /robots.txt$\n', 'Googlebot', '/robots.txt')).toBe('allow');
    // exactly that URI: with a query it is another one
    expect(robotsVerdict('User-agent: *\nDisallow: /\n', 'Googlebot', '/robots.txt?x=1')).toBe('disallow');
    expect(robotsVerdict('User-agent: *\nDisallow: /\n', 'Googlebot', '/robots.txt/x')).toBe('disallow');
  });

  it('group structure: user-agent lines in a row share a group; a user-agent line after rules starts one', () => {
    const t = 'User-agent: a\nUser-agent: b\nDisallow: /x\nUser-agent: c\nDisallow: /y\n';
    expect(robotsVerdict(t, 'a', '/x')).toBe('disallow');
    expect(robotsVerdict(t, 'b', '/x')).toBe('disallow');
    expect(robotsVerdict(t, 'a', '/y')).toBe('allow');
    expect(robotsVerdict(t, 'c', '/y')).toBe('disallow');
    expect(robotsVerdict(t, 'c', '/x')).toBe('allow');
    // other records (Sitemap, Content-Signal, Crawl-delay, unknown) neither end nor start a group
    const u = 'User-agent: a\nCrawl-delay: 5\nUser-agent: b\nContent-Signal: search=yes\nDisallow: /x\nSitemap: https://x.test/s.xml\nDisallow: /z\n';
    expect(robotsVerdict(u, 'a', '/x')).toBe('disallow');
    expect(robotsVerdict(u, 'b', '/z')).toBe('disallow');
    // an empty Disallow still ends the run of user-agent lines
    const w = 'User-agent: a\nDisallow:\nUser-agent: b\nDisallow: /x\n';
    expect(robotsVerdict(w, 'a', '/x')).toBe('allow');
    expect(robotsVerdict(w, 'b', '/x')).toBe('disallow');
  });

  it('syntax: CRLF / CR line ends, a BOM, comments, any key case, white space around the colon', () => {
    const lines = ['\uFEFFUSER-AGENT : *   # everyone', 'disallow:/private  # comment', 'ALLOW :\t/private/ok', 'Disallow: /a#b', 'no colon here', ': empty key'];
    for (const eol of ['\n', '\r\n', '\r']) {
      const t = lines.join(eol);
      expect(robotsVerdict(t, 'Googlebot', '/private/x'), JSON.stringify(eol)).toBe('disallow');
      expect(robotsVerdict(t, 'Googlebot', '/private/ok/x'), JSON.stringify(eol)).toBe('allow');
      expect(robotsVerdict(t, 'Googlebot', '/a'), JSON.stringify(eol)).toBe('disallow'); // "#b" is a comment
      expect(robotsVerdict(t, 'Googlebot', '/'), JSON.stringify(eol)).toBe('allow');
    }
    // "* " followed by more text still names every agent
    expect(robotsVerdict('User-agent: * all of you\nDisallow: /x\n', 'Googlebot', '/x')).toBe('disallow');
    expect(robotsVerdict('User-agent: *bot\nDisallow: /x\n', 'Googlebot', '/x')).toBe('allow');
  });

  it('RFC 9309 §2.2.2: octets are compared percent-encoded; encoded unreserved characters are decoded', () => {
    const v = (rule: string, p: string) => robotsVerdict(`User-agent: *\nDisallow: ${rule}\n`, 'x', p);
    // the RFC's table: /foo/bar?baz=quz, a percent-encoded query, U+30C4 in both forms, %62%61%7A = baz
    expect(v('/foo/bar?baz=quz', '/foo/bar?baz=quz')).toBe('disallow');
    expect(v('/foo/bar?baz=https%3A%2F%2Ffoo.bar', '/foo/bar?baz=https%3A%2F%2Ffoo.bar')).toBe('disallow');
    expect(v('/foo/bar/\u30c4', '/foo/bar/%E3%83%84')).toBe('disallow');
    expect(v('/foo/bar/%E3%83%84', '/foo/bar/\u30c4')).toBe('disallow');
    expect(v('/foo/bar/%e3%83%84', '/foo/bar/%E3%83%84')).toBe('disallow');
    expect(v('/foo/bar/%E3%83%84', '/foo/bar/%E3%83%85')).toBe('allow');
    expect(v('/foo/bar/baz', '/foo/bar/%62%61%7A')).toBe('disallow');
    expect(v('/foo/bar/%62%61%7a', '/foo/bar/baz')).toBe('disallow');
    expect(v('/caf\u00e9', '/caf%C3%A9/menu')).toBe('disallow');
    expect(v('/\u{1F389}', '/%F0%9F%8E%89')).toBe('disallow');
    // RFC 9309 §2.2.3: a literal "*" or "$" in the URI is matched by its percent-encoded form
    expect(v('/path/file-with-a-%2A.html', '/path/file-with-a-*.html')).toBe('disallow');
    expect(v('/path/file-with-a-%2A.html', '/path/file-with-a-x.html')).toBe('allow');
    expect(v('/path/foo-%24', '/path/foo-$')).toBe('disallow');
    expect(v('/path/foo-%24', '/path/foo-')).toBe('allow');
    // a "%" that starts no escape is an ordinary octet
    expect(v('/100%', '/100%')).toBe('disallow');
    expect(v('/100%zz', '/100%zz')).toBe('disallow');
  });

  it('the path may be an absolute URL (doctor reads the og:image URL from the page); a fragment is not part of it', () => {
    const t = robotsTxt({ publicUrl: P });
    expect(robotsVerdict(t, 'Twitterbot', OG)).toBe('allow');
    expect(robotsVerdict(t, 'Twitterbot', `${P}/_/api/me`)).toBe('disallow');
    expect(robotsVerdict(t, 'Twitterbot', `${P}`)).toBe('allow');
    expect(robotsVerdict(t, 'Twitterbot', `${DEV}/_/api/me?x=1`)).toBe('disallow');
    expect(robotsVerdict(t, 'Twitterbot', '')).toBe('allow');
    expect(robotsVerdict(t, 'Twitterbot', '?q=1')).toBe('allow');
    expect(robotsVerdict('User-agent: *\nDisallow: /*frag\n', 'x', '/a#frag')).toBe('allow');
    expect(robotsVerdict('User-agent: *\nDisallow: /a$\n', 'x', '/a#frag')).toBe('disallow');
  });

  it('our file behind Cloudflare\'s managed groups means the same for every agent doctor checks', () => {
    for (const auth of ['github', 'password'] as const) {
      const ours = robotsTxt({ publicUrl: P, auth });
      const both = CLOUDFLARE_MANAGED + ours;
      for (const agent of DOCTOR_AGENTS) {
        for (const [p, want] of [
          ['/', 'allow'],
          [ogImagePath(H), 'allow'],
          [ogImagePath(H2), 'allow'],
          [OG, 'allow'],
          ['/_/api/me', 'disallow'],
          ['/_/auth/login', 'disallow'],
          ['/_/signin', auth === 'password' ? 'allow' : 'disallow'],
          ['/sitemap.xml', 'allow'],
        ] as const) {
          expect(robotsVerdict(both, agent, p), `${auth} ${agent} ${p}`).toBe(want);
          expect(robotsVerdict(ours, agent, p), `${auth} ${agent} ${p}`).toBe(want);
        }
      }
      // the managed groups are real: the AI crawlers they name are kept out
      expect(robotsVerdict(both, 'GPTBot', '/')).toBe('disallow');
      expect(robotsVerdict(both, 'ClaudeBot', ogImagePath(H))).toBe('disallow');
      expect(robotsVerdict(ours, 'GPTBot', '/')).toBe('allow');
      expect(robotsSitemaps(both)).toEqual([`${P}/sitemap.xml`]);
    }
  });

  it('a wildcard pattern against a long path is linear, not a backtracking explosion', () => {
    const t = `User-agent: *\nDisallow: /${'*a'.repeat(40)}b\n`;
    const p = `/${'a'.repeat(4000)}`;
    const { ms, result } = cpuMs(() => robotsVerdict(t, 'x', p), { runs: 3 });
    expect(result).toBe('allow');
    expect(ms).toBeLessThan(50);
    expect(robotsVerdict(t, 'x', `${p}b`)).toBe('disallow');
  });

  it('agrees with a regular-expression reference on random small patterns (seeded)', () => {
    const seed = 20260210;
    const rng = makeRng(seed);
    const reference = (pattern: string, p: string): boolean => {
      const anchored = pattern.endsWith('$');
      const body = anchored ? pattern.slice(0, -1) : pattern;
      const re = new RegExp(`^${body.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*')}${anchored ? '$' : ''}`);
      return re.test(p);
    };
    for (let i = 0; i < 4000; i++) {
      let pattern = rng.chance(0.8) ? '/' : '';
      for (let n = rng.int(6); n > 0; n--) pattern += rng.pick(['a', 'b', '/', '*', '.']);
      if (pattern === '') pattern = '*';
      if (rng.chance(0.3)) pattern += '$';
      let p = '/';
      for (let n = rng.int(8); n > 0; n--) p += rng.pick(['a', 'b', '/', '.']);
      const want = reference(pattern, p) && p !== '/robots.txt' ? 'disallow' : 'allow';
      expect(robotsVerdict(`User-agent: *\nDisallow: ${pattern}\n`, 'x', p), `seed ${seed}, step ${i}: ${pattern} on ${p}`).toBe(want);
    }
  });

  it('never throws on any text, agent or path (seeded fuzz)', () => {
    const seed = 9309;
    const rng = makeRng(seed);
    const pieces = [
      'User-agent:', 'user-agent: *', 'Allow:', 'Disallow:', 'Sitemap:', '#', ':', '*', '$', '%', '%2', '%zz', '%E3', '/', ' ', '\t',
      '\n', '\r', '\r\n', '\uFEFF', '\u0000', '\uD800', '\uDC00', '\u{1F389}', 'é', 'a', 'B', '-', '_', '?', '=', '&', '.', '..',
    ];
    for (let i = 0; i < 3000; i++) {
      const pick = (n: number) => Array.from({ length: rng.int(n) }, () => rng.pick(pieces)).join('');
      const text = pick(40);
      const agent = rng.chance(0.2) ? '*' : pick(4);
      const p = rng.chance(0.2) ? `${P}${pick(6)}` : pick(8);
      let verdict: string | undefined;
      let sitemaps: string[] | undefined;
      expect(() => {
        verdict = robotsVerdict(text, agent, p);
        sitemaps = robotsSitemaps(text);
      }, `seed ${seed}, step ${i}: ${JSON.stringify({ text, agent, p })}`).not.toThrow();
      expect(['allow', 'disallow'], `seed ${seed}, step ${i}`).toContain(verdict);
      expect(Array.isArray(sitemaps), `seed ${seed}, step ${i}`).toBe(true);
    }
  });
});

describe('robotsSitemaps', () => {
  it('lists every Sitemap record in order, any key case, comments and blanks removed', () => {
    const t = 'Sitemap: https://a.test/one.xml\nUser-agent: *\nSITEMAP:https://a.test/two.xml # second\nDisallow: /\nsitemap :   \nsitemap: https://a.test/three.xml\r\n';
    expect(robotsSitemaps(t)).toEqual(['https://a.test/one.xml', 'https://a.test/two.xml', 'https://a.test/three.xml']);
    expect(robotsSitemaps('')).toEqual([]);
    expect(robotsSitemaps('User-agent: *\nDisallow: /\n')).toEqual([]);
    expect(robotsSitemaps('# Sitemap: https://a.test/commented.xml\n')).toEqual([]);
  });
});

describe('sitemapXml (spec §13.14 robots.txt and sitemap.xml)', () => {
  it('is exactly the spec\'s text with a picture', () => {
    expect(sitemapXml({ publicUrl: P, ogImageUrl: OG })).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url>
    <loc>https://halugraph.com/</loc>
    <image:image><image:loc>https://halugraph.com/_/og/editor-0123456789abcdef.png</image:loc></image:image>
  </url>
</urlset>
`);
  });

  it('and without one', () => {
    expect(sitemapXml({ publicUrl: DEV, ogImageUrl: null })).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url>
    <loc>http://hlg.localhost:4321/</loc>
  </url>
</urlset>
`);
    expect(sitemapXml({ publicUrl: `${DEV}/`, ogImageUrl: null })).toBe(sitemapXml({ publicUrl: DEV, ogImageUrl: null }));
  });

  it('escapes the URLs, so the XML stays well-formed', () => {
    const x = sitemapXml({ publicUrl: 'https://a.test/x?a=1&b=<2>"\'', ogImageUrl: 'https://a.test/og.png?a&b' });
    expect(x).toContain('<loc>https://a.test/x?a=1&amp;b=&lt;2&gt;&quot;&apos;/</loc>');
    expect(x).toContain('<image:loc>https://a.test/og.png?a&amp;b</image:loc>');
    // no bare "&", and only the elements the template writes
    expect(x).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
    expect(x.match(/<[^>]*>/g)).toEqual([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">',
      '<url>',
      '<loc>',
      '</loc>',
      '<image:image>',
      '<image:loc>',
      '</image:loc>',
      '</image:image>',
      '</url>',
      '</urlset>',
    ]);
    // characters XML 1.0 forbids even as references are left out
    expect(sitemapXml({ publicUrl: 'https://a.test/\u0000\u0008\u001f', ogImageUrl: null })).toContain('<loc>https://a.test/</loc>');
  });
});

describe('jsonLd (spec §13.14 JSON-LD)', () => {
  it('is the spec\'s one line, key for key', () => {
    expect(jsonLd({ publicUrl: P, version: '0.1.0-abc1234', ogImageUrl: OG })).toBe(
      '{"@context":"https://schema.org","@graph":[{"@type":"WebSite","@id":"https://halugraph.com/#website","name":"halugraph","url":"https://halugraph.com/","inLanguage":"en"},' +
        `{"@type":"WebApplication","@id":"https://halugraph.com/#app","name":"halugraph","url":"https://halugraph.com/","description":"${DESCRIPTION}","applicationCategory":"DeveloperApplication","operatingSystem":"Any","browserRequirements":"Requires JavaScript","softwareVersion":"0.1.0-abc1234","image":"${OG}","screenshot":"${OG}"}]}`,
    );
  });

  it('parses to a WebSite and a WebApplication; image / screenshot only with a picture', () => {
    const withPic = JSON.parse(jsonLd({ publicUrl: DEV, version: '0.1.0-dev', ogImageUrl: `${DEV}/_/og/editor-${H}.png` }));
    expect(withPic).toEqual({
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'WebSite', '@id': `${DEV}/#website`, name: 'halugraph', url: `${DEV}/`, inLanguage: 'en' },
        {
          '@type': 'WebApplication',
          '@id': `${DEV}/#app`,
          name: 'halugraph',
          url: `${DEV}/`,
          description: DESCRIPTION,
          applicationCategory: 'DeveloperApplication',
          operatingSystem: 'Any',
          browserRequirements: 'Requires JavaScript',
          softwareVersion: '0.1.0-dev',
          image: `${DEV}/_/og/editor-${H}.png`,
          screenshot: `${DEV}/_/og/editor-${H}.png`,
        },
      ],
    });
    const without = JSON.parse(jsonLd({ publicUrl: `${P}/`, version: 'v', ogImageUrl: null }));
    expect(without['@graph'][1]).not.toHaveProperty('image');
    expect(without['@graph'][1]).not.toHaveProperty('screenshot');
    expect(without['@graph'][0].url).toBe(`${P}/`);
    // no offers, no ratings: no claim halugraph cannot back
    expect(JSON.stringify(withPic)).not.toMatch(/offers|aggregateRating|review/);
  });

  it('is one line that cannot end the script element or start a comment: < > & U+2028 U+2029 are \\u-escaped', () => {
    const nasty = '</script><!--x-->&\u2028\u2029"\\';
    const out = jsonLd({ publicUrl: `https://a.test/${nasty}`, version: nasty, ogImageUrl: `https://a.test/${nasty}.png` });
    expect(out).not.toMatch(/[<>&\u2028\u2029\n\r]/);
    expect(out).toContain('\\u003c/script\\u003e\\u003c!--x--\\u003e\\u0026\\u2028\\u2029');
    const parsed = JSON.parse(out);
    expect(parsed['@graph'][1].softwareVersion).toBe(nasty);
    expect(parsed['@graph'][1].image).toBe(`https://a.test/${nasty}.png`);
    // a lone surrogate stays valid JSON
    expect(JSON.parse(jsonLd({ publicUrl: P, version: '\uD800', ogImageUrl: null }))['@graph'][1].softwareVersion).toBe('\uD800');
  });

  it('never says "GitHub" (it is the same in both modes)', () => {
    expect(jsonLd({ publicUrl: P, version: '0.1.0-abc1234', ogImageUrl: OG })).not.toMatch(/github/i);
  });
});

describe('(installers) downloadsDataBlock (spec §13.14 The sign-in page: the dashboard pages\' data block)', () => {
  const block = { windows: { href: '/_/dl/0123456789abcdef/halugraph-0.7.0-abc1234-windows-setup.exe', size: 3412345 }, installSh: 'https://halugraph.com/install.sh', all: '/_/download', macosPreview: true };

  it('is the spec\'s element: <script type="application/json" id="hlg-downloads">, one line of JSON in the spec\'s key order', () => {
    expect(downloadsDataBlock(block)).toBe(
      '<script type="application/json" id="hlg-downloads">{"windows":{"href":"/_/dl/0123456789abcdef/halugraph-0.7.0-abc1234-windows-setup.exe","size":3412345},"installSh":"https://halugraph.com/install.sh","all":"/_/download","macosPreview":true}</script>',
    );
    const spec = repoFile('docs', 'spec.md');
    expect(spec).toContain('`<script type="application/json" id="hlg-downloads">{"windows":{"href":"/_/dl/<16 hex>/<name>","size":<bytes>},"installSh":"<P>/install.sh","all":"/_/download","macosPreview":true}</script>`');
  });

  it('escaped like the JSON-LD: < > & U+2028 U+2029 cannot end the element or open a comment; the JSON parses back', () => {
    const nasty = '</script><!--x-->&\u2028\u2029"\\';
    const out = downloadsDataBlock({ ...block, installSh: `https://a.test/${nasty}` });
    const inner = /^<script type="application\/json" id="hlg-downloads">([\s\S]*)<\/script>$/.exec(out)![1];
    expect(inner).not.toMatch(/[<>&\u2028\u2029\n\r]/);
    expect(JSON.parse(inner).installSh).toBe(`https://a.test/${nasty}`);
  });
});

describe('shareTags (spec §13.14 The share tags, The sign-in page)', () => {
  const landing = [
    `<meta name="description" content="${DESCRIPTION}">`,
    '<meta name="robots" content="index, follow, max-image-preview:large">',
    '<link rel="canonical" href="https://halugraph.com/">',
    '<meta name="color-scheme" content="dark light">',
    '<meta name="theme-color" content="#1e1e1e" media="(prefers-color-scheme: dark)">',
    '<meta name="theme-color" content="#fafafa" media="(prefers-color-scheme: light)">',
    '<link rel="icon" href="/favicon.ico" sizes="48x48">',
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml">',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="halugraph">',
    '<meta property="og:locale" content="en_US">',
    `<meta property="og:title" content="${TITLE}">`,
    `<meta property="og:description" content="${DESCRIPTION}">`,
    '<meta property="og:url" content="https://halugraph.com/">',
    `<meta property="og:image" content="${OG}">`,
    '<meta property="og:image:type" content="image/png">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    `<meta property="og:image:alt" content="${ALT_ATTR}">`,
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${TITLE}">`,
    `<meta name="twitter:description" content="${DESCRIPTION}">`,
    `<meta name="twitter:image" content="${OG}">`,
    `<meta name="twitter:image:alt" content="${ALT_ATTR}">`,
  ];
  const signin = [
    `<meta name="description" content="${DESCRIPTION}">`,
    '<meta name="robots" content="noindex">',
    '<meta name="theme-color" content="#1e1e1e" media="(prefers-color-scheme: dark)">',
    '<meta name="theme-color" content="#fafafa" media="(prefers-color-scheme: light)">',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="halugraph">',
    '<meta property="og:locale" content="en_US">',
    '<meta property="og:title" content="Sign in to halugraph">',
    `<meta property="og:description" content="${DESCRIPTION}">`,
    '<meta property="og:url" content="https://halugraph.com/_/signin">',
    `<meta property="og:image" content="${OG}">`,
    '<meta property="og:image:type" content="image/png">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    `<meta property="og:image:alt" content="${ALT_ATTR}">`,
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:title" content="Sign in to halugraph">',
    `<meta name="twitter:description" content="${DESCRIPTION}">`,
    `<meta name="twitter:image" content="${OG}">`,
    `<meta name="twitter:image:alt" content="${ALT_ATTR}">`,
  ];
  const IMAGE_TAG = /og:image|twitter:image/;

  it('the landing page: every tag of the spec, in its order, one per line, with absolute URLs', () => {
    expect(shareTags({ publicUrl: P, ogImageUrl: OG, page: 'landing' })).toBe(landing.join('\n'));
    expect(shareTags({ publicUrl: `${P}/`, ogImageUrl: OG, page: 'landing' })).toBe(landing.join('\n'));
  });

  it('the landing page without a picture: no og:image* / twitter:image*, and twitter:card = summary', () => {
    const want = landing.filter((l) => !IMAGE_TAG.test(l)).map((l) => l.replace('summary_large_image', 'summary'));
    expect(want).toHaveLength(landing.length - 7); // og:image, its four og:image:* tags, twitter:image and twitter:image:alt
    expect(shareTags({ publicUrl: P, ogImageUrl: null, page: 'landing' })).toBe(want.join('\n'));
  });

  it('the sign-in page: no canonical, no icons but the touch icon, robots noindex, its own title and URL', () => {
    expect(shareTags({ publicUrl: P, ogImageUrl: OG, page: 'signin' })).toBe(signin.join('\n'));
    const without = shareTags({ publicUrl: P, ogImageUrl: null, page: 'signin' });
    expect(without).toBe(signin.filter((l) => !IMAGE_TAG.test(l)).map((l) => l.replace('summary_large_image', 'summary')).join('\n'));
    for (const t of [without, signin.join('\n')]) {
      expect(t).not.toMatch(/canonical|application\/ld\+json|<script|<title|charset|viewport|name="color-scheme"|rel="icon"|index, follow/);
    }
  });

  it("(sign-up) the sign-up page: the sign-in page's tags with its own title and URL, the title SIGN_UP_TEXT.title", () => {
    const want = signin.join('\n').replaceAll('Sign in to halugraph', 'Create your halugraph account').replace('/_/signin', '/_/signup');
    expect(shareTags({ publicUrl: P, ogImageUrl: OG, page: 'signup' })).toBe(want);
    expect(repoFile('src', 'dashboard', 'SignUpPage.tsx')).toContain("  title: 'Create your halugraph account',");
  });

  it('(sign-up) signupMeta: open or closed, and the storage', () => {
    expect(signupMeta({ open: true, quotaGb: 5 })).toBe('<meta name="halugraph-signup" content="open" data-storage-gb="5">');
    expect(signupMeta({ open: false, quotaGb: 20 })).toBe('<meta name="halugraph-signup" content="closed" data-storage-gb="20">');
  });

  it('nothing scripted, no title / charset / viewport (the page or template writes those), never "GitHub"', () => {
    for (const page of ['landing', 'signin'] as const) {
      for (const ogImageUrl of [OG, null]) {
        const t = shareTags({ publicUrl: P, ogImageUrl, page });
        expect(t).not.toMatch(/<script|<title|charset=|name="viewport"|github|javascript:|\son[a-z]+=/i);
      }
    }
  });

  it('every URL in the tags is absolute and starts with public_url, or is a root-relative icon', () => {
    for (const publicUrl of [P, DEV]) {
      const og = `${publicUrl}${ogImagePath(H)}`;
      for (const page of ['landing', 'signin'] as const) {
        const t = shareTags({ publicUrl, ogImageUrl: og, page });
        const urls = [...t.matchAll(/(?:href|content)="((?:https?:)?\/[^"]*)"/g)].map((m) => m[1]);
        expect(urls.length).toBeGreaterThan(3);
        for (const u of urls) {
          expect(u.startsWith(`${publicUrl}/`) || /^\/(favicon\.(ico|svg)|apple-touch-icon\.png)$/.test(u), `${page}: ${u}`).toBe(true);
        }
      }
    }
  });

  it('escapes every attribute: a public_url or picture URL with quotes cannot break out', () => {
    const evil = 'https://x.test/"><script>alert(1)</script><a b=\'';
    for (const page of ['landing', 'signin'] as const) {
      const t = shareTags({ publicUrl: evil, ogImageUrl: `${evil}.png`, page });
      expect(t).not.toMatch(/<script|<a /);
      for (const line of t.split('\n')) {
        expect(line, line).toMatch(/^<(meta|link)(?: [a-z:-]+="[^"<>]*")+>$/);
      }
      expect(t).toContain('&quot;&gt;&lt;script&gt;');
    }
  });

  it('the sign-in title is the dashboard\'s SIGN_IN_TEXT.title (src/dashboard/SignInPage.tsx, read as text)', () => {
    const tsx = repoFile('src', 'dashboard', 'SignInPage.tsx');
    const block = /export const SIGN_IN_TEXT = \{([\s\S]*?)\} as const;/.exec(tsx);
    expect(block).not.toBeNull();
    const title = /^\s*title: '([^']*)',$/m.exec(block![1])?.[1];
    expect(title).toBe('Sign in to halugraph');
    const t = shareTags({ publicUrl: P, ogImageUrl: OG, page: 'signin' });
    expect(t).toContain(`<meta property="og:title" content="${title}">`);
    expect(t).toContain(`<meta name="twitter:title" content="${title}">`);
  });

  it('the theme colours come from THEME_COLORS', () => {
    const t = shareTags({ publicUrl: P, ogImageUrl: null, page: 'landing' });
    expect(t).toContain(`content="${THEME_COLORS.dark}" media="(prefers-color-scheme: dark)"`);
    expect(t).toContain(`content="${THEME_COLORS.light}" media="(prefers-color-scheme: light)"`);
  });
});

describe('site.ts stays pure (no I/O, no node:*; doctor and the gateway share it)', () => {
  it('imports nothing but the escaping helper and (installers) the pure desktop rules', () => {
    const src = repoFile('src', 'cloud', 'gateway', 'site.ts');
    const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports).toEqual(['../../server/html', '../../shared/cloudApi', '../../shared/desktop', '../../shared/brand', '../../shared/brands/halugraph', '../siteBrand', './brandLook']);
    expect(src).not.toMatch(/from ['"]node:|\brequire\(|\bprocess\.|Date\.now|Math\.random|localeCompare|new Date\(/);
    // there is no PNG code here: the gateway and doctor use sniffAsset
    expect(src).not.toMatch(/IHDR|inflate|zlib/);
  });
});

describe('(featured) scriptSafeJson and escapeXml, exported for the Featured page (spec §13.16 Search engines)', () => {
  it('scriptSafeJson: JSON that can neither end its <script> element nor open a comment, and parses back unchanged', () => {
    const value = { a: '</script><!-- & -->', b: 'line\u2028sep\u2029par', c: ['<', '>', '&'], d: 1 };
    const s = scriptSafeJson(value);
    expect(s).not.toMatch(/[<>&\u2028\u2029]/);
    expect(s).toContain('\\u003c/script\\u003e');
    expect(JSON.parse(s)).toEqual(value);
    // the landing page's JSON-LD is built with it (one escaping rule for every data block)
    expect(jsonLd({ publicUrl: P, version: '<1>', ogImageUrl: null })).toContain('"softwareVersion":"\\u003c1\\u003e"');
  });
  it('escapeXml: the five entities, and no character XML 1.0 forbids (lone surrogates, C0 controls)', () => {
    expect(escapeXml(`a&b<c>d"e'f`)).toBe('a&amp;b&lt;c&gt;d&quot;e&apos;f');
    expect(escapeXml('x\u0000\u0008\u000b\ufffe\ud800y\udc00z\ud83d\ude00')).toBe('xyz\ud83d\ude00');
    expect(escapeXml('tab\tline\nret\r')).toBe('tab\tline\nret\r');
  });
});
