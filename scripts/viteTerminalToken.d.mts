// Types of viteTerminalToken.mjs (the Vite dev-server plugin that copies the terminal token).
import type { Plugin } from 'vite';

/** = TERMINAL_TOKEN_META of src/shared/api.ts. */
export declare const TERMINAL_TOKEN_META: 'vibegraph-terminal-token';

/** The `content` of every `<meta name="vibegraph-terminal-token">` in a page. */
export declare function tokenTags(html: string): string[];

/** The token of a backend page: exactly one well-formed tag, else null. */
export declare function tokenFromPage(html: string): string | null;

export interface TerminalTokenPluginOptions {
  /** The vibegraph server, e.g. `http://127.0.0.1:4747` (VIBEGRAPH_BACKEND). */
  backend: string;
  /** Per request (default 3000 ms). */
  timeoutMs?: number;
}

export declare function terminalTokenPlugin(opts: TerminalTokenPluginOptions): Plugin;
