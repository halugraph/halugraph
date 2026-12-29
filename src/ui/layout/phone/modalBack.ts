/**
 * *(mobile first)* In the phone form the browser's Back closes any menu or dialog that is open, as Esc does, without each of them
 * knowing: MUI puts them all under `body` as `.MuiModal-root`. A sheet has its own entry (`data-own-back`). One that stays open
 * after Esc (it may not close now) keeps its entry.
 */
import { pageBackStack } from '../../components/backCloses';

/** Longer than a dialog takes to go. */
const GONE_MS = 600;

const isModal = (node: Node): node is HTMLElement => node instanceof HTMLElement && node.classList.contains('MuiModal-root') && !node.hasAttribute('data-own-back');

export function installModalBack(): () => void {
  const layers = new Map<HTMLElement, () => void>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const drop = (el: HTMLElement) => {
    layers.get(el)?.();
    layers.delete(el);
  };
  const add = (el: HTMLElement) => {
    if (layers.has(el)) return;
    const close = () => {
      drop(el);
      const target = el.contains(document.activeElement) ? document.activeElement! : (el.querySelector('[role="dialog"], [role="menu"], [role="listbox"], [tabindex="-1"]') ?? el);
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (el.isConnected) add(el);
      }, GONE_MS);
      timers.add(timer);
    };
    layers.set(el, pageBackStack().add(() => close));
  };
  const seen = new MutationObserver((changes) => {
    for (const c of changes) {
      c.removedNodes.forEach((n) => isModal(n) && drop(n));
      c.addedNodes.forEach((n) => isModal(n) && add(n));
    }
  });
  for (const el of document.body.children) if (isModal(el)) add(el);
  seen.observe(document.body, { childList: true });
  return () => {
    seen.disconnect();
    for (const timer of timers) clearTimeout(timer);
    for (const el of [...layers.keys()]) drop(el);
  };
}
