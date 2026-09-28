import type { SxProps, Theme } from '@mui/material';
import CheckCircleOutlined from '@mui/icons-material/CheckCircleOutlined';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import InfoOutlined from '@mui/icons-material/InfoOutlined';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import type { NotificationLevel } from '../../shared/types';

const ICONS = { info: InfoOutlined, success: CheckCircleOutlined, warning: WarningAmberOutlined, error: ErrorOutlined } as const;

/** Colored icon for a notification / diagnostic level. */
export function LevelIcon({ level, sx }: { level: NotificationLevel; sx?: SxProps<Theme> }) {
  const Icon = ICONS[level];
  return <Icon aria-label={level} sx={[{ color: `${level}.main`, fontSize: 18 }, ...(Array.isArray(sx) ? sx : sx ? [sx] : [])]} />;
}
