/**
 * *(M7, finding 42)* Plain text whose `` `…` `` parts show as code — for a server string inside halugraph's own notes
 * (the launcher's sign-in hint). Never Markdown: in the cloud the string comes from the untrusted workspace, and it
 * must not become a link, an image or markup (`state/mdText.ts`).
 */
import { Fragment } from 'react';
import { Box } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { inlineCodeParts } from '../state/mdText';
import { monoFont } from '../theme';

export function InlineCodeText({ text }: { text: string }) {
  return (
    <Box component="span" sx={{ overflowWrap: 'anywhere' }}>
      {inlineCodeParts(text).map((p, i) =>
        p.code ? (
          <Box
            key={i}
            component="code"
            sx={(t) => ({ fontFamily: monoFont, fontSize: '0.92em', px: 0.5, py: 0.125, borderRadius: 0.5, bgcolor: alpha(t.palette.text.primary, 0.08) })}
          >
            {p.text}
          </Box>
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        ),
      )}
    </Box>
  );
}
