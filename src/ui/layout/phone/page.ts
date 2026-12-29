/**
 * *(mobile first, spec §7.1)* What the phone form changes about the page while it is on, and takes back when it goes: the page
 * reaches under a notch, makes room for the on-screen keyboard and does not zoom (`shared/pageZoom.ts`); `html` says so to the
 * styles (`look.ts`): `data-phone`, and `data-keyboard` while the keyboard is open.
 */
import { useEffect } from 'react';
import { lockZoom } from '../../../shared/pageZoom';
import { reachEdges, watchVisibleArea } from '../../../shared/visibleArea';
import { useView } from '../../state/view';
import { installModalBack } from './modalBack';

export function usePhonePage(): void {
  const phone = useView((s) => s.form === 'phone');
  const allowZoom = useView((s) => s.allowZoom);
  useEffect(() => {
    if (!phone) return;
    const html = document.documentElement;
    html.setAttribute('data-phone', '');
    const offEdges = reachEdges(document);
    // text that fits may still be scrolled by a field that gets the keyboard
    const offKeyboard = watchVisibleArea(window, (open) => html.toggleAttribute('data-keyboard', open));
    const offBack = installModalBack();
    return () => {
      offBack();
      offKeyboard();
      offEdges();
      html.removeAttribute('data-keyboard');
      html.removeAttribute('data-phone');
    };
  }, [phone]);
  useEffect(() => (phone && !allowZoom ? lockZoom(document) : undefined), [phone, allowZoom]);
}
