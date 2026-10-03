/** Types of `agent-files-known.mjs` (spec §13.15 Agent files: the known ids' generator). */
export declare const REPO: string;
export declare const SINCE: string;
export declare const TEMPLATE_DIR: string;
export declare const OUTPUT: string;
export declare const AGENT_DIR_NAMES: string[];
export declare const AGENT_ROOT_DIRS: string[];
export declare const AGENT_FILE_NAMES: string[];
export declare const AGENT_ROOT_FILES: string[];
export declare const TEMPLATE_PLACEHOLDER_KEYS: string[];
export declare function isAgentFilePath(rel: string): boolean;
export declare function targetRelPath(templateRel: string): string;
export declare function isTextTemplate(templateRel: string): boolean;
export declare function gitBlobId(bytes: Uint8Array): string;
export declare function placeholderLines(bytes: Uint8Array): string[];
/** The JSON text (with its trailing line break) for the repository at `repo` (default: this checkout). */
export declare function generateKnown(o?: { repo?: string }): string;
