/**
 * *(installers, spec §13.14 The sign-in page, Downloads)* The downloads card of the password sign-in page: the landing
 * page's words (`DOWNLOADS_TEXT`, `src/shared/desktop.ts`) and its three platforms in the same fixed order — Windows
 * (the installer, a download button), macOS (the one-liner, the preview tag while `macosPreview`), Linux (the
 * one-liner) —, none highlighted; the needs line with each dependency linked to its official page (`needsSegments`);
 * the link to `/_/download`.
 *
 * It is built from the gateway's data block `#hlg-downloads` (`readDownloadsBlock`, shape-checked with
 * `parseDownloadsBlock`: the DOM is untrusted). The block is there only while the release's downloads are installed, so
 * without it nothing is shown; it is read once, at the first render, so nothing appears afterwards. The account card's
 * link "Run halugraph on your computer" (`DOWNLOAD_LINK_TEXT`, `AccountCards.tsx`) uses the same block.
 */
import type { ReactNode } from 'react';
import { Box, Button, Chip, Link, Paper, Stack, Typography } from '@mui/material';
import { DOWNLOADS_BLOCK_ID, DOWNLOADS_TEXT, fillText, formatMb, needsSegments, oneLinerPieces, parseDownloadsBlock, type DownloadsBlock } from '../shared/desktop';

/** The account card's link to `/_/download` (shown only with downloads). */
export const DOWNLOAD_LINK_TEXT = 'Run halugraph on your computer';

/** The gateway's `#hlg-downloads` block of this page, or null (none, not JSON, not a `DownloadsBlock`). */
export function readDownloadsBlock(doc: Document = document): DownloadsBlock | null {
  const el = doc.getElementById(DOWNLOADS_BLOCK_ID);
  if (!el || el.tagName !== 'SCRIPT' || el.getAttribute('type') !== 'application/json') return null;
  try {
    return parseDownloadsBlock(JSON.parse(el.textContent ?? ''));
  } catch {
    return null;
  }
}

const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/** The one-liner of macOS and Linux: one click selects all of it. */
function Command({ url }: { url: string }) {
  return (
    <Box
      component="code"
      sx={{
        display: 'block',
        mt: 0.75,
        px: 1,
        py: 0.75,
        borderRadius: 1,
        bgcolor: (t) => t.palette.hlg.editor,
        border: 1,
        borderColor: 'divider',
        fontFamily: MONO,
        fontSize: 12,
        lineHeight: 1.5,
        overflowWrap: 'anywhere',
        userSelect: 'all',
        WebkitUserSelect: 'all',
      }}
    >
      {/* the line breaks only between the pieces (after the scheme, before the script's name): never inside install.sh */}
      {oneLinerPieces(url).flatMap((piece, i) => (i ? [<wbr key={`w${i}`} />, piece] : [piece]))}
    </Box>
  );
}

/** A platform: its name (with a tag) or a button, then the rest. */
function Platform({ os, children }: { os: 'windows' | 'macos' | 'linux'; children: ReactNode }) {
  return (
    <Box component="li" data-os={os} sx={{ listStyle: 'none', p: 1.5, border: 1, borderColor: 'divider', borderRadius: 1, minWidth: 0 }}>
      {children}
    </Box>
  );
}

const Note = ({ children }: { children: ReactNode }) => (
  <Typography color="text.secondary" sx={{ fontSize: 12, mt: 0.75 }}>
    {children}
  </Typography>
);

export function DownloadsCard({ block }: { block: DownloadsBlock }) {
  return (
    <Paper
      component="section"
      aria-labelledby="hlg-dl-heading"
      variant="outlined"
      data-testid="downloads"
      sx={{ bgcolor: (t) => t.palette.hlg.sidebar, borderColor: 'divider', px: { xs: 2.5, sm: 3.5 }, py: { xs: 2.5, sm: 3 } }}
    >
      <Typography id="hlg-dl-heading" component="h2" sx={{ fontSize: 17, fontWeight: 600, mb: 1.5 }}>
        {DOWNLOADS_TEXT.heading}
      </Typography>
      <Stack component="ul" spacing={1} sx={{ m: 0, p: 0 }}>
        <Platform os="windows">
          <Button variant="contained" size="small" component="a" href={block.windows.href} download>
            {DOWNLOADS_TEXT.windowsButton}
          </Button>
          <Note>{fillText(DOWNLOADS_TEXT.windowsNote, { size: formatMb(block.windows.size) })}</Note>
          <Note>{DOWNLOADS_TEXT.windowsUnsigned}</Note>
        </Platform>
        <Platform os="macos">
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5 }}>
            <Typography component="strong" sx={{ fontWeight: 600, fontSize: 14 }}>
              macOS
            </Typography>
            {block.macosPreview ? <Chip label={DOWNLOADS_TEXT.macosPreview} size="small" variant="outlined" sx={{ height: 20, fontSize: 11, color: 'text.secondary' }} /> : null}
          </Stack>
          <Command url={block.installSh} />
          <Note>{DOWNLOADS_TEXT.macosNote}</Note>
        </Platform>
        <Platform os="linux">
          <Typography component="strong" sx={{ fontWeight: 600, fontSize: 14 }}>
            Linux
          </Typography>
          <Command url={block.installSh} />
          <Note>{DOWNLOADS_TEXT.linuxNote}</Note>
        </Platform>
      </Stack>
      <Typography data-testid="downloads-needs" color="text.secondary" sx={{ fontSize: 12.5, mt: 1.75 }}>
        {needsSegments().map((s, i) =>
          s.href ? (
            <Link key={i} href={s.href} underline="hover">
              {s.text}
            </Link>
          ) : (
            <span key={i}>{s.text}</span>
          ),
        )}
      </Typography>
      <Typography sx={{ fontSize: 12.5, mt: 1 }}>
        <Link href={block.all} underline="hover">
          {DOWNLOADS_TEXT.allDownloads}
        </Link>
      </Typography>
    </Paper>
  );
}
