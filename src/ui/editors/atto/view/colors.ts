/**
 * Colours of the names (docs/spec.md §15.5). A name has one colour wherever it stands, in the drawing and in the text; a wire has
 * the colour of its name. Nothing else in a program is coloured, so what is coloured is data. At least 4.5:1 on a node in both modes, and none looks like the red of an error.
 */
import type { Theme } from '@mui/material/styles';

export const NAMES_DARK = ['#7cc0ff', '#f0b26c', '#8ed493', '#e79ccf', '#c2b2ff', '#70d3cc', '#e3cf6d', '#b7e04a'];
export const NAMES_LIGHT = ['#0b62c4', '#9c4f00', '#1c7533', '#a32f7c', '#6a45c8', '#006f75', '#746000', '#2f3a8c'];

export const nameColors = (theme: Theme): string[] => (theme.palette.mode === 'dark' ? NAMES_DARK : NAMES_LIGHT);
