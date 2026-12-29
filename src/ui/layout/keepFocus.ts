/**
 * *(mobile first)* The keyboard over a change of the form (`arrange.ts`): the dock is built again, so the field that somebody types
 * in is another element afterwards. Its counterpart, the field with the same name in the same panel, gets the focus and the caret,
 * unless something else took the focus first or the new form does not show it.
 */

/** How long the new panels may take to appear (ms), and how often to look. */
const WAIT_MS = 1000;
const STEP_MS = 30;

const isText = (el: Element): el is HTMLTextAreaElement | HTMLInputElement => el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement;

/** Remembers the field in use now. The returned function gives its counterpart the focus as soon as there is one. */
export function keepFocus(): () => void {
  const old = document.activeElement;
  const panel = old?.closest('.hlg-panel[data-panel]')?.getAttribute('data-panel');
  const name = old?.getAttribute('aria-label');
  if (!old || !panel || !name) return () => {};
  const { tagName } = old;
  let caret: [number, number] | null = null;
  try {
    caret = isText(old) && old.selectionStart !== null ? [old.selectionStart, old.selectionEnd ?? old.selectionStart] : null;
  } catch {
    // a field without a caret
  }
  return () => {
    const until = Date.now() + WAIT_MS;
    const look = () => {
      if (document.activeElement !== null && document.activeElement !== document.body) return;
      const next = [...document.querySelectorAll<HTMLElement>(`.hlg-panel[data-panel="${CSS.escape(panel)}"] ${tagName}[aria-label="${CSS.escape(name)}"]`)].find((el) => el !== old);
      next?.focus({ preventScroll: true });
      if (next && document.activeElement === next) {
        if (caret && isText(next)) next.setSelectionRange(...caret);
      } else if (Date.now() < until) setTimeout(look, STEP_MS);
    };
    setTimeout(look);
  };
}
