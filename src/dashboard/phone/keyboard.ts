/** *(mobile first)* The on-screen keyboard (`shared/visibleArea.ts`): the full-screen dialogs fill what it leaves, and the bottom bar goes. */
import { useEffect, useState } from 'react';
import { watchVisibleArea } from '../../shared/visibleArea';

/** While `on`: keep the two variables, and say whether the keyboard is open. */
export function useKeyboardOpen(on: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!on) return;
    const stop = watchVisibleArea(window, setOpen);
    return () => {
      stop();
      setOpen(false);
    };
  }, [on]);
  return open;
}
