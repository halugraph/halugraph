/**
 * Shows dialogs one at a time: local `showDialog` prompts first (they answer a user action), then
 * open server/agent dialogs oldest first. "Later" postpones a server dialog into the status bar.
 */
import { useState } from 'react';
import { useStore } from '../state/store';
import { dialogKind, splitDialogs } from '../state/selectors';
import { DIALOG_DISMISSED, useUi } from '../state/ui';
import type { DialogEntry } from '../../shared/types';
import { MarkdownDialog } from './MarkdownDialog';

function ServerDialog({ dialog, position }: { dialog: DialogEntry; position?: string }) {
  const answerDialog = useStore((s) => s.answerDialog);
  const hideDialog = useUi((s) => s.hideDialog);
  const storing = useStore((s) => s.server?.conversation?.choice === 'on');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onAnswer = async (action: string, text?: string, keep?: false) => {
    setBusy(true);
    setError(null);
    try {
      if (keep === false) await answerDialog(dialog.id, action, text, keep);
      else await answerDialog(dialog.id, action, text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <MarkdownDialog
      title={dialog.title}
      markdown={dialog.markdown}
      actions={dialog.actions.length ? dialog.actions : ['OK']}
      input={dialog.input ?? null}
      source={dialog.source}
      kind={dialogKind(dialog)}
      position={position}
      leaveOut={storing && dialog.source === 'agent' && dialog.input && dialog.stored !== false ? (dialog.stored ? 'question-stored' : 'answer-only') : undefined}
      busy={busy}
      error={error}
      onAnswer={onAnswer}
      onLater={() => hideDialog(dialog.id)}
    />
  );
}

export function DialogHost() {
  const local = useUi((s) => s.localDialogs[0]);
  const resolveLocalDialog = useUi((s) => s.resolveLocalDialog);
  const hidden = useUi((s) => s.hiddenDialogs);
  const server = useStore((s) => s.server);

  if (local) {
    return (
      <MarkdownDialog
        key={local.id}
        title={local.title}
        markdown={local.markdown}
        actions={local.actions}
        input={local.input}
        onAnswer={(action, text) => resolveLocalDialog(local.id, text === undefined ? { action } : { action, text })}
        onDismiss={() => resolveLocalDialog(local.id, { action: DIALOG_DISMISSED })}
      />
    );
  }

  const { visible } = splitDialogs(server, hidden);
  const current = visible[0];
  if (!current) return null;
  return <ServerDialog key={current.id} dialog={current} position={visible.length > 1 ? `1 of ${visible.length}` : undefined} />;
}
