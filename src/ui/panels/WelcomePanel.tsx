/**
 * Welcome page (spec §7.5, the initial editor tab): the project (name + description, editable inline →
 * store.setHlg), quick actions, a three-step "how halugraph works" explainer, the examples gallery,
 * the agent's status (with how to connect) and the most recent compiles.
 * *(M5)* Without an agent (or while a launch is in progress) the Agent section is the agent launcher
 * (`src/ui/launcher/`); a connected agent's box links to its terminal tab. *(M6)* The box says, subtly, how
 * the agent is connected ("via MCP" / "via the command-line client", `agent/transport.tsx`).
 * *(installers, spec §7.5, §14.2, §14.7)* Above the Agent section the **Missing on this computer** card
 * (`welcome/DependenciesCard.tsx`; local mode only, only when something is missing); in an installed copy a footer
 * with the release and the update setting (`installFooter`, test id `welcome-install-footer`).
 */
import { useEffect, useMemo, type ReactNode } from 'react';
import { Box, Button, ButtonBase, Chip, Typography } from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import { useShallow } from 'zustand/react/shallow';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import AddCircleOutlineOutlined from '@mui/icons-material/AddCircleOutlineOutlined';
import ChevronRight from '@mui/icons-material/ChevronRight';
import FolderOutlined from '@mui/icons-material/FolderOutlined';
import KeyboardOutlined from '@mui/icons-material/KeyboardOutlined';
import MenuBookOutlined from '@mui/icons-material/MenuBookOutlined';
import SchoolOutlined from '@mui/icons-material/SchoolOutlined';
import type { SvgIconComponent } from '@mui/icons-material';
import { BRAND, say } from '../brand';
import type { GraphDoc, NodeTypeDef } from '../../shared';
import type { CompileRecord } from '../../shared/types';
import { newAppGraph } from '../commands/builtin';
import { formatKeybinding } from '../commands/registry';
import { CopyButton } from '../components/CopyButton';
import { Logo } from '../components/Logo';
import { timeAgo } from '../components/time';
import { openShortcuts } from '../help/ShortcutsDialog';
import { AgentLauncher, AgentTerminalButton } from '../launcher/AgentLauncher';
import { useLauncher } from '../launcher/state';
import { presenceOf } from '../state/selectors';
import { useStore } from '../state/store';
import { workbench } from '../state/workbench';
import { monoFont } from '../theme';
import { startChatTutorial } from '../tutorial';
import { ensureDialogTracking } from './agent/dialogHistory';
import { TransportNote } from './agent/transport';
import { CompileStateChip, useNow } from './compiles/CompileStateChip';
import { showCompile } from './compiles/focus';
import { showBuildInPreview } from './preview/previewState';
import { DependenciesCard } from './welcome/DependenciesCard';
import { InlineEdit } from './welcome/InlineEdit';
import { installFooter, listExamples } from './welcome/model';
import { GraphThumbnail, HowItWorks } from './welcome/visuals';

const NO_COMPILES: CompileRecord[] = [];

/** name → doc of the docs whose name passes `keep` (for shallow-compared store selectors). */
function pickDocs<T>(docs: Record<string, { doc: T }>, keep: (name: string) => boolean): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [name, d] of Object.entries(docs)) if (keep(name)) out[name] = d.doc;
  return out;
}
const RECENT = 5;

/** "New app graph…" lives with the other create commands (file.newAppGraph); re-exported here. */
export { newAppGraph } from '../commands/builtin';

function Section({ title, label, children, action, className }: { title: string; label?: string; children: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <Box component="section" role="region" aria-label={label ?? title} className={className} sx={{ display: 'flex', flexDirection: 'column', gap: 1.25 }}>
      <Box sx={{ display: 'flex', alignItems: 'center' }}>
        <Typography variant="overline" component="h2" sx={{ color: 'text.secondary', flex: 1 }}>
          {title}
        </Typography>
        {action}
      </Box>
      {children}
    </Box>
  );
}

interface ActionTileProps {
  icon: SvgIconComponent;
  title: string;
  subtitle: string;
  keys?: string;
  accent: string;
  onClick: () => void;
  disabled?: boolean;
}

function ActionTile({ icon: Icon, title, subtitle, keys, accent, onClick, disabled }: ActionTileProps) {
  return (
    <ButtonBase
      onClick={onClick}
      disabled={disabled}
      aria-label={`${title} — ${subtitle}`}
      sx={(t) => ({
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-start',
        gap: 1.25,
        p: 1.25,
        borderRadius: 1.5,
        textAlign: 'left',
        border: `1px solid ${t.palette.hlg.border}`,
        bgcolor: t.palette.mode === 'dark' ? alpha(t.palette.common.white, 0.02) : t.palette.hlg.editor,
        transition: 'border-color 120ms, background-color 120ms, transform 120ms',
        '&:hover': { borderColor: alpha(accent, 0.7), bgcolor: alpha(accent, t.palette.mode === 'dark' ? 0.08 : 0.05) },
        '&:active': { transform: 'translateY(1px)' },
        '&.Mui-focusVisible': { outline: `2px solid ${t.palette.primary.main}`, outlineOffset: 1 },
        '&.Mui-disabled': { opacity: 0.5 },
      })}
    >
      <Box sx={{ width: 32, height: 32, borderRadius: 1, display: 'grid', placeItems: 'center', flexShrink: 0, color: accent, bgcolor: alpha(accent, 0.14) }}>
        <Icon sx={{ fontSize: 19 }} />
      </Box>
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography variant="body1" sx={{ fontWeight: 600, lineHeight: 1.3 }} noWrap>
          {title}
        </Typography>
        <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.35 }} noWrap>
          {subtitle}
        </Typography>
      </Box>
      {keys && (
        <Box component="kbd" sx={(t) => ({ fontFamily: 'inherit', fontSize: 11, color: 'text.secondary', px: 0.625, py: 0.125, borderRadius: 0.75, border: `1px solid ${t.palette.hlg.border}`, flexShrink: 0 })}>
          {formatKeybinding(keys)}
        </Box>
      )}
    </ButtonBase>
  );
}

function ExampleCard({ name, title, description, nodeCount, isApp, graph, nodeTypes }: { name: string; title: string; description: string; nodeCount: number; isApp: boolean; graph: GraphDoc; nodeTypes: Record<string, NodeTypeDef> }) {
  return (
    <ButtonBase
      data-graph={name}
      onClick={() => workbench.openGraph(name)}
      sx={(t) => ({
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'stretch',
        textAlign: 'left',
        borderRadius: 1.5,
        overflow: 'hidden',
        border: `1px solid ${t.palette.hlg.border}`,
        bgcolor: t.palette.mode === 'dark' ? alpha(t.palette.common.white, 0.02) : t.palette.hlg.editor,
        transition: 'border-color 120ms, box-shadow 120ms',
        '&:hover': { borderColor: t.palette.hlg.widgetBorder, boxShadow: t.palette.mode === 'dark' ? '0 6px 20px rgba(0,0,0,0.35)' : '0 6px 20px rgba(0,0,0,0.08)' },
        '&.Mui-focusVisible': { outline: `2px solid ${t.palette.primary.main}`, outlineOffset: 1 },
      })}
    >
      <Box sx={(t) => ({ px: 1, pt: 1, pb: 0.5, bgcolor: t.palette.hlg.thumbnail, borderBottom: `1px solid ${t.palette.hlg.border}`, backgroundImage: `radial-gradient(${alpha(t.palette.text.primary, 0.08)} 1px, transparent 1px)`, backgroundSize: '10px 10px' })}>
        <GraphThumbnail graph={graph} nodeTypes={nodeTypes} />
      </Box>
      <Box sx={{ p: 1.25, pt: 1, display: 'flex', flexDirection: 'column', gap: 0.5, flex: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <Typography variant="body1" sx={{ fontWeight: 600, flex: 1, minWidth: 0 }} noWrap>
            {title}
          </Typography>
          {!isApp && <Chip label="Subgraph" size="small" variant="outlined" sx={{ height: 18, fontSize: 10.5 }} />}
        </Box>
        <Typography
          variant="body2"
          sx={{ color: 'text.secondary', lineHeight: 1.45, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', minHeight: '2.9em' }}
        >
          {description || 'No description'}
        </Typography>
        <Typography variant="caption" sx={{ color: 'text.disabled', mt: 'auto' }}>
          {nodeCount} node{nodeCount === 1 ? '' : 's'} · <Box component="span" sx={{ fontFamily: monoFont }}>{name}</Box>
        </Typography>
      </Box>
    </ButtonBase>
  );
}

function AgentBox() {
  const agent = useStore((s) => s.server?.agent);
  const kind = presenceOf(agent);
  const name = agent?.name?.trim() || 'Agent';
  const launching = useLauncher((s) => s.pending !== null);
  if (kind === 'none' || launching) return <AgentLauncher />;
  return (
    <Box
      data-testid="welcome-agent"
      sx={(t) => ({
        display: 'flex',
        alignItems: 'center',
        gap: 1.25,
        p: 1.5,
        borderRadius: 1.5,
        border: `1px solid ${alpha(t.palette.success.main, 0.4)}`,
        bgcolor: alpha(t.palette.success.main, t.palette.mode === 'dark' ? 0.07 : 0.05),
      })}
    >
      <Box sx={{ width: 10, height: 10, borderRadius: '50%', bgcolor: kind === 'waiting' ? 'success.main' : 'info.main', flexShrink: 0 }} />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography variant="subtitle1">{kind === 'waiting' ? `${name} is ready` : `${name} is working`}</Typography>
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          {kind === 'waiting' ? 'Press F5 to compile, or send it a message.' : 'Your requests wait in its queue.'}
        </Typography>
        <TransportNote agent={agent} />
      </Box>
      <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', flexShrink: 0 }}>
        <Button size="small" aria-label="Open the Agent panel" onClick={() => workbench.showPanel('agent')} endIcon={<ChevronRight />}>
          Agent
        </Button>
        <AgentTerminalButton />
      </Box>
    </Box>
  );
}

function RecentCompiles() {
  const compiles = useStore((s) => s.server?.compiles ?? NO_COMPILES);
  const now = useNow(true, 30_000);
  const recent = compiles.slice(0, RECENT);
  return (
    <Section
      title="Recent compiles"
      className="w-recent"
      action={
        compiles.length > 0 ? (
          <Button size="small" onClick={() => workbench.showPanel('compiles')} sx={{ minHeight: 20, py: 0 }}>
            All compiles
          </Button>
        ) : undefined
      }
    >
      {recent.length === 0 ? (
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          No compiles yet — press <b>F5</b> to build the main graph into an app.
        </Typography>
      ) : (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25 }}>
          {recent.map((c) => (
            <ButtonBase
              key={c.id}
              data-compile={c.id}
              aria-label={`Compile ${c.id} of ${c.graph}: ${c.state}`}
              onClick={() => (c.state === 'succeeded' ? showBuildInPreview(c.id) : showCompile(c.id))}
              sx={(t) => ({
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'flex-start',
                gap: 1,
                px: 0.75,
                py: 0.5,
                mx: -0.75,
                borderRadius: 1,
                textAlign: 'left',
                '&:hover': { bgcolor: t.palette.hlg.hover },
                '&.Mui-focusVisible': { outline: `1px solid ${t.palette.primary.main}` },
              })}
            >
              <CompileStateChip state={c.state} />
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography variant="body2" noWrap>
                  {c.graph}
                  {c.summary && (
                    <Box component="span" sx={{ color: 'text.secondary' }}>
                      {' '}
                      — {c.summary}
                    </Box>
                  )}
                </Typography>
              </Box>
              <Typography variant="caption" sx={{ color: 'text.disabled', whiteSpace: 'nowrap' }}>
                {timeAgo(c.requestedAt, now)}
              </Typography>
            </ButtonBase>
          ))}
        </Box>
      )}
    </Section>
  );
}

export function WelcomePanel() {
  const { art } = useTheme().palette.hlg;
  const hlg = useStore((s) => s.hlg);
  const hlgDirty = useStore((s) => s.hlgDirty);
  const root = useStore((s) => s.server?.project.root);
  const version = useStore((s) => s.server?.project.version);
  // only the example graphs (shallow-compared, so editing another graph does not re-render this page)
  const exampleDocs = useStore(useShallow((s) => pickDocs(s.graphs, (n) => n.startsWith('examples/'))));
  const typeDocs = useStore(useShallow((s) => pickDocs(s.nodeTypes, () => true)));
  const main = useStore((s) => s.hlg?.main);
  const hasMain = useStore((s) => !!s.hlg?.main && !!s.graphs[s.hlg.main]);
  const setHlg = useStore((s) => s.setHlg);
  // *(installers)* an installed copy's release and update setting (spec §14.7)
  const footer = useStore((s) => installFooter(s.server?.project.install));

  useEffect(() => ensureDialogTracking(), []);

  const examples = useMemo(() => listExamples(exampleDocs), [exampleDocs]);

  return (
    <Box
      data-tour="welcome"
      sx={{
        height: '100%',
        overflowY: 'auto',
        containerType: 'inline-size',
        // one column: the two column boxes dissolve and the sections are ordered so that the agent
        // (how to connect it) comes right after the quick actions instead of below the gallery
        '& .welcome-grid': { display: 'flex', flexDirection: 'column', gap: 3.5 },
        '& .welcome-col': { display: 'contents' },
        '& .w-start': { order: 1 },
        '& .w-missing': { order: 2 },
        '& .w-agent': { order: 3 },
        '& .w-how': { order: 4 },
        '& .w-examples': { order: 5 },
        '& .w-recent': { order: 6 },
        '@container (min-width: 920px)': {
          '& .welcome-grid': { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 340px', gap: 3.5 },
          '& .welcome-col': { display: 'flex', flexDirection: 'column', gap: 3.5, minWidth: 0 },
        },
        '& .actions-grid': { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 1 },
      }}
    >
      <Box sx={{ maxWidth: 1180, mx: 'auto', px: { xs: 2.5, sm: 4 }, py: 3.5, display: 'flex', flexDirection: 'column', gap: 3.5 }}>
        {/* hero */}
        <Box sx={{ display: 'flex', gap: 2, alignItems: 'flex-start' }}>
          <Box
            sx={(t) => ({
              width: 56,
              height: 56,
              borderRadius: 2,
              display: 'grid',
              placeItems: 'center',
              flexShrink: 0,
              bgcolor: t.palette.mode === 'dark' ? alpha(t.palette.common.white, 0.04) : t.palette.hlg.sidebar,
              border: `1px solid ${t.palette.hlg.border}`,
            })}
          >
            <Logo size={34} />
          </Box>
          <Box sx={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
            <InlineEdit
              label="Project name"
              value={hlg?.name ?? ''}
              required
              disabled={!hlg}
              onCommit={(name) => setHlg({ name })}
              placeholder={BRAND.name}
              textSx={{ fontSize: 24, fontWeight: 650, lineHeight: 1.25, letterSpacing: '-0.01em' }}
              renderValue={(v) => (
                <Box component="h1" sx={{ m: 0, font: 'inherit' }}>
                  {v}
                </Box>
              )}
            />
            {!hlg && (
              <Typography component="h1" sx={{ fontSize: 24, fontWeight: 650, m: 0, position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
                {BRAND.name}
              </Typography>
            )}
            <InlineEdit
              label="Project description"
              value={hlg?.description ?? ''}
              multiline
              disabled={!hlg}
              onCommit={(description) => setHlg({ description })}
              placeholder="Add a description — what are you building?"
              textSx={{ fontSize: 14, color: 'text.secondary', lineHeight: 1.5 }}
            />
            <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 1.5, rowGap: 0.5, mt: 0.5, color: 'text.secondary', fontSize: 12 }}>
              {root && (
                <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
                  <FolderOutlined sx={{ fontSize: 14 }} />
                  <Box component="span" sx={{ fontFamily: monoFont, fontSize: 11.5, overflowWrap: 'anywhere' }}>
                    {root}
                  </Box>
                  <CopyButton text={root} label="project folder" size={13} />
                </Box>
              )}
              {main && (
                <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                  <AccountTreeOutlined sx={{ fontSize: 14 }} />
                  main graph <Box component="code" sx={{ fontFamily: monoFont, fontSize: 11.5 }}>{main}</Box>
                </Box>
              )}
              {version && BRAND.version(version) !== null && <span>{BRAND.version(version)}</span>}
              {hlgDirty && (
                <Box data-testid="welcome-unsaved" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, color: 'warning.main' }}>
                  <Box sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: 'warning.main' }} />
                  Unsaved — {formatKeybinding('Ctrl+S')} to save
                </Box>
              )}
            </Box>
          </Box>
        </Box>

        <Box className="welcome-grid">
          <Box className="welcome-col">
            <Section title="Start" className="w-start">
              <Box className="actions-grid">
                <ActionTile icon={AccountTreeOutlined} accent={art.a} title="Open main graph" subtitle={hasMain ? `Keep patching ${main}` : 'No main graph yet'} disabled={!hasMain} onClick={() => main && workbench.openGraph(main)} />
                <ActionTile icon={AddCircleOutlineOutlined} accent={art.good} title="New app graph" subtitle="Start from an empty App node" onClick={() => void newAppGraph()} />
                <ActionTile icon={SchoolOutlined} accent={art.c} title="Start tutorial" subtitle="Say what you want to make" onClick={startChatTutorial} />
                <ActionTile icon={MenuBookOutlined} accent={art.note} title="Documentation" subtitle="Patching, nodes and the agent" onClick={() => workbench.openDocs()} />
                <ActionTile icon={KeyboardOutlined} accent={art.b} title="Keyboard shortcuts" subtitle="Work faster" keys="Ctrl+/" onClick={openShortcuts} />
              </Box>
            </Section>

            <Section title={say('How halugraph works')} className="w-how">
              <HowItWorks />
            </Section>

            {examples.length > 0 && (
              <Section title="Examples" className="w-examples">
                <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 1.25 }}>
                  {examples.map((e) => (
                    <ExampleCard key={e.name} {...e} graph={exampleDocs[e.name]} nodeTypes={typeDocs} />
                  ))}
                </Box>
              </Section>
            )}
          </Box>

          <Box className="welcome-col">
            <DependenciesCard className="w-missing" />
            <Section title="Agent" className="w-agent">
              <AgentBox />
            </Section>
            <RecentCompiles />
          </Box>
        </Box>

        {footer && (
          <Typography
            component="footer"
            variant="caption"
            data-testid="welcome-install-footer"
            sx={(t) => ({ color: 'text.secondary', pt: 1.5, borderTop: `1px solid ${t.palette.hlg.border}`, overflowWrap: 'anywhere' })}
          >
            {footer}
          </Typography>
        )}
      </Box>
    </Box>
  );
}
