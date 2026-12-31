/**
 * "Start the compiler agent" (spec §11 Agent launcher): pick Claude Code, Codex, *(OpenCode)* OpenCode or the
 * manual instructions, press Start, and the agent runs in a terminal tab of the app. Shown in the Agent panel,
 * on the Welcome page and (through the Agent panel) in tutorial step 10; the status bar has a menu with
 * the same options (`StartAgentStatusItem`).
 *
 * - Availability from `GET /api/agents/available` (found + version; missing → install command;
 *   outdated → the update command, with a sentence per agent), re-checked on focus and with "Check again".
 *   *(OpenCode)* Only the CLIs the server lists are offered once the list has loaded (an older server: no
 *   OpenCode row; `offeredChoices`).
 * - The choice is remembered per project; a launch shows its progress until the agent says hello, with
 *   the one-time trust question of each CLI explained; a failure or an early exit says so.
 * - *(OpenCode, spec §11.6)* OpenCode asks no trust question: its note is about the model
 *   (`OPENCODE_MODEL_NOTE`). Launched without the first prompt (`firstPrompt: false`: no model set up), the
 *   progress shows `OPENCODE_TYPE_PROMPT` with the prompt and a copy button, and the 25 s hint repeats it.
 *   A ready CLI's server hint (hosted sign-in; OpenCode: no `opencode.json`, older than checked, no model) shows
 *   above Start as text with code spans only.
 * - Terminals unavailable → only the manual instructions, with the reason.
 * - *(M7, zip; spec §11.6 Imported agent files)* On a hosted page (`useHostedPage()`), while the server says the project
 *   was imported with agent files that differ from halugraph's own (`agentFiles`), the notes under Start and in the
 *   progress say so (`launcher-agent-files`, `agentFilesNote`) instead of "It is your project, so choose …", with
 *   **Hide this note** (`agent-files-dismiss`). A note only: Start, Try again and the one-click paths are unchanged.
 *   Locally the field is ignored and every text is exactly as before (`TRUST_NOTE`).
 * - *(halugraph AI, spec §13.17 The launcher)* On a hosted page where halugraph AI is offered (the OpenCode
 *   entry's `halugraphAi`, the gateway's `me.ai`), OpenCode gets its own radiogroup **Model for OpenCode** below the
 *   agents (`SubChoice`): **halugraph AI** (the model, the site, today's use) or **Your own AI** (OpenCode's
 *   `modelHint`). Arrow keys move within each group, Tab between them. With halugraph AI chosen the card shows `hint`
 *   but not `modelHint`, the note is `HALUGRAPH_AI_NOTE` (in the progress too, never the type-the-prompt or the model
 *   note), and `me.ai.problem` replaces the note and turns Start off for it (`launcher-ai-problem`); Start (and Try
 *   again) launch with `ai`. Hosted with `me.ai` but no capability → "halugraph AI: restart your workspace to get it" +
 *   **Restart workspace** (`launcher-ai-restart`); a remembered halugraph AI that is not offered now says why
 *   (`launcher-ai-unavailable`). Where the site and this workspace have several Gemini models in common, a third radiogroup
 *   **Gemini model** (`launcher-ai-models`) chooses one; where none, halugraph AI cannot start until the workspace was restarted
 *   (`launcher-ai-models-restart`). The card asks the gateway for `me` on mount, at most once a minute. Locally none of it.
 * - *(the local model, spec §13.17)* Where `me.ai.local` is there the group is called **Model**, stands also with one Gemini model, and ends
 *   with the local one: where it runs, what keeps it from starting. It is never preselected. `me.ai.problem` is Google's alone and holds
 *   up only a Gemini start; the local model's own reasons only its own. While it is chosen and cannot be reached, the card asks the
 *   gateway every {@link LOCAL_POLL_MS} and says when it is back (`launcher-ai-local-state`, a status region). A chosen one that the site took away leaves nothing selected and Start off.
 * - *(brands, spec §13.18)* On a site whose brand lists its AIs only those are here, in its order (`useOffer`): the OpenCode row
 *   stands for `opencode` and for the site's own AI, "Model for OpenCode" shows the listed ones, and with the site's own alone
 *   OpenCode never starts with another model (`siteOnly`). Nothing left for this account → one line
 *   (`launcher-nothing-offered`). An AI the page lists and the project server, started before, does not: `launcher-offer-restart` with
 *   **Restart workspace**. The gateway does not answer: `launcher-ai-silent`. Without a list every line here is as before.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Box, Button, ButtonBase, CircularProgress, LinearProgress, Typography, type SxProps, type Theme } from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import AutoAwesomeOutlined from '@mui/icons-material/AutoAwesomeOutlined';
import CheckCircleRounded from '@mui/icons-material/CheckCircleRounded';
import CodeOutlined from '@mui/icons-material/CodeOutlined';
import ErrorOutlineOutlined from '@mui/icons-material/ErrorOutlineOutlined';
import HubOutlined from '@mui/icons-material/HubOutlined';
import InfoOutlined from '@mui/icons-material/InfoOutlined';
import MenuBookOutlined from '@mui/icons-material/MenuBookOutlined';
import PlayArrowRounded from '@mui/icons-material/PlayArrowRounded';
import RadioButtonUnchecked from '@mui/icons-material/RadioButtonUnchecked';
import RefreshOutlined from '@mui/icons-material/RefreshOutlined';
import RocketLaunchOutlined from '@mui/icons-material/RocketLaunchOutlined';
import TerminalOutlined from '@mui/icons-material/TerminalOutlined';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import type { SvgIconComponent } from '@mui/icons-material';
import type { CloudAiInfo } from '../../shared/cloudApi';
import { geminiDisplayName, isAiLocalModel } from '../../shared/halugraphAi';
import type { AgentCli, AgentCliInfo, TerminalInfo } from '../../shared/types';
import { useHostedPage } from '../cloud/hosted';
import { RESTART_TITLE, restartWorkspace } from '../cloud/restart';
import { SESSION_END_TEXT, useCloudSession } from '../cloud/session';
import { refreshMe, refreshMeIfStale, useCloudMe } from '../cloud/usage';
import { AGENT_INSTRUCTION, AgentConnectCard } from '../components/AgentConnectCard';
import { CopyButton } from '../components/CopyButton';
import { InlineCodeText } from '../components/InlineCodeText';
import { useNow } from '../panels/compiles/CompileStateChip';
import { emitUiEvent } from '../state/events';
import { AGENT_CONNECTED } from '../state/selectors';
import { useStore } from '../state/store';
import { monoFont } from '../theme';
import {
  AGENT_FILES_HIDE,
  AGENT_LABEL,
  AI_LOCAL_CAPTION,
  AI_LOCAL_GONE,
  AI_MODELS_CAPTION,
  AI_MODELS_LOCAL_CAPTION,
  AI_MODEL_LABEL,
  AI_SUBCHOICE_LABEL,
  CHOICE_LABEL,
  GEMINI_MODEL_LABEL,
  HALUGRAPH_AI_LABEL,
  HALUGRAPH_AI_LOCAL_NOTE,
  HALUGRAPH_AI_LOCAL_SECONDARY,
  HALUGRAPH_AI_MODELS_RESTART,
  HALUGRAPH_AI_NOTE,
  HALUGRAPH_AI_RESTART_HINT,
  HALUGRAPH_AI_SILENT,
  HALUGRAPH_AI_SECONDARY,
  OPENCODE_MODEL_NOTE,
  OWN_AI_LABEL,
  agentFilesNote,
  OPENCODE_TYPE_PROMPT,
  agentTerminals,
  aiLocalLine,
  aiLocalStuck,
  aiModelLine,
  cliStatus,
  halugraphAiOf,
  halugraphAiSite,
  halugraphAiUnavailable,
  installCommand,
  launchPhase,
  outdatedSentence,
  terminalsOf,
  type CliStatus,
  type LaunchFailure,
  type LaunchPhase,
  type LauncherChoice,
} from './model';
import {
  dismissAgentFiles,
  dismissLaunch,
  openAgentTerminal,
  refreshAgents,
  startAgent,
  useAgentsAvailable,
  useAgentTerminals,
  useAiChoice,
  useAiModels,
  useHalugraphAiOffered,
  useLauncher,
  useLauncherChoice,
  useOffer,
  useOfferedChoices,
} from './state';
import { mayName, say } from '../brand';

export const LAUNCHER_MAX_WIDTH = 620;
/** While the local model is chosen and cannot start: how often the card asks whether it can. */
export const LOCAL_POLL_MS = 15_000;

/** The accent and icon of each option (generic icons: no product logos). */
const CHOICE_LOOK: Record<LauncherChoice, { icon: SvgIconComponent; /** null: the page's own. */ accent: string | null }> = {
  claude: { icon: AutoAwesomeOutlined, accent: '#d97757' },
  codex: { icon: CodeOutlined, accent: '#10a37f' },
  // *(OpenCode)* any provider: a generic "connections" icon, no logo (spec §11.6)
  opencode: { icon: HubOutlined, accent: '#5b8def' },
  manual: { icon: MenuBookOutlined, accent: null },
};

/** A note written with a `**bold lead:**` and `` `code` `` (halugraph's own texts, e.g. `OPENCODE_MODEL_NOTE`). */
export function NoteText({ text }: { text: string }) {
  const m = /^\*\*(.+?)\*\*\s*([\s\S]*)$/.exec(text);
  if (!m) return <InlineCodeText text={text} />;
  return (
    <>
      <b>{m[1]}</b> <InlineCodeText text={m[2]} />
    </>
  );
}

/**
 * The first-run question each CLI asks in a folder it has not seen (spec §11), with the exact option to
 * pick. Claude Code 2.1.285 lists "No, exit" first and focused, so Enter alone would close it (2.1.76 listed
 * "Yes" first): the note says to use the arrow keys. Codex numbers its options. *(OpenCode)* OpenCode asks
 * nothing: the same slot carries its model note.
 */
const TRUST_NOTE: Record<AgentCli, ReactNode> = {
  claude: (
    <>
      <b>The first time only:</b> Claude Code asks whether you trust this folder. It is your project, so in its terminal tab choose{' '}
      <b>Yes, I trust this folder</b> with the arrow keys, then press Enter.
    </>
  ),
  codex: (
    <>
      <b>The first time only:</b> Codex asks <i>Trust this folder?</i> It is your project, so in its terminal tab choose{' '}
      <b>1. Trust and continue</b>{say(' — that also turns on halugraph’s settings for Codex.')}
    </>
  ),
  opencode: <NoteText text={OPENCODE_MODEL_NOTE} />,
};

/** *(M7, zip; spec §11.6)* The imported agent files to warn about: on a hosted page only, while the server reports them. */
function useImportedAgentFiles() {
  const hostedPage = useHostedPage();
  const files = useLauncher((s) => s.agentFiles);
  return hostedPage ? files : null;
}

/**
 * *(M7, zip)* The note that replaces "It is your project, so choose …" on a hosted page whose project was imported
 * with agent files that differ from halugraph's own: the paths (escaped, from the untrusted workspace) as code spans,
 * and **Hide this note**. OpenCode's model note follows it (in the trust-note slot, unchanged).
 */
function AgentFilesNote({ agent }: { agent: AgentCli }) {
  const files = useImportedAgentFiles();
  const dismissing = useLauncher((s) => s.dismissing);
  if (!files) return null;
  const n = agentFilesNote(agent, files);
  return (
    <Note tone="warning" icon={<WarningAmberOutlined />} testId="launcher-agent-files">
      <Typography variant="body2" component="div" sx={{ overflowWrap: 'anywhere' }}>
        {n.lead}
        {n.paths.map((p, i) => (
          <span key={i}>
            {i > 0 ? ', ' : ''}
            <Box component="code" sx={(t) => ({ fontFamily: monoFont, fontSize: '0.92em', px: 0.5, py: 0.125, borderRadius: 0.5, bgcolor: alpha(t.palette.text.primary, 0.08) })}>
              {p}
            </Box>
          </span>
        ))}
        {n.more > 0 ? `, and ${n.more} more` : ''}
        {n.afterPaths}
        {n.text}
        {n.option ? <b>{n.option}</b> : null}
        {n.end}
      </Typography>
      <Box>
        <Button size="small" variant="outlined" data-testid="agent-files-dismiss" disabled={dismissing} onClick={() => void dismissAgentFiles()}>
          {AGENT_FILES_HIDE}
        </Button>
      </Box>
    </Note>
  );
}

/** *(halugraph AI)* The note for this user and the model selected (`several`: from several; the site's default is nobody's choice), or null before the gateway said `me.ai` (the local one: or no longer names it). */
function halugraphAiNote(ai: CloudAiInfo | undefined, model: string | undefined, several: boolean): string | null {
  if (!ai) return null;
  if (isAiLocalModel(model)) return ai.local?.model === model ? HALUGRAPH_AI_LOCAL_NOTE(halugraphAiSite(), ai.local.name) : null;
  return HALUGRAPH_AI_NOTE(halugraphAiSite(), model ?? ai.model, ai.budgetMicroUsd, !several ? undefined : model === undefined || model === ai.model ? 'default' : 'yours', ai.local?.name);
}

/**
 * The note under Start and in the progress: the local `TRUST_NOTE` (byte for byte); *(M7, zip)* on a hosted page with
 * imported agent files the agent-files note instead — and, for OpenCode, its model note after it. *(halugraph AI)*
 * OpenCode with halugraph AI: `HALUGRAPH_AI_NOTE` in place of the model note.
 */
function TrustNoteSlot({ agent, ai, aiModel, testId }: { agent: AgentCli; ai?: 'halugraph'; aiModel?: string; testId?: string }) {
  const files = useImportedAgentFiles();
  const meAi = useCloudMe((s) => s.me?.ai);
  const withAi = agent === 'opencode' && ai === 'halugraph';
  const several = (useAiModels()?.models.length ?? 0) > 1;
  const aiNote = withAi ? halugraphAiNote(meAi, aiModel, several) : null;
  // (halugraph AI) never OpenCode's model note: the launcher brings the model (nothing until the gateway said me.ai)
  const caption =
    withAi && aiNote === null ? null : (
      <Typography data-testid={testId} variant="caption" component="p" sx={{ color: 'text.secondary', m: 0, lineHeight: 1.45 }}>
        {aiNote !== null ? <NoteText text={aiNote} /> : TRUST_NOTE[agent]}
      </Typography>
    );
  if (!files) return caption;
  return (
    <>
      <AgentFilesNote agent={agent} />
      {agent === 'opencode' ? caption : null}
    </>
  );
}

function statusText(status: CliStatus, info: AgentCliInfo | undefined): string {
  const v = info?.version ? ` · ${info.version}` : '';
  switch (status) {
    case 'checking':
      return 'Checking…';
    case 'unknown':
      return 'Unknown — could not check';
    case 'ready':
      return `Ready${v}`;
    case 'missing':
      return 'Not installed';
    case 'outdated':
      return `Needs an update${v}`;
  }
}

function StatusDot({ status }: { status: CliStatus }) {
  if (status === 'checking') return <CircularProgress size={9} thickness={6} aria-hidden="true" sx={{ color: 'text.disabled' }} />;
  const color = status === 'ready' ? 'success.main' : status === 'outdated' ? 'warning.main' : 'text.disabled';
  return <Box aria-hidden="true" sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: color, flexShrink: 0 }} />;
}

interface OptionRowProps {
  choice: LauncherChoice;
  /** Tighter rows (the Agent panel: four rows fit its info column in a 1280×800 window). */
  dense: boolean;
  selected: boolean;
  status: CliStatus | null;
  info?: AgentCliInfo;
  onSelect(): void;
  onKeyDown(e: KeyboardEvent<HTMLElement>): void;
  buttonRef(el: HTMLButtonElement | null): void;
}

function OptionRow({ choice, dense, selected, status, info, onSelect, onKeyDown, buttonRef }: OptionRowProps) {
  const { art } = useTheme().palette.hlg;
  const { icon: Icon, accent: own } = CHOICE_LOOK[choice];
  const accent = own ?? art.b;
  const sub = status ? statusText(status, info) : 'Copy the commands into your own terminal';
  return (
    <ButtonBase
      ref={buttonRef}
      role="radio"
      aria-checked={selected}
      tabIndex={selected ? 0 : -1}
      data-choice={choice}
      data-status={status ?? undefined}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      sx={(t) => ({
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-start',
        gap: 1,
        width: '100%',
        px: 1,
        py: dense ? 0.5 : 0.75,
        borderRadius: 1.25,
        textAlign: 'left',
        border: `1px solid ${selected ? t.palette.primary.main : t.palette.hlg.border}`,
        bgcolor: selected ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.12 : 0.06) : 'transparent',
        transition: 'border-color 120ms, background-color 120ms',
        '&:hover': { bgcolor: selected ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.16 : 0.09) : t.palette.hlg.hover },
        '&.Mui-focusVisible': { outline: `2px solid ${t.palette.primary.main}`, outlineOffset: 1 },
      })}
    >
      <Box
        aria-hidden="true"
        sx={(t) => ({
          width: 28,
          height: 28,
          borderRadius: 1,
          display: 'grid',
          placeItems: 'center',
          flexShrink: 0,
          color: accent,
          bgcolor: alpha(accent, t.palette.mode === 'dark' ? 0.16 : 0.12),
        })}
      >
        <Icon sx={{ fontSize: 17 }} />
      </Box>
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography variant="body2" sx={{ fontWeight: 600, lineHeight: 1.3, color: 'text.primary' }} noWrap>
          {CHOICE_LABEL[choice]}
        </Typography>
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 0.625,
            fontSize: 11.5,
            lineHeight: 1.35,
            color: status === 'outdated' ? 'warning.main' : 'text.secondary',
            minWidth: 0,
          }}
        >
          {status && <StatusDot status={status} />}
          <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {sub}
          </Box>
        </Box>
      </Box>
      <Box
        aria-hidden="true"
        sx={(t) => ({
          width: 16,
          height: 16,
          borderRadius: '50%',
          flexShrink: 0,
          border: `2px solid ${selected ? t.palette.primary.main : t.palette.hlg.widgetBorder}`,
          display: 'grid',
          placeItems: 'center',
          '&::after': selected ? { content: '""', width: 6, height: 6, borderRadius: '50%', bgcolor: 'primary.main' } : undefined,
        })}
      />
    </ButtonBase>
  );
}

/** The second line of "Your own AI" when OpenCode has a model of its own (no `modelHint`). */
const OWN_AI_READY = 'The model you set up in OpenCode';

interface SubChoiceOption<T extends string> {
  id: T;
  label: string;
  /** The second line; "": none. */
  line: string;
}

interface SubChoiceProps<T extends string> {
  label: string;
  /** null: none is selected, and the user has to choose. */
  choice: T | null;
  options: readonly SubChoiceOption<T>[];
  dense: boolean;
  testId: string;
  /** The attribute with a radio's id. */
  attr: 'data-ai' | 'data-model';
  /** Under the options. */
  caption?: string;
  /** Lines are never cut: the end of a model's says what it costs, and its note is the site's own text. */
  whole?: boolean;
  onSelect(choice: T): void;
}

/**
 * *(halugraph AI)* "Model for OpenCode" and "Gemini model": each its own radiogroup below the agents (a radio inside the
 * OpenCode row's radio would be invalid), one tab stop; ↑ ↓ ← → Home End move within it (a ring).
 */
function SubChoice<T extends string>({ label, choice, options, dense, testId, attr, caption, whole = false, onSelect }: SubChoiceProps<T>) {
  const labelId = useId();
  const refs = useRef<Partial<Record<T, HTMLButtonElement | null>>>({});
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const choices = options.map((o) => o.id);
    const i = choice === null ? -1 : choices.indexOf(choice);
    const n = choices.length;
    const next =
      e.key === 'ArrowDown' || e.key === 'ArrowRight'
        ? choices[(i + 1) % n]
        : e.key === 'ArrowUp' || e.key === 'ArrowLeft'
          ? choices[(Math.max(i, 0) - 1 + n) % n]
          : e.key === 'Home'
            ? choices[0]
            : e.key === 'End'
              ? choices[n - 1]
              : null;
    if (!next) return;
    e.preventDefault();
    onSelect(next);
    refs.current[next]?.focus();
  };
  return (
    <Box data-testid={testId} sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, pl: 4.5, minWidth: 0 }}>
      <Typography id={labelId} variant="caption" component="div" sx={{ color: 'text.secondary', fontWeight: 600, lineHeight: 1.3 }}>
        {label}
      </Typography>
      <Box role="radiogroup" aria-labelledby={labelId} sx={{ display: 'flex', flexDirection: 'column', gap: dense ? 0.375 : 0.5 }}>
        {options.map(({ id: c, label: name, line }, i) => {
          const selected = c === choice;
          return (
            <ButtonBase
              key={c}
              ref={(el: HTMLButtonElement | null) => {
                refs.current[c] = el;
              }}
              role="radio"
              aria-checked={selected}
              tabIndex={selected || (choice === null && i === 0) ? 0 : -1}
              {...{ [attr]: c }}
              onClick={() => onSelect(c)}
              onKeyDown={onKeyDown}
              sx={(t) => ({
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'flex-start',
                gap: 1,
                width: '100%',
                px: 1,
                py: dense ? 0.375 : 0.5,
                borderRadius: 1.25,
                textAlign: 'left',
                border: `1px solid ${selected ? t.palette.primary.main : t.palette.hlg.border}`,
                bgcolor: selected ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.12 : 0.06) : 'transparent',
                transition: 'border-color 120ms, background-color 120ms',
                '&:hover': { bgcolor: selected ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.16 : 0.09) : t.palette.hlg.hover },
                '&.Mui-focusVisible': { outline: `2px solid ${t.palette.primary.main}`, outlineOffset: 1 },
              })}
            >
              <Box
                aria-hidden="true"
                sx={(t) => ({
                  width: 14,
                  height: 14,
                  borderRadius: '50%',
                  flexShrink: 0,
                  border: `2px solid ${selected ? t.palette.primary.main : t.palette.hlg.widgetBorder}`,
                  display: 'grid',
                  placeItems: 'center',
                  '&::after': selected ? { content: '""', width: 5, height: 5, borderRadius: '50%', bgcolor: 'primary.main' } : undefined,
                })}
              />
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography variant="body2" sx={{ fontWeight: 600, lineHeight: 1.3, color: 'text.primary', fontSize: 13, ...(whole ? { overflowWrap: 'anywhere' } : {}) }} noWrap={!whole}>
                  {name}
                </Typography>
                {/* two lines at most: today's use must stay readable in the dense panel (the full text in the tooltip) */}
                {line !== '' && (
                  <Box
                    component="span"
                    title={line.replace(/`/g, '')}
                    sx={{ ...(whole ? { display: 'block' } : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }), fontSize: 11.5, lineHeight: 1.35, color: 'text.secondary', overflowWrap: 'anywhere' }}
                  >
                    <InlineCodeText text={line} />
                  </Box>
                )}
              </Box>
            </ButtonBase>
          );
        })}
      </Box>
      {caption && (
        <Typography variant="caption" component="p" sx={{ color: 'text.secondary', m: 0, lineHeight: 1.45 }}>
          {caption}
        </Typography>
      )}
    </Box>
  );
}

/** *(halugraph AI)* The Restart workspace action (the flow of File → Restart workspace…). */
function RestartWorkspaceButton({ reason = 'halugraph-ai' }: { reason?: 'halugraph-ai' | 'ai-models' | 'offer' }) {
  return (
    <Box>
      <Button size="small" variant="outlined" startIcon={<RefreshOutlined />} onClick={() => void restartWorkspace({ reason })}>
        {RESTART_TITLE}
      </Button>
    </Box>
  );
}

/** A monospace command with a copy button (install / update). */
function CommandLine({ command }: { command: string }) {
  return (
    <Box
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
      <Box component="code" sx={{ flex: 1, minWidth: 0, fontFamily: monoFont, fontSize: 12, overflowWrap: 'anywhere', userSelect: 'all' }}>
        {command}
      </Box>
      <CopyButton text={command} label="the command" size={14} />
    </Box>
  );
}

/** A tinted note box (info / warning / error / success). */
function Note({ tone, icon, children, testId, role }: { tone: 'info' | 'warning' | 'error' | 'success'; icon?: ReactNode; children: ReactNode; testId?: string; role?: string }) {
  return (
    <Box
      data-testid={testId}
      role={role}
      sx={(t) => ({
        display: 'flex',
        gap: 1,
        alignItems: 'flex-start',
        px: 1.25,
        py: 1,
        borderRadius: 1.25,
        fontSize: 12.5,
        lineHeight: 1.45,
        color: 'text.primary',
        border: `1px solid ${alpha(t.palette[tone].main, 0.35)}`,
        bgcolor: alpha(t.palette[tone].main, t.palette.mode === 'dark' ? 0.08 : 0.06),
        '& > svg': { fontSize: 17, mt: '1px', color: `${tone}.main`, flexShrink: 0 },
      })}
    >
      {icon}
      <Box sx={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 0.75 }}>{children}</Box>
    </Box>
  );
}

function InstallHelp({ agent, status, info }: { agent: AgentCli; status: 'missing' | 'outdated'; info?: AgentCliInfo }) {
  const command = installCommand(agent, status);
  const name = AGENT_LABEL[agent];
  const hint = info?.hint?.trim();
  const extra = hint && !hint.includes(command) ? hint : null;
  const loading = useLauncher((s) => s.loading);
  return (
    <Note tone={status === 'outdated' ? 'warning' : 'info'} icon={status === 'outdated' ? <WarningAmberOutlined /> : <InfoOutlined />} testId="launcher-install">
      <Box>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          {status === 'outdated' ? `Update ${name}` : `${name} is not installed yet`}
        </Typography>
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          {status === 'outdated' ? <InlineCodeText text={outdatedSentence(agent, info?.version)} /> : say`Install it in a terminal (it uses Node.js, which halugraph already needs):`}
        </Typography>
      </Box>
      <CommandLine command={command} />
      {extra && (
        <Typography variant="caption" component="p" sx={{ color: 'text.secondary', m: 0 }}>
          {extra}
        </Typography>
      )}
      {status === 'missing' && (
        <Typography variant="caption" component="p" sx={{ color: 'text.secondary', m: 0 }}>
          Then press <b>Check again</b>{say('. Still not found? Quit halugraph and start it again from a new terminal window, so it can find what you installed.')}
        </Typography>
      )}
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
        <Button size="small" variant="outlined" startIcon={<TerminalOutlined />} onClick={() => emitUiEvent('openTerminal', {})}>
          Open a terminal
        </Button>
        <Button
          size="small"
          startIcon={loading ? <CircularProgress size={12} thickness={5} color="inherit" /> : <RefreshOutlined />}
          disabled={loading}
          onClick={() => void refreshAgents({ force: true })}
        >
          Check again
        </Button>
      </Box>
    </Note>
  );
}

/** *(OpenCode)* Started without the first prompt: what to type in its tab, with a copy button. */
function TypePrompt({ lead, testId }: { lead?: string; testId: string }) {
  return (
    <Box data-testid={testId} sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }}>
      {lead && <span>{lead}</span>}
      <span>{OPENCODE_TYPE_PROMPT}</span>
      <Box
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
        <Box component="span" sx={{ flex: 1, minWidth: 0, fontSize: 12.5, fontStyle: 'italic', color: 'text.primary', userSelect: 'all', overflowWrap: 'anywhere' }}>
          {AGENT_INSTRUCTION}
        </Box>
        <CopyButton text={AGENT_INSTRUCTION} label="the prompt" size={14} />
      </Box>
    </Box>
  );
}

type StepState = 'done' | 'active' | 'todo' | 'error';

function StepMark({ state }: { state: StepState }) {
  if (state === 'done') return <CheckCircleRounded sx={{ fontSize: 16, color: 'success.main' }} />;
  if (state === 'error') return <ErrorOutlineOutlined sx={{ fontSize: 16, color: 'error.main' }} />;
  if (state === 'active') return <CircularProgress size={13} thickness={5} sx={{ m: '1.5px' }} />;
  return <RadioButtonUnchecked sx={{ fontSize: 16, color: 'text.disabled' }} />;
}

function stepStates(phase: LaunchPhase['phase']): [StepState, StepState, StepState] {
  switch (phase) {
    case 'opening':
      return ['active', 'todo', 'todo'];
    case 'failed':
      return ['error', 'todo', 'todo'];
    case 'starting':
    case 'started':
      return ['done', 'active', 'todo'];
    case 'exited':
      return ['done', 'error', 'todo'];
    default:
      return ['done', 'done', 'done'];
  }
}

function headline(p: LaunchPhase, name: string): string {
  switch (p.phase) {
    case 'opening':
      return 'Opening a terminal…';
    case 'failed':
      return `${name} did not start`;
    case 'starting':
      return `${name} is starting in its terminal tab…`;
    case 'started':
      return `${name} is running in its terminal tab`;
    case 'exited': {
      const code = p.terminal.exitCode;
      return `${name} stopped before it connected${typeof code === 'number' ? ` (exit code ${code})` : ''}`;
    }
    case 'connected':
      return AGENT_CONNECTED;
    default:
      return '';
  }
}

/** Why a launch failed, in plain words; a CLI found missing / outdated on the re-check gets its install help. */
function FailureHelp({ agent, failure }: { agent: AgentCli; failure: LaunchFailure }) {
  const info = useLauncher((s) => s.agents?.find((a) => a.id === agent));
  const loading = useLauncher((s) => s.loading);
  const status = cliStatus(info, false);
  if (failure === 'error' && (status === 'missing' || status === 'outdated')) return <InstallHelp agent={agent} status={status} info={info} />;
  const text =
    failure === 'busy'
      ? 'Another terminal is still opening. Try again in a moment.'
      : failure === 'gone'
        ? 'Its terminal tab was closed right away.'
        : failure === 'timeout'
          ? 'The terminal did not open in time.'
          : loading
            ? 'Checking why…'
            : 'The message that just appeared says why. You can try again, or start it in your own terminal.';
  return (
    <Typography variant="caption" component="p" sx={{ color: 'text.secondary', m: 0 }}>
      {text}
    </Typography>
  );
}

/** `onManual`: absent where the launcher has no manual instructions. */
function LaunchProgress({ onManual }: { onManual?: () => void }) {
  const pending = useLauncher((s) => s.pending);
  const terminals = useStore((s) => s.server?.terminals);
  const agent = useStore((s) => s.server?.agent);
  const now = useNow(!!pending, 1000);
  if (!pending) return null;
  const p = launchPhase(pending, terminals, agent, now);
  const name = AGENT_LABEL[pending.agent];
  const [s1, s2, s3] = stepStates(p.phase);
  const terminal: TerminalInfo | undefined = 'terminal' in p ? p.terminal : undefined;
  const steps: [StepState, string][] = [
    [s1, 'Open a terminal tab'],
    [s2, `Start ${name}`],
    [s3, say('Connect to halugraph')],
  ];
  const busy = p.phase === 'opening' || p.phase === 'starting' || p.phase === 'started';
  // *(OpenCode)* started without the first prompt: say what to type (the slow hint repeats it)
  const typePrompt = pending.firstPrompt === false && (p.phase === 'starting' || p.phase === 'started');
  const slow = p.phase === 'starting' && p.slow;
  return (
    <Box
      data-testid="launcher-progress"
      data-phase={p.phase}
      role="status"
      aria-live="polite"
      sx={(t) => ({
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        p: 1.25,
        borderRadius: 1.25,
        border: `1px solid ${p.phase === 'connected' ? alpha(t.palette.success.main, 0.45) : p.phase === 'exited' || p.phase === 'failed' ? alpha(t.palette.error.main, 0.45) : t.palette.hlg.border}`,
        bgcolor: p.phase === 'connected' ? alpha(t.palette.success.main, t.palette.mode === 'dark' ? 0.07 : 0.05) : 'transparent',
      })}
    >
      <Typography variant="body2" sx={{ fontWeight: 600, color: p.phase === 'connected' ? 'success.main' : p.phase === 'exited' || p.phase === 'failed' ? 'error.main' : 'text.primary' }}>
        {headline(p, name)}
      </Typography>
      {busy && <LinearProgress aria-label={`Starting ${name}`} sx={{ height: 3, borderRadius: 2 }} />}
      <Box component="ol" aria-label="Progress" sx={{ m: 0, p: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        {steps.map(([state, label]) => (
          <Box component="li" key={label} data-state={state} sx={{ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 12.5, color: state === 'todo' ? 'text.secondary' : 'text.primary' }}>
            <StepMark state={state} />
            {label}
          </Box>
        ))}
      </Box>
      {(p.phase === 'opening' || p.phase === 'starting' || p.phase === 'started') && !typePrompt && <TrustNoteSlot agent={pending.agent} ai={pending.ai} aiModel={pending.aiModel} />}
      {typePrompt && !slow && (
        <Note tone="info" icon={<InfoOutlined />}>
          <TypePrompt testId="launcher-type-prompt" />
        </Note>
      )}
      {slow && (
        <Note tone="warning" icon={<WarningAmberOutlined />} testId="launcher-slow">
          {typePrompt ? (
            <TypePrompt testId="launcher-type-prompt" lead={`Still waiting for ${name} to connect — look at its terminal tab.`} />
          ) : (
            <span>
              Still waiting for {name} to connect. It may be asking you something, or it may have stopped — look at its terminal tab.
            </span>
          )}
        </Note>
      )}
      {p.phase === 'connected' && (
        <Typography variant="caption" component="p" sx={{ color: 'text.secondary', m: 0 }}>
          It now waits for work: press <b>Compile</b> (F5) or send it a message.
        </Typography>
      )}
      {p.phase === 'exited' && (
        <Typography variant="caption" component="p" sx={{ color: 'text.secondary', m: 0 }}>
          Its terminal tab shows what happened.
        </Typography>
      )}
      {p.phase === 'failed' && <FailureHelp agent={pending.agent} failure={p.failure} />}
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
        {terminal && (
          <Button size="small" variant={p.phase === 'connected' ? 'text' : 'outlined'} startIcon={<TerminalOutlined />} onClick={() => openAgentTerminal(terminal.id)}>
            Open its terminal
          </Button>
        )}
        {(p.phase === 'exited' || p.phase === 'failed' || slow) && (
          <Button size="small" variant={p.phase === 'starting' ? 'text' : 'contained'} startIcon={<RefreshOutlined />} onClick={() => void startAgent(pending.agent, pending.ai && { model: pending.aiModel })}>
            Try again
          </Button>
        )}
        {p.phase === 'failed' && onManual && (
          <Button size="small" onClick={onManual}>
            Use manual instructions
          </Button>
        )}
        <Box sx={{ flex: 1 }} />
        <Button size="small" onClick={dismissLaunch} sx={{ color: 'text.secondary' }}>
          Hide
        </Button>
      </Box>
    </Box>
  );
}

export interface AgentLauncherProps {
  /** Short header (no explanation line): the Agent panel, whose presence card already explains. */
  dense?: boolean;
  sx?: SxProps<Theme>;
}

/** The launcher card (at most {@link LAUNCHER_MAX_WIDTH} wide: a long Start button reads badly). */
export function AgentLauncher({ dense = false, sx }: AgentLauncherProps) {
  const titleId = useId();
  const project = useStore((s) => s.server?.project);
  const presence = useStore((s) => s.server?.agent);
  const terminals = terminalsOf(project);
  const ended = useCloudSession((s) => s.ended);
  const { agents, loading, error } = useAgentsAvailable(terminals.available); // refreshAgents checks nothing once the session ended
  const { choice, setChoice } = useLauncherChoice();
  const pending = useLauncher((s) => s.pending);
  const running = useAgentTerminals().filter((t) => t.running);
  const refs = useRef<Partial<Record<LauncherChoice, HTMLButtonElement | null>>>({});
  const connected = !!presence?.connected;

  const infoOf = (id: AgentCli) => agents?.find((a) => a.id === id);
  const { offer, shown, restart, nothing } = useOffer();
  /** *(brands)* OpenCode is here for the site's own AI only: it never starts with another model. */
  const siteOnly = shown !== null && !shown.includes('opencode');
  const me = useCloudMe((s) => s.me);
  /** *(brands)* The gateway failed to say whether this account has the site's own AI. */
  const silent = useCloudMe((s) => s.me === null && s.error !== null) && !!shown?.includes('site');
  const statusOf = (id: AgentCli) => (id === 'opencode' && shown?.includes('site') && me === null && !silent ? 'checking' : cliStatus(infoOf(id), loading || (!agents && !error)));
  // *(OpenCode)* once the server's list loaded: only the CLIs it knows (an older server has no OpenCode)
  const choices = useOfferedChoices();
  const manual = choices.includes('manual');

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const i = choices.indexOf(choice);
    const n = choices.length;
    const next =
      e.key === 'ArrowDown' || e.key === 'ArrowRight'
        ? choices[(i + 1) % n]
        : e.key === 'ArrowUp' || e.key === 'ArrowLeft'
          ? choices[(i - 1 + n) % n]
          : e.key === 'Home'
            ? choices[0]
            : e.key === 'End'
              ? choices[n - 1]
              : null;
    if (!next) return;
    e.preventDefault();
    setChoice(next);
    refs.current[next]?.focus();
  };

  const selectedCli = choice === 'manual' ? null : choice;
  const selectedStatus = selectedCli ? statusOf(selectedCli) : null;
  const runningHere = selectedCli ? agentTerminals(running, selectedCli)[0] : undefined;

  // *(halugraph AI)* hosted pages only: the sub-choice while it is offered, else why not
  const hostedPage = useHostedPage();
  const meAi = hostedPage && (offer === null || offer.includes('site')) ? me?.ai : undefined;
  const aiOffered = useHalugraphAiOffered();
  const { choice: aiChoice, choices: aiChoices, remembered: aiRemembered, setChoice: setAiChoice } = useAiChoice();
  const opencodeInfo = infoOf('opencode');
  const opencodeShown = selectedCli === 'opencode';
  const withAi = opencodeShown && aiOffered && aiChoice === 'halugraph';
  const aiModels = useAiModels();
  // (the local model) `gemini` everywhere else; what Google refuses is no reason against the local one, nor the other way round
  const chosen = withAi ? (aiModels?.chosen ?? 'gemini') : 'gemini';
  const local = aiModels?.local ?? null;
  const localStuck = chosen === 'local' && local ? aiLocalStuck(local) : null;
  const aiProblem = withAi && chosen === 'gemini' ? meAi?.problem : undefined;
  // the model halugraph AI would start with; without one this workspace has none of the site's Gemini models
  const aiModel = aiModels?.id;
  // several: the group says it beside the model
  const aiStuck = chosen === 'gone' ? AI_LOCAL_GONE : localStuck ?? (aiProblem && local && aiLocalStuck(local) === null ? `${aiProblem.text} ${local.name} still works.` : aiProblem?.text) ?? (withAi && aiModels?.models.length === 1 && aiModels.model?.blocked ? `${geminiDisplayName(aiModels.model.model)} ${aiModelLine(aiModels.model, '')}.` : undefined);
  const noModel = withAi && chosen === 'gemini' && !aiProblem && aiModels !== null && aiModels.model === null;
  // hosted, me.ai, a ready OpenCode without the capability: this project server started before `ai:`
  const needsRestart = opencodeShown && !aiOffered && !!meAi && statusOf('opencode') === 'ready' && halugraphAiOf(agents) === null;
  // a remembered halugraph AI that is not offered now: why, in one line (once the gateway answered)
  const unavailable = opencodeShown && hostedPage && (offer === null || offer.includes('site')) && !aiOffered && me !== null && aiRemembered === 'halugraph' && agents !== null;
  const unavailableReason = (meAi?.local ? undefined : meAi?.problem?.text) ?? (needsRestart ? 'restart your workspace to get it' : undefined);
  // fresh numbers and problems when the card shows halugraph AI (at most once a minute)
  const hasMeAi = !!meAi;
  useEffect(() => {
    if (hasMeAi) void refreshMeIfStale();
  }, [hasMeAi]);
  // (the local model) it may be back any time
  const waiting = chosen === 'local' && local !== null && local.state !== 'ready';
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const ask = () => void (document.visibilityState === 'visible' && refreshMeIfStale(undefined, LOCAL_POLL_MS));
    ask();
    const timer = setInterval(ask, LOCAL_POLL_MS);
    return () => {
      clearInterval(timer);
      setWaited(true);
    };
  }, [waiting]);
  const back = waited && chosen === 'local' && local !== null && localStuck === null;
  const aiLine = !meAi ? '' : aiModels?.chosen === 'local' && local ? HALUGRAPH_AI_LOCAL_SECONDARY(local.name) : HALUGRAPH_AI_SECONDARY(halugraphAiSite(), aiModel ?? meAi.model, meAi.usedMicroUsd, meAi.budgetMicroUsd);
  // the model / sign-in hint only while OpenCode starts with its own AI; local mode reads exactly as before
  const selectedInfo = selectedCli ? infoOf(selectedCli) : undefined;
  const shownHint = [selectedInfo?.hint?.trim(), withAi || (opencodeShown && siteOnly) ? undefined : selectedInfo?.modelHint?.trim()].filter((h): h is string => !!h).join(' ');

  // (halugraph AI) the problem replaces the note; Start is off for halugraph AI only
  const stuckNote = aiStuck && (
    <Note tone="warning" icon={<WarningAmberOutlined />} testId="launcher-ai-problem">
      <span>{aiStuck}</span>
      {chosen === 'local' && local?.here === false && local.state === 'ready' && <RestartWorkspaceButton reason="ai-models" />}
    </Note>
  );

  return (
    <Box
      role="region"
      aria-labelledby={titleId}
      data-testid="agent-launcher"
      data-choice={choice}
      sx={[
        (t) => ({
          p: dense ? 1.25 : 1.75,
          borderRadius: 1.5,
          border: `1px solid ${t.palette.hlg.border}`,
          bgcolor: t.palette.mode === 'dark' ? alpha(t.palette.common.white, 0.02) : alpha(t.palette.common.black, 0.015),
          display: 'flex',
          flexDirection: 'column',
          gap: dense ? 1 : 1.25,
          minWidth: 0,
          maxWidth: LAUNCHER_MAX_WIDTH,
        }),
        ...(Array.isArray(sx) ? sx : sx ? [sx] : []),
      ]}
    >
      <Box sx={{ display: 'flex', alignItems: dense ? 'center' : 'flex-start', gap: 1 }}>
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
          <RocketLaunchOutlined sx={{ fontSize: 16 }} />
        </Box>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography id={titleId} variant="subtitle1" component="h3" sx={{ lineHeight: 1.3 }}>
            Start the compiler agent
          </Typography>
          {(!dense || !terminals.available) && (
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>
              {terminals.available
                ? offer !== null && choices.length === 1 && choices[0] !== 'manual'
                  ? `An AI coding agent turns your graph into a real app. Press Start: ${AGENT_LABEL[choices[0]]} opens in a terminal tab.`
                  : say('An AI coding agent turns your graph into a real app. Pick one — halugraph starts it for you in a terminal tab.')
                : 'An AI coding agent turns your graph into a real app. Start it in your own terminal:'}
            </Typography>
          )}
        </Box>
      </Box>

      {!terminals.available && (
        <Note tone="info" icon={<InfoOutlined />} testId="launcher-unavailable">
          <span>
            {say('halugraph cannot open a terminal here: ')}{terminals.reason}
          </span>
        </Note>
      )}

      {connected && !pending && (
        <Note tone="warning" icon={<WarningAmberOutlined />} testId="launcher-connected-warning">
          <span>
            <b>An agent is already connected.</b> A second agent would compete with it for the same work.
          </span>
        </Note>
      )}

      {pending ? (
        <LaunchProgress
          onManual={
            manual
              ? () => {
                  dismissLaunch();
                  setChoice('manual');
                }
              : undefined
          }
        />
      ) : offer !== null && choices.length === 0 ? (
        !restart && (
          <Note tone="info" icon={<InfoOutlined />} testId="launcher-nothing-offered">
            <span>{nothing}</span>
          </Note>
        )
      ) : terminals.available ? (
        <>
          <Box role="radiogroup" aria-label="Agent" sx={{ display: 'flex', flexDirection: 'column', gap: dense ? 0.5 : 0.75 }}>
            {choices.map((c) => (
              <OptionRow
                key={c}
                choice={c}
                dense={dense}
                selected={c === choice}
                status={c === 'manual' ? null : statusOf(c)}
                info={c === 'manual' ? undefined : infoOf(c)}
                onSelect={() => setChoice(c)}
                onKeyDown={onKeyDown}
                buttonRef={(el) => {
                  refs.current[c] = el;
                }}
              />
            ))}
          </Box>

          {opencodeShown && aiOffered && meAi && !mayName('opencode') ? (
            <Typography data-testid="launcher-ai-today" variant="caption" component="p" sx={{ color: 'text.secondary', m: 0, pl: 4.5, lineHeight: 1.45 }}>
              {aiLine} · runs in OpenCode
            </Typography>
          ) : opencodeShown && aiOffered && meAi && aiChoice && (
            <SubChoice
              label={AI_SUBCHOICE_LABEL}
              testId="launcher-ai-choice"
              attr="data-ai"
              choice={aiChoice}
              options={aiChoices.map((c) => (c === 'halugraph' ? { id: c, label: HALUGRAPH_AI_LABEL, line: aiLine } : { id: c, label: OWN_AI_LABEL, line: opencodeInfo?.modelHint?.trim() || OWN_AI_READY }))}
              dense={dense}
              onSelect={setAiChoice}
            />
          )}

          {withAi && meAi && aiModels !== null && (aiModels.mixed || (aiModel !== undefined && aiModels.models.length > 1)) && (
            <SubChoice
              label={aiModels.mixed ? AI_MODEL_LABEL : GEMINI_MODEL_LABEL}
              testId="launcher-ai-models"
              attr="data-model"
              choice={aiModel ?? null}
              options={[
                ...aiModels.models.map((m) => ({ id: m.model, label: geminiDisplayName(m.model), line: [...(aiModels.mixed ? ['at Google'] : []), aiModelLine(m, meAi.model)].filter((x) => x !== '').join(' · ') })),
                ...(local ? [{ id: local.model, label: local.name, line: aiLocalLine(local, halugraphAiSite()) }] : []),
              ]}
              dense={dense}
              caption={chosen === 'local' ? AI_LOCAL_CAPTION : local ? AI_MODELS_LOCAL_CAPTION : AI_MODELS_CAPTION}
              whole
              onSelect={aiModels.setModel}
            />
          )}

          {unavailable ? (
            <Note tone="info" icon={<InfoOutlined />} testId="launcher-ai-unavailable">
              <span>{halugraphAiUnavailable(unavailableReason)}</span>
              {needsRestart && (!meAi?.problem || meAi.local) && <RestartWorkspaceButton />}
            </Note>
          ) : (
            needsRestart && (
              <Note tone="info" icon={<InfoOutlined />} testId="launcher-ai-restart">
                <span>{HALUGRAPH_AI_RESTART_HINT}</span>
                <RestartWorkspaceButton />
              </Note>
            )
          )}

          {opencodeShown && silent && (
            <Note tone="warning" icon={<WarningAmberOutlined />} testId="launcher-ai-silent">
              <span>{HALUGRAPH_AI_SILENT}</span>
              <Box>
                <Button size="small" startIcon={<RefreshOutlined />} onClick={() => void refreshMe()}>
                  Try again
                </Button>
              </Box>
            </Note>
          )}

          {error && (
            <Note tone="error" icon={<ErrorOutlineOutlined />} testId="launcher-check-error">
              <span>Could not check which agents are installed: {error}</span>
              <Box>
                <Button size="small" startIcon={<RefreshOutlined />} disabled={loading} onClick={() => void refreshAgents({ force: true })}>
                  Try again
                </Button>
              </Box>
            </Note>
          )}

          {selectedCli && (selectedStatus === 'missing' || selectedStatus === 'outdated') && (
            <InstallHelp agent={selectedCli} status={selectedStatus} info={infoOf(selectedCli)} />
          )}

          {selectedCli && runningHere && !connected && (
            <Note tone="info" icon={<TerminalOutlined />} testId="launcher-running">
              <span>
                <b>{AGENT_LABEL[selectedCli]} is already running in a terminal tab.</b> It connects once it has read AGENTS.md — it may be
                waiting for an answer there.
              </span>
              <Box>
                <Button size="small" variant="outlined" startIcon={<TerminalOutlined />} onClick={() => openAgentTerminal(runningHere.id)}>
                  Open its terminal
                </Button>
              </Box>
            </Note>
          )}

          {selectedCli && selectedStatus === 'ready' && shownHint && (
            // (M7, spec §11.7) hosted mode: a found, current CLI without a login — e.g. `codex login --device-auth`;
            // *(OpenCode, spec §11.6)* also locally: no opencode.json, older than checked, no model set up
            // *(halugraph AI)* `hint`, then `modelHint` unless halugraph AI is chosen
            <Note tone="info" icon={<InfoOutlined />} testId="launcher-sign-in">
              {/* (M7) text with `code` only: the hint comes from the (untrusted) workspace — never links or markup */}
              <Typography variant="body2" component="div">
                <InlineCodeText text={shownHint} />
              </Typography>
              <Box>
                <Button size="small" variant="outlined" startIcon={<TerminalOutlined />} onClick={() => emitUiEvent('openTerminal', {})}>
                  Open a terminal
                </Button>
              </Box>
            </Note>
          )}

          {ended && (
            // (M7) the cloud session ended: a launch would only fail
            <Note tone="warning" icon={<WarningAmberOutlined />} testId="launcher-session-ended">
              {SESSION_END_TEXT[ended].title}
            </Note>
          )}

          {selectedCli && selectedStatus !== 'missing' && selectedStatus !== 'outdated' && (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
              <Button
                variant="contained"
                size="large"
                fullWidth
                disabled={selectedStatus === 'checking' || ended !== null || !!aiProblem || noModel || chosen === 'gone' || localStuck !== null || (withAi && aiModels?.model?.blocked !== undefined) || (opencodeShown && siteOnly && !withAi)}
                startIcon={selectedStatus === 'checking' ? <CircularProgress size={14} thickness={5} color="inherit" /> : <PlayArrowRounded />}
                onClick={() => void startAgent(selectedCli, withAi ? { model: aiModel } : undefined)}
                sx={{ py: 0.75, fontWeight: 600 }}
              >
                {connected || runningHere ? `Start another ${AGENT_LABEL[selectedCli]}` : `Start ${AGENT_LABEL[selectedCli]}`}
              </Button>
              {local !== null && opencodeShown && (
                // (the local model) it goes and comes back without a click: said to screen readers too
                <Box role="status" data-testid="launcher-ai-local-state" sx={{ '&:empty': { mt: -0.75 } }}>
                  {stuckNote}
                  {back && (
                    <Typography variant="caption" component="p" sx={{ color: 'text.secondary', m: 0 }}>
                      {local.name} can be reached again.
                    </Typography>
                  )}
                </Box>
              )}
              {aiStuck ? (
                local === null && stuckNote
              ) : noModel ? (
                <Note tone="info" icon={<InfoOutlined />} testId="launcher-ai-models-restart">
                  <span>{HALUGRAPH_AI_MODELS_RESTART}</span>
                  <RestartWorkspaceButton reason="ai-models" />
                </Note>
              ) : opencodeShown && siteOnly && !withAi ? null : (
                <TrustNoteSlot agent={selectedCli} ai={withAi ? 'halugraph' : undefined} aiModel={withAi ? aiModel : undefined} testId="launcher-trust" />
              )}
            </Box>
          )}

          {choice === 'manual' && <AgentConnectCard embedded />}
        </>
      ) : (
        manual && <AgentConnectCard embedded />
      )}

      {!pending && restart && (
        <Note tone="info" icon={<InfoOutlined />} testId="launcher-offer-restart">
          <span>{restart}</span>
          <RestartWorkspaceButton reason="offer" />
        </Note>
      )}
    </Box>
  );
}

/**
 * "Open its terminal": the newest RUNNING agent terminal; nothing without one (an ended one is not the
 * connected agent's — that one may run in a terminal of its own; the launch progress links ended ones).
 */
export function AgentTerminalButton({ sx }: { sx?: SxProps<Theme> }) {
  const list = useAgentTerminals();
  const t = list.find((x) => x.running);
  if (!t) return null;
  return (
    <Button size="small" startIcon={<TerminalOutlined />} onClick={() => openAgentTerminal(t.id)} sx={sx} data-testid="agent-terminal-button">
      Open its terminal
    </Button>
  );
}
