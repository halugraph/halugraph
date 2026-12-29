/**
 * The browser's Back closes what is on top (a sheet, a dialog, then a screen of the phone form) instead of leaving the page:
 * this page's stack (`shared/backStack.ts`, which the dashboard uses too) and its hook.
 */
import { useLayoutEffect, useRef } from 'react';
import { createBackStack, type BackStack } from '../../shared/backStack';

let page: BackStack | null = null;
/** This page's stack. */
export const pageBackStack = (): BackStack => (page ??= createBackStack(window));

/** While `open`, Back calls `close`; undefined: it cannot close now. */
export function useBackCloses(open: boolean, close: (() => void) | undefined): void {
  const latest = useRef(close);
  latest.current = close;
  // a layout effect: the layer is gone before the entries are counted again
  useLayoutEffect(() => (open ? pageBackStack().add(() => latest.current) : undefined), [open]);
}
