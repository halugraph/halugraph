/**
 * *(mobile first)* The message box for what is not in the conversation: in the phone form the guide's card stands on the screen it
 * speaks of, and its suggestions still go to the box. The conversation stays mounted while another screen is shown.
 */
import { workbench } from '../../state/workbench';
import type { ComposerHandle } from './Composer';

let box: ComposerHandle | null = null;

/** The box of the mounted conversation. Returns "it is gone". */
export function setMessageBox(handle: ComposerHandle): () => void {
  box = handle;
  return () => {
    if (box === handle) box = null;
  };
}

/** The same handle from another screen: a suggestion shows the conversation with the box; nothing else leaves the screen. */
export const remoteMessageBox: ComposerHandle = {
  focus() {},
  offer: (text) => box?.offer(text) ?? false,
  suggest(text) {
    workbench.showPanel('agent');
    box?.suggest(text);
  },
};
