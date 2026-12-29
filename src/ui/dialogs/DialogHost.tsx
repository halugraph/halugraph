/**
 * Shows dialogs one at a time: local `showDialog` prompts first (they answer a user action), then
 * open server/agent dialogs oldest first. "Later" postpones a server dialog into the status bar.
 * *(Chat first, spec §7.6)* While the conversation is on screen as the plain chat, the agent's dialogs are cards there
 * (`panels/agent/DialogCard.tsx`) and never shown here. *(mobile first)* In the phone form always so: from another screen a toast
 * leads to the chat (`layout/phone/PhoneShell.tsx`).
 */
import { useEffect, useState } from 'react';
import { useStore } from '../state/store';
import { dialogKind, splitDialogs } from '../state/selectors';
import { DIALOG_DISMISSED, useUi } from '../state/ui';
import { chatOnly, useView } from '../state/view';
import type { DialogEntry } from '../../shared/types';
import { MarkdownDialog } from './MarkdownDialog';
import { useServerDialog } from './serverDialog';

/** How long the chat may be away (the dock is being built) before a question is shown here instead (ms). */
export const CHAT_WAIT_MS = 500;

/** Whether the conversation shows the agent's dialogs now, or is about to. */
function useChatAsks(): boolean {
  const chat = useView(chatOnly);
  const onScreen = useUi((s) => s.chatOnScreen);
  const phone = useView((s) => s.form === 'phone');
  const [away, setAway] = useState(false);
  useEffect(() => {
    if (!chat || onScreen) {
      setAway(false);
      return;
    }
    const timer = setTimeout(() => setAway(true), CHAT_WAIT_MS);
    return () => clearTimeout(timer);
  }, [chat, onScreen]);
  return phone || (chat && (onScreen || !away));
}

function ServerDialog({ dialog, position }: { dialog: DialogEntry; position?: string }) {
  const hideDialog = useUi((s) => s.hideDialog);
  const d = useServerDialog(dialog);
  return (
    <MarkdownDialog
      title={dialog.title}
      markdown={dialog.markdown}
      actions={d.actions}
      input={dialog.input ?? null}
      source={dialog.source}
      kind={dialogKind(dialog)}
      position={position}
      leaveOut={d.leaveOut}
      busy={d.busy}
      error={d.error}
      text={d.text}
      onText={d.setText}
      onAnswer={(action, text, keep) => void d.answer(action, text, keep)}
      onLater={() => hideDialog(dialog.id)}
    />
  );
}

export function DialogHost() {
  const local = useUi((s) => s.localDialogs[0]);
  const resolveLocalDialog = useUi((s) => s.resolveLocalDialog);
  const hidden = useUi((s) => s.hiddenDialogs);
  const server = useStore((s) => s.server);
  const chatAsks = useChatAsks();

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

  const visible = splitDialogs(server, hidden).visible.filter((d) => !chatAsks || d.source !== 'agent');
  const current = visible[0];
  if (!current) return null;
  return <ServerDialog key={current.id} dialog={current} position={visible.length > 1 ? `1 of ${visible.length}` : undefined} />;
}
