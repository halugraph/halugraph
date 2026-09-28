import { useId } from 'react';

/** vibegraph mark: three patched nodes with a wire (inline SVG, scales with `size`). */
export function Logo({ size = 18 }: { size?: number }) {
  const gid = useId();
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
