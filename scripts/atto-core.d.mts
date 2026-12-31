/** Types of `atto-core.mjs` (spec §15.2: the copy of atto's checker). */
export declare const REPO: string;
export declare const HERE: string;
export declare const REPOSITORY: string;
export declare const CORE: string;
export declare const MODULES: string[];
export declare const PROGRAMS: string[];
/** Copied file, below `src/shared/atto/` → its place in the other repository. */
export declare const FILES: Record<string, string>;
export declare function sha256(bytes: Uint8Array | string): string;
export declare function take(o: { from: string; commit?: string; workingTree?: boolean }): Record<string, Uint8Array>;
export declare function examples(repo?: string): Promise<Record<string, string>>;
