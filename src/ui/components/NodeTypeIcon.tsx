/**
 * The icon of a node type: a Material icon picked from a CURATED static map (every `icon:` name used
 * by the seeded node library in templates/project/nodes plus a few common extras — importing the
 * whole icon set would bloat the bundle), tinted with the type color.
 *
 * Resolution: `def.icon` (snake_case Material name; kebab-case, spaces and PascalCase are accepted)
 * → the special core types by name → the category icon (`def.category`, else the folder) → a generic
 * puzzle piece. Colors: `def.color` when it is a plain CSS color → the category color (the standard
 * palette, else a stable hue hashed from the lower-cased category name, so custom categories are told
 * apart everywhere) → neutral grey, adjusted so it stays readable on the current theme. Color keywords
 * (`tomato`) are resolved through a static table (components/cssColor.ts) so they are adjusted too.
 *
 * Shared by the Library, the Explorer, and anything else that shows node types (graph canvas,
 * quick-add, inspector …).
 */
import type SvgIcon from '@mui/material/SvgIcon';
import { darken, getContrastRatio, getLuminance, lighten, useTheme, type SxProps, type Theme } from '@mui/material/styles';
import AccountTreeIcon from '@mui/icons-material/AccountTree';
import AlarmIcon from '@mui/icons-material/Alarm';
import AlbumIcon from '@mui/icons-material/Album';
import AltRouteIcon from '@mui/icons-material/AltRoute';
import AnimationIcon from '@mui/icons-material/Animation';
import ApiIcon from '@mui/icons-material/Api';
import ArrowDropDownCircleIcon from '@mui/icons-material/ArrowDropDownCircle';
import AudioFileIcon from '@mui/icons-material/AudioFile';
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome';
import AvTimerIcon from '@mui/icons-material/AvTimer';
import BarChartIcon from '@mui/icons-material/BarChart';
import BluetoothIcon from '@mui/icons-material/Bluetooth';
import BlurOnIcon from '@mui/icons-material/BlurOn';
import BoltIcon from '@mui/icons-material/Bolt';
import BrushIcon from '@mui/icons-material/Brush';
import BubbleChartIcon from '@mui/icons-material/BubbleChart';
import CalculateIcon from '@mui/icons-material/Calculate';
import CalendarTodayIcon from '@mui/icons-material/CalendarToday';
import CallSplitIcon from '@mui/icons-material/CallSplit';
import CameraAltIcon from '@mui/icons-material/CameraAlt';
import CasinoIcon from '@mui/icons-material/Casino';
import CategoryIcon from '@mui/icons-material/Category';
import ChatIcon from '@mui/icons-material/Chat';
import CloudIcon from '@mui/icons-material/Cloud';
import CloudDownloadIcon from '@mui/icons-material/CloudDownload';
import CodeIcon from '@mui/icons-material/Code';
import ColorizeIcon from '@mui/icons-material/Colorize';
import ColorLensIcon from '@mui/icons-material/ColorLens';
import CompareArrowsIcon from '@mui/icons-material/CompareArrows';
import ControlCameraIcon from '@mui/icons-material/ControlCamera';
import CropFreeIcon from '@mui/icons-material/CropFree';
import DashboardIcon from '@mui/icons-material/Dashboard';
import DataObjectIcon from '@mui/icons-material/DataObject';
import DrawIcon from '@mui/icons-material/Draw';
import EditNoteIcon from '@mui/icons-material/EditNote';
import EqualizerIcon from '@mui/icons-material/Equalizer';
import EventIcon from '@mui/icons-material/Event';
import ExploreIcon from '@mui/icons-material/Explore';
import ExtensionIcon from '@mui/icons-material/Extension';
import FavoriteIcon from '@mui/icons-material/Favorite';
import FilterAltIcon from '@mui/icons-material/FilterAlt';
import FlareIcon from '@mui/icons-material/Flare';
import FormatListNumberedIcon from '@mui/icons-material/FormatListNumbered';
import FormatQuoteIcon from '@mui/icons-material/FormatQuote';
import FunctionsIcon from '@mui/icons-material/Functions';
import GamepadIcon from '@mui/icons-material/Gamepad';
import GestureIcon from '@mui/icons-material/Gesture';
import GradientIcon from '@mui/icons-material/Gradient';
import GrainIcon from '@mui/icons-material/Grain';
import GraphicEqIcon from '@mui/icons-material/GraphicEq';
import HeadphonesIcon from '@mui/icons-material/Headphones';
import HearingIcon from '@mui/icons-material/Hearing';
import HourglassEmptyIcon from '@mui/icons-material/HourglassEmpty';
import HttpIcon from '@mui/icons-material/Http';
import ImageIcon from '@mui/icons-material/Image';
import InputIcon from '@mui/icons-material/Input';
import InsightsIcon from '@mui/icons-material/Insights';
import KeyboardIcon from '@mui/icons-material/Keyboard';
import LabelIcon from '@mui/icons-material/Label';
import LanguageIcon from '@mui/icons-material/Language';
import LayersIcon from '@mui/icons-material/Layers';
import LensIcon from '@mui/icons-material/Lens';
import LightbulbIcon from '@mui/icons-material/Lightbulb';
import LinearScaleIcon from '@mui/icons-material/LinearScale';
import LinkIcon from '@mui/icons-material/Link';
import ListIcon from '@mui/icons-material/List';
import LocationOnIcon from '@mui/icons-material/LocationOn';
import LockOpenIcon from '@mui/icons-material/LockOpen';
import LoginIcon from '@mui/icons-material/Login';
import LogoutIcon from '@mui/icons-material/Logout';
import LoopIcon from '@mui/icons-material/Loop';
import MapIcon from '@mui/icons-material/Map';
import MemoryIcon from '@mui/icons-material/Memory';
import MicIcon from '@mui/icons-material/Mic';
import MouseIcon from '@mui/icons-material/Mouse';
import MovieIcon from '@mui/icons-material/Movie';
import MusicNoteIcon from '@mui/icons-material/MusicNote';
import NotesIcon from '@mui/icons-material/Notes';
import NotificationsIcon from '@mui/icons-material/Notifications';
import OpacityIcon from '@mui/icons-material/Opacity';
import OutputIcon from '@mui/icons-material/Output';
import PaletteIcon from '@mui/icons-material/Palette';
import PauseIcon from '@mui/icons-material/Pause';
import PermMediaIcon from '@mui/icons-material/PermMedia';
import PhotoFilterIcon from '@mui/icons-material/PhotoFilter';
import PianoIcon from '@mui/icons-material/Piano';
import PieChartIcon from '@mui/icons-material/PieChart';
import PinIcon from '@mui/icons-material/Pin';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import PlusOneIcon from '@mui/icons-material/PlusOne';
import PsychologyIcon from '@mui/icons-material/Psychology';
import PublicIcon from '@mui/icons-material/Public';
import QueueMusicIcon from '@mui/icons-material/QueueMusic';
import RadioButtonCheckedIcon from '@mui/icons-material/RadioButtonChecked';
import RecordVoiceOverIcon from '@mui/icons-material/RecordVoiceOver';
import RepeatIcon from '@mui/icons-material/Repeat';
import SaveIcon from '@mui/icons-material/Save';
import ScheduleIcon from '@mui/icons-material/Schedule';
import ScienceIcon from '@mui/icons-material/Science';
import SearchIcon from '@mui/icons-material/Search';
import SendIcon from '@mui/icons-material/Send';
import SensorsIcon from '@mui/icons-material/Sensors';
import SettingsIcon from '@mui/icons-material/Settings';
import ShowChartIcon from '@mui/icons-material/ShowChart';
import ShuffleIcon from '@mui/icons-material/Shuffle';
import SmartButtonIcon from '@mui/icons-material/SmartButton';
import SmartToyIcon from '@mui/icons-material/SmartToy';
import SpeakerIcon from '@mui/icons-material/Speaker';
import SpeedIcon from '@mui/icons-material/Speed';
import SsidChartIcon from '@mui/icons-material/SsidChart';
import StarIcon from '@mui/icons-material/Star';
import StickyNote2Icon from '@mui/icons-material/StickyNote2';
import StopIcon from '@mui/icons-material/Stop';
import StorageIcon from '@mui/icons-material/Storage';
import StraightenIcon from '@mui/icons-material/Straighten';
import SyncIcon from '@mui/icons-material/Sync';
import TableChartIcon from '@mui/icons-material/TableChart';
import TerminalIcon from '@mui/icons-material/Terminal';
import TextFieldsIcon from '@mui/icons-material/TextFields';
import TextSnippetIcon from '@mui/icons-material/TextSnippet';
import TextureIcon from '@mui/icons-material/Texture';
import ThreeDRotationIcon from '@mui/icons-material/ThreeDRotation';
import TimelineIcon from '@mui/icons-material/Timeline';
import TimerIcon from '@mui/icons-material/Timer';
import TitleIcon from '@mui/icons-material/Title';
import ToggleOnIcon from '@mui/icons-material/ToggleOn';
import TouchAppIcon from '@mui/icons-material/TouchApp';
import TranslateIcon from '@mui/icons-material/Translate';
import TuneIcon from '@mui/icons-material/Tune';
import UploadFileIcon from '@mui/icons-material/UploadFile';
import UsbIcon from '@mui/icons-material/Usb';
import VideocamIcon from '@mui/icons-material/Videocam';
import ViewInArIcon from '@mui/icons-material/ViewInAr';
import ViewQuiltIcon from '@mui/icons-material/ViewQuilt';
import ViewWeekIcon from '@mui/icons-material/ViewWeek';
import VisibilityIcon from '@mui/icons-material/Visibility';
import VolumeOffIcon from '@mui/icons-material/VolumeOff';
import VolumeUpIcon from '@mui/icons-material/VolumeUp';
import WavesIcon from '@mui/icons-material/Waves';
import WebIcon from '@mui/icons-material/Web';
import WidgetsIcon from '@mui/icons-material/Widgets';
import WifiIcon from '@mui/icons-material/Wifi';
import { defaultCategory } from '../../shared/names';
import { hashedHueColor, isCssColorName, resolveCssColor } from './cssColor';
import type { NodeTypeDef } from '../../shared/types';

export type SvgIconComponent = typeof SvgIcon;

/** Curated Material icons by snake_case name (see the module comment). */
export const NODE_ICONS: ReadonlyMap<string, SvgIconComponent> = new Map<string, SvgIconComponent>([
  ['3d_rotation', ThreeDRotationIcon],
  ['account_tree', AccountTreeIcon],
  ['alarm', AlarmIcon],
  ['album', AlbumIcon],
  ['alt_route', AltRouteIcon],
  ['animation', AnimationIcon],
  ['api', ApiIcon],
  ['arrow_drop_down_circle', ArrowDropDownCircleIcon],
  ['audio_file', AudioFileIcon],
  ['auto_awesome', AutoAwesomeIcon],
  ['av_timer', AvTimerIcon],
  ['bar_chart', BarChartIcon],
  ['bluetooth', BluetoothIcon],
  ['blur_on', BlurOnIcon],
  ['bolt', BoltIcon],
  ['brush', BrushIcon],
  ['bubble_chart', BubbleChartIcon],
  ['calculate', CalculateIcon],
  ['calendar_today', CalendarTodayIcon],
  ['call_split', CallSplitIcon],
  ['camera_alt', CameraAltIcon],
  ['casino', CasinoIcon],
  ['category', CategoryIcon],
  ['chat', ChatIcon],
  ['cloud', CloudIcon],
  ['cloud_download', CloudDownloadIcon],
  ['code', CodeIcon],
  ['color_lens', ColorLensIcon],
  ['colorize', ColorizeIcon],
  ['compare_arrows', CompareArrowsIcon],
  ['control_camera', ControlCameraIcon],
  ['crop_free', CropFreeIcon],
  ['dashboard', DashboardIcon],
  ['data_object', DataObjectIcon],
  ['draw', DrawIcon],
  ['edit_note', EditNoteIcon],
  ['equalizer', EqualizerIcon],
  ['event', EventIcon],
  ['explore', ExploreIcon],
  ['exposure_plus_1', PlusOneIcon],
  ['extension', ExtensionIcon],
  ['favorite', FavoriteIcon],
  ['filter_alt', FilterAltIcon],
  ['flare', FlareIcon],
  ['format_list_numbered', FormatListNumberedIcon],
  ['format_quote', FormatQuoteIcon],
  ['functions', FunctionsIcon],
  ['gamepad', GamepadIcon],
  ['gesture', GestureIcon],
  ['gradient', GradientIcon],
  ['grain', GrainIcon],
  ['graphic_eq', GraphicEqIcon],
  ['headphones', HeadphonesIcon],
  ['hearing', HearingIcon],
  ['hourglass_empty', HourglassEmptyIcon],
  ['http', HttpIcon],
  ['image', ImageIcon],
  ['input', InputIcon],
  ['insights', InsightsIcon],
  ['keyboard', KeyboardIcon],
  ['label', LabelIcon],
  ['language', LanguageIcon],
  ['layers', LayersIcon],
  ['lens', LensIcon],
  ['lightbulb', LightbulbIcon],
  ['linear_scale', LinearScaleIcon],
  ['link', LinkIcon],
  ['list', ListIcon],
  ['location_on', LocationOnIcon],
  ['lock_open', LockOpenIcon],
  ['login', LoginIcon],
  ['logout', LogoutIcon],
  ['loop', LoopIcon],
  ['map', MapIcon],
  ['memory', MemoryIcon],
  ['mic', MicIcon],
  ['mouse', MouseIcon],
  ['movie', MovieIcon],
  ['music_note', MusicNoteIcon],
  ['notes', NotesIcon],
  ['notifications', NotificationsIcon],
  ['opacity', OpacityIcon],
  ['output', OutputIcon],
  ['palette', PaletteIcon],
  ['pause', PauseIcon],
  ['perm_media', PermMediaIcon],
  ['photo_filter', PhotoFilterIcon],
  ['piano', PianoIcon],
  ['pie_chart', PieChartIcon],
  ['pin', PinIcon],
  ['play_arrow', PlayArrowIcon],
  ['psychology', PsychologyIcon],
  ['public', PublicIcon],
  ['queue_music', QueueMusicIcon],
  ['radio_button_checked', RadioButtonCheckedIcon],
  ['record_voice_over', RecordVoiceOverIcon],
  ['repeat', RepeatIcon],
  ['save', SaveIcon],
  ['schedule', ScheduleIcon],
  ['science', ScienceIcon],
  ['search', SearchIcon],
  ['send', SendIcon],
  ['sensors', SensorsIcon],
  ['settings', SettingsIcon],
  ['show_chart', ShowChartIcon],
  ['shuffle', ShuffleIcon],
  ['smart_button', SmartButtonIcon],
  ['smart_toy', SmartToyIcon],
  ['speaker', SpeakerIcon],
  ['speed', SpeedIcon],
  ['ssid_chart', SsidChartIcon],
  ['star', StarIcon],
  ['sticky_note_2', StickyNote2Icon],
  ['stop', StopIcon],
  ['storage', StorageIcon],
  ['straighten', StraightenIcon],
  ['sync', SyncIcon],
  ['table_chart', TableChartIcon],
  ['terminal', TerminalIcon],
  ['text_fields', TextFieldsIcon],
  ['text_snippet', TextSnippetIcon],
  ['texture', TextureIcon],
  ['timeline', TimelineIcon],
  ['timer', TimerIcon],
  ['title', TitleIcon],
  ['toggle_on', ToggleOnIcon],
  ['touch_app', TouchAppIcon],
  ['translate', TranslateIcon],
  ['tune', TuneIcon],
  ['upload_file', UploadFileIcon],
  ['usb', UsbIcon],
  ['videocam', VideocamIcon],
  ['view_in_ar', ViewInArIcon],
  ['view_quilt', ViewQuiltIcon],
  ['view_week', ViewWeekIcon],
  ['visibility', VisibilityIcon],
  ['volume_off', VolumeOffIcon],
  ['volume_up', VolumeUpIcon],
  ['waves', WavesIcon],
  ['web', WebIcon],
  ['widgets', WidgetsIcon],
  ['wifi', WifiIcon],
]);

/** Other spellings that resolve to a curated icon. */
const ICON_ALIASES: ReadonlyMap<string, string> = new Map([
  ['three_d_rotation', '3d_rotation'],
  ['plus_one', 'exposure_plus_1'],
  ['sticky_note', 'sticky_note_2'],
  ['sticky_note2', 'sticky_note_2'],
]);

/** Icons of the special core types (used when a definition is missing or names no known icon). */
const SPECIAL_TYPE_ICONS: ReadonlyMap<string, string> = new Map([
  ['output', 'web'],
  ['freeform', 'edit_note'],
  ['comment', 'sticky_note_2'],
  ['graph-input', 'login'],
  ['graph-output', 'logout'],
  ['subgraph', 'account_tree'],
]);

/** Fallback icon per category (lower-cased). */
const CATEGORY_ICONS: ReadonlyMap<string, string> = new Map([
  ['core', 'category'],
  ['ui', 'widgets'],
  ['audio', 'graphic_eq'],
  ['media', 'perm_media'],
  ['graphics', 'brush'],
  ['data', 'data_object'],
  ['math', 'calculate'],
  ['logic', 'alt_route'],
  ['time', 'schedule'],
  ['text', 'text_fields'],
  ['midi', 'piano'],
  ['input', 'touch_app'],
]);

/** Color per category (lower-cased), matching the seeded node library. */
export const CATEGORY_COLORS: Readonly<Record<string, string>> = Object.freeze({
  core: '#78909c',
  ui: '#42a5f5',
  audio: '#7e57c2',
  media: '#ec407a',
  graphics: '#ff7043',
  data: '#26a69a',
  math: '#66bb6a',
  logic: '#c0ca33',
  time: '#8d6e63',
  text: '#26c6da',
  midi: '#ef5350',
  input: '#ab47bc',
});

/** Neutral tint for types without a color or a category name. */
export const NEUTRAL_TYPE_COLOR = '#90a4ae';

const GENERIC_ICON = 'extension';

/**
 * Normalize an icon name to the snake_case key of NODE_ICONS: trimmed, lower case, `-` and spaces
 * become `_`, PascalCase / camelCase is split (`GraphicEq` → `graphic_eq`, `StickyNote2` → `sticky_note_2`).
 */
export function iconKey(name: string): string {
  let s = name.trim();
  if (!s.includes('_') && /[A-Z]/.test(s)) {
    s = s
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
      .replace(/([A-Za-z])(\d)/g, '$1_$2');
  }
  return s.toLowerCase().replace(/[\s-]+/g, '_');
}

function lookupIcon(name: string | undefined): SvgIconComponent | undefined {
  if (!name) return undefined;
  const key = iconKey(name);
  return NODE_ICONS.get(key) ?? NODE_ICONS.get(ICON_ALIASES.get(key) ?? '');
}

/** Palette category of a node type: the def's category (trimmed) or the default from its folder. */
export function nodeTypeCategory(type: string, def?: NodeTypeDef | null): string {
  const c = def?.category?.trim();
  return c ? c : defaultCategory(type);
}

/** The icon component for a node type (see the module comment for the resolution order). */
export function nodeTypeIcon(type: string, def?: NodeTypeDef | null): SvgIconComponent {
  return (
    lookupIcon(def?.icon) ??
    lookupIcon(SPECIAL_TYPE_ICONS.get(type)) ??
    lookupIcon(CATEGORY_ICONS.get(nodeTypeCategory(type, def).toLowerCase())) ??
    (NODE_ICONS.get(GENERIC_ICON) as SvgIconComponent) // present in the map above
  );
}

const HEX_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC_RE = /^(?:rgba?|hsla?)\(\s*[-+0-9.%\s,/a-z]*\)$/i;
const FORBIDDEN_WORDS = /url|expression|var|attr|calc|env/i;

/**
 * `color` (trimmed) when it is a plain CSS color (hex, rgb()/hsl(), or one of the 148 color
 * keywords), else null. Node type files are user/agent-written text, so anything that could smuggle
 * other CSS is rejected, and unknown words (which would paint nothing) fall back to the category color.
 */
export function safeCssColor(color: string | undefined | null): string | null {
  if (typeof color !== 'string') return null;
  const c = color.trim();
  if (HEX_RE.test(c)) return c;
  if (FUNC_RE.test(c) && !FORBIDDEN_WORDS.test(c)) return c;
  if (isCssColorName(c)) return c;
  return null;
}

/**
 * Color of a palette category (case-insensitive, trimmed): the standard palette color, else a stable
 * hue hashed from the name, so custom categories look the same in the canvas, Library, Inspector and
 * Explorer and are told apart. Blank → neutral grey.
 */
export function categoryColor(category: string): string {
  const key = category.trim().toLowerCase();
  if (key === '') return NEUTRAL_TYPE_COLOR;
  return Object.hasOwn(CATEGORY_COLORS, key) ? CATEGORY_COLORS[key] : hashedHueColor(key);
}

/** The (unadjusted) color of a node type: def color → category color (see `categoryColor`). */
export function nodeTypeColor(type: string, def?: NodeTypeDef | null): string {
  const own = safeCssColor(def?.color);
  if (own) return own;
  return categoryColor(nodeTypeCategory(type, def));
}

/** Minimum contrast of a type tint against the surfaces it sits on (WCAG 1.4.11, graphical objects). */
export const MIN_TINT_CONTRAST = 3;
/**
 * The lowest-contrast surface a tint sits on per theme: the row hover color (sidebar, editor and
 * widgets are further away from the tints).
 */
const TINT_SURFACE: Record<'dark' | 'light', string> = { dark: '#2a2d2e', light: '#f0f0f0' };
const TINT_STEP = 0.05;
const tintCache = new Map<string, string>();

function computeTint(color: string, mode: 'dark' | 'light'): string {
  const bg = TINT_SURFACE[mode];
  const parsed = resolveCssColor(color); // keywords → hex, so MUI can analyze them
  if (getContrastRatio(parsed, bg) >= MIN_TINT_CONTRAST) return color;
  let out = color;
  for (let k = TINT_STEP; k <= 1; k += TINT_STEP) {
    out = mode === 'light' ? darken(parsed, k) : lighten(parsed, k);
    if (getContrastRatio(out, bg) >= MIN_TINT_CONTRAST) break;
  }
  return out;
}

/**
 * Keep a tint readable on the theme: darkened on the light theme / lightened on the dark theme just
 * enough (same hue) to reach MIN_TINT_CONTRAST against the row surfaces. Colors that already contrast
 * are returned unchanged (as written); color keywords are resolved first; colors that still cannot be
 * parsed are returned as is.
 */
export function readableTint(color: string, mode: 'dark' | 'light'): string {
  const key = `${mode}|${color}`;
  const hit = tintCache.get(key);
  if (hit !== undefined) return hit;
  let out = color;
  try {
    // getLuminance throws for colors it cannot parse (after resolving keywords): keep those.
    getLuminance(resolveCssColor(color));
    out = computeTint(color, mode);
  } catch {
    out = color;
  }
  if (tintCache.size > 500) tintCache.clear();
  tintCache.set(key, out);
  return out;
}

export interface NodeTypeIconProps {
  /** Node type name, e.g. "audio/oscillator". */
  type: string;
  /** Its definition, when loaded (unknown types still get a category / generic icon). */
  def?: NodeTypeDef | null;
  /** Icon size in px (default 16). */
  size?: number;
  /** Explicit tint (default: the type color, adjusted for the theme). */
  color?: string;
  /** Accessible label; without it the icon is decorative (aria-hidden). */
  title?: string;
  sx?: SxProps<Theme>;
}

/** A node type's Material icon tinted with its color. */
export function NodeTypeIcon({ type, def, size = 16, color, title, sx }: NodeTypeIconProps) {
  const theme = useTheme();
  const Icon = nodeTypeIcon(type, def);
  const tint = color ?? readableTint(nodeTypeColor(type, def), theme.palette.mode);
  return (
    <Icon
      className="hlg-node-type-icon"
      {...(title ? { titleAccess: title } : { 'aria-hidden': true })}
      sx={[{ fontSize: size, color: tint, flexShrink: 0 }, ...(Array.isArray(sx) ? sx : [sx])]}
    />
  );
}
