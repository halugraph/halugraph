/**
 * Clipboard helpers shared by the panels: `copyText` (async Clipboard API with an `execCommand`
 * fallback), `CopyButton` (icon button with a "Copied" check mark) and `shellQuote` (a path for a
 * shell `cd`, used by every "cd <project> && claude" line).
 */
import { useEffect, useRef, useState } from 'react';
import { IconButton, Tooltip, type SxProps, type Theme } from '@mui/material';
import Check from '@mui/icons-material/Check';
import ContentCopy from '@mui/icons-material/ContentCopy';
import { notify } from '../state/ui';

/** How long the "Copied" confirmation stays. */
export const COPIED_MS = 1500;

/**
 * Quote a path for a shell `cd`: plain when safe, single quotes otherwise (POSIX, same rule as the
 * server's instructions); Windows drive paths get double quotes, which cmd, PowerShell and Git Bash accept.
 */
export function shellQuote(value: string): string {
  if (/^[A-Za-z]:[\\/]/.test(value) || /^[A-Za-z]:$/.test(value)) return `"${value}"`;
  if (/^[A-Za-z0-9_\-./:@%+=,]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function execCommandCopy(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  ta.style.pointerEvents = 'none';
  const active = document.activeElement as HTMLElement | null;
  document.body.appendChild(ta);
  try {
    ta.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta.remove();
    active?.focus?.();
  }
}

/** Copy text to the clipboard (async API, `execCommand` fallback). Resolves false when both fail. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // permission denied / insecure context: try the legacy way below
  }
  return execCommandCopy(text);
}

export interface CopyButtonProps {
  text: string;
  /** What is copied, for the accessible name ("Copy <label>"). */
  label: string;
  size?: number;
  sx?: SxProps<Theme>;
  /** Tooltip text before copying (default "Copy"). */
  tooltip?: string;
}

/** Icon button that copies `text` and confirms with a check mark. */
export function CopyButton({ text, label, size = 15, sx, tooltip = 'Copy' }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const onClick = async () => {
    const ok = await copyText(text);
    if (!ok) {
      notify('Could not copy — select the text and press Ctrl+C instead.', 'error', { title: 'Clipboard unavailable' });
      return;
    }
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };
  return (
    <Tooltip title={copied ? 'Copied!' : tooltip}>
      <IconButton
        aria-label={`${copied ? 'Copied' : 'Copy'} ${label}`}
        onClick={onClick}
        sx={[{ color: copied ? 'success.main' : 'text.secondary', '&:hover': { color: copied ? 'success.main' : 'text.primary' } }, ...(Array.isArray(sx) ? sx : sx ? [sx] : [])]}
      >
        {copied ? <Check sx={{ fontSize: size }} /> : <ContentCopy sx={{ fontSize: size }} />}
      </IconButton>
    </Tooltip>
  );
}
