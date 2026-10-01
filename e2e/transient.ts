/**
 * Texts the app shows only for a moment. A tutorial step's done text ("Button added!") stands for
 * ADVANCE_DELAY_MS (0.9 s, src/ui/tutorial/controller.ts) before the card moves on by itself; a web-first
 * assertion polls for it, and on a loaded machine it can come and go between two polls (seen: the
 * tutorial specs under load failed with the card already on the next step). Record such texts in the page
 * instead: a MutationObserver notes every text an element matching `selector` shows from the moment
 * `recordTexts` resolves — its callback runs before the browser paints, so nothing the user could see is
 * missed, however slow the test's polling is. A reload starts a new page: record again after it.
 *
 *   const shown = await recordTexts(page, '[data-testid="tutorial-card"] [data-testid="tutorial-done"]');
 *   await page.keyboard.press('Enter');
 *   await expect.poll(shown).toContain('Button added!');
 */
import type { Page } from '@playwright/test';

let recorders = 0;

/** Start recording; the returned function gives the distinct (trimmed, non-empty) texts seen so far, first seen first. */
export async function recordTexts(page: Page, selector: string): Promise<() => Promise<string[]>> {
  const key = `__hlgTexts${++recorders}`;
  await page.evaluate(
    ({ key, selector }) => {
      const seen: string[] = [];
      (window as unknown as Record<string, string[]>)[key] = seen;
      const note = () => {
        for (const el of document.querySelectorAll(selector)) {
          const text = (el.textContent ?? '').trim();
          if (text && !seen.includes(text)) seen.push(text);
        }
      };
      new MutationObserver(note).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
      note();
    },
    { key, selector },
  );
  return () => page.evaluate((k) => [...((window as unknown as Record<string, string[] | undefined>)[k] ?? [])], key);
}
