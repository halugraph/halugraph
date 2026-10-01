/**
 * The xterm.js bundle (spec §11): the renderer, its CSS and the four addons. Only ever imported
 * dynamically (loadXterm.ts), so Vite puts it in its own chunk and the main bundle does not grow by
 * xterm's size (~106 KB gzipped) — `scripts/`-independent check: `bundle.test.ts`.
 */
import '@xterm/xterm/css/xterm.css';

export { Terminal } from '@xterm/xterm';
export { FitAddon } from '@xterm/addon-fit';
export { SearchAddon } from '@xterm/addon-search';
export { Unicode11Addon } from '@xterm/addon-unicode11';
export { WebLinksAddon } from '@xterm/addon-web-links';
