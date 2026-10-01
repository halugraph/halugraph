/**
 * Collapsible Inspector section (VS Code side-bar style): an uppercase header with a chevron, an
 * optional count and right-aligned actions (using one opens a collapsed section). The open/closed
 * state of each section id is remembered in localStorage (per browser).
 */
import { useId, useState, type ReactNode } from 'react';
import { Box, ButtonBase, Collapse, Typography } from '@mui/material';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';

export const SECTIONS_STORAGE_KEY = 'halugraph.inspector.sections';

function readSections(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(SECTIONS_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function storeSection(id: string, open: boolean) {
  try {
    localStorage.setItem(SECTIONS_STORAGE_KEY, JSON.stringify({ ...readSections(), [id]: open }));
  } catch {
    // storage unavailable: the choice is just not remembered
  }
}

export interface SectionProps {
  /** Stable id (remembers open/closed). */
  id: string;
  title: string;
  /** Shown as a small badge after the title. */
  count?: number;
  defaultOpen?: boolean;
  /** Buttons on the right of the header (not inside the toggle). */
  actions?: ReactNode;
  children: ReactNode;
}

/** A collapsible section of the Inspector. */
export function Section({ id, title, count, defaultOpen = true, actions, children }: SectionProps) {
  const [open, setOpen] = useState(() => {
    const saved = readSections()[id];
    return typeof saved === 'boolean' ? saved : defaultOpen;
  });
  const bodyId = useId();
  const toggle = () => {
    const next = !open;
    setOpen(next);
    storeSection(id, next);
  };
  // An action (e.g. "+" add a port) changes the body: show it, or its result would be invisible.
  const openForAction = () => {
    if (open) return;
    setOpen(true);
    storeSection(id, true);
  };
  return (
    <Box component="section" aria-label={title} data-section={id} sx={{ borderTop: 1, borderColor: 'hlg.border' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', minHeight: 28, pr: 0.75, '&:hover .hlg-section-actions, &:focus-within .hlg-section-actions': { opacity: 1 } }}>
        <ButtonBase
          onClick={toggle}
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          sx={{
            flex: 1,
            justifyContent: 'flex-start',
            gap: 0.25,
            minHeight: 28,
            pl: 0.5,
            color: 'text.primary',
            '&.Mui-focusVisible': { outline: 1, outlineColor: 'primary.main', outlineOffset: -1 },
          }}
        >
          <ChevronRightIcon sx={{ fontSize: 18, color: 'text.secondary', transition: 'transform 120ms', transform: open ? 'rotate(90deg)' : 'none' }} />
          <Typography variant="overline" component="span" sx={{ lineHeight: 1, letterSpacing: '0.07em' }}>
            {title}
          </Typography>
          {count !== undefined && (
            <Box
              component="span"
              aria-label={`${count}`}
              sx={{ ml: 0.75, px: 0.75, borderRadius: 8, fontSize: 10.5, lineHeight: '16px', bgcolor: 'action.hover', color: 'text.secondary', fontWeight: 600 }}
            >
              {count}
            </Box>
          )}
        </ButtonBase>
        {actions && (
          <Box className="hlg-section-actions" onClickCapture={openForAction} sx={{ display: 'flex', gap: 0.25, opacity: open ? 1 : 0.6, transition: 'opacity 120ms' }}>
            {actions}
          </Box>
        )}
      </Box>
      <Collapse in={open} timeout={120} unmountOnExit>
        <Box id={bodyId} sx={{ px: 1.5, pb: 1.5, pt: 0.25 }}>
          {children}
        </Box>
      </Collapse>
    </Box>
  );
}
