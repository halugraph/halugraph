/**
 * What a phone's page must not have: something wider than the screen, or a control too small for a thumb. Runs in the page
 * (Playwright's `page.evaluate(phoneAudit)`), so it uses nothing from outside itself; used by `scripts/screenshots-cloud.mjs`
 * and `e2e/cloud/cloud-dashboard-phone.spec.ts`.
 *
 * A target is measured by what a finger hits: 21 px above and below its middle must still reach it. Links within a sentence are
 * exempt, as is everything behind an open dialog or sheet, disabled, or clipped away. Only what is on the screen is measured.
 */
export function phoneAudit() {
  const found = [];
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth) found.push(`the page is ${root.scrollWidth - root.clientWidth} px wider than the screen`);
  const layers = [...document.querySelectorAll('.MuiModal-root')].filter((m) => m.getClientRects().length > 0 && getComputedStyle(m).visibility !== 'hidden');
  const top = layers.at(-1) ?? document.body;
  const nameOf = (el) => (el.getAttribute('aria-label') || el.textContent || el.getAttribute('name') || el.tagName).trim().slice(0, 40);
  const inSentence = (el) => {
    if (el.tagName !== 'A' || el.dataset.thumb !== undefined || !getComputedStyle(el).display.startsWith('inline')) return false;
    const around = el.parentElement;
    return (around?.textContent ?? '').trim().length > (el.textContent ?? '').trim().length;
  };
  for (const el of top.querySelectorAll('*')) {
    const style = getComputedStyle(el);
    if (!/auto|scroll/.test(style.overflowX) || el.clientWidth === 0) continue;
    if (el.scrollWidth > el.clientWidth + 1 && el.tagName !== 'INPUT') found.push(`${el.className || el.tagName} scrolls sideways by ${el.scrollWidth - el.clientWidth} px`);
  }
  const controls = 'a[href], button, input, select, textarea, [role="button"], [role="menuitem"], [role="switch"]';
  for (const el of top.querySelectorAll(controls)) {
    if (el.disabled || el.type === 'file' || el.closest('[aria-hidden="true"], [hidden]') || inSentence(el)) continue;
    if (/^(?:INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !/^(?:checkbox|radio)$/.test(el.type) && parseFloat(getComputedStyle(el).fontSize) < 16) found.push(`"${nameOf(el)}" has text under 16 px`);
    // a labelled control is pressed by its label, a text field by its frame
    const area = el.closest('label, .MuiInputBase-root, .xterm') ?? el;
    const r = area.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || getComputedStyle(el).visibility === 'hidden') continue;
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const hits = (px, py) => {
      const hit = document.elementFromPoint(px, py);
      return hit !== null && (area.contains(hit) || hit.closest('label')?.contains(el) === true);
    };
    if (x < 0 || x >= innerWidth || y < 22 || y >= innerHeight - 22 || !hits(x, y)) continue;
    // what lies over the page (a bar, a toast) may cover part of it
    const covered = (py) => document.elementFromPoint(x, py)?.closest('header, nav, .MuiSnackbar-root') != null;
    if (r.height < 43.5 && [y - 21, y + 21].some((py) => !hits(x, py) && !covered(py))) found.push(`"${nameOf(el)}" is ${Math.round(r.height)} px high`);
    if (r.width < 43.5 && el.tagName !== 'A') found.push(`"${nameOf(el)}" is ${Math.round(r.width)} px wide`);
    if (r.left < 0 || r.right > innerWidth + 0.5) found.push(`"${nameOf(el)}" sticks out of the screen`);
  }
  return [...new Set(found)];
}
