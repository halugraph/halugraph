/** *(brands, spec §13.18)* The real index.html of the editor and of the dashboard in the sample brand; the start script is run here. */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import type { Brand, BrandLook } from '../../shared/brand';
import { asPageBrand, type PageBrand } from '../../shared/pageBrand';
import { readBrandPack } from '../brandPack';
import { siteBrand } from '../siteBrand';
import { SAMPLE_PACK } from '../testing/samplePack';
import { brandedHtml, pageBrand, startScript, type PageKind } from './brandHtml';
import { inlineScriptHashes } from './csp';

const FILES: Record<PageKind, string> = { editor: '../../ui/index.html', dashboard: '../../dashboard/index.html' };
const raw = (kind: PageKind) => fs.readFileSync(path.join(__dirname, FILES[kind]), 'utf8');
const ASSETS = { font: '/_/brand/0123456789abcdef/font.woff2', logo: '/_/brand/0123456789abcdef/logo.svg' };

let brand: Brand;
let page: PageBrand;
beforeAll(async () => {
  const r = await readBrandPack(SAMPLE_PACK);
  if (!r.ok) throw new Error(r.problem);
  brand = r.pack.brand;
  page = make(brand);
});
const make = (b: Brand, look: Partial<BrandLook> = {}) => {
  const full = { ...b, look: { ...b.look!, ...look } };
  return pageBrand(siteBrand({ publicUrl: 'https://app.studio.example.org', brand: full }), full.look, ASSETS);
};
const blockOf = (html: string) => /<script type="application\/json" id="hlg-brand">(.*?)<\/script>/s.exec(html)![1];

describe.each(['editor', 'dashboard'] as const)('the page of the %s', (kind) => {
  it('has the block first, the title and icons of the brand and nothing visible of halugraph', () => {
    const html = brandedHtml(raw(kind), kind, page, ASSETS);
    expect(html).toMatch(/<meta charset="utf-8"\s*\/?>\s*<script type="application\/json" id="hlg-brand">/i);
    expect(asPageBrand(JSON.parse(blockOf(html)))).toEqual(page);
    expect(html).toContain('<title>Sample Studio</title>');
    expect(html.match(/rel="icon"/g)).toHaveLength(2);
    expect(html).not.toMatch(/<link[^>]*href="data:/);
    const said = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->|<[^>]*>/g, ' ');
    expect(said).not.toMatch(/halugraph/i);
  });
  it('has one inline script that a browser runs, and it is the start of the brand', () => {
    const html = brandedHtml(raw(kind), kind, page, ASSETS);
    // the block itself is hashed too, as every data block is; a browser never runs it
    const { [0]: block, length, ...rest } = inlineScriptHashes(html);
    expect([length, block.startsWith("'sha256-"), rest[1]]).toEqual([2, true, inlineScriptHashes(`<script>${startScript(kind)}</script>`)[0]]);
  });
  it('a page without a theme script gets one', () => {
    const html = brandedHtml('<!doctype html><html><head><meta charset="utf-8"><title>x</title></head><body></body></html>', kind, page, ASSETS);
    expect(html).toContain(startScript(kind));
  });
  it('the texts of a pack cannot leave the block or the title', () => {
    const evil = '</script><script>alert(1)</script>';
    const html = brandedHtml(raw(kind), kind, { ...page, name: evil, texts: { 'signIn.h1': evil } }, ASSETS);
    expect(html).not.toContain('<script>alert(1)');
    expect(inlineScriptHashes(html)).toHaveLength(2);
  });
  it('one mode: the colour scheme is that one', () => {
    const html = brandedHtml(raw(kind), kind, make(brand, { modes: ['light'], colors: { light: brand.look!.colors.light } }), ASSETS);
    if (/name="color-scheme"/.test(raw(kind))) expect(html).toMatch(/<meta name="color-scheme" content="light"/);
    expect(html).toContain(`:root { background: ${brand.look!.colors.light!.editor}; }`);
  });
});

it('the font is preloaded and used when the pack has one', () => {
  const html = brandedHtml(raw('editor'), 'editor', make(brand, { fontFamily: 'Sample Sans' }), ASSETS);
  expect(html).toContain('<link rel="preload" href="/_/brand/0123456789abcdef/font.woff2" as="font" type="font/woff2" crossorigin>');
  expect(html).toContain('@font-face { font-family: "Sample Sans"');
  expect(brandedHtml(raw('editor'), 'editor', make(brand, { fontFamily: null }), { font: null })).not.toContain('@font-face');
});

describe('the start script', () => {
  const run = (kind: PageKind, p: PageBrand, stored: string | null | Error, light = false) => {
    const root = { style: { background: '' }, light: false, classList: { toggle: (_c: string, on: boolean) => void (root.light = on) } };
    vm.runInNewContext(startScript(kind), {
      document: { documentElement: root, getElementById: () => ({ textContent: JSON.stringify(p) }) },
      localStorage: { getItem: () => { if (stored instanceof Error) throw stored; return stored; } },
      matchMedia: () => ({ matches: light }),
    });
    return [root.light ? 'light' : 'dark', root.style.background];
  };
  const is = (mode: 'dark' | 'light') => [mode, brand.look!.colors[mode]!.editor];
  it('starts in the stored mode, else as the page does', () => {
    const p = make(brand, { modes: ['dark', 'light'] });
    expect(run('editor', p, 'light')).toEqual(is('light'));
    expect(run('editor', p, 'dark')).toEqual(is('dark'));
    expect(run('editor', p, null, true)).toEqual(is('dark'));
    expect(run('dashboard', p, null, true)).toEqual(is('light'));
    expect(run('dashboard', p, null)).toEqual(is('dark'));
    expect(run('editor', p, new Error('storage is blocked'))).toEqual(is('dark'));
  });
  it('a brand with one mode has only that', () => {
    const p = make(brand, { modes: ['light'] });
    for (const kind of ['editor', 'dashboard'] as const) expect(run(kind, p, 'dark')).toEqual(is('light'));
  });
});
