/**
 * A custom drag image for dragging a node type out of the Library: a pill in the type's color with
 * its icon and name (instead of the browser's ghost of the whole row). The element is added to the
 * document off-screen (browsers snapshot it during dragstart); remove it right after.
 */
import { getContrastRatio } from '@mui/material/styles';
import { uiFont } from '../../theme';

export interface DragImageOptions {
  title: string;
  folder: string;
  /** Background (the node type color). */
  color: string;
  /** Icon element to clone into the pill (e.g. the row's svg). */
  icon?: Element | null;
}

/** Readable text color on `bg` (white unless the background is light). */
export function textOn(bg: string): string {
  try {
    return getContrastRatio(bg, '#ffffff') >= 3 ? '#ffffff' : '#1b1b1b';
  } catch {
    return '#ffffff';
  }
}

/** Build the drag image element and append it to the body (caller removes it). */
export function createDragImage({ title, folder, color, icon }: DragImageOptions): HTMLElement {
  const fg = textOn(color);
  const el = document.createElement('div');
  el.setAttribute('aria-hidden', 'true');
  el.className = 'hlg-drag-image';
  Object.assign(el.style, {
    position: 'fixed',
    top: '-400px',
    left: '-400px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '5px 12px 5px 8px',
    borderRadius: '8px',
    background: color,
    color: fg,
    font: `600 12.5px ${uiFont}`,
    whiteSpace: 'nowrap',
    boxShadow: '0 6px 18px rgba(0,0,0,0.35)',
    pointerEvents: 'none',
  });
  if (icon) {
    const clone = icon.cloneNode(true);
    if (clone instanceof SVGElement) {
      clone.removeAttribute('class');
      clone.setAttribute('width', '16');
      clone.setAttribute('height', '16');
      clone.style.fill = fg;
      clone.style.flexShrink = '0';
    }
    el.appendChild(clone);
  }
  const t = document.createElement('span');
  t.textContent = title;
  el.appendChild(t);
  if (folder) {
    const f = document.createElement('span');
    f.textContent = folder;
    Object.assign(f.style, { opacity: '0.75', fontWeight: '400', fontSize: '11.5px' });
    el.appendChild(f);
  }
  document.body.appendChild(el);
  return el;
}
