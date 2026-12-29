/**
 * *(tracked prompts, spec §6.7 / §7.5)* The browser's side of the stored conversation: the entries read from
 * `GET /api/conversation` (after the first server state, after each reconnect, when the choice becomes `on`, after a
 * delete), the user's choice, and deleting. Reading is silent on failure: the live conversation works without it.
 */
import { create } from 'zustand';
import type { ConversationDeleteNotFound, ConversationDeleteResponse, ConversationResponse } from '../../../shared/api';
import type { ConversationEntry } from '../../../shared/conversation';
import type { ConversationState } from '../../../shared/types';
import { api, ApiRequestError } from '../../api/client';
import { useStore, type AppStore } from '../../state/store';
import { notify, showDialog, useUi } from '../../state/ui';
import { useDialogHistory } from './dialogHistory';
import { sayTail } from '../../../shared/siteNames';
import { say } from '../../brand';

export const STORAGE_TEXT = {
  question: 'Store this conversation with the project?',
  explain:
    "Your messages and the agent's answers go into `agents/conversation/`, and your next save commits them. Anyone who gets the repository can read them. Earlier messages are not stored.",
  store: 'Store from now on',
  dontStore: "Don't store",
  on: 'Stored with the project',
  off: 'Not stored',
  leaveOut: 'Leave out the next message',
  stop: 'Stop storing',
  stopText:
    'New messages are no longer stored. What is already in `agents/conversation/` stays, and your next save commits what is not committed yet.',
  deleteAllMenu: 'Delete all stored messages…',
  help: 'What is stored?',
  deleteItem: 'Delete from the project…',
  deleteOneTitle: 'Delete this message from the project?',
  deleteOne: 'It is removed from `agents/conversation/`. The agent may already have read it.',
  deleteAnswer: 'Your answer is removed with it.',
  deleteLiveAnswer: 'If your answer is stored, it is removed too.',
  deleteAllTitle: 'Delete all stored messages?',
  deleteAll: 'All stored messages are removed from `agents/conversation/`.',
  notCommitted: 'Deleted. No commit in this copy holds it.',
  allNotCommitted: 'Deleted. No commit in this copy holds any of them.',
  inHistory:
    say("Deleted from the project's files; save to commit that. Earlier commits still contain it, and so does every copy that was pushed, shared or downloaded. halugraph does not rewrite history. If it was a password or key, change it."),
  notInFiles: "It is not in the project's files any more. No commit in this copy holds it.",
  notInFilesHistory: "It is not in the project's files now. Earlier commits or other branches may still contain it. If it was a password or key, change it.",
  noneInFiles: "There were no stored messages in the project's files. No commit in this copy holds any.",
  noneInFilesHistory: "There were no stored messages in the project's files. Earlier commits or other branches may still contain some. If one was a password or key, change it.",
} as const;

export const useStoredConversation = create<{ entries: ConversationEntry[]; more: boolean }>()(() => ({ entries: [], more: false }));

/** Discards the answer of a read that a newer read or a delete overtook. */
let generation = 0;

const defaultFetch = (): Promise<ConversationResponse> => api.getConversation();

async function load(fetchPage: () => Promise<ConversationResponse>): Promise<void> {
  const mine = ++generation;
  let page: ConversationResponse;
  try {
    page = await fetchPage();
  } catch {
    return;
  }
  if (mine !== generation || !Array.isArray(page?.entries)) return;
  useStoredConversation.setState({ entries: page.entries.map((e) => (e.cut ? { ...e, text: sayTail(say, e.text) } : e)), more: page.more === true });
}

/** Read the stored conversation whenever `store` calls for it. Returns an unsubscribe function. */
export function trackStoredConversation(store: AppStore, fetchPage: () => Promise<ConversationResponse> = defaultFetch): () => void {
  let due = true;
  const check = () => {
    const choice = store.getState().server?.conversation?.choice;
    if (choice !== 'on') due = true;
    else if (due) {
      due = false;
      void load(fetchPage);
    }
  };
  check();
  return store.subscribe((s, prev) => {
    // the state that follows a reconnect may come from another run of the server
    if (s.wsConnected && !prev.wsConnected) due = true;
    if (s.server !== prev.server) check();
  });
}

let installed: (() => void) | null = null;

/** Start reading for the app store once (idempotent; the Agent panel calls it on mount). */
export function ensureStoredConversation(): void {
  if (!installed) installed = trackStoredConversation(useStore);
}

/** Test helper: stop the app-store tracker and forget everything. */
export function resetStoredConversationForTests(): void {
  installed?.();
  installed = null;
  generation++;
  useStoredConversation.setState({ entries: [], more: false });
}

function errorToast(title: string, e: unknown): void {
  const err = e as Error & { hint?: unknown };
  const message = err?.message || String(e);
  notify(typeof err?.hint === 'string' && err.hint ? `${message}\n${err.hint}` : message, 'error', { title });
}

/** Tell the server the user's choice; false when that failed (a toast said why). */
export async function chooseStore(store: boolean): Promise<boolean> {
  try {
    const { conversation } = await api.setConversation({ store });
    if (conversation) useStore.setState((s) => (s.server ? { server: { ...s.server, conversation } } : s));
    return true;
  } catch (e) {
    errorToast('Could not change what is stored', e);
    return false;
  }
}

/** *Store from now on…* of the menu. */
export async function askToStore(): Promise<void> {
  const res = await showDialog({ title: STORAGE_TEXT.question, markdown: STORAGE_TEXT.explain, actions: ['Cancel', STORAGE_TEXT.store] });
  if (res.action === STORAGE_TEXT.store) await chooseStore(true);
}

export async function askToStop(): Promise<void> {
  const res = await showDialog({ title: `${STORAGE_TEXT.stop}?`, markdown: STORAGE_TEXT.stopText, actions: ['Cancel', STORAGE_TEXT.stop] });
  if (res.action === STORAGE_TEXT.stop) await chooseStore(false);
}

/** Forget one entry (null: every stored one) in this window: the loaded entries, closed dialogs, toasts and the bell. */
function dropLocal(id: string | null): void {
  const { entries } = useStoredConversation.getState();
  const gone = (x: { id: string; stored?: boolean }) => (id === null ? x.stored === true || entries.some((e) => e.id === x.id) : x.id === id);
  const live = useStore.getState().server?.notifications.filter(gone).map((n) => n.id) ?? [];
  useUi.setState((s) => {
    const keep = (t: { id: string }) => !gone(t) && !live.includes(t.id);
    return { toasts: s.toasts.filter(keep), notifications: s.notifications.filter(keep) };
  });
  useDialogHistory.setState((s) => ({ closed: s.closed.filter((c) => !gone(c.dialog)) }));
  useStoredConversation.setState(id === null ? { entries: [], more: false } : { entries: entries.filter((e) => e.id !== id) });
  // a read under way may still hold it
  if (useStore.getState().server?.conversation?.choice === 'on') void load(defaultFetch);
  else generation++;
}

/**
 * Delete one entry (null: all of them), then say what the server knows, never more: a text that a commit may still hold
 * is a warning that stays. False: nothing changed here, and a toast said why.
 */
async function remove(id: string | null): Promise<boolean> {
  let res: ConversationDeleteResponse;
  try {
    res = await api.deleteConversation(id === null ? { all: true } : { id });
  } catch (e) {
    if (id === null || !(e instanceof ApiRequestError && e.status === 404)) {
      errorToast('Could not delete', e);
      return false;
    }
    // no file here holds it, and the server dropped the live entry; an older server does not say what the history holds
    res = { deleted: 0, inHistory: (e.body as Partial<ConversationDeleteNotFound>).inHistory !== false };
  }
  dropLocal(id);
  const [clean, history] =
    res.deleted > 0
      ? [id === null ? STORAGE_TEXT.allNotCommitted : STORAGE_TEXT.notCommitted, STORAGE_TEXT.inHistory]
      : id === null
        ? [STORAGE_TEXT.noneInFiles, STORAGE_TEXT.noneInFilesHistory]
        : [STORAGE_TEXT.notInFiles, STORAGE_TEXT.notInFilesHistory];
  if (res.inHistory) notify(history, 'warning', { persist: true });
  else notify(clean, 'info');
  return true;
}

/** A question the user answered: its answer is `stored` with it, or only `maybe` (the live state does not tell). */
export type AnsweredQuestion = 'stored' | 'maybe';

/** Ask, then delete one entry. True when it is gone. */
export async function askToDelete(id: string, answered?: AnsweredQuestion): Promise<boolean> {
  const res = await showDialog({
    title: STORAGE_TEXT.deleteOneTitle,
    markdown: answered ? `${STORAGE_TEXT.deleteOne} ${answered === 'stored' ? STORAGE_TEXT.deleteAnswer : STORAGE_TEXT.deleteLiveAnswer}` : STORAGE_TEXT.deleteOne,
    actions: ['Cancel', 'Delete'],
  });
  return res.action === 'Delete' && remove(id);
}

export async function askToDeleteAll(choice: ConversationState['choice']): Promise<void> {
  const res = await showDialog({
    title: STORAGE_TEXT.deleteAllTitle,
    markdown: `${STORAGE_TEXT.deleteAll} Storing stays ${choice === 'on' ? 'on' : 'off'}.`,
    actions: ['Cancel', 'Delete all'],
  });
  if (res.action === 'Delete all') await remove(null);
}
