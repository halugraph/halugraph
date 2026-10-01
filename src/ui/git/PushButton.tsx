/**
 * *(M7, spec §13.8)* The toolbar's **Push** button (menu bar, next to Save): runs `git.push`. Disabled — with the
 * reason as its tooltip — without git, a repository or a commit (`pushBlocker`), once the cloud session ended (a push
 * would fail; the tooltip names why) and while a push / pull runs (then it shows a spinner). The tooltip says where a push goes (`origin/main`, or the GitHub target in the cloud).
 */
import { Button, CircularProgress, Tooltip } from '@mui/material';
import CloudUploadOutlined from '@mui/icons-material/CloudUploadOutlined';
import { SESSION_END_TEXT, useCloudSession } from '../cloud/session';
import { runCommand } from '../commands/registry';
import { pushBlocker, pushTarget } from './model';
import { useGit } from './state';

/** The Push button's tooltip. */
export function pushTooltip(blocker: string | null, target: string | null, cloud: boolean, running: boolean): string {
  if (running) return 'A push or pull is running';
  if (blocker) return blocker;
  if (target) return `Push your saved commits to ${target}`;
  return cloud ? 'Push to GitHub — pick a repository first' : 'Push your saved commits (to a git remote)';
}

export function PushButton() {
  const info = useGit((s) => s.info);
  const error = useGit((s) => s.error);
  const running = useGit((s) => s.running);
  const ended = useCloudSession((s) => s.ended);
  const blocker = ended ? SESSION_END_TEXT[ended].title : pushBlocker(info, error);
  const disabled = blocker !== null || running !== null;
  const tooltip = pushTooltip(blocker, pushTarget(info), !!info?.github, running !== null);
  return (
    <Tooltip title={tooltip}>
      {/* a span: a disabled button gets no hover events, the tooltip still has to say why */}
      <span>
        <Button
          data-testid="push-button"
          data-tour="push-button"
          color="inherit"
          disabled={disabled}
          aria-label={disabled && blocker ? `Push — ${blocker}` : 'Push'}
          onClick={() => void runCommand('git.push')}
          startIcon={running ? <CircularProgress size={12} color="inherit" aria-label="Push or pull in progress" /> : <CloudUploadOutlined sx={{ fontSize: '16px !important' }} />}
          sx={{ color: 'text.primary', px: 1.25 }}
        >
          Push
        </Button>
      </span>
    </Tooltip>
  );
}
