/**
 * *(mobile first, spec §7.1)* The top bar of the phone form, by screen. The conversation: the way back to the dashboard (in the
 * cloud), the project, Save while there is something to save, Compile, and More as long as there is no bottom bar. The graph: the
 * graph that calls it, its name, its problems, Save and Compile for this graph. Anything under More: the way back and its name; a
 * terminal also has Hide, which leads to the chat.
 * The Preview has its own toolbar. Below the bar, a line says what is wrong with the connection.
 */
import type { MouseEvent, ReactNode } from 'react';
import { Badge, Box, Button, ButtonBase, CircularProgress, IconButton, Typography } from '@mui/material';
import ArrowBack from '@mui/icons-material/ArrowBack';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import ExpandMore from '@mui/icons-material/ExpandMore';
import MoreVert from '@mui/icons-material/MoreVert';
import PlayArrow from '@mui/icons-material/PlayArrow';
import SaveOutlined from '@mui/icons-material/SaveOutlined';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import { hasAppNode } from '../../../shared/graphQuery';
import { dashboardHref, openDashboard, useHostedPage, type DashboardWindow } from '../../cloud/hosted';
import { compileGraph } from '../../commands/builtin';
import { runCommand } from '../../commands/registry';
import { Logo } from '../../components/Logo';
import { canAttoGoUp } from '../../editors/atto/attoPath';
import { canGoUp } from '../../editors/graph/graphPath';
import { graphProblems } from '../../editors/graph/problems';
import { attoTitle, parseAttoTab } from '../../state/attoNames';
import { graphIsMap } from '../../state/mapRules';
import { currentCompile } from '../../state/selectors';
import { useStore } from '../../state/store';
import { compileOffered } from '../../state/view';
import { getDockApi, workbench } from '../../state/workbench';
import { HideTerminalButton } from '../../terminal/HideTerminalButton';
import { useLaunchTerminal } from '../../terminal/launchTerminal';
import { hideTerminals } from '../../terminal/terminals';
import { parseEditorId, parseTerminalPanelId, terminalPanelId } from '../panelIds';
import { ConnectionStatus, statusHoverColor, useConnectionTrouble, useStoppedLine } from '../StatusBar';
import { BAR_HEIGHT, LOW, LOW_HEIGHT } from './look';
import { backFrom, panelTitle, screenOf, type BackTo } from './model';
import { goBack, showScreen, usePhoneShell } from './shell';
import { useNavScreens } from './PhoneNav';

const iconSx = { width: 44, height: 44, flexShrink: 0, color: 'text.primary' } as const;
const titleSx = { minWidth: 0, fontSize: 16, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;

/** Where Back leads from the panel on screen. */
export function usePhoneBack(): BackTo | null {
  const panel = usePhoneShell((s) => s.panel);
  const graph = parseEditorId(panel);
  const calledBy = useStore(() => (graph?.kind === 'graph' && canGoUp(graph.name)) || (graph?.kind === 'atto' && canAttoGoUp(graph.name)));
  const launch = useLaunchTerminal((s) => s.id);
  return backFrom(panel, { calledBy, launch: launch === null ? null : terminalPanelId(launch) });
}

/** Save, only while something is not saved or not committed. */
function PhoneSave() {
  const dirty = useStore((s) => s.isDirty());
  const uncommitted = useStore((s) => s.server?.uncommitted ?? false);
  const saving = useStore((s) => s.saving);
  if (!dirty && !uncommitted && !saving) return null;
  return (
    <IconButton data-tour="save-button" aria-label={`Save, ${dirty ? 'unsaved changes' : 'changes not committed yet'}`} onClick={() => void runCommand('file.save')} sx={iconSx}>
      {saving ? (
        <CircularProgress size={18} color="inherit" />
      ) : (
        <Badge variant="dot" color="warning" overlap="circular" sx={{ '& .MuiBadge-dot': { width: 9, height: 9, minWidth: 0, p: 0, ...(dirty ? {} : { bgcolor: 'hlg.sidebar', border: '1.5px solid', borderColor: 'warning.main' }) } }}>
          <SaveOutlined sx={{ fontSize: 22 }} />
        </Badge>
      )}
    </IconButton>
  );
}

function PhoneCompile({ graph }: { /** The graph on screen; without one, or when it is no app, the main graph. */ graph?: string }) {
  const state = useStore((s) => currentCompile(s.server)?.state ?? null);
  const own = useStore((s) => graph !== undefined && Object.hasOwn(s.graphs, graph) && !graphIsMap(s, graph) && hasAppNode(s.graphs[graph].doc));
  return (
    <Button
      data-tour="compile-button"
      variant="contained"
      onClick={() => (own ? void compileGraph(graph) : void runCommand('run.compile'))}
      startIcon={state ? <CircularProgress size={14} color="inherit" aria-label="Compile in progress" /> : <PlayArrow sx={{ fontSize: '20px !important' }} />}
      sx={{ minHeight: 44, px: 1.5, fontSize: 14, flexShrink: 0, whiteSpace: 'nowrap', '& .MuiButton-startIcon': { mr: 0.5 } }}
    >
      {state === 'queued' ? 'Queued…' : state === 'running' ? 'Building…' : 'Compile'}
    </Button>
  );
}

/** *(atto view, spec §15.7)* The program or function on screen: a tap on its name leads to the others. Its errors: in the drawing's own line below. */
function AttoBar({ tab }: { tab: string }) {
  const { fn } = parseAttoTab(tab);
  const title = attoTitle(tab);
  return (
    <>
      <ButtonBase
        onClick={() => workbench.showPanel('explorer')}
        aria-label={`${fn ? 'Function' : 'Program'} ${title}: choose another`}
        sx={{ minWidth: 0, height: 44, px: 1, borderRadius: 1, justifyContent: 'flex-start', '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: -2 } }}
      >
        <Typography component="h1" sx={titleSx}>
          {title}
        </Typography>
        <ExpandMore sx={{ fontSize: 20, color: 'text.secondary', flexShrink: 0 }} />
      </ButtonBase>
      <Box sx={{ flex: 1 }} />
      <PhoneSave />
    </>
  );
}

/** Errors and warnings of the graph: a tap lists them. */
function GraphProblems({ graph }: { graph: string }) {
  const problems = useStore((s) => graphProblems(s.validation, s.server, graph));
  const errors = problems.filter((p) => p.severity === 'error').length;
  const count = errors || problems.filter((p) => p.severity === 'warning').length;
  if (count === 0) return null;
  const Icon = errors ? ErrorOutlined : WarningAmberOutlined;
  const word = errors ? 'error' : 'warning';
  return (
    <ButtonBase aria-label={`${count} ${word}${count === 1 ? '' : 's'} in this graph`} onClick={() => workbench.showPanel('problems')} sx={{ minWidth: 44, height: 44, flexShrink: 0, gap: 0.25, fontSize: 14, color: `${word}.main` }}>
      <Icon sx={{ fontSize: 20 }} />
      {count}
    </ButtonBase>
  );
}

function BackButton({ to }: { to: BackTo }) {
  const atto = usePhoneShell((s) => parseEditorId(s.panel)?.kind === 'atto');
  const label = to.to === 'chat' ? 'Back to the chat' : to.to === 'more' ? 'Back to More' : atto ? 'One step up' : 'Back to the calling graph';
  return (
    <IconButton aria-label={label} data-testid="phone-back" onClick={() => goBack(to)} sx={iconSx}>
      <ArrowBack sx={{ fontSize: 24 }} />
    </IconButton>
  );
}

/** A plain tap; a long press or a modifier key still has the link. */
function toDashboard(e: MouseEvent): void {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  openDashboard(window as DashboardWindow);
}

function ChatBar() {
  const name = useStore((s) => s.hlg?.name || s.server?.project.hlg.name || '');
  const hosted = useHostedPage();
  const compile = useStore(compileOffered);
  const alone = useNavScreens().length === 0;
  return (
    <>
      {hosted ? (
        <IconButton component="a" href={dashboardHref()} onClick={toDashboard} aria-label="Dashboard" data-testid="phone-dashboard" sx={iconSx}>
          <ArrowBack sx={{ fontSize: 24 }} />
        </IconButton>
      ) : (
        <Box sx={{ display: 'flex', pl: 1.5, pr: 1, flexShrink: 0 }}>
          <Logo size={22} />
        </Box>
      )}
      <Typography component="h1" title={name} sx={titleSx}>
        {name}
      </Typography>
      <Box sx={{ flex: 1 }} />
      <PhoneSave />
      {compile && <PhoneCompile />}
      {alone && (
        <IconButton aria-label="More" data-testid="phone-more" onClick={() => showScreen('more')} sx={iconSx}>
          <MoreVert sx={{ fontSize: 24 }} />
        </IconButton>
      )}
    </>
  );
}

function GraphBar({ graph }: { graph: string }) {
  const compile = useStore(compileOffered);
  return (
    <>
      <ButtonBase
        onClick={() => workbench.showPanel('explorer')}
        aria-label={`Graph ${graph}: choose another`}
        sx={{ minWidth: 0, height: 44, px: 1, borderRadius: 1, justifyContent: 'flex-start', '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: -2 } }}
      >
        <Typography component="h1" sx={titleSx}>
          {graph}
        </Typography>
        <ExpandMore sx={{ fontSize: 20, color: 'text.secondary', flexShrink: 0 }} />
      </ButtonBase>
      <Box sx={{ flex: 1 }} />
      <GraphProblems graph={graph} />
      <PhoneSave />
      {compile && <PhoneCompile graph={graph} />}
    </>
  );
}

/** What is wrong with the connection, on a line of its own (as in the simple view). */
function TroubleLine() {
  const stoppedLine = useStoppedLine(useStore((s) => s.wsConnected));
  if (!useConnectionTrouble(stoppedLine)) return null;
  return (
    <Box
      data-testid="connection-note"
      sx={(t) => ({ '--hlg-status-hover': statusHoverColor(t.palette.mode, false), display: 'flex', flexShrink: 0, minHeight: 28, px: 1, overflow: 'hidden', bgcolor: t.palette.hlg.sidebar, borderBottom: `1px solid ${t.palette.hlg.border}` })}
    >
      <ConnectionStatus stoppedLine={stoppedLine} />
    </Box>
  );
}

export function PhoneBar() {
  const panel = usePhoneShell((s) => s.panel);
  const back = usePhoneBack();
  const graph = parseEditorId(panel);
  let content: ReactNode = null;
  if (panel === 'agent') content = <ChatBar />;
  else if (graph?.kind === 'graph') content = <GraphBar graph={graph.name} />;
  else if (graph?.kind === 'atto') content = <AttoBar tab={graph.name} />;
  else if (panel !== 'preview')
    content = (
      <>
        <Typography component="h1" sx={{ ...titleSx, px: 1 }}>
          {panelTitle(panel, getDockApi()?.getPanel(panel)?.title)}
        </Typography>
        {parseTerminalPanelId(panel) !== null && (
          <HideTerminalButton
            large
            onHide={() => {
              hideTerminals();
              showScreen('chat');
            }}
          />
        )}
      </>
    );
  // the bottom bar leads back from its own screens; the arrow is for what is below them, and for More without that bar
  const nav = useNavScreens();
  const arrow = back !== null && (back.to !== 'chat' || nav.length === 0 || (panel !== 'more' && screenOf(panel) !== 'graph' && panel !== 'preview'));
  return (
    <>
      {content && (
        <Box
          component="header"
          data-testid="phone-bar"
          data-hide-typing=""
          sx={(t) => ({
            height: BAR_HEIGHT,
            [LOW]: { height: LOW_HEIGHT },
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            px: 0.5,
            bgcolor: t.palette.hlg.sidebar,
            borderBottom: `1px solid ${t.palette.hlg.border}`,
            userSelect: 'none',
          })}
        >
          {arrow && <BackButton to={back} />}
          {content}
        </Box>
      )}
      <TroubleLine />
    </>
  );
}
