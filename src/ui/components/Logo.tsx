import { useId, type ReactNode } from 'react';
import { Box, Typography } from '@mui/material';
import type { Theme } from '@mui/material/styles';
import type { SystemStyleObject } from '@mui/system';
import { BRAND_ICON } from '../../shared/pageBrand';
import { BRAND } from '../brand';

/** The icon of the site's brand (spec §13.18). */
export function BrandMark({ size }: { size: number }) {
  return <img src={BRAND_ICON} width={size} height={size} alt="" aria-hidden="true" draggable={false} style={{ display: 'block', flexShrink: 0, objectFit: 'contain' }} />;
}

/** The mark: halugraph's three patched nodes with a wire (inline SVG, scales with `size`), or the icon of the site's brand. */
export function Logo({ size = 18 }: { size?: number }) {
  const gid = useId();
  if (BRAND.icon !== null) return <BrandMark size={size} />;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#3794ff" />
          <stop offset="1" stopColor="#c586c0" />
        </linearGradient>
      </defs>
      <path d="M6 7 C 12 7, 10 17, 18 17" fill="none" stroke={`url(#${gid})`} strokeWidth="2" strokeLinecap="round" />
      <path d="M6 7 C 12 7, 12 7, 18 6" fill="none" stroke={`url(#${gid})`} strokeWidth="2" strokeLinecap="round" opacity="0.7" />
      <rect x="2" y="4" width="7" height="6" rx="2" fill="#3794ff" />
      <rect x="15" y="3" width="7" height="6" rx="2" fill="#8a7cf0" />
      <rect x="15" y="14" width="7" height="6" rx="2" fill="#c586c0" />
    </svg>
  );
}

interface LockupProps {
  size?: number;
  /** How the name is written; a pack's logo is only as high as `size` says. */
  sx?: SystemStyleObject<Theme>;
  /** The media query where a bar has no room for the name: the mark stands alone, also for a brand with a logo. */
  markOnly?: string;
  mark?: ReactNode;
  /** The element of the name (default `p`). */
  component?: 'p' | 'div';
}

/** A brand's name may be long (40 characters): in a full bar it gives way before anything else does. */
export const LOCKUP_SHRINKS = { flex: '0 9999 auto' } as const;

/**
 * Mark and name, as the top bars have them: the pack's logo, else the mark and the wordmark in its colours. A brand's name ends in "…" where
 * the bar has no room for all of it, and only the mark is left where it has none.
 */
export function Lockup({ size = 18, sx, markOnly, mark = <Logo size={size} />, component = 'p' }: LockupProps) {
  const hidden: SystemStyleObject<Theme> = markOnly === undefined ? {} : { [markOnly]: { display: 'none' } };
  const words = BRAND.wordmark?.map((w, i) => (
    <Box key={i} component="span" sx={{ whiteSpace: 'pre', color: w.tone === 'a' ? 'hlg.art.a' : w.tone === 'b' ? 'hlg.art.c' : 'inherit' }}>
      {w.text}
    </Box>
  ));
  if (BRAND.logo !== null)
    return (
      <>
        {markOnly !== undefined && (
          <Box component="span" sx={{ display: 'none', [markOnly]: { display: 'block' } }}>
            {mark}
          </Box>
        )}
        <Box component="img" src={BRAND.logo} alt={BRAND.name} draggable={false} sx={{ display: 'block', height: size + 6, maxWidth: 200, objectFit: 'contain', objectPosition: 'left', ...LOCKUP_SHRINKS, minWidth: 0, ...hidden }} />
      </>
    );
  if (words !== undefined)
    // one line high: a name that has less than 4em there wraps out of sight
    return (
      <Box data-testid="lockup" title={BRAND.name} sx={{ ...LOCKUP_SHRINKS, minWidth: size, height: size + 2, overflow: 'hidden', display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 0.75 }}>
        {mark}
        <Typography component={component} sx={{ ...sx, lineHeight: `${size + 2}px`, flex: '1 1 4em', minWidth: 0, maxWidth: 'max-content', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', ...hidden }}>
          {words}
        </Typography>
      </Box>
    );
  return (
    <>
      {mark}
      <Typography component={component} sx={{ ...sx, ...hidden }}>
        {BRAND.name}
      </Typography>
    </>
  );
}
