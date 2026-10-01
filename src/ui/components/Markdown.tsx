/**
 * Markdown renderer (react-markdown + GFM) styled for the app: compact typography, code blocks in
 * the monospace font, bordered tables, links opening in a new tab. Raw HTML is not rendered.
 */
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Box, type SxProps, type Theme } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { monoFont } from '../theme';

const components: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
};

const markdownSx: SxProps<Theme> = (theme) => ({
  fontSize: 13,
  lineHeight: 1.6,
  color: 'text.primary',
  overflowWrap: 'anywhere',
  '& > :first-of-type': { mt: 0 },
  '& > :last-child': { mb: 0 },
  '& p, & ul, & ol, & pre, & table, & blockquote': { my: 1 },
  '& h1, & h2, & h3, & h4, & h5, & h6': { mt: 2, mb: 1, lineHeight: 1.3, fontWeight: 600 },
  '& h1': { fontSize: 20 },
  '& h2': { fontSize: 17 },
  '& h3': { fontSize: 15 },
  '& h4, & h5, & h6': { fontSize: 13 },
  '& ul, & ol': { pl: 3 },
  '& li + li': { mt: 0.25 },
  '& a': { color: 'primary.main', textDecoration: 'none', '&:hover': { textDecoration: 'underline' } },
  '& code': {
    fontFamily: monoFont,
    fontSize: '0.92em',
    px: 0.5,
    py: 0.125,
    borderRadius: 0.5,
    bgcolor: alpha(theme.palette.text.primary, 0.08),
  },
  '& pre': {
    p: 1.25,
    borderRadius: 1,
    overflowX: 'auto',
    bgcolor: theme.palette.hlg.editor,
    border: `1px solid ${theme.palette.hlg.border}`,
  },
  '& pre code': { p: 0, bgcolor: 'transparent', fontSize: 12.5 },
  '& blockquote': { m: 0, pl: 1.5, borderLeft: `3px solid ${theme.palette.hlg.border}`, color: 'text.secondary' },
  '& table': { borderCollapse: 'collapse', display: 'block', overflowX: 'auto', maxWidth: '100%' },
  '& th, & td': { border: `1px solid ${theme.palette.hlg.border}`, px: 1, py: 0.5, textAlign: 'left' },
  '& th': { bgcolor: alpha(theme.palette.text.primary, 0.05), fontWeight: 600 },
  '& hr': { border: 0, borderTop: `1px solid ${theme.palette.hlg.border}`, my: 2 },
  '& img': { maxWidth: '100%' },
  '& input[type=checkbox]': { mr: 0.75, verticalAlign: 'middle' },
});

export interface MarkdownProps {
  children: string;
  sx?: SxProps<Theme>;
}

/** Render markdown text. */
export function Markdown({ children, sx }: MarkdownProps) {
  return (
    <Box className="hlg-markdown" sx={[markdownSx, ...(Array.isArray(sx) ? sx : sx ? [sx] : [])]}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {children}
      </ReactMarkdown>
    </Box>
  );
}
