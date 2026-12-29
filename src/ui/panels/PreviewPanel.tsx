/**
 * Preview panel (spec §7.5): the built app in an iframe. Toolbar with the build selector (latest or a
 * specific succeeded compile), device presets (scaled frame), reload, the on / off toggle, open in a new tab,
 * and the full testing URL with a copy button. Reloads by itself when a new build succeeds; explains how to
 * compile when there is nothing to show yet — *(M5)* without an agent, the agent launcher comes first there
 * (`src/ui/launcher/`: start Claude Code / Codex / *(OpenCode)* OpenCode in a terminal tab, or the manual instructions) and
 * Compile becomes the secondary button.
 *
 * Off (`usePreviewUi.enabled`, remembered; the toolbar toggle — named *Run the app in the Preview*, `aria-pressed`
 * = on, its tooltip says what a click does — and the command `run.togglePreview`): the frame is unmounted, so
 * nothing of the app runs in the panel — for an app open in another tab or window (no sound twice, no CPU for a
 * second copy). The stage then shows a calm placeholder (`preview-off`: which build *Turn on* would show — that
 * text is the live region —, Turn on, Open in a new tab; the building banner pinned under it while a compile
 * runs). *Turn on* there hands the focus to the toggle. Reload is disabled, a new build loads nothing and shows no
 * "Updated" badge, the "Older build" notice waits; the build selector, device menu, URL bar and copy keep working.
 * Turning on mounts a fresh frame at the current target (latest = what the server serves now). Showing a build
 * from Compiles / Welcome (`showBuildInPreview`) or the tutorial's "Watch it build" turns it on.
 *
 * *(mobile first)* In the phone form the app fills the screen: no device menu, no URL bar and no toggle (More → Run has it).
 *
 * URLs always come from ProjectInfo.previewBaseUrl + CompileRecord.previewUrl (previews may be served
 * from their own origin).
 *
 * *(M7, spec §13.7 Preview access)* On a hosted page previews open only for their owner: the frame starts at the
 * plain preview URL and the hand-off to the preview host runs inside it (`preview/hostedFrame.ts`). When a cross-site
 * frame rests on the main site's hand-off page, the panel completes the hand-off once per frame mount, covering the
 * frame with "Opening the preview…" meanwhile (the loading bar stays); a 404 or 429 of that completion is said over
 * the frame. The URL bar, Copy, Open in a new tab and the status bar always show the plain URL.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  Box,
  Button,
  CircularProgress,
  IconButton,
  InputBase,
  LinearProgress,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Select,
  Tooltip,
  Typography,
} from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import Check from '@mui/icons-material/Check';
import DesktopWindowsOutlined from '@mui/icons-material/DesktopWindowsOutlined';
import FitScreenOutlined from '@mui/icons-material/FitScreenOutlined';
import HistoryOutlined from '@mui/icons-material/HistoryOutlined';
import LanguageOutlined from '@mui/icons-material/LanguageOutlined';
import OpenInNew from '@mui/icons-material/OpenInNew';
import PhoneIphoneOutlined from '@mui/icons-material/PhoneIphoneOutlined';
import PlayArrow from '@mui/icons-material/PlayArrow';
import Refresh from '@mui/icons-material/Refresh';
import TabletMacOutlined from '@mui/icons-material/TabletMacOutlined';
import VisibilityOffOutlined from '@mui/icons-material/VisibilityOffOutlined';
import VisibilityOutlined from '@mui/icons-material/VisibilityOutlined';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import type { SvgIconComponent } from '@mui/icons-material';
import type { CompileRecord } from '../../shared/types';
import { runCommand } from '../commands/registry';
import { AgentLauncher } from '../launcher/AgentLauncher';
import { useLauncher } from '../launcher/state';
import { CopyButton } from '../components/CopyButton';
import { currentCompile } from '../state/selectors';
import { useHostedPage } from '../cloud/hosted';
import { useStore } from '../state/store';
import { useView } from '../state/view';
import { monoFont } from '../theme';
import { latestBuildStamp, latestServedCompile, progressPercent, succeededCompiles } from './compiles/model';
import { HOSTED_FRAME_TEXT, useHostedFrame, type HostedFrameState } from './preview/hostedFrame';
import { canShowPreview, DEVICE_IDS, DEVICES, fitScale, previewTarget, type DeviceId, type Size } from './preview/model';
import { usePreviewUi } from './preview/previewState';
import { say } from '../brand';

/** Permissions the generated apps may ask for (spec §7.5). No sandbox locally: the app is the user's own. */
export const PREVIEW_ALLOW = 'autoplay; microphone; camera; midi; fullscreen; clipboard-read; clipboard-write';
/**
 * *(M7, spec §13.6 item 4)* The frame's sandbox in the cloud: everything an app needs, but no top navigation —
 * a generated app cannot navigate the halugraph tab away (to a look-alike sign-in page, say). On whenever the page
 * is a hosted page (`useHostedPage`: the gateway's storage-scope meta, or `ProjectInfo.hosted`).
 */
export const HOSTED_PREVIEW_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock allow-presentation';

const EMPTY: CompileRecord[] = [];
const FRAME_PADDING = 16;
const UPDATED_BADGE_MS = 4000;
/**
 * The on / off toggle: a toggle button (`aria-pressed` = on) with a name that never changes — the WAI-ARIA toggle
 * pattern: a name that flipped with the state would contradict "pressed". The tooltip says what a click does.
 */
export const PREVIEW_TOGGLE_NAME = 'Run the app in the Preview';
const PREVIEW_TOGGLE_TIP = { on: 'Turn the preview off (the app stops running here)', off: 'Turn the preview on' } as const;
/**
 * The Copy button's tooltip: locally a phone opens the URL as it is; *(M7)* hosted, only after signing in there
 * (docs/user/cloud.md quotes it: src/ui/panels/docs/cloud.test.ts).
 */
export const COPY_TIP = { local: 'Copy the testing URL (open it on your phone too)', hosted: say('Copy the testing URL (on your phone, sign in to halugraph there first)') } as const;
/** The off placeholder's picture with its gap, and the room around the placeholder (padding 2 × 16, spacer ≥ 8). */
const OFF_ART_HEIGHT = 76 + 12;
const OFF_CHROME_HEIGHT = 16 * 2 + 8;

const DEVICE_ICONS: Record<DeviceId, SvgIconComponent> = {
  responsive: FitScreenOutlined,
  phone: PhoneIphoneOutlined,
  tablet: TabletMacOutlined,
  desktop: DesktopWindowsOutlined,
};

function useElementSize(ref: RefObject<HTMLElement | null>): Size {
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setSize((s) => (s.width === r.width && s.height === r.height ? s : { width: r.width, height: r.height }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

function DeviceMenu({ device, onPick }: { device: DeviceId; onPick: (d: DeviceId) => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const Icon = DEVICE_ICONS[device];
  return (
    <>
      <Tooltip title="Device size">
        <Button
          aria-label={`Device: ${DEVICES[device].label}`}
          aria-haspopup="menu"
          aria-expanded={anchor ? 'true' : undefined}
          onClick={(e) => setAnchor(e.currentTarget)}
          startIcon={<Icon sx={{ fontSize: '16px !important' }} />}
          sx={{ minWidth: 0, px: 0.75, color: 'text.secondary', '& .MuiButton-startIcon': { mr: 0.5 }, flexShrink: 0 }}
        >
          <Box component="span" className="device-label">
            {DEVICES[device].label}
          </Box>
        </Button>
      </Tooltip>
      <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
        {DEVICE_IDS.map((id) => {
          const ItemIcon = DEVICE_ICONS[id];
          const size = DEVICES[id].size;
          return (
            <MenuItem
              key={id}
              role="menuitemradio"
              aria-checked={device === id}
              selected={device === id}
              onClick={() => {
                onPick(id);
                setAnchor(null);
              }}
            >
              <ListItemIcon>
                <ItemIcon sx={{ fontSize: 16 }} />
              </ListItemIcon>
              <ListItemText primary={DEVICES[id].label} secondary={size ? `${size.width} × ${size.height}` : 'Fill the panel'} slotProps={{ secondary: { sx: { fontSize: 11 } } }} />
              {device === id && <Check sx={{ fontSize: 16, ml: 2, color: 'primary.main' }} />}
            </MenuItem>
          );
        })}
      </Menu>
    </>
  );
}

function BuildingBanner({ rec, overlay }: { rec: CompileRecord; overlay: boolean }) {
  const pct = progressPercent(rec);
  const text = rec.state === 'queued' ? 'Waiting for the agent…' : rec.progress?.text || 'Compiling…';
  return (
    <Box
      data-testid="preview-building"
      role="status"
      sx={(t) => ({
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        px: 1.25,
        py: 0.75,
        borderRadius: 1,
        fontSize: 12,
        maxWidth: '100%',
        bgcolor: t.palette.hlg.widget,
        border: `1px solid ${t.palette.hlg.widgetBorder}`,
        boxShadow: overlay ? (t.palette.mode === 'dark' ? '0 4px 16px rgba(0,0,0,0.5)' : '0 4px 16px rgba(0,0,0,0.12)') : 'none',
      })}
    >
      <CircularProgress size={12} thickness={5} aria-hidden="true" />
      <Box sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        Building <b>{rec.graph}</b> — {text}
        {pct !== null && ` ${pct}%`}
      </Box>
    </Box>
  );
}

function EmptyState({ building, agentConnected }: { building: CompileRecord | null; agentConnected: boolean }) {
  const { art } = useTheme().palette.hlg;
  const phone = useView((s) => s.form === 'phone');
  const launching = useLauncher((s) => s.pending !== null);
  return (
    <Box sx={{ height: '100%', overflow: 'auto', p: 2, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1.5 }}>
      <Box sx={{ flex: 1, minHeight: 8, maxHeight: 48 }} />
      <Box aria-hidden="true" sx={(t) => ({ color: t.palette.text.disabled })}>
        <svg width="112" height="76" viewBox="0 0 112 76" fill="none">
          <rect x="1" y="1" width="110" height="74" rx="8" stroke="currentColor" strokeWidth="1.5" />
          <path d="M1 15h110" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="9" cy="8" r="2" fill="currentColor" />
          <circle cx="16" cy="8" r="2" fill="currentColor" />
          <circle cx="23" cy="8" r="2" fill="currentColor" />
          <rect x="14" y="26" width="32" height="18" rx="3" stroke={art.a} strokeWidth="1.5" />
          <rect x="66" y="44" width="32" height="18" rx="3" stroke={art.c} strokeWidth="1.5" />
          <path d="M46 35 C 58 35, 54 53, 66 53" stroke={art.b} strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </Box>
      <Box sx={{ textAlign: 'center', maxWidth: 340 }}>
        <Typography variant="subtitle1">Nothing to preview yet</Typography>
        <Typography variant="body2" sx={{ color: 'text.secondary', mt: 0.5 }}>
          Compile your graph{phone ? '' : <> (<b>F5</b>)</>} — the agent builds it into a web app and it shows up right here, live. Every new build reloads this preview.
        </Typography>
      </Box>
      {/* *(M5)* no agent: start one right here first — compiling needs it (the launcher; Manual = the connect card) */}
      {(!agentConnected || launching) && <AgentLauncher sx={{ maxWidth: 440, width: '100%' }} />}
      {building ? (
        <BuildingBanner rec={building} overlay={false} />
      ) : (
        <Button variant={agentConnected ? 'contained' : 'outlined'} startIcon={<PlayArrow />} onClick={() => void runCommand('run.compile')}>
          Compile
        </Button>
      )}
    </Box>
  );
}

function buildLabel(c: CompileRecord): string {
  return `${c.id} · ${c.graph}`;
}

/** The build a frame would show, in words: "the latest build, `c2` · main" / "build `c1` · drums". */
function BuildName({ build, rec }: { build: string; rec: CompileRecord | null }) {
  const id = rec && (
    <>
      <Box component="code" sx={{ fontFamily: monoFont, fontSize: '0.95em' }}>
        {rec.id}
      </Box>
      {' · '}
      {rec.graph}
    </>
  );
  if (build === 'latest') return id ? <>the latest build, {id}</> : <>the latest build</>;
  return id ? <>build {id}</> : <>build {build}</>;
}

/**
 * *(M7, spec §13.7 The Preview frame)* Over the hosted frame while it rests on the main site's hand-off page:
 * "Opening the preview…" while the completion runs, or why it could not (404: the address changed — reload the page;
 * 429: too many sign-ins — reload later). Any other state shows nothing: the frame (or its page) is what counts.
 */
function FrameCover({ state, onReloadPage, onReloadFrame }: { state: HostedFrameState; onReloadPage: () => void; onReloadFrame: () => void }) {
  if (state !== 'opening' && state !== 'moved' && state !== 'rate-limited') return null;
  const opening = state === 'opening';
  return (
    <Box
      data-testid={opening ? 'preview-opening' : 'preview-access'}
      role={opening ? 'status' : 'alert'}
      sx={(t) => ({
        position: 'absolute',
        inset: 0,
        zIndex: 2,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 1.5,
        p: 2,
        textAlign: 'center',
        bgcolor: t.palette.hlg.editor,
      })}
    >
      {opening ? (
        <CircularProgress size={22} thickness={4} aria-hidden="true" />
      ) : (
        <WarningAmberOutlined aria-hidden="true" sx={{ fontSize: 28, color: 'warning.main' }} />
      )}
      <Typography variant="body2" sx={{ color: opening ? 'text.secondary' : 'text.primary', maxWidth: 360 }}>
        {HOSTED_FRAME_TEXT[state]}
      </Typography>
      {state === 'moved' && (
        <Button variant="outlined" startIcon={<Refresh />} onClick={onReloadPage}>
          Reload the page
        </Button>
      )}
      {state === 'rate-limited' && (
        <Button variant="outlined" startIcon={<Refresh />} onClick={onReloadFrame}>
          Reload
        </Button>
      )}
    </Box>
  );
}

/**
 * The stage while the Preview is off: no frame, nothing of the app runs here. The placeholder scrolls on its own
 * above the building banner, so a running compile stays in view in a short panel; where the picture would push
 * the text or buttons out of view it is left out. Only the text is a live region (a new build re-announces the
 * sentence, never the buttons).
 */
function PreviewOff({
  build,
  rec,
  building,
  onTurnOn,
  onOpen,
}: {
  build: string;
  rec: CompileRecord | null;
  building: CompileRecord | null;
  onTurnOn: () => void;
  onOpen: () => void;
}) {
  // compact = the picture would push the text or the buttons out of view (a short panel, or a narrow one where the
  // sentence wraps): leave it out. The text + buttons block is measured on its own, so leaving the picture out
  // never changes what decides it (no flip-flop).
  const areaRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const area = useElementSize(areaRef);
  const body = useElementSize(bodyRef);
  const { art } = useTheme().palette.hlg;
  const compact = area.height > 0 && area.height < OFF_CHROME_HEIGHT + OFF_ART_HEIGHT + body.height;
  return (
    <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <Box ref={areaRef} sx={{ flex: 1, minHeight: 0, overflow: 'auto', p: 2, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1.5 }}>
        <Box sx={{ flex: 1, minHeight: compact ? 0 : 8, maxHeight: 48 }} />
        <Box data-testid="preview-off" sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1.5, maxWidth: 360, width: '100%' }}>
          {!compact && (
            <Box aria-hidden="true" sx={(t) => ({ color: t.palette.text.disabled })}>
              <svg width="112" height="76" viewBox="0 0 112 76" fill="none">
                <rect x="1" y="1" width="110" height="74" rx="8" stroke="currentColor" strokeWidth="1.5" />
                <path d="M1 15h110" stroke="currentColor" strokeWidth="1.5" />
                <circle cx="9" cy="8" r="2" fill="currentColor" />
                <circle cx="16" cy="8" r="2" fill="currentColor" />
                <circle cx="23" cy="8" r="2" fill="currentColor" />
                <path d="M38 45 C 46 34, 66 34, 74 45 C 66 56, 46 56, 38 45 Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                <circle cx="56" cy="45" r="5" stroke="currentColor" strokeWidth="1.5" />
                <path d="M42 31 L70 59" stroke={art.b} strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </Box>
          )}
          <Box ref={bodyRef} sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1.5, width: '100%' }}>
            <Box role="status" sx={{ textAlign: 'center' }}>
              <Typography variant="subtitle1">Preview is off</Typography>
              <Typography variant="body2" sx={{ color: 'text.secondary', mt: 0.5 }}>
                The app is not running here — handy while it is open in another tab or window. Turn it on to show <BuildName build={build} rec={rec} />.
              </Typography>
            </Box>
            <Box className="preview-off-actions" sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 1, '& .MuiButton-root': { whiteSpace: 'nowrap' } }}>
              <Button variant="contained" startIcon={<VisibilityOutlined />} onClick={onTurnOn}>
                Turn on
              </Button>
              <Button variant="outlined" startIcon={<OpenInNew />} onClick={onOpen}>
                Open in a new tab
              </Button>
            </Box>
          </Box>
        </Box>
      </Box>
      {building && (
        <Box sx={{ flexShrink: 0, display: 'flex', justifyContent: 'center', px: 2, pt: 0.5, pb: 1.5 }}>
          <BuildingBanner rec={building} overlay={false} />
        </Box>
      )}
    </Box>
  );
}

/** *(mobile first)* A phone is the device itself: the app fills the screen, whatever preset the browser remembers. */
const PHONE_DEVICE: DeviceId = 'responsive';

export interface PreviewPanelProps {
  /** *(M7)* "Reload the page" when the preview's address changed (tests replace it). */
  reloadPage?: () => void;
}

export function PreviewPanel({ reloadPage = () => window.location.reload() }: PreviewPanelProps = {}) {
  const server = useStore((s) => s.server);
  const compiles = server?.compiles ?? EMPTY;
  const build = usePreviewUi((s) => s.build);
  const phone = useView((s) => s.form === 'phone');
  const chosenDevice = usePreviewUi((s) => s.device);
  const device = phone ? PHONE_DEVICE : chosenDevice;
  const reloadToken = usePreviewUi((s) => s.reloadToken);
  const setBuild = usePreviewUi((s) => s.setBuild);
  const setDevice = usePreviewUi((s) => s.setDevice);
  const reload = usePreviewUi((s) => s.reload);
  const enabled = usePreviewUi((s) => s.enabled);
  const setEnabled = usePreviewUi((s) => s.setEnabled);
  const toggleEnabled = usePreviewUi((s) => s.toggleEnabled);
  // (M7, spec §13.6 item 4) from the gateway's page meta too: the workspace can leave `hosted` out
  const hosted = useHostedPage();

  const succeeded = useMemo(() => succeededCompiles(compiles), [compiles]);
  const stamp = useMemo(() => latestBuildStamp(compiles), [compiles]);
  const target = useMemo(() => previewTarget(server, build), [server, build]);
  const building = currentCompile(server);
  const hasBuild = succeeded.length > 0;
  const shownBuild = target?.build ?? 'latest';

  // auto-reload the latest build when a new one succeeds
  const [autoToken, setAutoToken] = useState(0);
  const [updated, setUpdated] = useState<string | null>(null);
  const lastStamp = useRef(stamp);
  useEffect(() => {
    if (lastStamp.current === stamp) return;
    const had = lastStamp.current !== '';
    lastStamp.current = stamp;
    // the first build (or the first state after mounting) mounts a fresh frame anyway: no second load;
    // off: no frame to reload (turning on mounts a fresh one at what the server serves then)
    if (!stamp || !had || shownBuild !== 'latest' || !enabled) return;
    setAutoToken((n) => n + 1);
    setUpdated(stamp.split('@')[0]);
  }, [stamp, shownBuild, enabled]);
  useEffect(() => {
    if (!updated) return;
    const t = setTimeout(() => setUpdated(null), UPDATED_BADGE_MS);
    return () => clearTimeout(t);
  }, [updated]);

  // one frame mount: a new key mounts a fresh frame at the plain URL (and, hosted, allows one completion again)
  const [offCount, setOffCount] = useState(0);
  const frameKey = `${target?.url ?? ''}#${reloadToken}#${autoToken}#${offCount}`;
  const previewFrame = useHostedFrame(target?.url ?? '', { hosted, frameKey });
  // (M7) the hand-off page's load is not the build's: the bar stays while the completion runs
  const loading = previewFrame.state === 'loading' || previewFrame.state === 'opening';
  // off unmounts the frame: the next one (on again) is a new mount that loads from scratch, with its loading bar and
  // no stale badge
  useEffect(() => {
    if (enabled) return;
    setOffCount((n) => n + 1);
    setUpdated(null);
  }, [enabled]);
  // the same rule as run.togglePreview: a succeeded build and a usable preview URL
  const canShow = canShowPreview(server, build);
  const off = canShow && !enabled;
  const openInTab = () => target && window.open(target.url, '_blank', 'noopener');
  // "Turn on" in the placeholder unmounts the button that has the focus: hand it to the toggle, which stays
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const turnOn = () => {
    setEnabled(true);
    toggleRef.current?.focus();
  };

  const stageRef = useRef<HTMLDivElement | null>(null);
  const stage = useElementSize(stageRef);
  const size = DEVICES[device].size;
  const scale = size ? fitScale(stage, size, FRAME_PADDING) : 1;

  // the build /preview/latest/ really serves (finished last), not simply the newest id
  const latestRec = useMemo(() => latestServedCompile(compiles), [compiles]);
  const shownRec = shownBuild === 'latest' ? latestRec : (succeeded.find((c) => c.id === shownBuild) ?? null);

  return (
    <Box
      data-tour="preview"
      sx={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        containerType: 'inline-size',
        '@container (max-width: 380px)': { '& .device-label': { display: 'none' } },
        // a very narrow panel: the placeholder's buttons drop their icons, so "Open in a new tab" stays on one line
        '@container (max-width: 260px)': { '& .preview-off-actions .MuiButton-startIcon': { display: 'none' } },
      }}
    >
      {/* toolbar: build · device · reload · on / off · open */}
      <Box sx={(t) => ({ display: 'flex', alignItems: 'center', gap: 0.5, px: 0.75, pt: 0.75, pb: 0.5, flexShrink: 0, borderBottom: hasBuild && !phone ? 'none' : `1px solid ${t.palette.hlg.border}` })}>
        <Select
          size="small"
          value={hasBuild ? shownBuild : 'latest'}
          onChange={(e) => setBuild(String(e.target.value))}
          disabled={!hasBuild}
          inputProps={{ 'aria-label': 'Build' }}
          renderValue={(v) => (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
              {v === 'latest' ? <Box component="span" sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: hasBuild ? 'success.main' : 'text.disabled', flexShrink: 0 }} /> : <HistoryOutlined sx={{ fontSize: 14, color: 'text.secondary' }} />}
              <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {v === 'latest' ? 'Latest build' : String(v)}
              </Box>
            </Box>
          )}
          sx={{ flex: 1, minWidth: 0, maxWidth: 320, mr: 'auto', fontSize: 12.5, '& .MuiSelect-select': { py: '3px', display: 'flex' } }}
        >
          <MenuItem value="latest" data-value="latest">
            <ListItemText primary="Latest build" secondary={latestRec ? `${buildLabel(latestRec)} — reloads on every new build` : 'Nothing built yet'} slotProps={{ secondary: { sx: { fontSize: 11 } } }} />
          </MenuItem>
          {succeeded.map((c) => (
            <MenuItem key={c.id} value={c.id} data-value={c.id}>
              <ListItemText
                primary={<Box component="span" sx={{ fontFamily: monoFont, fontSize: 12 }}>{c.id}</Box>}
                secondary={`${c.graph}${c.summary ? ` — ${c.summary}` : ''}`}
                slotProps={{ secondary: { sx: { fontSize: 11, maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } } }}
              />
            </MenuItem>
          ))}
        </Select>
        {!phone && <DeviceMenu device={device} onPick={setDevice} />}
        <Tooltip title="Reload">
          <span>
            <IconButton aria-label="Reload" onClick={reload} disabled={!canShow || !enabled}>
              <Refresh sx={{ fontSize: 17 }} />
            </IconButton>
          </span>
        </Tooltip>
        {/* describeChild: the tooltip describes; it must not name the wrapper after the action (see PREVIEW_TOGGLE_NAME) */}
        {!phone && (
          <Tooltip title={enabled ? PREVIEW_TOGGLE_TIP.on : PREVIEW_TOGGLE_TIP.off} describeChild>
            <span>
              <IconButton ref={toggleRef} aria-label={PREVIEW_TOGGLE_NAME} aria-pressed={enabled} disabled={!canShow} onClick={toggleEnabled}>
                {enabled ? <VisibilityOutlined sx={{ fontSize: 17 }} /> : <VisibilityOffOutlined sx={{ fontSize: 17, color: canShow ? 'primary.main' : undefined }} />}
              </IconButton>
            </span>
          </Tooltip>
        )}
        <Tooltip title="Open in a new tab">
          <span>
            <IconButton aria-label="Open in a new tab" disabled={!canShow} onClick={openInTab}>
              <OpenInNew sx={{ fontSize: 16 }} />
            </IconButton>
          </span>
        </Tooltip>
      </Box>

      {/* URL bar */}
      {!phone && hasBuild && target && (
        <Box sx={(t) => ({ px: 0.75, pb: 0.75, flexShrink: 0, borderBottom: `1px solid ${t.palette.hlg.border}` })}>
          <Box
            sx={(t) => ({
              display: 'flex',
              alignItems: 'center',
              gap: 0.5,
              pl: 1,
              pr: 0.25,
              height: 26,
              borderRadius: 13,
              bgcolor: t.palette.hlg.input,
              border: `1px solid ${t.palette.hlg.inputBorder}`,
              '&:focus-within': { borderColor: t.palette.primary.main },
            })}
          >
            <LanguageOutlined sx={{ fontSize: 14, color: 'text.secondary', flexShrink: 0 }} />
            <InputBase
              value={target.url}
              readOnly
              onFocus={(e) => e.currentTarget.select()}
              inputProps={{ 'aria-label': 'Preview URL', spellCheck: false }}
              sx={{ flex: 1, minWidth: 0, fontFamily: monoFont, fontSize: 12, '& input': { p: 0, textOverflow: 'ellipsis' } }}
            />
            <CopyButton text={target.url} label="preview URL" tooltip={hosted ? COPY_TIP.hosted : COPY_TIP.local} size={14} />
          </Box>
        </Box>
      )}

      {/* stage */}
      <Box
        ref={stageRef}
        sx={(t) => ({
          position: 'relative',
          flex: 1,
          minHeight: 0,
          overflow: 'hidden',
          bgcolor: size && !off ? t.palette.hlg.well : t.palette.hlg.editor,
          backgroundImage: size && !off ? `radial-gradient(${alpha(t.palette.text.primary, 0.09)} 1px, transparent 1px)` : 'none',
          backgroundSize: '14px 14px',
        })}
      >
        {!canShow || !target ? (
          <EmptyState building={building} agentConnected={!!server?.agent.connected} />
        ) : off ? (
          <PreviewOff build={shownBuild} rec={shownRec} building={building} onTurnOn={turnOn} onOpen={openInTab} />
        ) : (
          <>
            {shownBuild !== 'latest' && (
              <Box
                data-testid="preview-older-build"
                sx={(t) => ({
                  position: 'absolute',
                  top: 8,
                  left: '50%',
                  transform: 'translateX(-50%)',
                  zIndex: 2,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 1,
                  pl: 1.25,
                  pr: 0.5,
                  py: 0.25,
                  borderRadius: 1,
                  fontSize: 12,
                  whiteSpace: 'nowrap',
                  bgcolor: t.palette.hlg.widget,
                  border: `1px solid ${t.palette.hlg.widgetBorder}`,
                  boxShadow: '0 2px 10px rgba(0,0,0,0.25)',
                })}
              >
                <HistoryOutlined sx={{ fontSize: 14, color: 'warning.main' }} />
                <span>
                  Build <Box component="code" sx={{ fontFamily: monoFont }}>{shownBuild}</Box>
                </span>
                <Button size="small" onClick={() => setBuild('latest')} sx={{ minHeight: 22, py: 0 }}>
                  Show latest
                </Button>
              </Box>
            )}
            {loading && (
              <LinearProgress data-testid="preview-loading" aria-label="Loading the preview" sx={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 3 }} />
            )}
            {/*
              One element tree for every device preset: switching presets resizes the frame instead of
              re-mounting it (a re-mounted iframe reloads the app and loses its state).
            */}
            <Box
              sx={
                size
                  ? { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 0.75 }
                  : { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column' }
              }
            >
              <Box
                sx={(t) =>
                  size
                    ? {
                        width: size.width * scale,
                        height: size.height * scale,
                        flexShrink: 0,
                        borderRadius: device === 'desktop' ? 1 : 2.5,
                        overflow: 'hidden',
                        bgcolor: '#fff',
                        boxShadow:
                          t.palette.mode === 'dark'
                            ? `0 0 0 1px ${t.palette.hlg.widgetBorder}, 0 12px 36px rgba(0,0,0,0.55)`
                            : `0 0 0 1px ${t.palette.hlg.widgetBorder}, 0 12px 36px rgba(0,0,0,0.16)`,
                      }
                    : { flex: 1, minHeight: 0, overflow: 'hidden', bgcolor: '#fff' }
                }
              >
                <iframe
                  key={frameKey}
                  title="App preview"
                  src={previewFrame.src}
                  allow={PREVIEW_ALLOW}
                  {...(hosted ? { sandbox: HOSTED_PREVIEW_SANDBOX } : {})}
                  onLoad={(e) => previewFrame.onLoad(e.currentTarget)}
                  style={
                    size
                      ? { width: `${size.width}px`, height: `${size.height}px`, border: 0, display: 'block', transform: `scale(${scale})`, transformOrigin: '0 0', background: '#fff' }
                      : { width: '100%', height: '100%', border: 0, display: 'block', background: '#fff' }
                  }
                />
              </Box>
              {size && (
                <Typography data-testid="preview-device-label" variant="caption" sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums' }}>
                  {DEVICES[device].label} · {size.width} × {size.height} · {Math.round(scale * 100)}%
                </Typography>
              )}
            </Box>
            <FrameCover state={previewFrame.state} onReloadPage={reloadPage} onReloadFrame={reload} />
            {(building || updated) && (
              <Box sx={{ position: 'absolute', bottom: 10, left: 10, right: 10, display: 'flex', justifyContent: 'center', pointerEvents: 'none', zIndex: 2 }}>
                {building ? (
                  <BuildingBanner rec={building} overlay />
                ) : (
                  <Box
                    data-testid="preview-updated"
                    role="status"
                    sx={(t) => ({
                      display: 'flex',
                      alignItems: 'center',
                      gap: 0.75,
                      px: 1.25,
                      py: 0.5,
                      borderRadius: 1,
                      fontSize: 12,
                      color: t.palette.hlg.onSuccess,
                      bgcolor: t.palette.success.main,
                      boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
                    })}
                  >
                    <Check sx={{ fontSize: 15 }} />
                    Updated to build <Box component="code" sx={{ fontFamily: monoFont }}>{updated}</Box>
                  </Box>
                )}
              </Box>
            )}
          </>
        )}
      </Box>
    </Box>
  );
}
