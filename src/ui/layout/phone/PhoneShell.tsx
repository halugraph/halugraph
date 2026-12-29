/**
 * *(mobile first, spec §7.1)* What the phone form has below the main area: the bottom bar. It also makes the browser's Back lead
 * where the arrow in the top bar does, and says that the agent asks something while the conversation is not on screen: a
 * question never opens over what the user does.
 */
import { useEffect, useRef } from 'react';
import { useBackCloses } from '../../components/backCloses';
import { hasOwnTitle } from '../../panels/agent/DialogCard';
import { plainText } from '../../panels/docs/pages';
import { dialogKind } from '../../state/selectors';
import { useStore } from '../../state/store';
import { notify, useUi } from '../../state/ui';
import { PhoneNav } from './PhoneNav';
import { usePhoneBack } from './PhoneBar';
import { goBack, showScreen, usePhoneShell } from './shell';

/** The first line of a question without a title of its own. */
function inOneLine(markdown: string): string {
  const line = plainText(markdown.trim().split('\n')[0].replace(/^#+\s*/, ''));
  return line.length > 90 ? `${line.slice(0, 89).trimEnd()}…` : line;
}

const toastOf = (dialog: string) => `phone-ask-${dialog}`;

function dropToasts(wanted: ReadonlySet<string> = new Set()): void {
  const { toasts, dismissToast } = useUi.getState();
  for (const t of toasts) if (t.id.startsWith(toastOf('')) && !wanted.has(t.id)) dismissToast(t.id);
}

/**
 * A lasting toast for each open question of the agent while the chat is off screen, again each time the user leaves the chat without
 * an answer. It goes with the question, in the chat, and with the phone form.
 */
function useQuestionToasts(): void {
  const away = usePhoneShell((s) => s.panel !== 'agent');
  const dialogs = useStore((s) => s.server?.dialogs);
  /** Said since the user left the chat: one that was closed stays closed until the next time. */
  const said = useRef(new Set<string>());
  useEffect(() => {
    if (!away) said.current.clear();
    const open = away ? (dialogs ?? []).filter((d) => d.state === 'open' && d.source === 'agent') : [];
    dropToasts(new Set(open.map((d) => toastOf(d.id))));
    for (const d of open) {
      if (said.current.has(d.id)) continue;
      said.current.add(d.id);
      const asks = dialogKind(d) !== 'say';
      notify(hasOwnTitle(d) ? d.title : inOneLine(d.markdown), 'info', { id: toastOf(d.id), again: true, title: asks ? 'The AI has a question' : 'The AI has a message', persist: true, actions: [{ label: asks ? 'Answer' : 'Read', run: () => showScreen('chat') }] });
    }
  }, [away, dialogs]);
  useEffect(() => () => dropToasts(), []);
}

export function PhoneShell() {
  const back = usePhoneBack();
  useBackCloses(back !== null, () => back && goBack(back.to === 'chat' ? back : { to: 'chat' }));
  // its own entry: the first Back goes one up, the next one to the chat
  useBackCloses(back !== null && back.to !== 'chat', () => back && goBack(back));
  useQuestionToasts();
  return <PhoneNav />;
}
