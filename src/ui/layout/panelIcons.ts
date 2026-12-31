/** Icons for panels and editor kinds (tabs, View menu, quick open). */
import type SvgIcon from '@mui/material/SvgIcon';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import FolderOutlined from '@mui/icons-material/FolderOutlined';
import WidgetsOutlined from '@mui/icons-material/WidgetsOutlined';
import TuneOutlined from '@mui/icons-material/TuneOutlined';
import VisibilityOutlined from '@mui/icons-material/VisibilityOutlined';
import ReportProblemOutlined from '@mui/icons-material/ReportProblemOutlined';
import SmartToyOutlined from '@mui/icons-material/SmartToyOutlined';
import BuildOutlined from '@mui/icons-material/BuildOutlined';
import HistoryOutlined from '@mui/icons-material/HistoryOutlined';
import HomeOutlined from '@mui/icons-material/HomeOutlined';
import HubOutlined from '@mui/icons-material/HubOutlined';
import ExtensionOutlined from '@mui/icons-material/ExtensionOutlined';
import MenuBookOutlined from '@mui/icons-material/MenuBookOutlined';
import { parseEditorId, type EditorKind, type PanelId } from './panelIds';

export type SvgIconComponent = typeof SvgIcon;

export const PANEL_ICONS: Record<PanelId, SvgIconComponent> = {
  explorer: FolderOutlined,
  library: WidgetsOutlined,
  inspector: TuneOutlined,
  preview: VisibilityOutlined,
  problems: ReportProblemOutlined,
  agent: SmartToyOutlined,
  compiles: BuildOutlined,
  history: HistoryOutlined,
  welcome: HomeOutlined,
};

export const EDITOR_ICONS: Record<EditorKind, SvgIconComponent> = {
  graph: HubOutlined,
  node: ExtensionOutlined,
  docs: MenuBookOutlined,
  atto: AccountTreeOutlined,
};

/** Icon for a dockview panel id (panel or editor). */
export function panelIcon(id: string): SvgIconComponent {
  const ed = parseEditorId(id);
  if (ed) return EDITOR_ICONS[ed.kind];
  return PANEL_ICONS[id as PanelId] ?? HomeOutlined;
}
