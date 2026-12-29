import { BRAND } from '../ui/brand';

/** What the assistants' texts call this site: the brand's site name (spec §13.18), else halugraph. */
export const siteName = (): string => BRAND.site ?? BRAND.name;
