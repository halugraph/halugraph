/** When to check that keyboard focus is still in the card after navigating (an opening editor may grab it). */
const REFOCUS_DELAYS_MS = [0, 150, 400];

/**
 * Keep keyboard focus in the card for a moment: entering a step may open an editor that focuses its
 * canvas. Focus is only taken back from nowhere (body) or an editor — never from something else the
 * user clicked meanwhile.
 */
export function holdFocus(getCard: () => HTMLElement | null, getPreferred: () => HTMLElement | null): void {
  const refocus = () => {
    const card = getCard();
    if (!card) return;
    const a = document.activeElement;
    // focus sitting on a button that just got disabled (Next on a step that needs an action) is lost
    const stuck = a instanceof HTMLButtonElement && a.disabled;
    if (!stuck) {
      if (card.contains(a)) return;
      if (a && a !== document.body && !a.closest('[data-tour^="graph:"], [data-tour^="node:"]')) return;
    }
    (getPreferred() ?? card).focus();
  };
  for (const ms of REFOCUS_DELAYS_MS) window.setTimeout(refocus, ms);
}
