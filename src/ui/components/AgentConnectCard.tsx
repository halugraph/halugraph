/**
 * "How to attach the compiler agent" card (spec §7.5, Agent panel / Welcome / Preview): the terminal
 * commands `cd <root>` + `claude` and the one sentence to say, each with a copy button, plus a link to
 * the agent documentation. *(M4)* On a Windows server a segmented control picks the shell (PowerShell,
 * Command Prompt, Git Bash — remembered, `state/terminalShell.ts`) and the commands are written and
 * quoted for it (`src/shared/shellCommands.ts`). The clipboard helpers live in components/CopyButton.tsx.
 * *(M5)* `embedded` drops the frame and the title (Copy both moves to the footer): the agent launcher (`src/ui/launcher/`) shows it as its
 * "Manual instructions" option, under its own title.
 * *(M7, spec §13.6 item 3)* In the cloud (`ProjectInfo.hosted`) there is no terminal of your own to open: the card
 * says "Run this in a terminal tab (Ctrl+Shift+`)" with the one POSIX line (`cd … && claude`) and a button that
 * opens a terminal tab.
 * *(OpenCode, spec §7.5 / §13.6)* Under the Codex line: "Using OpenCode? Run `opencode` instead." (hosted: "…
 * instead of `claude`."; OpenCode has no sandbox flag to add), test id `agent-connect-opencode`.
 */
import { useId, type ReactNode } from 'react';
import { Box, Button, IconButton, ToggleButton, ToggleButtonGroup, Tooltip, Typography, type SxProps, type Theme } from '@mui/material';
import { alpha } from '@mui/material/styles';
import ContentCopy from '@mui/icons-material/ContentCopy';
import MenuBookOutlined from '@mui/icons-material/MenuBookOutlined';
import TerminalOutlined from '@mui/icons-material/TerminalOutlined';
import { useStore } from '../state/store';
import { HOSTED_CODEX_LINE, useHosted } from '../cloud/hosted';
import { formatKeybinding } from '../commands/registry';
import { emitUiEvent } from '../state/events';
import { useTerminalShell } from '../state/terminalShell';
import { notify } from '../state/ui';
import { workbench } from '../state/workbench';
import { monoFont } from '../theme';
import { BRAND, BY_HAND, agentsText } from '../brand';
import type { AgentCli } from '../../shared/types';
import { CopyButton, copyText } from './CopyButton';
import { SHELL_INFO, andThen, cdCommand, startAgentCommand, type TerminalShell } from '../../shared/shellCommands';

/** *(M7)* The connect step in the cloud (spec §13.6 item 3); the key is `terminal.new`. */
export function hostedTerminalStep(): string {
  return `Run this in a terminal tab (${formatKeybinding('Ctrl+Shift+`')})`;
}

/** The sentence the user tells Claude Code (spec §1). */
export const AGENT_INSTRUCTION = 'Read AGENTS.md and strictly follow it.';

/** Shown instead of the folder while the project is not loaded yet. */
const ROOT_PLACEHOLDER = '<your project folder>';

/** `cd` to the placeholder, in the shell's own words (never quoted: it is not a real path). */
function placeholderCd(shell: TerminalShell): string {
  if (shell === 'cmd') return `cd /d ${ROOT_PLACEHOLDER}`;
  if (shell === 'powershell') return `Set-Location ${ROOT_PLACEHOLDER}`;
  return `cd ${ROOT_PLACEHOLDER}`;
}

/** The accessible name of a shell button: its full name, containing the visible short label ("Command Prompt (cmd)"). */
function shellLabel(shell: TerminalShell): string {
  const { name, short } = SHELL_INFO[shell];
  return name.includes(short) ? name : `${name} (${short})`;
}

function Code({ children }: { children: ReactNode }) {
  return (
    <Box component="code" sx={{ fontFamily: monoFont, fontSize: 11.5 }}>
      {children}
    </Box>
  );
}

/** One copyable line: a monospace command (with the shell's prompt, e.g. `$`) or a sentence. */
function CopyLine({ text, label, prompt, testId }: { text: string; label: string; prompt?: string; testId?: string }) {
  return (
    <Box
      data-testid={testId}
      sx={(t) => ({
        display: 'flex',
        alignItems: 'center',
        gap: 0.75,
        minWidth: 0,
        pl: 1,
        pr: 0.25,
        py: 0.25,
        borderRadius: 1,
        bgcolor: t.palette.hlg.editor,
        border: `1px solid ${t.palette.hlg.border}`,
      })}
    >
      {prompt && (
        <Box component="span" aria-hidden="true" sx={{ fontFamily: monoFont, fontSize: 12, color: 'text.disabled', userSelect: 'none' }}>
          {prompt}
        </Box>
      )}
      <Box
        component={prompt ? 'code' : 'span'}
        sx={{
          flex: 1,
          minWidth: 0,
          fontFamily: prompt ? monoFont : 'inherit',
          fontSize: 12.5,
          color: 'text.primary',
          userSelect: 'all',
          overflowWrap: 'anywhere',
          fontStyle: prompt ? undefined : 'italic',
        }}
      >
        {text}
      </Box>
      <CopyButton text={text} label={label} size={14} />
    </Box>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <Box component="li" sx={{ display: 'grid', gridTemplateColumns: '20px 1fr', columnGap: 1, rowGap: 0.5, alignItems: 'center' }}>
      <Box
        aria-hidden="true"
        sx={(t) => ({
          width: 20,
          height: 20,
          borderRadius: '50%',
          display: 'grid',
          placeItems: 'center',
          fontSize: 11,
          fontWeight: 700,
          color: 'primary.main',
          bgcolor: alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.18 : 0.1),
        })}
      >
        {n}
      </Box>
      <Typography variant="body2" sx={{ color: 'text.secondary', fontWeight: 500 }}>
        {title}
      </Typography>
      <Box sx={{ gridColumn: 2, minWidth: 0 }}>{children}</Box>
    </Box>
  );
}

export interface AgentConnectCardProps {
  /** Project root; defaults to the server's project root. */
  root?: string;
  /** `compact` drops the explanation (for tight spaces such as the Preview empty state). */
  variant?: 'full' | 'compact';
  /** *(M5)* Inside another card (the agent launcher): no frame, no title row. */
  embedded?: boolean;
  sx?: SxProps<Theme>;
}

/** What starts each agent in a workspace by hand. */
const HOSTED_LINE: Record<AgentCli, string> = { claude: 'claude', codex: HOSTED_CODEX_LINE, opencode: 'opencode' };

/** How to start Claude Code as this project's compiler. *(brands)* Nothing to do by hand where the site offers only its own AI. */
export function AgentConnectCard(props: AgentConnectCardProps) {
  return BY_HAND.length === 0 ? null : <ConnectCard {...props} />;
}

function ConnectCard({ root, variant = 'full', embedded = false, sx }: AgentConnectCardProps) {
  const storeRoot = useStore((s) => s.server?.project.root);
  const titleId = useId();
  const folder = root ?? storeRoot;
  const hosted = useHosted() !== null;
  const terminalShell = useTerminalShell();
  // in the cloud the workspace is Linux and the terminal tab runs bash: always the POSIX line
  const { shell, shells, setShell } = hosted ? { shell: 'posix' as const, shells: ['posix' as const], setShell: terminalShell.setShell } : terminalShell;
  const cd = folder ? cdCommand(shell, folder) : placeholderCd(shell);
  const prompt = SHELL_INFO[shell].prompt;
  const full = variant === 'full';
  // *(brands, spec §13.18)* the first AI of the site's list that runs with the user's own account, then the others
  const [first, ...others] = BY_HAND;
  const hostedLine = startAgentCommand('posix', folder ?? null, first && HOSTED_LINE[first]);
  const copyBoth = async () => {
    const ok = await copyText(hosted ? hostedLine : andThen(shell, cd, 'claude'));
    if (ok) notify('Commands copied — paste them into a terminal', 'success');
    else notify('Could not copy — select the text and press Ctrl+C instead.', 'error', { title: 'Clipboard unavailable' });
  };
  return (
    <Box
      role="region"
      aria-labelledby={embedded ? undefined : titleId}
      aria-label={embedded ? 'Manual instructions' : undefined}
      data-testid="agent-connect-card"
      data-embedded={embedded ? 'true' : undefined}
      sx={[
        (t) => ({
          ...(embedded
            ? {}
            : {
                p: full ? 1.75 : 1.25,
                borderRadius: 1.5,
                border: `1px solid ${t.palette.hlg.border}`,
                bgcolor: t.palette.mode === 'dark' ? alpha(t.palette.common.white, 0.02) : alpha(t.palette.common.black, 0.015),
              }),
          display: 'flex',
          flexDirection: 'column',
          gap: 1.25,
          minWidth: 0,
        }),
        ...(Array.isArray(sx) ? sx : sx ? [sx] : []),
      ]}
    >
      {!embedded && (
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Box
          aria-hidden="true"
          sx={(t) => ({
            width: 26,
            height: 26,
            borderRadius: 1,
            display: 'grid',
            placeItems: 'center',
            flexShrink: 0,
            color: t.palette.hlg.onArt,
            background: `linear-gradient(135deg, ${t.palette.info.main}, ${t.palette.secondary.main})`,
          })}
        >
          <TerminalOutlined sx={{ fontSize: 16 }} />
        </Box>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography id={titleId} variant="subtitle1" component="h3" sx={{ lineHeight: 1.3 }}>
            Connect the compiler agent
          </Typography>
          {full && (
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>
              An AI coding agent ({BRAND.agents === null ? 'Claude Code' : agentsText()}) turns your graph into a real app.
            </Typography>
          )}
        </Box>
        <Tooltip title="Copy both terminal commands">
          <IconButton
            aria-label="Copy both terminal commands"
            onClick={copyBoth}
            sx={{ color: 'text.secondary', alignSelf: 'flex-start' }}
          >
            <ContentCopy sx={{ fontSize: 15 }} />
          </IconButton>
        </Tooltip>
      </Box>
      )}

      {shells.length > 1 && (
        <ToggleButtonGroup
          size="small"
          exclusive
          value={shell}
          onChange={(_e, v: TerminalShell | null) => v && setShell(v)}
          aria-label="Terminal shell"
          data-testid="agent-connect-shell"
          sx={{ alignSelf: 'flex-start', '& .MuiToggleButton-root': { py: 0.125, px: 1, fontSize: 11.5, lineHeight: 1.6, textTransform: 'none' } }}
        >
          {shells.map((s) => (
            <ToggleButton key={s} value={s} aria-label={shellLabel(s)}>
              {SHELL_INFO[s].short}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
      )}

      {hosted ? (
        <Box component="ol" sx={{ m: 0, p: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 1 }}>
          <Step n={1} title={hostedTerminalStep()}>
            <CopyLine text={hostedLine} label="the command" prompt={prompt} testId="agent-connect-cd" />
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 0.5, flexWrap: 'wrap' }}>
              <Button size="small" variant="outlined" startIcon={<TerminalOutlined sx={{ fontSize: '15px !important' }} />} onClick={() => emitUiEvent('openTerminal', {})} sx={{ minHeight: 24, py: 0 }}>
                Open a terminal tab
              </Button>
              {others.includes('codex') && (
                <Typography data-testid="agent-connect-codex" variant="caption" component="span" sx={{ color: 'text.secondary', lineHeight: 1.4 }}>
                  Using Codex? Run <Code>{HOSTED_CODEX_LINE}</Code> instead of <Code>{first}</Code>.
                </Typography>
              )}
            </Box>
            {others.includes('claude') && (
              <Typography data-testid="agent-connect-claude" variant="caption" component="p" sx={{ color: 'text.secondary', mt: 0.5, lineHeight: 1.4 }}>
                Using Claude Code? Run <Code>claude</Code> instead of <Code>{first}</Code>.
              </Typography>
            )}
            {BY_HAND.includes('opencode') && (
              <Typography data-testid="agent-connect-opencode" variant="caption" component="p" sx={{ color: 'text.secondary', mt: 0.5, lineHeight: 1.4 }}>
                {first === 'opencode' ? (
                  'OpenCode'
                ) : (
                  <>
                    Using OpenCode? Run <Code>opencode</Code> instead of <Code>{first}</Code>. It
                  </>
                )}{' '}
                needs a model first: run <Code>opencode auth login</Code> in a terminal tab before you tell it the sentence.
              </Typography>
            )}
          </Step>
          <Step n={2} title="Tell it">
            <CopyLine text={AGENT_INSTRUCTION} label="the instruction" />
          </Step>
        </Box>
      ) : (
      <Box component="ol" sx={{ m: 0, p: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 1 }}>
        <Step n={1} title={shell === 'posix' ? 'Open a terminal in the project folder' : `Open ${SHELL_INFO[shell].name} in the project folder`}>
          <CopyLine text={cd} label="the cd command" prompt={prompt} testId="agent-connect-cd" />
        </Step>
        <Step n={2} title="Start Claude Code">
          <CopyLine text="claude" label="the claude command" prompt={prompt} />
          <Typography data-testid="agent-connect-codex" variant="caption" component="p" sx={{ color: 'text.secondary', mt: 0.5, lineHeight: 1.4 }}>
            Using Codex? Run{' '}
            <Box component="code" sx={{ fontFamily: monoFont, fontSize: 11.5 }}>
              codex
            </Box>{' '}
            instead.
          </Typography>
          <Typography data-testid="agent-connect-opencode" variant="caption" component="p" sx={{ color: 'text.secondary', lineHeight: 1.4 }}>
            Using OpenCode? Run{' '}
            <Box component="code" sx={{ fontFamily: monoFont, fontSize: 11.5 }}>
              opencode
            </Box>{' '}
            instead. It needs a model first: type{' '}
            <Box component="code" sx={{ fontFamily: monoFont, fontSize: 11.5 }}>
              /connect
            </Box>{' '}
            in it (or run{' '}
            <Box component="code" sx={{ fontFamily: monoFont, fontSize: 11.5 }}>
              opencode auth login
            </Box>
            ) before you tell it the sentence.
          </Typography>
          {shell === 'powershell' && (
            <Typography variant="caption" component="p" sx={{ color: 'text.secondary', mt: 0.5, lineHeight: 1.4 }}>
              If PowerShell says running scripts is disabled, use Command Prompt instead.
            </Typography>
          )}
        </Step>
        <Step n={3} title="Tell it">
          <CopyLine text={AGENT_INSTRUCTION} label="the instruction" />
        </Step>
      </Box>
      )}

      {full && (
        <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.5 }}>
          The agent then waits for work from this window: press <b>Compile</b> (F5) or send it a message. Its questions pop up
          here, and its progress shows in the status bar.
        </Typography>
      )}
      <Box sx={{ display: 'flex', alignItems: 'center' }}>
        <Button
          size="small"
          startIcon={<MenuBookOutlined sx={{ fontSize: '16px !important' }} />}
          onClick={() => workbench.openDocs('agent')}
          sx={{ ml: -0.75, color: 'primary.main' }}
        >
          How the agent works
        </Button>
        {embedded && (
          <>
            <Box sx={{ flex: 1 }} />
            <Button size="small" aria-label="Copy both terminal commands" startIcon={<ContentCopy sx={{ fontSize: '14px !important' }} />} onClick={copyBoth} sx={{ color: 'text.secondary' }}>
              Copy both
            </Button>
          </>
        )}
      </Box>
    </Box>
  );
}
