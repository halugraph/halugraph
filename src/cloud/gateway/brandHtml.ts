/**
 * *(brands, spec §13.18)* A brand in the static pages of the editor and the dashboard: `brandedHtml` puts the data block
 * (`shared/pageBrand.ts`) and the start's style right after `<meta charset>`, gives the page the brand's title and icons, and puts its
 * own theme script in place of the page's, so that the first frame, before any file of the page has loaded, has the brand's colours. It is
 * done once per build; without a brand the pages are not touched. Pure.
 *
 * A build of an older release gets the same: it knows nothing of the block, but starts in the brand's colours too.
 */
import { escapeHtml } from '../../server/html';
import type { BrandLook } from '../../shared/brand';
import type { BrandMode } from '../../shared/brandColors';
import { BRAND_BLOCK_ID, BRAND_ICON, PAGE_TEXT_KEYS, type PageBrand } from '../../shared/pageBrand';
import type { SiteBrand } from '../siteBrand';
import { colorScheme, type BrandAssets } from './brandLook';
import { scriptSafeJson } from './site';
import { injectAfterCharset, replaceTitle } from './uiStatic';

/** What the pages are told of a brand with a look of its own. */
export function pageBrand(words: SiteBrand, look: BrandLook, assets: Pick<BrandAssets, 'logo'>): PageBrand {
  const { name, aiName, wordmark, attribution } = words.brand;
  return { name, site: words.site, aiName, wordmark, logo: assets.logo, look, attribution, agents: words.offer, texts: Object.fromEntries(PAGE_TEXT_KEYS.map((k) => [k, words.text(k)])) };
}

/** `editor`: starts in the brand's first mode; `dashboard`: in the system's, as each does for halugraph. */
export type PageKind = 'editor' | 'dashboard';

/**
 * The page's one inline script (its hash is in the page's CSP): `startMode` of `shared/pageBrand.ts`, before there is a module. The same
 * text for every brand.
 */
export function startScript(kind: PageKind): string {
  const system = kind === 'dashboard' ? `if (m.indexOf(t) < 0) t = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'; ` : '';
  return `try { var e = document.documentElement, l = JSON.parse(document.getElementById('${BRAND_BLOCK_ID}').textContent).look, m = l.modes, t = null; try { t = localStorage.getItem('halugraph.theme'); } catch (x) {} ${system}if (m.indexOf(t) < 0) t = m[0]; e.style.background = l.colors[t].editor; e.classList.toggle('boot-light', t === 'light'); } catch (x) {}`;
}

/** The start's style: the background without the script too, the font, and the editor's loading page in the brand's look. */
function startStyle(look: BrandLook, font: string | null): string {
  const boot = (mode: BrandMode) => {
    const c = look.colors[mode];
    const at = mode === 'light' ? ':root.boot-light' : ':root:not(.boot-light)';
    return c === undefined ? '' : `${at} .boot { color: ${c.text}; } ${at} .boot a { color: ${c.link}; } ${at} .boot-bar::before { background: ${c.accent}; } `;
  };
  const family = look.fontFamily === null || font === null ? '' : `@font-face { font-family: "${look.fontFamily}"; src: url("${font}") format("woff2"); font-display: swap; } :root .boot { font-family: "${look.fontFamily}", system-ui, sans-serif; } `;
  return `${family}:root { background: ${look.colors[look.modes[0]]!.editor}; } ${boot('dark')}${boot('light')}:root .boot > svg { display: none; } :root .boot::before { content: ''; width: 40px; height: 40px; background: url("${BRAND_ICON}") center / contain no-repeat; }`;
}

const ICON_LINK_RE = /[ \t]*<link\s(?=[^>]*\brel="(?:icon|apple-touch-icon)")(?:[^>"]|"[^"]*")*>\n?/g;
const SCHEME_RE = /(<meta name="color-scheme" content=")[^"]*(")/;
/** An inline script that reads the stored theme. */
const THEME_SCRIPT_RE = /<script>(?:(?!<\/script)[\s\S])*halugraph\.theme(?:(?!<\/script)[\s\S])*<\/script>/;

export function brandedHtml(html: string, kind: PageKind, brand: PageBrand, assets: Pick<BrandAssets, 'font'>): string {
  const { look } = brand;
  const script = `<script>${startScript(kind)}</script>`;
  let out = replaceTitle(html, brand.name).replace(ICON_LINK_RE, '').replace(SCHEME_RE, (_all, before: string, after: string) => `${before}${colorScheme(look)}${after}`);
  const own = THEME_SCRIPT_RE.test(out);
  out = out.replace(THEME_SCRIPT_RE, () => script);
  const font = look.fontFamily === null || assets.font === null ? '' : `<link rel="preload" href="${escapeHtml(assets.font)}" as="font" type="font/woff2" crossorigin>`;
  const icons = `<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="${BRAND_ICON}" type="image/svg+xml"><link rel="apple-touch-icon" href="/apple-touch-icon.png">`;
  return injectAfterCharset(out, `<script type="application/json" id="${BRAND_BLOCK_ID}">${scriptSafeJson(brand)}</script><style>${startStyle(look, assets.font)}</style>${font}${icons}${own ? '' : script}`);
}
