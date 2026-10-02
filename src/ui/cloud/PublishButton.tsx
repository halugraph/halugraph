/**
 * *(Publishing, spec §13.13 "UI: the hosted project page")* The toolbar's **Publish** button (menu bar, between Push
 * and Compile): opens the Publish dialog (`PublishDialog.tsx`). There only on a hosted page whose gateway publishes
 * (`me.publish`; never `HostedInfo`). Disabled — with the reason as its tooltip — once the cloud session ended, while
 * the user cannot publish (`me.publish.problem`'s text) and while a publish of this project runs (a spinner). The
 * tooltip otherwise says where the project is, or would be, published.
 */
import { Button, CircularProgress, Tooltip } from '@mui/material';
import PublicOutlined from '@mui/icons-material/PublicOutlined';
import { PUBLISH_TEXT, openPublishDialog, usePublishView } from './publish';

export function PublishButton() {
  const view = usePublishView();
  if (!view) return null;
  const disabled = view.blocker !== null;
  return (
    <Tooltip title={view.tooltip}>
      {/* a span: a disabled button gets no hover events, the tooltip still has to say why */}
      <span>
        <Button
          data-testid="publish-button"
          data-tour="publish"
          data-published={view.site ? 'true' : 'false'}
          color="inherit"
          disabled={disabled}
          aria-label={disabled && view.blocker ? `${PUBLISH_TEXT.buttonLabel} — ${view.blocker}` : PUBLISH_TEXT.buttonLabel}
          onClick={() => openPublishDialog()}
          startIcon={
            view.running ? (
              <CircularProgress size={12} color="inherit" aria-label="Publish in progress" />
            ) : (
              <PublicOutlined sx={{ fontSize: '16px !important', color: view.site && !disabled ? 'success.main' : undefined }} />
            )
          }
          sx={{ color: 'text.primary', px: 1.25 }}
        >
          {PUBLISH_TEXT.buttonLabel}
        </Button>
      </span>
    </Tooltip>
  );
}
