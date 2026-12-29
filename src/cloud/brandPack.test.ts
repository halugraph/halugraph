import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BRAND_TEXTS } from '../shared/brand';
import { BRAND_COLORS } from '../shared/brandColors';
import { brandedConfig, landingCssProblem, PACK_FILES, problemLevel, readBrandPack, svgProblem, type BrandPack } from './brandPack';
import { CloudConfigError } from './config';
import type { CloudConfig } from './contracts';
import { letterIcons } from './gateway/brandIcon';
import { ogPng } from './gateway/serverTestKit';
import { packCopy, SAMPLE_PACK } from './testing/samplePack';

const posix = process.platform !== 'win32';
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

type Files = Record<string, string | Uint8Array | null>;
async function made(edit?: (y: string) => string, files?: Files): Promise<string> {
  const c = await packCopy(edit, files);
  closers.push(c.close);
  return c.dir;
}
/** A brand.yaml line `key: …` (at any depth of two spaces) replaced; the key must be there. */
const line = (key: string, value: string) => (y: string) => {
  const re = new RegExp(`^( *)${key.replace(/[.]/g, '\\.')}:.*$`, 'm');
  if (!re.test(y)) throw new Error(`no ${key} in the sample`);
  return y.replace(re, (_all, indent: string) => `${indent}${key}: ${value}`);
};
const top = (text: string) => (y: string) => `${y}\n${text}\n`;
async function good(edit?: (y: string) => string, files?: Files): Promise<BrandPack> {
  const r = await readBrandPack(await made(edit, files));
  if (!r.ok) throw new Error(r.problem);
  return r.pack;
}
async function refused(edit?: (y: string) => string, files?: Files): Promise<string> {
  const r = await readBrandPack(await made(edit, files));
  if (r.ok) throw new Error('the pack was accepted');
  return r.problem;
}
const badKeys = (p: BrandPack) => p.problems.filter((x) => x.kind === 'bad').map((x) => x.key);

describe('the sample pack', () => {
  it('is complete: --strict finds nothing but the icon and picture it leaves out on purpose', async () => {
    const r = await readBrandPack(SAMPLE_PACK);
    if (!r.ok) throw new Error(r.problem);
    expect(r.pack.problems.filter((p) => problemLevel(p, true) === 'error')).toEqual([]);
    expect(r.pack.problems.map((p) => [p.kind, p.key])).toEqual([['note', 'icon.svg'], ['note', 'editor.png']]);
    expect(Object.keys(r.pack.brand.texts).sort()).toEqual(Object.keys(BRAND_TEXTS).sort());
    expect(r.pack.brand).toMatchObject({ name: 'Sample Studio', site: 'studio.example.org', aiName: 'Sample AI', attribution: true, downloads: false, reserved: ['sample', 'sample-studio', 'example'] });
    expect(r.pack.landingCss).toContain('.backdrop');
    expect(r.pack.logo).not.toBeNull();
  });
});

describe('what a pack cannot be without: the site does not start', () => {
  it.each<[string, (y: string) => string, RegExp]>([
    ['no format', line('format', '~'), /"format" must be 1/],
    ['a newer format', line('format', '2'), /"format" must be 1/],
    ['a format as a text', line('format', '"1"'), /"format" must be 1/],
    ['no name', line('name', '~'), /"name"/],
    ['a name with markup', line('name', '"<b>x</b>"'), /"name"/],
    ['a name that is an option', line('name', '"--help"'), /"name"/],
    ['a name with a quote', line('name', '\'a"b\''), /"name"/],
    ['a name with a shell substitution', line('name', '"a$(x)"'), /"name"/],
    ['a name with a line break', line('name', '"a\\nb"'), /"name"/],
    ['a name of 41 characters', line('name', 'x'.repeat(41)), /"name"/],
    ['a required colour missing', line('editor', '~'), /"colors\.dark\.editor" is missing/],
    ['a required colour that is none', line('editor', '"#fff;}"'), /"colors\.dark\.editor" must be a colour/],
    ['no colours', (y) => y.replace(/^colors:[\s\S]*?^shape:/m, 'shape:'), /"colors"/],
    ['a mode without its colours', (y) => line('modes', '[light, dark]')(y.replace(/^  light:[\s\S]*?^shape:/m, 'shape:')), /"colors\.light\.page" is missing/],
    ['agents: without a value', top('agents:'), /"agents" is empty: name at least one AI, or remove the line to offer all/],
    ['agents: [] ', top('agents: []'), /"agents" is empty: name at least one AI/],
    ['agents as a text', top('agents: claude'), /"agents" must be a list of site, claude, codex, opencode/],
    ['agents as a mapping', top('agents: { claude: true }'), /"agents" must be a list/],
    ['agents with a number', top('agents: [claude, 2]'), /"agents": entry 2 is not a text/],
    ['agents with a nested list', top('agents: [[claude]]'), /"agents": entry 1 is not a text/],
    ['an AI twice', top('agents: [claude, codex, claude]'), /"agents" names claude twice/],
    ['an unknown AI twice', top('agents: [claude, later, later]'), /"agents" names later twice/],
    ['agents with 9 entries', top('agents: [site, claude, codex, opencode, a, b, c, d, e]'), /"agents" has more than 8 entries/],
    ['agents without one this release knows', top('agents: [halugraph, Claude]'), /"agents" names no AI this release knows/],
    ['Agents', top('Agents: [claude]'), /"Agents" is not a key of a pack: write "agents"/],
    ['agent', top('agent: [claude]'), /"agent" is not a key of a pack: write "agents"/],
    ['offered-agents beside agents', top('agents: [claude]\noffered-agents: [codex]'), /"offered-agents" is not a key of a pack: write "agents"/],
    ['AIs', top('AIs: [claude]'), /"AIs" is not a key/],
    ['a transposed agents', top('agnets: [claude]'), /"agnets" is not a key/],
    ['a key twice', top('name: Other'), /brand\.yaml is not valid YAML: duplicate key at line \d+, column 1$/],
    ['an alias', (y) => y.replace('name: Sample Studio', 'name: &n Sample Studio').replace('ai_name: Sample AI', 'ai_name: *n'), /alias or anchor/],
    ['an anchor alone', (y) => y.replace('name: Sample Studio', 'name: &n Sample Studio'), /alias or anchor/],
    ['a tag', line('name', '!mine x'), /tag/],
    ['broken YAML', () => 'a: [', /not valid YAML/],
    ['a list', () => '- 1', /must be a mapping/],
    ['an empty file', () => '', /must be a mapping/],
  ])('%s', async (_name, edit, want) => {
    expect(await refused(edit)).toMatch(want);
  });

  it('no folder, a file in its place, no brand.yaml, one that is too large or not text', async () => {
    const dir = await made();
    const problem = async (p: string) => {
      const r = await readBrandPack(p);
      return r.ok ? null : r.problem;
    };
    expect(await problem(path.join(dir, 'none'))).toMatch(/there is no such folder/);
    expect(await problem(path.join(dir, 'brand.yaml'))).toMatch(/it is not a folder/);
    expect(await refused(undefined, { 'brand.yaml': null })).toMatch(/has no brand\.yaml/);
    expect(await refused((y) => `${y}#${'x'.repeat(PACK_FILES['brand.yaml'])}`)).toMatch(/brand\.yaml is larger than 64 KiB/);
    expect(await refused(undefined, { 'brand.yaml': new Uint8Array([0xff, 0xfe]) })).toMatch(/not UTF-8/);
  });

  it('a refusal never quotes a value', async () => {
    expect(await refused(line('name', '"<secret>"'))).not.toContain('secret');
  });

  it.each([
    ['a block header', 'x: |\u001b]0;secret\u0007\n  y'],
    ['an escape sequence', 'x: "\\\u001bsecret"'],
    ['a key', '"\u001bsecret": [}'],
  ])('a YAML error gives its kind and place, not the text of the pack: %s', async (_name, yaml) => {
    const problem = await refused(top(yaml));
    expect(problem).toMatch(/brand\.yaml is not valid YAML: [a-z ]+ at line \d+, column \d+$/);
    expect(problem).not.toMatch(/secret|[\u0000-\u001f\u007f-\u009f]/);
  });

  it('a folder name cannot steer a terminal either', async () => {
    const r = await readBrandPack('/nonexistent/\u001b]0;x\u0007');
    expect(r.ok ? null : r.problem).toMatch(/^the brand \/nonexistent\/\?\]0;x\? cannot be used/);
  });
});

describe('agents: which AIs the brand offers', () => {
  it('without the key: null, everything', async () => {
    expect((await good()).brand.agents).toBeNull();
  });
  it.each([['[site]', ['site']], ['[codex, site, claude]', ['codex', 'site', 'claude']], ['[opencode, codex, claude, site]', ['opencode', 'codex', 'claude', 'site']]])('%s in the order of the pack', async (yaml, want) => {
    const p = await good(top(`agents: ${yaml}`));
    expect(p.brand.agents).toEqual(want);
    expect(badKeys(p)).toEqual([]);
  });
  it('an AI only a later release knows is left out and named: never "all"', async () => {
    const p = await good(top('agents: [claude, later]'));
    expect(p.brand.agents).toEqual(['claude']);
    expect(p.problems.filter((x) => x.kind === 'bad')).toEqual([{ kind: 'bad', key: 'agents.later', message: 'is not an AI this release knows; it is not offered' }]);
  });
});

describe('brandedConfig: the configuration a service runs with', () => {
  it('no brand: the same object; a pack: its brand; one that cannot be used: a CloudConfigError', async () => {
    const config = { backend: 'process' } as CloudConfig;
    expect(await brandedConfig(config)).toEqual({ config, pack: null });
    expect((await brandedConfig(config)).config).toBe(config);
    const dir = await made(top('agents: [claude]'));
    expect((await brandedConfig({ ...config, brandDir: dir })).config.brand).toMatchObject({ name: 'Sample Studio', agents: ['claude'] });
    await expect(brandedConfig({ ...config, brandDir: await made(top('agents: []')) })).rejects.toBeInstanceOf(CloudConfigError);
  });
});

describe('everything else that is wrong is left out and named', () => {
  it.each<[string, (y: string) => string, string]>([
    ['site with a scheme', line('site', 'https://x.example'), 'site'],
    ['site without a dot', line('site', 'localhost'), 'site'],
    ['site that is an address', line('site', '10.0.0.1'), 'site'],
    ['ai_name with markup', line('ai_name', '"<i>"'), 'ai_name'],
    ['modes with a stranger', line('modes', '[dark, sepia]'), 'modes'],
    ['a colour name', line('link', 'red'), 'colors.dark.link'],
    ['a colour with an address', line('link', '"url(x)"'), 'colors.dark.link'],
    ['a short colour', line('link', '"#fff"'), 'colors.dark.link'],
    ['a shape below 0', line('shape', '{ button: -1 }'), 'shape.button'],
    ['a shape with a unit', line('shape', '{ button: 6px }'), 'shape.button'],
    ['a font name that ends the declaration', top('font: { family: "x; }" }'), 'font.family'],
    ['a font without its file', top('font: { family: Sample Sans }'), 'font'],
    ['a badge without a text', line('badge', '{ href: "https://x.example/" }'), 'badge.text'],
    ['a badge link that runs', line('badge', '{ text: x, href: "javascript:alert(1)" }'), 'badge.href'],
    ['a plain http link', line('privacy', 'http://x.example/'), 'links.privacy'],
    ['a link with credentials', line('privacy', 'https://a:b@x.example/'), 'links.privacy'],
    ['a link with a quote', line('privacy', "'https://x.example/\"x'"), 'links.privacy'],
    ['a link of 301 characters', line('privacy', `https://x.example/${'a'.repeat(283)}`), 'links.privacy'],
    ['attribution as a text', line('attribution', '"no"'), 'attribution'],
    ['a reserved name with a space', line('reserved', '["a b"]'), 'reserved'],
    ['a wordmark of 41 characters', (y) => y.replace('" Studio"', `"${'x'.repeat(35)}"`), 'wordmark'],
    ['an unknown tone', (y) => y.replace('tone: a }', 'tone: c }'), 'wordmark'],
    ['an unknown placeholder', line('signIn.h1', '"Sign in to {brand}"'), 'texts.signIn.h1'],
    ['a lone brace', line('signIn.h1', '"Sign in {"'), 'texts.signIn.h1'],
    ['a text with a line break', line('signIn.h1', '"a\\nb"'), 'texts.signIn.h1'],
    ['a text that turns its direction', line('signIn.h1', '"a\\u202eb"'), 'texts.signIn.h1'],
    ['a blank text', line('signIn.h1', '"  "'), 'texts.signIn.h1'],
    ['a text of 401 characters', line('signIn.h1', 'x'.repeat(401)), 'texts.signIn.h1'],
    ['a number', line('signIn.h1', '7'), 'texts.signIn.h1'],
    ['a split placeholder', line('landing.headline', '{ lead: "{na", accent: "me}", tail: "" }'), 'texts.landing.headline'],
    ['an accent where none can be', line('signIn.h1', '{ lead: a }'), 'texts.signIn.h1'],
  ])('%s', async (_name, edit, key) => {
    const p = await good(edit);
    expect(badKeys(p)).toEqual([key]);
    expect(p.brand.name).toBe('Sample Studio');
  });

  it('a text of markup is a text (it is escaped where it is written)', async () => {
    const p = await good(line('signIn.h1', '"</script><b>&"'));
    expect(p.brand.texts['signIn.h1']).toBe('</script><b>&');
  });

  it('unknown keys and unused parts are named, harmless, and errors only with --strict', async () => {
    const p = await good((y) => `${line('shape', '{ button: 8, chip: 2 }')(y).replace('  dark:\n', '  dark:\n    sparkle: "#ffffff"\n').replace('texts:\n', 'texts:\n  landing.more: x\n')}\nmotto: x\n`);
    const unknown = p.problems.filter((x) => x.kind === 'unknown');
    expect(unknown.map((x) => x.key).sort()).toEqual(['colors.dark.sparkle', 'motto', 'shape.chip', 'texts.landing.more']);
    expect(unknown.map((x) => problemLevel(x, false))).toEqual(Array(4).fill('warning'));
    expect(unknown.map((x) => problemLevel(x, true))).toEqual(Array(4).fill('error'));
  });

  it('a key of a pack cannot forge a log line', async () => {
    const p = await good(top('"a\\nb\\u202e": 1'));
    expect(p.problems.find((x) => x.kind === 'unknown')?.key).toBe('a?b?');
  });

  it('missing texts and colours: the neutral text, a colour made from the others, both named', async () => {
    const p = await good((y) => y.replace(/^  signIn\.h1:.*\n/m, '').replace(/^    statusBar: .*\n/m, ''));
    expect(p.problems.filter((x) => x.kind === 'missing').map((x) => x.key)).toEqual(['colors.dark.statusBar', 'texts.signIn.h1']);
    expect(p.brand.texts['signIn.h1']).toBeUndefined();
    expect(p.brand.look!.colors.dark!.statusBar).toBe(p.brand.look!.colors.dark!.sidebar);
  });

  it('a pack of only the required keys works, with every colour', async () => {
    const p = await good(() => 'format: 1\nname: Tiny\ncolors:\n  dark: { page: "#0c0f13", editor: "#101418", sidebar: "#151a1f", widget: "#1b2127", text: "#e6eaee", textMuted: "#98a2ac", accent: "#5fb58a", onAccent: "#08130d", border: "#2a323a" }\n');
    expect(badKeys(p)).toEqual([]);
    expect(p.brand).toMatchObject({ site: null, aiName: 'Tiny AI', wordmark: [{ text: 'Tiny', tone: 'plain' }], attribution: true, downloads: false });
    expect(p.brand.look!.modes).toEqual(['dark']);
    expect(Object.keys(p.brand.look!.colors.dark!)).toHaveLength(BRAND_COLORS.length);
  });

  it('colours that are hard to read: a warning for the site, an error for brand check', async () => {
    const p = await good(line('textMuted', '"#333b43"'));
    const c = p.problems.filter((x) => x.kind === 'contrast');
    expect(c.map((x) => x.key)).toContain('colors.dark.textMuted');
    expect(problemLevel(c[0], false)).toBe('error');
  });
});

describe('the files of a pack', () => {
  const icons = letterIcons('S', { accent: '#5fb58a', onAccent: '#08130d' });
  const ICONS: Files = { 'icon.svg': icons.svg, 'favicon.ico': icons.ico, 'apple-touch-icon.png': icons.touch };

  it('its icons: all three or none', async () => {
    expect((await good(undefined, ICONS)).icons).toEqual(icons);
    const two = await good(undefined, { ...ICONS, 'favicon.ico': null });
    expect([two.icons, badKeys(two)]).toEqual([null, ['icon.svg']]);
    const small = await good(undefined, { ...ICONS, 'apple-touch-icon.png': ogPng(179, 180) });
    expect([small.icons, badKeys(small)]).toEqual([null, ['apple-touch-icon.png', 'icon.svg']]);
  });

  it('the font needs its family, its signature and its size', async () => {
    const font = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(40)]);
    const named = top('font: { family: Sample Sans }');
    const p = await good(named, { 'font.woff2': font });
    expect([p.brand.look!.fontFamily, p.font]).toEqual(['Sample Sans', font]);
    const fake = await good(named, { 'font.woff2': 'OTTO' });
    expect([fake.brand.look!.fontFamily, fake.font, badKeys(fake)]).toEqual([null, null, ['font.woff2']]);
    const big = await good(named, { 'font.woff2': Buffer.concat([font, Buffer.alloc(PACK_FILES['font.woff2'])]) });
    expect(badKeys(big)).toEqual(['font.woff2']);
    const unnamed = await good(undefined, { 'font.woff2': font });
    expect(unnamed.font).toBeNull();
    expect(unnamed.problems).toContainEqual(expect.objectContaining({ kind: 'unknown', key: 'font.woff2' }));
  });

  it('its picture of the editor, by the rules of a release', async () => {
    const p = await good(undefined, { 'editor.png': ogPng(1200, 630), 'editor@2x.png': ogPng(2400, 1260) });
    expect(p.og?.x1.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(p.og?.x2).toBeTruthy();
    const wrong = await good(undefined, { 'editor.png': ogPng(1200, 600) });
    expect([wrong.og, badKeys(wrong)]).toEqual([null, ['editor.png']]);
  });

  it('a bad style sheet or logo is left out', async () => {
    const p = await good(undefined, { 'landing.css': 'a{background:url(x)}', 'logo.svg': '<svg onload="x()"/>' });
    expect([p.landingCss, p.logo, badKeys(p)]).toEqual([null, null, ['landing.css', 'logo.svg']]);
    const big = await good(undefined, { 'landing.css': ' '.repeat(PACK_FILES['landing.css'] + 1) });
    expect(badKeys(big)).toEqual(['landing.css']);
  });

  it.skipIf(!posix)('no link and nothing but a regular file is read; the folder itself may be a link', async () => {
    const dir = await made();
    await fs.rm(path.join(dir, 'landing.css'));
    await fs.symlink('/etc/hostname', path.join(dir, 'landing.css'));
    await fs.rm(path.join(dir, 'logo.svg'));
    await fs.mkdir(path.join(dir, 'logo.svg'));
    const r = await readBrandPack(dir);
    expect(r.ok && r.pack.problems.filter((p) => p.kind === 'bad').map((p) => `${p.key} ${p.message}`)).toEqual(['landing.css is a symbolic link', 'logo.svg is not a regular file']);
    const link = `${dir}-current`;
    await fs.symlink(dir, link);
    closers.push(() => fs.rm(link));
    const via = await readBrandPack(link);
    expect(via.ok && via.pack.dir).toBe(await fs.realpath(dir));
    await fs.rename(path.join(dir, 'brand.yaml'), path.join(dir, 'other.yaml'));
    await fs.symlink('other.yaml', path.join(dir, 'brand.yaml'));
    const linked = await readBrandPack(dir);
    expect(linked.ok ? null : linked.problem).toMatch(/brand\.yaml is a symbolic link/);
  });

  it.skipIf(!posix || process.getuid?.() === 0)("rootOnly (backend: docker): somebody else's folder is refused", async () => {
    const r = await readBrandPack(await made(), { rootOnly: true });
    expect(r.ok ? null : r.problem).toMatch(/must be owned by root and writable by nobody else/);
  });
});

describe('landingCssProblem and svgProblem', () => {
  it.each(['a{}</style>', 'a{b:\\75rl(x)}', '@IMPORT "x"', '@font-face{}', 'a{b:URL(x)}', 'a{b:src("x")}', 'a{b:-webkit-image-set("x" 1x)}', 'a\u0000b', 'a\u001bb'])('refuses the style %j', (css) => {
    expect(landingCssProblem(css)).not.toBeNull();
  });
  it('takes gradients, variables, media rules and line breaks', () => {
    expect(landingCssProblem('@media (min-width: 60rem) {\r\n\t.sub > .b { color: var(--b); }\n}')).toBeNull();
  });
  it.each([
    'text',
    '<svg><script>x</script></svg>',
    '<svg><ScRiPt/></svg>',
    '<svg onload="x"/>',
    "<svg><a\nonclick = 'x'/></svg>",
    '<svg><foreignObject/></svg>',
    '<svg xmlns:x="http://www.w3.org/2000/svg"><x:script>x</x:script></svg>',
    '<svg xmlns:x="http://www.w3.org/2000/svg"><x:foreignObject/></svg>',
    '<svg xmlns:h="http://www.w3.org/1999/xhtml"><h:iframe/></svg>',
    '<svg xmlns:é="http://www.w3.org/1999/xhtml"><é:object/></svg>',
    '<svg><embed/></svg>',
    '<svg><handler/></svg>',
    '<svg><image href="https://x.example/a.png"/></svg>',
    '<svg><use xlink:href="other.svg#a"/></svg>',
    '<svg><image href="data:image/svg+xml;base64,AA"/></svg>',
    '<svg><a href="javascript:x"/></svg>',
    '<svg><a href="&#106;avascript:x"/></svg>',
    '<svg><style>@import "x"</style></svg>',
    '<svg><rect fill="url(https://x.example/#a)"/></svg>',
    '<!DOCTYPE svg><svg/>',
    '<!ENTITY a "b"><svg/>',
  ])('refuses the SVG %j', (svg) => {
    expect(svgProblem(svg)).not.toBeNull();
  });
  it("takes a drawing program's own namespaces", () => {
    expect(svgProblem('<svg xmlns="http://www.w3.org/2000/svg" xmlns:tool="http://tool.example/ns"><tool:view tool:zoom="1"/><path d="M0 0"/></svg>')).toBeNull();
  });
  it('takes gradients and references within the file', () => {
    expect(svgProblem('<svg xmlns="http://www.w3.org/2000/svg"><g id="a"/><use href="#a"/><rect fill="url(#g)"/><image href="data:image/png;base64,AA"/></svg>')).toBeNull();
  });
});

it('the spec names every text, colour and file (§13.18)', async () => {
  const spec = await fs.readFile(path.join(SAMPLE_PACK, '../../../../docs/spec.md'), 'utf8');
  const section = spec.slice(spec.indexOf('### 13.18 Brands'), spec.indexOf('\n## 14. '));
  for (const name of [...Object.keys(BRAND_TEXTS), ...BRAND_COLORS, ...Object.keys(PACK_FILES)]) expect(section, name).toContain(`\`${name}\``);
});
