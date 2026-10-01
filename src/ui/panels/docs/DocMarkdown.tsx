/**
 * Markdown renderer for documentation pages: reading typography, heading anchors (ids from
 * pages.ts, so `page.md#anchor` links and the outline agree), link routing through `onLink`,
 * keyboard shortcuts in code spans rendered as keycaps, scrollable tables and ASCII diagrams.
 */
import { memo, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Box, IconButton, Tooltip, type SxProps, type Theme } from '@mui/material';
import { alpha } from '@mui/material/styles';
import CheckIcon from '@mui/icons-material/Check';
import ContentCopyOutlined from '@mui/icons-material/ContentCopyOutlined';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import { monoFont } from '../../theme';
import { resolveDocLink, type DocLink, type DocPage } from './pages';

export interface DocMarkdownProps {
  page: DocPage;
  pageIds: ReadonlySet<string>;
  /** An internal link (page, anchor, node type, graph) was activated. */
  onLink(link: Exclude<DocLink, { kind: 'external' | 'unknown' }>): void;
}

const KEY_NAMES = 'Ctrl|Shift|Alt|Cmd|Option|Esc|Escape|Enter|Tab|Space|Delete|Del|Backspace|Home|End|PageUp|PageDown|Insert|F\\d{1,2}';
const KEY_TOKEN = `(?:${KEY_NAMES}|[A-Z0-9]|[\`/\\\\,.;'=\\-\\[\\]]|↑|↓|←|→)`;
const KEY_COMBO = new RegExp(`^${KEY_TOKEN}(?:\\+${KEY_TOKEN})*$`);

/**
 * True for code spans that are keyboard shortcuts ("Ctrl+Shift+P", "F5", "Esc", "Ctrl+`"). A lone
 * punctuation character is code, not a key — prose like "letters, `_`, `-` and `.`" stays text.
 */
export function isKeyCombo(text: string): boolean {
  const t = compact(text);
  return KEY_COMBO.test(t) && !/^[0-9]+$/.test(t) && !/^[`/\\,.;'=\-[\]]$/.test(t);
}

/** "Ctrl + Z" → "Ctrl+Z". */
function compact(text: string): string {
  return text.trim().replace(/\s*\+\s*(?=\S)/g, '+');
}

/** Split "Ctrl+Shift+P" into keys; a trailing "+" key stays ("Ctrl++"). */
export function splitKeys(text: string): string[] {
  const t = compact(text);
  if (t.endsWith('++')) return [...t.slice(0, -2).split('+'), '+'];
  return t.split('+');
}

function Keycaps({ text }: { text: string }) {
  const keys = splitKeys(text);
  return (
    <Box component="span" className="hlg-keys" sx={{ whiteSpace: 'nowrap' }}>
      {keys.map((k, i) => (
        <Box component="span" key={i}>
          {i > 0 && (
            <Box component="span" sx={{ color: 'text.secondary', mx: 0.25, fontSize: '0.85em' }}>
              +
            </Box>
          )}
          <Box component="kbd">{k}</Box>
        </Box>
      ))}
    </Box>
  );
}

/** Keep our in-app link schemes (react-markdown strips unknown protocols); everything else as usual. */
export function docUrlTransform(url: string): string {
  return /^(docs|node|graph):/i.test(url) ? url : defaultUrlTransform(url);
}

/** A code block with a copy button (shown on hover / focus). */
function CodeBlock({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const text = (ref.current?.textContent ?? '').replace(/\n$/, '');
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => setCopied(false),
    );
  };
  return (
    <Box className="hlg-codeblock" sx={{ position: 'relative', '&:hover .hlg-copy, & .hlg-copy:focus-visible': { opacity: 1 } }}>
      <pre ref={ref}>{children}</pre>
      <Tooltip title={copied ? 'Copied' : 'Copy'}>
        <IconButton
          className="hlg-copy"
          aria-label={copied ? 'Copied' : 'Copy code'}
          onClick={copy}
          sx={(t) => ({ position: 'absolute', top: 6, right: 6, opacity: 0, transition: 'opacity 0.12s', bgcolor: t.palette.hlg.widget, border: `1px solid ${t.palette.hlg.border}` })}
        >
          {copied ? <CheckIcon sx={{ fontSize: 14, color: 'success.main' }} /> : <ContentCopyOutlined sx={{ fontSize: 14 }} />}
        </IconButton>
      </Tooltip>
    </Box>
  );
}

function textOf(children: ReactNode): string {
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(textOf).join('');
  return '';
}

export const docSx: SxProps<Theme> = (t) => ({
  fontSize: 14,
  lineHeight: 1.7,
  color: 'text.primary',
  overflowWrap: 'break-word',
  '& > :first-of-type': { mt: 0 },
  '& p, & ul, & ol, & pre, & blockquote, & .hlg-table': { my: 1.5 },
  '& h1, & h2, & h3, & h4, & h5, & h6': {
    position: 'relative',
    fontWeight: 650,
    lineHeight: 1.3,
    scrollMarginTop: 16,
    '&:hover .hlg-anchor, & .hlg-anchor:focus-visible': { opacity: 1 },
  },
  '& h1': { fontSize: 28, mt: 0, mb: 2, letterSpacing: '-0.01em' },
  '& h2': { fontSize: 20, mt: 4.5, mb: 1.25, pb: 0.75, borderBottom: `1px solid ${t.palette.hlg.border}` },
  '& h3': { fontSize: 16, mt: 3, mb: 1 },
  '& h4, & h5, & h6': { fontSize: 14, mt: 2.5, mb: 0.75 },
  '& .hlg-anchor': {
    position: 'absolute',
    left: -22,
    width: 18,
    textAlign: 'center',
    opacity: 0,
    color: 'text.secondary',
    textDecoration: 'none',
    fontWeight: 400,
    transition: 'opacity 0.12s',
    '&:hover': { color: 'primary.main' },
  },
  '& ul, & ol': { pl: 3 },
  '& li + li': { mt: 0.5 },
  '& li > p': { my: 0.5 },
  '& a': { color: t.palette.mode === 'dark' ? '#4daafc' : '#005fb8', textDecoration: 'none', '&:hover': { textDecoration: 'underline' } },
  '& .hlg-broken-link': { textDecoration: `underline dotted ${t.palette.error.main}`, cursor: 'help' },
  '& code': {
    fontFamily: monoFont,
    fontSize: '0.86em',
    px: 0.6,
    py: 0.2,
    borderRadius: 0.75,
    bgcolor: alpha(t.palette.text.primary, t.palette.mode === 'dark' ? 0.1 : 0.07),
  },
  '& pre': {
    p: 1.75,
    borderRadius: 1.5,
    overflowX: 'auto',
    bgcolor: t.palette.mode === 'dark' ? '#181818' : '#f6f8fa',
    border: `1px solid ${t.palette.hlg.border}`,
    lineHeight: 1.45,
  },
  '& pre code': { p: 0, bgcolor: 'transparent', fontSize: 12.5, whiteSpace: 'pre' },
  '& kbd': {
    fontFamily: 'inherit',
    fontSize: '0.8em',
    fontWeight: 600,
    px: 0.75,
    py: 0.2,
    borderRadius: 0.75,
    border: `1px solid ${t.palette.hlg.widgetBorder}`,
    borderBottomWidth: 2,
    bgcolor: t.palette.hlg.widget,
    color: 'text.primary',
    whiteSpace: 'nowrap',
  },
  '& blockquote': {
    mx: 0,
    px: 2,
    py: 1,
    borderLeft: `3px solid ${t.palette.primary.main}`,
    borderRadius: '0 6px 6px 0',
    bgcolor: alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.09 : 0.06),
    '& > :first-of-type': { mt: 0 },
    '& > :last-child': { mb: 0 },
  },
  '& .hlg-table': { overflowX: 'auto', maxWidth: '100%' },
  '& table': { borderCollapse: 'collapse', fontSize: 13.5, minWidth: '50%' },
  '& th, & td': { border: `1px solid ${t.palette.hlg.border}`, px: 1.25, py: 0.6, textAlign: 'left', verticalAlign: 'top' },
  '& th': { bgcolor: alpha(t.palette.text.primary, 0.05), fontWeight: 600 },
  '& hr': { border: 0, borderTop: `1px solid ${t.palette.hlg.border}`, my: 3 },
  '& img': { maxWidth: '100%' },
  '& input[type=checkbox]': { mr: 0.75, verticalAlign: 'middle' },
});

/** A documentation page. */
export const DocMarkdown = memo(function DocMarkdown({ page, pageIds, onLink }: DocMarkdownProps) {
  const components = useMemo<Components>(() => {
    const idByLine = new Map(page.headings.map((h) => [h.line, h.id]));
    const heading =
      (level: 1 | 2 | 3 | 4 | 5 | 6) =>
      ({ node, children }: { node?: { position?: { start: { line: number } } }; children?: ReactNode }) => {
        const id = node?.position ? idByLine.get(node.position.start.line) : undefined;
        const Tag = `h${level}` as const;
        return (
          <Tag id={id}>
            {id && level > 1 && (
              <a
                className="hlg-anchor"
                href={`#${id}`}
                aria-label={`Link to section ${textOf(children)}`}
                onClick={(e: MouseEvent) => {
                  e.preventDefault();
                  onLink({ kind: 'page', page: page.id, anchor: id });
                }}
              >
                #
              </a>
            )}
            {children}
          </Tag>
        );
      };
    return {
      h1: heading(1),
      h2: heading(2),
      h3: heading(3),
      h4: heading(4),
      h5: heading(5),
      h6: heading(6),
      a: ({ href, children }) => {
        const link = resolveDocLink(href ?? '', page.id, pageIds);
        if (link.kind === 'external') {
          return (
            <a href={link.href} target="_blank" rel="noopener noreferrer">
              {children}
              <OpenInNewIcon aria-label="(opens in a new tab)" sx={{ fontSize: '0.8em', ml: 0.25, verticalAlign: '-0.05em', opacity: 0.7 }} />
            </a>
          );
        }
        if (link.kind === 'unknown') {
          return (
            <span className="hlg-broken-link" title={`Link target not found: ${link.href}`}>
              {children}
            </span>
          );
        }
        return (
          <a
            href={href}
            data-doc-link={link.kind}
            onClick={(e: MouseEvent) => {
              e.preventDefault();
              onLink(link);
            }}
          >
            {children}
          </a>
        );
      },
      code: ({ children, className }) => {
        const text = textOf(children);
        const block = /\n/.test(text) || (className ?? '').startsWith('language-');
        if (!block && isKeyCombo(text)) return <Keycaps text={text} />;
        return <code className={className}>{children}</code>;
      },
      pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
      table: ({ children }) => (
        <div className="hlg-table">
          <table>{children}</table>
        </div>
      ),
    };
  }, [page, pageIds, onLink]);

  return (
    <Box className="hlg-doc" sx={docSx}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={docUrlTransform}>
        {page.markdown}
      </ReactMarkdown>
    </Box>
  );
});
