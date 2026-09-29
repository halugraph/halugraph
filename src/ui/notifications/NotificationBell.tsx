/**
 * Bell icon with unread badge; opens the notification history (local toasts + server notifications
 * from before this page loaded), newest first.
 */
import { useMemo, useState } from 'react';
import { Badge, Box, Button, IconButton, Menu, MenuItem, Tooltip, Typography } from '@mui/material';
import NotificationsNoneOutlined from '@mui/icons-material/NotificationsNoneOutlined';
import { timeAgo } from '../components/time';
import { useStore } from '../state/store';
import { useUi, type ToastEntry } from '../state/ui';
import { LevelIcon } from './LevelIcon';

/** Local history merged with server notifications not seen locally (by id), newest first. */
export function mergeNotifications(
  local: ToastEntry[],
  server: Array<Pick<ToastEntry, 'id' | 'level' | 'message' | 'title' | 'createdAt'> & { source: 'agent' | 'server' }>,
  clearedAt: string | null,
): ToastEntry[] {
  const ids = new Set(local.map((n) => n.id));
  const extra: ToastEntry[] = server
    .filter((n) => !ids.has(n.id) && (!clearedAt || n.createdAt > clearedAt))
    .map((n) => ({ id: n.id, level: n.level, message: n.message, createdAt: n.createdAt, source: n.source, ...(n.title ? { title: n.title } : {}) }));
  return [...local, ...extra].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function NotificationBell() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const local = useUi((s) => s.notifications);
  const unread = useUi((s) => s.unread);
  const clearedAt = useUi((s) => s.notificationsClearedAt);
  const markRead = useUi((s) => s.markNotificationsRead);
  const clear = useUi((s) => s.clearNotifications);
  const serverNotifications = useStore((s) => s.server?.notifications);
  const items = useMemo(() => mergeNotifications(local, serverNotifications ?? [], clearedAt), [local, serverNotifications, clearedAt]);

  return (
    <>
      <Tooltip title="Notifications">
        <IconButton
          aria-label={`Notifications${unread ? ` (${unread} unread)` : ''}`}
          onClick={(e) => {
            setAnchor(e.currentTarget);
            markRead();
          }}
        >
          <Badge badgeContent={unread} color="primary" max={99} sx={{ '& .MuiBadge-badge': { top: 4, right: 2 } }}>
            <NotificationsNoneOutlined sx={{ fontSize: 19 }} />
          </Badge>
        </IconButton>
      </Tooltip>
      <Menu
        anchorEl={anchor}
        open={anchor !== null}
        onClose={() => setAnchor(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{ paper: { sx: { width: 380, maxHeight: 480 } } }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', px: 1.5, py: 0.5 }} onKeyDown={(e) => e.stopPropagation()}>
          <Typography variant="overline" sx={{ flex: 1, color: 'text.secondary' }}>
            Notifications
          </Typography>
          <Button size="small" disabled={items.length === 0} onClick={clear}>
            Clear all
          </Button>
        </Box>
        {items.length === 0 && (
          <Typography variant="body2" sx={{ px: 1.5, py: 2, color: 'text.secondary', textAlign: 'center' }}>
            No notifications yet
          </Typography>
        )}
        {items.map((n) => (
          <MenuItem key={n.id} sx={{ alignItems: 'flex-start', gap: 1, whiteSpace: 'normal', py: 0.75 }}>
            <LevelIcon level={n.level} sx={{ mt: '2px', fontSize: 16 }} />
            <Box sx={{ flex: 1, minWidth: 0 }}>
              {n.title && (
                <Typography variant="subtitle2" sx={{ fontSize: 12.5 }}>
                  {n.title}
                </Typography>
              )}
              <Typography
                variant="body2"
                sx={{ fontSize: 12.5, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
              >
                {n.message}
              </Typography>
              <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                {n.source !== 'local' ? `${n.source} · ` : ''}
                {timeAgo(n.createdAt)}
              </Typography>
            </Box>
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}
