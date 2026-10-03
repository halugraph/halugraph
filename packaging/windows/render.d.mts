/** Types of `render.mjs` (spec §14.9 Templates: texts.h and requirements.nsh). */
export declare const WINDOWS_DIR: string;
export declare const TEXTS_H: string;
export declare const REQUIREMENTS_TEMPLATE: string;
export declare const LAUNCHER_TEXT_KEYS: string[];
export declare const INSTALLER_TEXT_KEYS: string[];
export declare const ROW_IDS: string[];
export declare function cWideString(text: string): string;
export declare function launcherTextsHeader(): string;
export declare function requirementsNshValues(o: { release: string; origin: string }): Record<string, string>;
export declare function renderRequirementsNsh(o: { release: string; origin: string; template?: string }): string;
