/**
 * Answering a server dialog, the same for the modal dialog (`DialogHost.tsx`) and the card in the conversation
 * (`panels/agent/DialogCard.tsx`): the typed text lives in `useUi.dialogDrafts` until the answer arrived, so it survives
 * a switch of the view; an error keeps it.
 */
import { useState } from 'react';
import type { DialogEntry } from '../../shared/types';
import { useStore } from '../state/store';
import { useUi } from '../state/ui';
import type { LeaveOut } from './MarkdownDialog';

export interface ServerDialogView {
  actions: string[];
  text: string;
  setText(text: string): void;
  busy: boolean;
  error: string | null;
  leaveOut: LeaveOut | undefined;
  /** Resolves true once the server has the answer. */
  answer(action: string, text?: string, keep?: false): Promise<boolean>;
}

export function useServerDialog(dialog: DialogEntry): ServerDialogView {
  const answerDialog = useStore((s) => s.answerDialog);
  const storing = useStore((s) => s.server?.conversation?.choice === 'on');
  const draft = useUi((s) => s.dialogDrafts[dialog.id]);
  const setDraft = useUi((s) => s.setDialogDraft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const answer = async (action: string, text?: string, keep?: false) => {
    setBusy(true);
    setError(null);
    if (text) setDraft(dialog.id, { text, sending: true });
    try {
      if (keep === false) await answerDialog(dialog.id, action, text, keep);
      else await answerDialog(dialog.id, action, text);
      setDraft(dialog.id, null);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
      if (text) setDraft(dialog.id, { text });
      return false;
    }
  };

  return {
    actions: dialog.actions.length ? dialog.actions : ['OK'],
    text: draft?.text ?? dialog.input?.default ?? '',
    setText: (text) => setDraft(dialog.id, { text }),
    busy,
    error,
    leaveOut: storing && dialog.source === 'agent' && dialog.input && dialog.stored !== false ? (dialog.stored ? 'question-stored' : 'answer-only') : undefined,
    answer,
  };
}
