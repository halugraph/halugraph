/**
 * Local UI state that is not part of the project model: toasts + notification history, local dialogs
 * (`showDialog`), dialogs hidden with "Later", the theme mode and which overlay (palette, quick open,
 * shortcuts) is open. Framework-free entry points `notify()` and `showDialog()` can be called from
 * anywhere (store actions, commands, components).
 */
import { create } from 'zustand';
import { BRAND } from '../brand';
import { startMode } from '../../shared/pageBrand';
import { NO_AGENT_TITLE, type DialogInputSpec, type NotificationLevel } from '../../shared/types';

export type ThemeMode = 'dark' | 'light';
export const THEME_STORAGE_KEY = 'halugraph.theme';
export const MAX_VISIBLE_TOASTS = 5;
export const MAX_NOTIFICATION_HISTORY = 200;
/** `action` of a local dialog that was closed without choosing an action (Esc / backdrop). */
export const DIALOG_DISMISSED = '';

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface ToastEntry {
  id: string;
  message: string;
  level: NotificationLevel;
  title?: string;
  actions?: ToastAction[];
  source: 'local' | 'agent' | 'server';
  createdAt: string;
  /** *(M7)* Work in progress (push, pull, restart): a spinner, no auto-hide; `updateToast` turns it into the result. */
  progress?: boolean;
  /** *(agent compiles)* Never auto-hides, like an error (spec §7.6): it stays until closed or one of its actions is used. */
  persist?: boolean;
  /** *(chat first)* It made no toast: the conversation on screen showed it (spec §7.6). */
  quiet?: true;
}

/** *(chat first)* What the user typed into an open question and has not sent. */
export interface DialogDraft {
  text: string;
  /** The answer is on its way. */
  sending?: true;
}

export interface DialogOptions {
  title: string;
  /** Markdown body. */
  markdown: string;
  /** Button labels; the last one is the primary action. Default ["OK"]. */
  actions?: string[];
  input?: DialogInputSpec | null;
}

export interface DialogResult {
  action: string;
  text?: string;
}

export interface LocalDialog {
  id: string;
  title: string;
  markdown: string;
  actions: string[];
  input: DialogInputSpec | null;
}

export type Overlay = 'palette' | 'quickOpen' | 'shortcuts' | 'phoneLayout';

/** A rectangle in viewport pixels. */
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UiState {
  themeMode: ThemeMode;
  /** Visible toasts, oldest first (max MAX_VISIBLE_TOASTS — one more above that many lasting warnings: {@link trimToasts}). */
  toasts: ToastEntry[];
  /** Notification history, newest first. */
  notifications: ToastEntry[];
  unread: number;
  /** ISO time of the last "Clear all" (older server notifications stay hidden). */
  notificationsClearedAt: string | null;
  /** Queue of local dialogs; the first one is shown. */
  localDialogs: LocalDialog[];
  /** Server dialog ids the user postponed with "Later". */
  hiddenDialogs: string[];
  /** *(chat first)* Unsent answers by server dialog id: the dialog and the card in the conversation share them. */
  dialogDrafts: Record<string, DialogDraft>;
  /** *(chat first)* The conversation is on screen as the plain chat: it shows the agent's questions and notifications itself. */
  chatOnScreen: boolean;
  /**
   * Screen areas the toast stack must not cover (the running tutorial's card and spotlight); the
   * stack moves to a free corner (notifications/toastPlacement.ts).
   */
  toastAvoid: ScreenRect[];
  overlay: Overlay | null;
  /** Initial query for the overlay (e.g. ">" to open quick open in command mode). */
  overlayQuery: string;

  setThemeMode(mode: ThemeMode): void;
  toggleTheme(): void;
  dismissToast(id: string): void;
  markNotificationsRead(): void;
  clearNotifications(): void;
  resolveLocalDialog(id: string, result: DialogResult): void;
  hideDialog(id: string): void;
  /** Show one postponed ("Later") dialog again. */
  unhideDialog(id: string): void;
  unhideDialogs(): void;
  /** Keep (or, with null, forget) the unsent answer to a server dialog. */
  setDialogDraft(id: string, draft: DialogDraft | null): void;
  /** Set `toastAvoid` (equal lists are ignored, so calling it on every render is fine). */
  setToastAvoid(rects: ScreenRect[]): void;
  openOverlay(overlay: Overlay, query?: string): void;
  closeOverlay(): void;
}

/** The looks there are, the first one the start's: halugraph's, or the brand's (spec §13.18). */
const MODES: readonly ThemeMode[] = BRAND.look?.modes ?? ['dark', 'light'];

/** Read the persisted theme (dark when unset/invalid/unavailable). */
export function readStoredTheme(): ThemeMode {
  try {
    return startMode(MODES, localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return MODES[0];
  }
}

function storeTheme(mode: ThemeMode) {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // storage unavailable (private mode, quota): the choice just isn't remembered
  }
}

let counter = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(++counter).toString(36)}`;

/** Resolvers of pending showDialog promises (kept outside the store: functions aren't state). */
const resolvers = new Map<string, (r: DialogResult) => void>();

const initialState = () => ({
  themeMode: readStoredTheme(),
  toasts: [] as ToastEntry[],
  notifications: [] as ToastEntry[],
  unread: 0,
  notificationsClearedAt: null as string | null,
  localDialogs: [] as LocalDialog[],
  hiddenDialogs: [] as string[],
  dialogDrafts: {} as Record<string, DialogDraft>,
  chatOnScreen: false,
  toastAvoid: [] as ScreenRect[],
  overlay: null as Overlay | null,
  overlayQuery: '',
});

export const useUi = create<UiState>()((set, get) => ({
  ...initialState(),
  setThemeMode(mode) {
    if (!MODES.includes(mode)) return;
    storeTheme(mode);
    set({ themeMode: mode });
  },
  toggleTheme() {
    get().setThemeMode(get().themeMode === 'dark' ? 'light' : 'dark');
  },
  dismissToast(id) {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },
  markNotificationsRead() {
    set({ unread: 0 });
  },
  clearNotifications() {
    set({ notifications: [], unread: 0, notificationsClearedAt: new Date().toISOString() });
  },
  resolveLocalDialog(id, result) {
    const resolve = resolvers.get(id);
    if (!resolve) return;
    resolvers.delete(id);
    set((s) => ({ localDialogs: s.localDialogs.filter((d) => d.id !== id) }));
    resolve(result);
  },
  hideDialog(id) {
    set((s) => (s.hiddenDialogs.includes(id) ? s : { hiddenDialogs: [...s.hiddenDialogs, id] }));
  },
  unhideDialog(id) {
    set((s) => (s.hiddenDialogs.includes(id) ? { hiddenDialogs: s.hiddenDialogs.filter((x) => x !== id) } : s));
  },
  unhideDialogs() {
    set({ hiddenDialogs: [] });
  },
  setDialogDraft(id, draft) {
    set((s) => {
      const { [id]: _old, ...rest } = s.dialogDrafts;
      return { dialogDrafts: draft ? { ...rest, [id]: draft } : rest };
    });
  },
  setToastAvoid(rects) {
    const cur = get().toastAvoid;
    const same = cur.length === rects.length && cur.every((r, i) => r.x === rects[i].x && r.y === rects[i].y && r.width === rects[i].width && r.height === rects[i].height);
    if (!same) set({ toastAvoid: rects });
  },
  openOverlay(overlay, query = '') {
    set({ overlay, overlayQuery: query });
  },
  closeOverlay() {
    set({ overlay: null, overlayQuery: '' });
  },
}));

export interface NotifyOptions {
  title?: string;
  actions?: ToastAction[];
  source?: ToastEntry['source'];
  /** Stable id (e.g. a server notification id) — a second notify with the same id is ignored. */
  id?: string;
  /** *(mobile first)* With an `id` that is known already: show its toast again, without a second entry in the bell. */
  again?: boolean;
  /** *(M7)* A progress toast (see ToastEntry.progress). */
  progress?: boolean;
  /** *(agent compiles)* A toast that never auto-hides (see ToastEntry.persist). */
  persist?: boolean;
  /**
   * *(chat first)* The conversation shows this too: only the bell gets it while the plain chat is on screen and the page
   * is visible. Always so for `source: 'agent'`, and for the server's warning {@link isNoAgentWarning}.
   */
  inChat?: boolean;
}

/** *(chat first)* The server's warning about a compile without an agent: the plain chat says it in its own words, with the launcher. */
export const isNoAgentWarning = (n: { source?: string; title?: string }): boolean => n.source === 'server' && n.title === NO_AGENT_TITLE;

/**
 * Trim the visible stack (oldest first, ending with the toast just shown) to MAX_VISIBLE_TOASTS. A newer toast pushes
 * out the oldest one that is not a lasting warning (`persist`, spec §7.6: it stays until closed or used); warnings go
 * only while more than MAX_VISIBLE_TOASTS of them are up, oldest first (the bell's history keeps them). So the newest
 * toast always shows — above five warnings that makes six, until it hides. Errors are pushed out like any other toast.
 */
export function trimToasts(list: readonly ToastEntry[]): ToastEntry[] {
  const out = [...list];
  while (out.length > MAX_VISIBLE_TOASTS) {
    let i = out.findIndex((t, k) => !t.persist && k < out.length - 1);
    if (i < 0) {
      if (out.filter((t) => t.persist).length <= MAX_VISIBLE_TOASTS) break;
      i = out.findIndex((t) => t.persist);
    }
    out.splice(i, 1);
  }
  return out;
}

/** Show a toast (auto-hides after 6 s unless it is an error, a progress or a `persist` toast) and add it to the bell history. Returns its id. */
export function notify(message: string, level: NotificationLevel = 'info', opts: NotifyOptions = {}): string {
  const id = opts.id ?? nextId('toast');
  const s = useUi.getState();
  const known = opts.id ? s.notifications.find((n) => n.id === opts.id) : undefined;
  if (known) {
    if (opts.again && !s.toasts.some((t) => t.id === id)) useUi.setState({ toasts: trimToasts([...s.toasts, known]) });
    return id;
  }
  const quiet = (opts.inChat || opts.source === 'agent' || isNoAgentWarning(opts)) && s.chatOnScreen && (typeof document === 'undefined' || document.visibilityState === 'visible');
  const entry: ToastEntry = {
    id,
    message,
    level,
    source: opts.source ?? 'local',
    createdAt: new Date().toISOString(),
    ...(opts.title !== undefined ? { title: opts.title } : {}),
    ...(opts.actions?.length ? { actions: opts.actions } : {}),
    ...(opts.progress ? { progress: true } : {}),
    ...(opts.persist ? { persist: true } : {}),
    ...(quiet ? { quiet: true as const } : {}),
  };
  useUi.setState((st) => ({
    ...(quiet ? {} : { toasts: trimToasts([...st.toasts, entry]), unread: st.unread + 1 }),
    notifications: [entry, ...st.notifications].slice(0, MAX_NOTIFICATION_HISTORY),
  }));
  return id;
}

/** What {@link updateToast} may change. */
export type ToastPatch = Partial<Pick<ToastEntry, 'message' | 'level' | 'title' | 'actions' | 'progress'>>;

/**
 * *(M7)* Change a toast in place (a progress toast's next line, then its result) — in the visible stack and in the
 * bell's history. A result (`progress: false`) for a toast the user already dismissed is shown again; a progress
 * line is not. Unknown ids are ignored.
 */
export function updateToast(id: string, patch: ToastPatch): void {
  useUi.setState((st) => {
    const old = st.toasts.find((t) => t.id === id) ?? st.notifications.find((n) => n.id === id);
    if (!old) return st;
    const next: ToastEntry = { ...old, ...patch };
    if (next.actions && next.actions.length === 0) delete next.actions;
    const visible = st.toasts.some((t) => t.id === id);
    const toasts = visible ? st.toasts.map((t) => (t.id === id ? next : t)) : patch.progress === false ? trimToasts([...st.toasts, next]) : st.toasts;
    return { toasts, notifications: st.notifications.map((n) => (n.id === id ? next : n)) };
  });
}

/**
 * Show a local markdown dialog (same look as agent dialogs). Resolves with the chosen action and the
 * text input (when the dialog has one). Closing without choosing resolves `{ action: DIALOG_DISMISSED }`.
 */
export function showDialog(opts: DialogOptions): Promise<DialogResult> {
  const id = nextId('dialog');
  const dialog: LocalDialog = {
    id,
    title: opts.title,
    markdown: opts.markdown,
    actions: opts.actions && opts.actions.length > 0 ? opts.actions : ['OK'],
    input: opts.input ?? null,
  };
  return new Promise<DialogResult>((resolve) => {
    resolvers.set(id, resolve);
    useUi.setState((s) => ({ localDialogs: [...s.localDialogs, dialog] }));
  });
}

/** Test helper: reset to the initial state (pending local dialogs are resolved as dismissed). */
export function resetUiForTests(): void {
  for (const r of resolvers.values()) r({ action: DIALOG_DISMISSED });
  resolvers.clear();
  useUi.setState(initialState());
}
