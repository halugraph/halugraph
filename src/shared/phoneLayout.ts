/**
 * *(mobile first, spec §13.6)* The **Phone layout** setting that the dashboard and the editor share: one choice per browser
 * and origin, `halugraph.phone.v1` (never scoped to a user or a project). `auto` (nothing stored): the phone form on a
 * phone; `always` and `never`: the user's own choice. Pure: the caller hands in its window and storage.
 */

export const PHONE_LAYOUT_KEY = 'halugraph.phone.v1';

export type PhoneLayout = 'auto' | 'always' | 'never';

/** The setting's words, the same in the dashboard and in the editor. */
export const PHONE_LAYOUT_TEXT = {
  title: 'Phone layout',
  options: { auto: 'Automatic', always: 'Always', never: 'Never' } satisfies Record<PhoneLayout, string>,
  help: 'Automatic uses it on a phone and when the window is narrow. The choice counts for this browser, here and in your projects.',
} as const;

/** The choices in the order they are listed. */
export const PHONE_LAYOUTS: readonly PhoneLayout[] = ['auto', 'always', 'never'];

/** What the decision reads of a window. */
export interface PhoneWindow {
  matchMedia?: (query: string) => { matches: boolean };
  screen: { width: number; height: number };
}

/**
 * Narrower than 768 px, or a coarse pointer and min(screen.width, screen.height) <= 480 (a phone held sideways). Never
 * the window's height: an on-screen keyboard changes it. Without `matchMedia`: no.
 */
export function looksLikePhone(win: PhoneWindow): boolean {
  if (typeof win.matchMedia !== 'function') return false;
  return win.matchMedia('(max-width: 767.98px)').matches || (win.matchMedia('(pointer: coarse)').matches && Math.min(win.screen.width, win.screen.height) <= 480);
}

/** Whether to show the phone form: the user's choice, else what the window looks like. */
export const phoneForm = (choice: PhoneLayout, win: PhoneWindow): boolean => (choice === 'auto' ? looksLikePhone(win) : choice === 'always');

/** A stored value; anything else counts as `auto`. */
export const parsePhoneLayout = (text: string | null | undefined): PhoneLayout => (text === 'always' || text === 'never' ? text : 'auto');

interface PhoneStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The stored choice; `auto` where the storage is blocked (reading it from the window can throw, so it comes as a function). */
export function readPhoneLayout(storage: () => PhoneStorage | null): PhoneLayout {
  try {
    return parsePhoneLayout(storage()?.getItem(PHONE_LAYOUT_KEY));
  } catch {
    return 'auto';
  }
}

/** Remember the choice; false where it cannot be stored (it then holds for this page only). */
export function storePhoneLayout(choice: PhoneLayout, storage: () => PhoneStorage | null): boolean {
  try {
    const s = storage();
    if (!s) return false;
    if (choice === 'auto') s.removeItem(PHONE_LAYOUT_KEY);
    else s.setItem(PHONE_LAYOUT_KEY, choice);
    return true;
  } catch {
    return false;
  }
}

/** Whether a `storage` event (another tab of the origin) can have changed the choice; a null key: all was cleared. */
export const changesPhoneLayout = (e: { key: string | null }): boolean => e.key === null || e.key === PHONE_LAYOUT_KEY;
