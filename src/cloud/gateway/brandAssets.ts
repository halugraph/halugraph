/**
 * *(brands, spec §13.18)* The files of a brand pack that its pages load, as public files (`publicFiles.ts`): the font and the
 * logo at `/_/brand/<16 hex>/<file>` — the start of the content's SHA-256, so they are kept for a year — and the icons under
 * their usual names, the pack's or ones made of the name's first letter. Answered from memory.
 */
import type { BrandPack } from '../brandPack';
import { letterIcons } from './brandIcon';
import type { BrandAssets } from './brandLook';
import { contentHash, iconAnswers, type PublicAnswer } from './publicFiles';
import { NOINDEX } from './site';

/** An SVG opened by itself runs nothing and loads nothing. */
export const SVG_CSP = "default-src 'none'; sandbox";

/** Where the pages find the pack's files, and every answer the public host adds or replaces for them. */
export function brandAssets(pack: BrandPack): { assets: BrandAssets; answers: Map<string, PublicAnswer>; icons: ReadonlyMap<string, PublicAnswer> } {
  const answers = new Map<string, PublicAnswer>();
  const add = (body: Buffer | null, name: string, headers: Record<string, string>): string | null => {
    if (body === null) return null;
    const path = `/_/brand/${contentHash(body)}/${name}`;
    const common = { 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin', 'x-robots-tag': NOINDEX };
    answers.set(path, { status: 200, headers: { ...headers, ...common }, body });
    return path;
  };
  const font = add(pack.font, 'font.woff2', { 'content-type': 'font/woff2' });
  const logo = add(pack.logo, 'logo.svg', { 'content-type': 'image/svg+xml', 'content-security-policy': SVG_CSP });
  const look = pack.brand.look!;
  const icons = iconAnswers(pack.icons ?? letterIcons(pack.brand.name, look.colors[look.modes[0]]!), SVG_CSP);
  return { assets: { font, logo, css: pack.landingCss }, answers: new Map([...answers, ...icons]), icons };
}
