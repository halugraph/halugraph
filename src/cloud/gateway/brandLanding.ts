/**
 * *(brands, spec §13.18)* The landing page of a site with a brand pack: halugraph's order and rules (`pages.ts` `landingPage`,
 * spec §13.14: static, no script but the JSON-LD block, the same for every visitor), in the brand's words, colours and shape, plus
 * the parts a pack can fill: badge, wordmark or logo, the line under the heading, a second button, links.
 *
 * What a pack's `landing.css` may rely on: the classes `top brand badge wordmark a b sub lede cta button shot how workspace
 * muted`, and with a style sheet one empty `<div class="backdrop">`. They change only like a text key (§13.18).
 */
import { escapeHtml } from '../../server/html';
import type { RichText } from '../../shared/brand';
import { DOWNLOADS_TEXT } from '../../shared/desktop';
import { SIGNUP_LINK } from '../../shared/cloudApi';
import { publicPageHeaders } from './csp';
import { landingBrandCss, NO_BRAND_ASSETS, tokensCss } from './brandLook';
import { downloadsSection, LANDING_RULES, screenshot, type LandingContext, type Page } from './pages';
import { jsonLd, shareTags } from './site';
import type { SiteBrand } from '../siteBrand';

/** A context whose brand has a look of its own (halugraph's page is `landingPage`'s). */
export type BrandedContext = LandingContext & { brand: SiteBrand };

const richHtml = (t: RichText, tone: 'a' | 'b') => `${escapeHtml(t.lead)}${t.accent === '' ? '' : `<span class="${tone}">${escapeHtml(t.accent)}</span>`}${escapeHtml(t.tail)}`;

/** The style of the brand's landing page and of `/_/download`; `more` goes before the pack's own sheet. */
export function brandedStyle(ctx: BrandedContext, more = '', o: { sheet: boolean } = { sheet: false }): string {
  const look = ctx.brand.brand.look!;
  const assets = ctx.brandAssets ?? NO_BRAND_ASSETS;
  // only the landing page may load the font (its CSP), and only it gets the pack's sheet
  return `\n${tokensCss(look)}${LANDING_RULES}${more}${landingBrandCss(look, o.sheet ? assets : NO_BRAND_ASSETS)}${o.sheet && assets.css !== null ? `${assets.css}\n` : ''}`;
}

/** The bar at the top: the logo or the wordmark, the badge, the way home. */
export function brandedTop(ctx: BrandedContext): string {
  const { brand } = ctx.brand;
  const logo = ctx.brandAssets?.logo ?? null;
  const mark =
    logo !== null
      ? `<img src="${escapeHtml(logo)}" alt="${escapeHtml(brand.name)}">`
      : `<span class="wordmark">${brand.wordmark.map((w) => (w.tone === 'plain' ? escapeHtml(w.text) : `<span class="${w.tone}">${escapeHtml(w.text)}</span>`)).join('')}</span>`;
  const b = brand.badge;
  const badge = b === null ? '' : ` ${b.href === null ? `<span class="badge">${escapeHtml(b.text)}</span>` : `<a class="badge" href="${escapeHtml(b.href)}">${escapeHtml(b.text)}</a>`}${b.note === null ? '' : ` <span class="muted">${escapeHtml(b.note)}</span>`}`;
  const home = brand.links.home === null ? '' : ` <a class="home muted" href="${escapeHtml(brand.links.home.href)}">${escapeHtml(brand.links.home.label)}</a>`;
  return `<header class="top"><a class="brand" href="/">${mark}</a>${badge}${home}</header>`;
}

/** The notice every site shows, the brand's links, and what it runs on. */
export function brandedFooter(ctx: BrandedContext): string {
  const { brand } = ctx.brand;
  const link = (href: string | null, text: string) => (href === null ? [] : [`<a href="${escapeHtml(href)}">${text}</a>`]);
  const links = [...link(brand.links.privacy, 'Privacy'), ...link(brand.links.terms, 'Terms'), ...(brand.attribution ? [escapeHtml(`Runs on halugraph ${ctx.version}`)] : [])];
  return `<footer><p class="muted">${escapeHtml(ctx.brand.text('landing.notice'))}</p>${links.length === 0 ? '' : `<p class="muted">${links.join(' · ')}</p>`}</footer>`;
}

export function brandedLandingPage(ctx: BrandedContext): Page {
  const { text, rich, ownAgent } = ctx.brand;
  const assets = ctx.brandAssets ?? NO_BRAND_ASSETS;
  const ogImageUrl = ctx.og === null ? null : ctx.og.url;
  const signup = ctx.auth === 'password' && ctx.signupOpen === true;
  const steps = [
    { term: text('landing.step1.term'), text: text(ownAgent ? 'landing.step1.ownAgent' : 'landing.step1') },
    { term: text('landing.step2.term'), text: text('landing.step2') },
    { term: text('landing.step3.term'), text: text(ctx.publish === true ? 'landing.step3.publish' : 'landing.step3') },
  ];
  const title = text('landing.title');
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
${shareTags({ publicUrl: ctx.publicUrl, ogImageUrl, page: 'landing', brand: ctx.brand })}
${assets.font === null ? '' : `<link rel="preload" href="${escapeHtml(assets.font)}" as="font" type="font/woff2" crossorigin>\n`}<script type="application/ld+json">${jsonLd({ publicUrl: ctx.publicUrl, version: ctx.version, ogImageUrl, brand: ctx.brand })}</script>
<style>${brandedStyle(ctx, '', { sheet: true })}</style>
</head>
<body>
${assets.css === null ? '' : '<div class="backdrop" aria-hidden="true"></div>\n'}${brandedTop(ctx)}
<main>
<h1>${richHtml(rich('landing.headline'), 'a')}</h1>
<p class="sub">${richHtml(rich(signup ? 'landing.sub' : 'landing.sub.closed'), 'b')}</p>
<p class="lede">${escapeHtml(text(ownAgent ? 'landing.lede.ownAgent' : 'landing.lede'))}</p>
${ctx.downloads ? `${downloadsSection(ctx.downloads, { heading: true })}\n<p class="or"><span>${escapeHtml(DOWNLOADS_TEXT.or)}</span></p>\n` : ''}<p class="cta"><a class="button" href="/_/auth/login?return=%2F" rel="nofollow">${escapeHtml(text('landing.signIn'))}</a>${signup ? ` <a class="button second" href="${SIGNUP_LINK.path}" rel="nofollow">${escapeHtml(text('landing.signUp'))}</a>` : ''}</p>
${ctx.og === null ? '' : screenshot(ctx.og, text('landing.imageAlt'))}<section class="how"><h2>${escapeHtml(text('landing.howTitle'))}</h2><ol>
${steps.map((s) => `<li><strong>${escapeHtml(s.term)}</strong> ${escapeHtml(s.text)}</li>`).join('\n')}
</ol></section>
<section class="workspace"><h2>${escapeHtml(text('landing.workspaceTitle'))}</h2><p>${escapeHtml(text('landing.workspace'))}</p></section>
</main>
${brandedFooter(ctx)}
</body>
</html>
`;
  return { status: 200, headers: { ...publicPageHeaders(ctx, { font: assets.font !== null }), 'content-type': 'text/html; charset=utf-8' }, body, indexable: true };
}
