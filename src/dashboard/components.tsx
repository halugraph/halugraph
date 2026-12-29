/** Small building blocks shared by the dashboard and the admin page. */
import { useState, type ReactNode } from 'react';
import {
  Alert,
  Avatar,
  Box,
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  LinearProgress,
  Paper,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material';
import DarkMode from '@mui/icons-material/DarkModeOutlined';
import LightMode from '@mui/icons-material/LightModeOutlined';
import type { CloudUsage } from '../shared/types';
import { zipTextParts } from '../shared/zipText';
import { BRAND } from '../ui/brand';
import { BrandMark, Lockup } from '../ui/components/Logo';
import { usageSummary } from './format';
import { DASH_LABELS } from './labels';
import { usePhone } from './phone/context';
import { Dialog } from './phone/Dialog';
import { HEADER_HEIGHT, LOW, sidePadding } from './phone/theme';
import { useThemeMode } from './themeMode';

/** *(sign-up)* The `sx` of a link in a line of text: at least 44 px high for a thumb, without moving the lines around it. */
export const thumbLink = { display: 'inline-block', py: 1.75, px: 0.5, my: -1.75, fontWeight: 600 } as const;

/** The mark: halugraph's (the same picture as the project UI's favicon), or the icon of the site's brand. */
export function Logo({ size = 22 }: { size?: number }) {
  if (BRAND.icon !== null) return <BrandMark size={size} />;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" style={{ flexShrink: 0 }}>
      <path d="M6 7C12 7 10 17 18 17" fill="none" stroke="#8a7cf0" strokeWidth="2" strokeLinecap="round" />
      <rect x="2" y="4" width="7" height="6" rx="2" fill="#3794ff" />
      <rect x="15" y="3" width="7" height="6" rx="2" fill="#8a7cf0" />
      <rect x="15" y="14" width="7" height="6" rx="2" fill="#c586c0" />
    </svg>
  );
}

export function ThemeToggle() {
  const { mode, toggle } = useThemeMode();
  if (!BRAND.twoModes) return null;
  const label = mode === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
  return (
    <Tooltip title={label}>
      <IconButton aria-label={label} onClick={toggle}>
        {mode === 'dark' ? <LightMode fontSize="small" /> : <DarkMode fontSize="small" />}
      </IconButton>
    </Tooltip>
  );
}

/** A whole page: its background, at least as high as the window (without the bars a browser shows over it). */
export function Page({ children }: { children: ReactNode }) {
  return <Box sx={{ minHeight: '100vh', '@supports (height: 100dvh)': { minHeight: '100dvh' }, bgcolor: (t) => t.palette.hlg.editor }}>{children}</Box>;
}

/** The top bar: mark, title, the signed-in account, theme toggle, sign out. */
export function Header({ subtitle, screen, login, onSignOut, children }: { subtitle?: string; screen?: string; login?: string; onSignOut?: () => void; children?: ReactNode }) {
  const { phone, refused } = usePhone();
  if (phone) return <PhoneHeader {...{ screen: screen ?? subtitle, login, onSignOut, children }} />;
  return (
    <Box
      component="header"
      sx={{ minWidth: 0, display: 'flex', alignItems: 'center', gap: { xs: 1, sm: 1.5 }, px: { xs: 1.5, md: 3 }, height: 48, borderBottom: 1, borderColor: 'divider', bgcolor: (t) => t.palette.hlg.sidebar, position: 'sticky', top: 0, zIndex: 2 }}
    >
      <Lockup size={22} mark={<Logo />} sx={{ fontWeight: 600, fontSize: 15, letterSpacing: '0.01em', whiteSpace: 'nowrap' }} markOnly={refused ? '@media (max-width: 599.95px)' : undefined} />
      {subtitle ? (
        <Typography color="text.secondary" sx={{ fontSize: 13, whiteSpace: 'nowrap', display: { xs: 'none', sm: 'block' } }}>
          {subtitle}
        </Typography>
      ) : null}
      <Box sx={{ flex: 1 }} />
      <Box sx={{ display: 'flex', alignItems: 'center', '& .MuiButton-root': { whiteSpace: 'nowrap' } }}>{children}</Box>
      <ThemeToggle />
      {login ? (
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <Avatar sx={{ width: 24, height: 24, fontSize: 12, bgcolor: 'primary.main', color: 'primary.contrastText', display: { xs: 'none', sm: 'flex' } }} aria-hidden="true">
            {login.slice(0, 1).toUpperCase()}
          </Avatar>
          <Typography sx={{ fontSize: 13, display: { xs: 'none', sm: 'block' } }} data-testid="account-login">
            {login}
          </Typography>
        </Stack>
      ) : null}
      {onSignOut ? (
        <Button variant="outlined" color="inherit" onClick={onSignOut} sx={{ borderColor: 'divider', whiteSpace: 'nowrap', flexShrink: 0 }}>
          {DASH_LABELS.signOut}
        </Button>
      ) : null}
    </Box>
  );
}

/** *(mobile first)* The phone form's top bar: the open screen's name, the account's; it scrolls away on a phone held sideways. */
function PhoneHeader({ screen, login, onSignOut, children }: { screen?: string; login?: string; onSignOut?: () => void; children?: ReactNode }) {
  return (
    <Box
      component="header"
      sx={{ position: 'sticky', top: 0, zIndex: 2, bgcolor: 'hlg.sidebar', borderBottom: 1, borderColor: 'divider', pt: 'env(safe-area-inset-top, 0px)', pl: sidePadding('left'), pr: sidePadding('right', 8), [LOW]: { position: 'static' } }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, height: HEADER_HEIGHT }}>
        {screen === undefined ? (
          <Lockup size={22} mark={<Logo />} component="div" sx={{ fontWeight: 600, fontSize: 17, whiteSpace: 'nowrap' }} />
        ) : (
          <>
            <Logo />
            <Typography component="h1" sx={{ fontWeight: 600, fontSize: 17, whiteSpace: 'nowrap' }}>
              {screen}
            </Typography>
          </>
        )}
        <Typography color="text.secondary" data-testid="account-login" sx={{ ...(BRAND.names === null || screen !== undefined ? { flex: 1, minWidth: 0 } : { flex: '0 0 auto', maxWidth: '40%', ml: 'auto' }), textAlign: 'right', fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {login}
        </Typography>
        {children}
        <ThemeToggle />
        {onSignOut ? (
          <Button color="inherit" onClick={onSignOut} sx={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
            {DASH_LABELS.signOut}
          </Button>
        ) : null}
      </Box>
    </Box>
  );
}

/** A titled card. */
export function Section({ title, subtitle, actions, children, testId, ...rest }: { title: string; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode; testId?: string; [data: `data-${string}`]: string | undefined }) {
  return (
    <Paper variant="outlined" component="section" aria-label={title} data-testid={testId} {...rest} sx={{ bgcolor: (t) => t.palette.hlg.sidebar, borderColor: 'divider', overflow: 'hidden' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 2, py: 1.25, borderBottom: 1, borderColor: 'divider', flexWrap: 'wrap' }}>
        <Typography component="h2" sx={{ fontSize: 14, fontWeight: 600 }}>
          {title}
        </Typography>
        {subtitle ? (
          <Typography color="text.secondary" sx={{ fontSize: 12 }}>
            {subtitle}
          </Typography>
        ) : null}
        <Box sx={{ flex: 1 }} />
        {actions ? <Box sx={{ flexShrink: 0, maxWidth: '100%', '& .MuiButton-root': { whiteSpace: 'nowrap' } }}>{actions}</Box> : null}
      </Box>
      <Box sx={{ px: 2, py: 1.5 }}>{children}</Box>
    </Paper>
  );
}

const LEVEL_COLOR = { ok: 'primary', warn: 'warning', critical: 'error', full: 'error' } as const;

/** Disk usage as a bar with its level (spec §13.5). */
export function UsageBar({ usage, label = 'Storage used', dense = false }: { usage: CloudUsage; label?: string; dense?: boolean }) {
  const value = Math.max(0, Math.min(100, Math.round(usage.ratio * 100)));
  return (
    <Box data-level={usage.level}>
      <LinearProgress
        variant="determinate"
        value={value}
        color={LEVEL_COLOR[usage.level] ?? 'primary'}
        aria-label={label}
        sx={{ height: dense ? 4 : 8, borderRadius: 4, bgcolor: (t) => t.palette.hlg.input }}
      />
      <Typography color="text.secondary" sx={{ fontSize: dense ? 11 : 12, mt: 0.5 }}>
        {usageSummary(usage)}
      </Typography>
    </Box>
  );
}

/** A confirmation dialog; `danger` colours the confirm button. */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  danger = false,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} aria-labelledby="confirm-title" maxWidth="xs" fullWidth>
      <DialogTitle id="confirm-title">{title}</DialogTitle>
      <DialogContent>{children}</DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button
          variant="contained"
          color={danger ? 'error' : 'primary'}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onConfirm();
            } finally {
              setBusy(false);
              onClose();
            }
          }}
        >
          {confirmLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** An error inside a dialog: the gateway's message and hint. */
export function DialogError({ error }: { error: { message: string; hint?: string } | null }) {
  if (!error) return null;
  return (
    <Alert severity="error" sx={{ mt: 1.5, '& .MuiAlert-message': { minWidth: 0, overflowWrap: 'anywhere' } }}>
      <SpanText text={error.message} />
      {error.hint ? (
        <Box sx={{ mt: 0.5, opacity: 0.9 }}>
          <SpanText text={error.hint} />
        </Box>
      ) : null}
    </Alert>
  );
}

const MONO = "'JetBrains Mono', 'Cascadia Code', Menlo, Consolas, monospace";

/**
 * *(M7, zip; spec §13.15 What the user reads)* A sentence of the gateway's: each span in it — a path, a link target or
 * a file name between U+2068 and U+2069 (`zipSpan`), escaped already — is one monospace `code`, the isolates dropped
 * (`zipTextParts`), so a hostile name never blends into the sentence nor carries invisible characters into copied
 * text. A sentence without spans is plain text.
 */
export function SpanText({ text }: { text: string }) {
  const parts = zipTextParts(text);
  return (
    <>
      {parts.map((p, i) =>
        p.code ? (
          <Box component="code" key={i} style={{ fontFamily: MONO }} sx={{ fontSize: '0.92em', px: 0.5, py: '1px', borderRadius: 0.5, bgcolor: 'rgba(127,127,127,0.18)', overflowWrap: 'anywhere' }}>
            {p.text}
          </Box>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}
