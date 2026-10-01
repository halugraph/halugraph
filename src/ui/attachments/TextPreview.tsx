/**
 * Text attachments in the viewer: CSV as a table (sticky header, first MAX_ROWS rows), JSON pretty-
 * printed, anything else as monospaced text. Loads at most MAX_PREVIEW_BYTES (a note says when cut).
 */
import { useEffect, useState } from 'react';
import { Box, CircularProgress, Typography } from '@mui/material';
import { monoFont } from '../theme';
import { formatBytes, parseCsv, prettyJson } from './model';

/** Bytes of a text attachment the viewer loads. */
export const MAX_PREVIEW_BYTES = 1024 * 1024;
/** CSV rows the table shows. */
export const MAX_ROWS = 1000;

type Loaded = { text: string; cut: boolean } | { error: string };

async function loadText(url: string, signal: AbortSignal): Promise<{ text: string; cut: boolean }> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const cut = buf.byteLength > MAX_PREVIEW_BYTES;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(cut ? buf.slice(0, MAX_PREVIEW_BYTES) : buf);
  return { text, cut };
}

export interface TextPreviewProps {
  url: string;
  mime: string;
  name: string;
}

/** The text / CSV / JSON preview. */
export function TextPreview({ url, mime, name }: TextPreviewProps) {
  const [loaded, setLoaded] = useState<{ url: string; value: Loaded } | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    loadText(url, ctrl.signal).then(
      (v) => setLoaded({ url, value: v }),
      (e: unknown) => {
        if (!ctrl.signal.aborted) setLoaded({ url, value: { error: e instanceof Error ? e.message : String(e) } });
      },
    );
    return () => ctrl.abort();
  }, [url]);

  const value = loaded?.url === url ? loaded.value : null;
  if (!value) {
    return (
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
        <CircularProgress size={24} aria-label={`Loading ${name}`} />
      </Box>
    );
  }
  if ('error' in value) {
    return (
      <Typography sx={{ p: 2, color: 'error.main' }} role="alert">
        Could not load {name}: {value.error}
      </Typography>
    );
  }
  const m = mime.toLowerCase();
  const isCsv = m.includes('csv') || /\.csv$/i.test(name) || m.includes('tab-separated-values');
  const isJson = m.includes('json') || /\.json$/i.test(name);
  const note = value.cut ? `Showing the first ${formatBytes(MAX_PREVIEW_BYTES)}.` : null;

  if (isCsv) {
    const { rows, truncated } = parseCsv(value.text, MAX_ROWS);
    const [head = [], ...body] = rows;
    const cols = Math.max(head.length, ...body.map((r) => r.length));
    return (
      <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
        <Box sx={{ flex: 1, overflow: 'auto' }} tabIndex={0} aria-label={`${name} (table)`}>
          <Box
            component="table"
            data-testid="csv-table"
            sx={(t) => ({
              borderCollapse: 'collapse',
              fontSize: 12.5,
              fontFamily: monoFont,
              minWidth: '100%',
              '& th, & td': { border: `1px solid ${t.palette.hlg.border}`, px: 1, py: 0.375, textAlign: 'left', whiteSpace: 'nowrap', maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis' },
              '& th': { position: 'sticky', top: 0, bgcolor: t.palette.hlg.sidebar, fontWeight: 600, zIndex: 1 },
              '& tbody tr:nth-of-type(even)': { bgcolor: t.palette.action.hover },
              // as narrow as its numbers (the table is at least 100% wide: without this the row numbers got a data column's width)
              '& td.hlg-rownum, & th.hlg-rownum': { color: 'text.secondary', textAlign: 'right', userSelect: 'none', width: '1%' },
            })}
          >
            <thead>
              <tr>
                <th className="hlg-rownum" scope="col" aria-label="Row" />
                {Array.from({ length: cols }, (_, i) => (
                  <th key={i} scope="col">
                    {head[i] ?? ''}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {body.map((r, ri) => (
                <tr key={ri}>
                  <td className="hlg-rownum">{ri + 1}</td>
                  {Array.from({ length: cols }, (_, i) => (
                    <td key={i} title={r[i] ?? ''}>
                      {r[i] ?? ''}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </Box>
        </Box>
        <Typography variant="caption" sx={{ color: 'text.secondary', px: 1, py: 0.5, flexShrink: 0 }}>
          {body.length} row{body.length === 1 ? '' : 's'} × {cols} column{cols === 1 ? '' : 's'}
          {truncated ? ` — only the first ${MAX_ROWS} rows are shown.` : ''} {note}
        </Typography>
      </Box>
    );
  }

  const pretty = isJson ? prettyJson(value.text) : null;
  return (
    <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <Box
        component="pre"
        data-testid="text-preview"
        tabIndex={0}
        aria-label={name}
        sx={{ flex: 1, m: 0, p: 1.5, overflow: 'auto', fontFamily: monoFont, fontSize: 12.5, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
      >
        {pretty ?? value.text}
      </Box>
      {(note || (isJson && pretty === null)) && (
        <Typography variant="caption" sx={{ color: 'text.secondary', px: 1.5, py: 0.5, flexShrink: 0 }}>
          {isJson && pretty === null ? 'Not valid JSON — shown as text. ' : ''}
          {note}
        </Typography>
      )}
    </Box>
  );
}
