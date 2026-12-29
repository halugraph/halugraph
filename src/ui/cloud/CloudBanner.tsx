/**
 * *(M7, spec §13.5, §13.6 item 3)* Banners under the menu bar in the cloud: the workspace's disk usage from 80 %
 * (`usageNotice`; a warning can be closed for this page load, critical and full stay) and, after a release,
 * "halugraph was updated — Restart workspace". Data from `GET /_/api/me` (`cloud/usage.ts`). Nothing in local mode.
 */
import { useState } from 'react';
import { Alert, Box, Button } from '@mui/material';
import { dashboardHref, useHosted } from './hosted';
import { restartWorkspace } from './restart';
import { useCloudSession } from './session';
import { usageNotice, useCloudMe } from './usage';
import { say } from '../brand';

/** The outdated-workspace offer (spec §13.6 item 3). */
export const OUTDATED_TEXT = say('halugraph was updated — Restart workspace');

export function CloudBanner() {
  const hosted = useHosted();
  const me = useCloudMe((s) => s.me);
  const ended = useCloudSession((s) => s.ended);
  const restarting = useCloudSession((s) => s.restarting);
  const [warnClosed, setWarnClosed] = useState(false);
  if (!hosted || !me || ended) return null;
  const notice = usageNotice(me.usage);
  const outdated = me.workspace.outdated === true;
  const showUsage = notice && !(notice.level === 'warn' && warnClosed);
  if (!showUsage && !outdated) return null;
  return (
    <Box sx={{ flexShrink: 0 }}>
      {outdated && (
        <Alert
          data-testid="cloud-outdated-banner"
          severity="info"
          sx={{ borderRadius: 0, py: 0, fontSize: 12.5 }}
          action={
            <Button color="inherit" size="small" disabled={restarting} onClick={() => void restartWorkspace()}>
              Restart workspace
            </Button>
          }
        >
          {OUTDATED_TEXT}
        </Alert>
      )}
      {showUsage && notice && (
        <Alert
          data-testid="cloud-usage-banner"
          data-level={notice.level}
          severity={notice.level === 'full' ? 'error' : 'warning'}
          sx={{ borderRadius: 0, py: 0, fontSize: 12.5 }}
          {...(notice.level === 'warn' ? { onClose: () => setWarnClosed(true) } : {})}
          action={
            notice.level === 'warn' ? undefined : (
              <Button color="inherit" size="small" href={dashboardHref()}>
                Dashboard
              </Button>
            )
          }
        >
          {notice.text}
        </Alert>
      )}
    </Box>
  );
}
