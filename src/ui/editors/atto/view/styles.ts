/** The stylesheet of the drawing, once on its root: the boxes only carry classes and places. */
import type { SystemStyleObject } from '@mui/system';
import { alpha, type Theme } from '@mui/material/styles';
import { monoFont } from '../../../theme';
import { nameColors } from './colors';
import { LINE_HEIGHT, SMALL_LINE } from './layout';

const mix = (color: string, pct: number, other = 'transparent') => `color-mix(in srgb, ${color} ${pct}%, ${other})`;

export function attoStyles(theme: Theme): SystemStyleObject<Theme> {
  const { palette } = theme;
  const dark = palette.mode === 'dark';
  const hlg = palette.hlg;
  const text = palette.text.primary;
  const muted = palette.text.secondary;
  const primary = palette.primary.main;
  const error = palette.error.main;
  const warning = palette.warning.main;
  const shadow = dark ? '0 1px 2px rgba(0,0,0,.35)' : '0 1px 2px rgba(0,0,0,.06)';
  const colors = Object.fromEntries(nameColors(theme).map((c, i) => [`--n${i}`, c]));
  const frame = (depth: number) => mix(text, dark ? 2.5 + depth * 1.6 : 1.6 + depth * 1.3, hlg.editor);

  return {
    ...colors,
    '& .react-flow': { backgroundColor: hlg.editor, touchAction: 'none' },
    '& .react-flow__pane': { cursor: 'default' },
    '& .react-flow__pane.dragging': { cursor: 'grabbing' },
    '& .react-flow__renderer, & .react-flow__pane': { outline: 'none' },
    '--xy-background-color': hlg.editor,
    '--xy-controls-button-background-color-default': hlg.widget,
    '--xy-controls-button-background-color-hover-default': hlg.hover,
    '--xy-controls-button-color-default': text,
    '--xy-controls-button-color-hover-default': text,
    '--xy-controls-button-border-color-default': hlg.widgetBorder,
    '& .react-flow__controls': { borderRadius: '6px', overflow: 'hidden', border: `1px solid ${hlg.widgetBorder}`, boxShadow: 'none' },
    '& .react-flow__controls-button': { width: 26, height: 26, '& svg': { fill: 'currentColor' } },
    // a finger's size around what looks smaller
    '@media (pointer: coarse)': {
      '& .react-flow__controls-button': { width: 44, height: 44 },
      '& .atto-button, & .atto-opener, & .atto-use, & .atto-need': { '&::after': { content: '""', position: 'absolute', inset: '-10px' } },
      '& .atto-button, & .atto-use': { position: 'relative' },
    },

    '& .atto-layer': { position: 'absolute', left: 0, top: 0, pointerEvents: 'none', color: text, fontFamily: theme.typography.fontFamily, fontSize: 12 },
    '& .atto-at': { position: 'absolute', boxSizing: 'border-box', pointerEvents: 'all', cursor: 'default', userSelect: 'none' },
    '& .atto-lines, & .atto-wires': { position: 'absolute', left: 0, top: 0, width: '1px', height: '1px', overflow: 'visible', pointerEvents: 'none' },

    // ---- functions, calls and frames ---------------------------------------------------------------------------------------
    '& .atto-fn': { background: frame(0), border: `1px solid ${hlg.nodeBorder}`, borderRadius: '10px' },
    '& .atto-fn--closed': { background: hlg.node, boxShadow: shadow },
    '& .atto-fn--closed:hover': { borderColor: hlg.nodeHoverBorder },
    '& .atto-call': { background: mix(primary, dark ? 7 : 4, hlg.editor), border: `1px solid ${mix(primary, dark ? 55 : 45, hlg.nodeBorder)}`, borderRadius: '10px' },
    '& .atto-frame': { background: mix(text, dark ? 4.5 : 3, hlg.editor), border: `1px solid ${hlg.nodeBorder}`, borderRadius: '9px' },
    '& .atto-frame--round': { borderLeft: `3px solid ${mix(text, 32, hlg.nodeBorder)}` },
    '& .atto-selected': { outline: `2px solid ${primary}`, outlineOffset: '1px' },
    '& .atto-lit': { borderColor: primary },
    '& .atto-wrong': { borderColor: error },
    '& .atto-title': { display: 'flex', alignItems: 'center', gap: '6px', height: 34, padding: '0 8px 0 4px', whiteSpace: 'nowrap', minWidth: 0 },
    '& .atto-fn .atto-title': { height: 40 },
    '& .atto-name': { fontFamily: monoFont, fontWeight: 600, fontSize: 13.5, flex: '0 1 auto', minWidth: 40, overflow: 'hidden', textOverflow: 'ellipsis', transform: 'translateY(1px)' },
    '& .atto-muted': { color: muted, overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 },
    '& .atto-small': { fontSize: 11.5 },
    '& .atto-space': { flex: 1 },
    '& .atto-sign': { gap: '6px', padding: '0 12px 0 30px', height: 24, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
    '& .atto-need-line': { padding: '0 12px 0 30px', height: 22, lineHeight: '22px', color: muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
    '& .atto-note-line': { padding: '0 10px 0 30px', height: SMALL_LINE, lineHeight: `${SMALL_LINE}px`, fontSize: 11.5, color: muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
    '& .atto-uses': { display: 'flex', alignItems: 'center', gap: '5px', height: 34, padding: '0 10px 4px 30px', whiteSpace: 'nowrap', overflow: 'hidden' },
    '& .atto-use': { border: `1px solid ${hlg.nodeBorder}`, borderRadius: '11px', height: 22, lineHeight: '20px', padding: '0 9px', background: 'transparent', color: muted, font: 'inherit', fontSize: 12, cursor: 'pointer', flex: 'none', '&:hover': { color: text, borderColor: hlg.nodeHoverBorder } },
    '& .atto-use[aria-checked="true"]': { background: mix(primary, dark ? 30 : 13), borderColor: primary, color: text },
    '& .atto-button': { display: 'grid', placeItems: 'center', width: 24, height: 24, flex: 'none', border: 0, padding: 0, borderRadius: '5px', background: 'transparent', color: muted, cursor: 'pointer', '&:hover': { background: hlg.hover, color: text }, '& svg': { fontSize: 16 } },
    '& .atto-count': { display: 'inline-flex', alignItems: 'center', gap: '3px', color: error, fontWeight: 600, flex: 'none', '& svg': { fontSize: 14 } },
    '& .atto-new': { display: 'inline-flex', alignItems: 'center', gap: '5px', color: warning, fontWeight: 600, flex: 'none', '&::before': { content: '""', width: 7, height: 7, borderRadius: '50%', background: warning } },
    '& .atto-fold': { display: 'grid', placeItems: 'center', color: muted, background: mix(text, dark ? 7 : 5, hlg.editor), border: `1px dashed ${hlg.nodeBorder}`, borderRadius: '9px' },

    // ---- lines -------------------------------------------------------------------------------------------------------------
    '& .atto-text': { fontFamily: monoFont, fontSize: 13, background: hlg.node, border: `1px solid ${hlg.nodeBorder}`, borderRadius: '7px', boxShadow: shadow },
    '& .atto-text:hover': { borderColor: hlg.nodeHoverBorder },
    '& .atto-text--return': { borderRight: `3px solid ${mix(text, 45, hlg.nodeBorder)}` },
    '& .atto-text--head': { background: 'transparent', borderColor: 'transparent', boxShadow: 'none' },
    '& .atto-text--note': { background: mix(hlg.art.note, dark ? 12 : 16, hlg.editor), borderColor: mix(hlg.art.note, 38, hlg.editor), boxShadow: 'none', fontFamily: theme.typography.fontFamily, fontSize: 12.5 },
    '& .atto-text--bad': { borderStyle: 'dashed' },
    '& .atto-text.atto-selected': { borderColor: primary },
    '& .atto-text.atto-wrong': { borderColor: error },
    '& .atto-line': { position: 'absolute', whiteSpace: 'pre', height: LINE_HEIGHT, lineHeight: `${LINE_HEIGHT}px`, letterSpacing: 'var(--atto-space, 0)' },
    '& .atto-w-keyword, & .atto-w-sign': { color: muted },
    '& .atto-w-type': { color: muted, fontStyle: 'italic' },
    '& .atto-w-function': { textDecoration: 'underline dotted', textUnderlineOffset: '4px', textDecorationColor: mix(text, 45), cursor: 'pointer' },
    '& .atto-w-name': { color: 'var(--c)', cursor: 'pointer' },
    '& .atto-w-makes': { fontWeight: 700 },
    '& .atto-w-chip': { background: mix('var(--c)', dark ? 15 : 9), borderRadius: '4px', boxShadow: `0 0 0 2px ${mix('var(--c)', dark ? 15 : 9)}` },
    '& .atto-w-lit': { background: mix('var(--c, currentColor)', 32), borderRadius: '4px', boxShadow: `0 0 0 2px ${mix('var(--c, currentColor)', 32)}` },
    '& .atto-w-on': { outline: `2px solid ${primary}`, outlineOffset: '2px', borderRadius: '3px' },
    '& .atto-w-wrong': { background: mix(error, dark ? 20 : 12), textDecoration: `underline wavy ${error}`, textUnderlineOffset: '3px', textDecorationThickness: '1px' },
    '& .atto-w-new': { background: mix(warning, dark ? 22 : 18), borderRadius: '4px', boxShadow: `0 0 0 2px ${mix(warning, dark ? 22 : 18)}` },
    '& .atto-w-converts': { cursor: 'pointer', borderBottom: `2px dotted ${mix(text, 45)}` },
    '& .atto-w-converts--loses': { color: warning, borderBottom: `2px solid ${warning}` },
    '& .atto-w-via': { textDecoration: `underline dashed ${error}`, textUnderlineOffset: '4px' },
    '& .atto-w-asks': { background: mix(primary, 26), borderRadius: '4px', boxShadow: `0 0 0 2px ${mix(primary, 26)}` },
    '& .atto-tag': { position: 'absolute', right: 9, top: 7, height: 18, lineHeight: '18px', padding: '0 6px', borderRadius: '5px', fontFamily: theme.typography.fontFamily, fontSize: 11.5, whiteSpace: 'nowrap', color: muted, background: mix(text, dark ? 8 : 5) },
    '& .atto-tag--new': { color: warning, background: mix(warning, 14) },
    '& .atto-errors': { position: 'absolute', left: 12, right: 8, bottom: 6, fontFamily: theme.typography.fontFamily, fontSize: 12, color: error, lineHeight: `${SMALL_LINE}px`, whiteSpace: 'nowrap', '& svg': { fontSize: 13, position: 'absolute', left: 0, marginTop: '2px' }, '& > div': { paddingLeft: '18px', position: 'relative' } },
    '& .atto-opener': { position: 'absolute', bottom: -9, width: 17, height: 17, padding: 0, borderRadius: '50%', border: `1px solid ${mix(primary, 60, hlg.nodeBorder)}`, background: hlg.editor, color: primary, display: 'grid', placeItems: 'center', cursor: 'pointer', '& svg': { fontSize: 14 }, '&:hover': { background: primary, color: palette.primary.contrastText } },
    '& .atto-opener--open': { background: primary, color: palette.primary.contrastText },
    '& .atto-triangle': { position: 'absolute', left: 4, top: 5, width: 24, height: 24 },
    '& .atto-bar': { position: 'absolute', height: 8, borderRadius: '4px', background: mix(text, 26) },

    // ---- parameters and ports ----------------------------------------------------------------------------------------------
    '& .atto-param': { background: hlg.node, border: `1px solid ${mix('var(--c)', dark ? 42 : 50, hlg.nodeBorder)}`, borderLeft: '4px solid var(--c)', borderRadius: '7px', boxShadow: shadow, padding: '6px 9px 6px 8px' },
    '& .atto-param-name': { fontFamily: monoFont, fontSize: 13, fontWeight: 700, color: 'var(--c)', letterSpacing: 'var(--atto-space, 0)', display: 'inline-block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', verticalAlign: 'bottom', transform: 'translateY(1px)' },
    '& .atto-param-head .atto-param-name, & .atto-port .atto-param-name': { flex: '0 1 auto', minWidth: 24 },
    '& .atto-param-head .atto-new': { flex: '0 2 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
    '& .atto-param-head': { display: 'flex', alignItems: 'center', height: 19, gap: '8px', whiteSpace: 'nowrap' },
    '& .atto-needs': { display: 'block', marginTop: '5px' },
    '& .atto-need': { display: 'block', position: 'relative', width: '100%', textAlign: 'left', border: 0, margin: '0 0 2px', padding: '0 0 0 12px', background: 'transparent', font: 'inherit', fontSize: 12, lineHeight: `${SMALL_LINE}px`, color: text, whiteSpace: 'nowrap', cursor: 'pointer', borderRadius: '3px', '&::before': { content: '""', position: 'absolute', left: 2, top: 7, width: 4, height: 4, borderRadius: '50%', background: 'var(--c, currentColor)' }, '&:hover': { background: hlg.hover } },
    '& .atto-need--on': { background: mix(primary, dark ? 30 : 14) },
    '& .atto-need--more': { color: muted, '&::before': { display: 'none' } },
    '& .atto-port': { display: 'flex', alignItems: 'center', gap: '7px', padding: '0 8px', borderRadius: '12px', background: hlg.node, border: `1px solid ${mix('var(--c)', dark ? 45 : 50, hlg.nodeBorder)}`, whiteSpace: 'nowrap', cursor: 'pointer', '& .atto-param-name': { fontWeight: 600 }, '& svg': { fontSize: 13, color: muted } },

    // ---- wires --------------------------------------------------------------------------------------------------------------
    '& .atto-wire': { fill: 'none', stroke: 'var(--c)', strokeWidth: 1.6, opacity: 0.72 },
    '& .atto-wire--dim': { opacity: 0.22 },
    '& .atto-wire--lit': { strokeWidth: 2.6, opacity: 1 },
    '& .atto-wire--wrong': { stroke: error, opacity: 1 },
    '& .atto-socket': { fill: 'var(--c)' },
    '& .atto-rail': { stroke: mix(text, dark ? 20 : 17, hlg.editor), strokeWidth: 2 },
    '& .atto-tick': { stroke: mix(text, dark ? 16 : 13, hlg.editor), strokeWidth: 1.2, strokeDasharray: '2 3' },
    '& .atto-number': { fill: muted, fontSize: 10, textAnchor: 'end', stroke: hlg.editor, strokeWidth: 3, paintOrder: 'stroke', fontFamily: theme.typography.fontFamily },
    '& .atto-connector': { fill: 'none', stroke: mix(primary, 60, hlg.nodeBorder), strokeWidth: 1.4 },
    '& .atto-cause': { fill: 'none', stroke: error, strokeWidth: 1.4, strokeDasharray: '5 4' },
    '& .atto-bead': { pointerEvents: 'all', cursor: 'pointer' },
    '& .atto-bead circle': { stroke: 'var(--c)', strokeWidth: 1.6 },
    '& .atto-bead text': { fontSize: 11, fill: text, stroke: hlg.editor, strokeWidth: 3, paintOrder: 'stroke', fontFamily: theme.typography.fontFamily },

    // ---- the tree of an expression -----------------------------------------------------------------------------------------
    '& .atto-tree': { position: 'absolute', left: 12, right: 12, borderTop: `1px solid ${hlg.nodeDivider}` },
    '& .atto-branch': { position: 'absolute', height: 22, lineHeight: '20px', textAlign: 'center', border: `1px solid ${hlg.nodeBorder}`, borderRadius: '5px', background: hlg.editor, whiteSpace: 'pre', cursor: 'pointer', letterSpacing: 'var(--atto-space, 0)', padding: 0 },
    '& .atto-edge-type': { position: 'absolute', height: 14, lineHeight: '14px', fontFamily: theme.typography.fontFamily, fontSize: 11, color: muted, whiteSpace: 'nowrap', textAlign: 'center' },
    '& .atto-edge': { fill: 'none', stroke: mix(text, 38, hlg.node), strokeWidth: 1.2 },
    '& .atto-hidden': { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
    '& .atto-canvas:focus': { outline: 'none' },
    '& .atto-canvas:focus-visible': { boxShadow: `inset 0 0 0 1px ${alpha(primary, 0.55)}` },
  };
}
