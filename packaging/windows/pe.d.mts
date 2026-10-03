/** Types of `pe.mjs` (a small PE reader for halugraph.exe's static checks, spec §14.9 step 5 and §14.10). */
export declare const IMAGE_FILE_MACHINE_AMD64: number;
export declare const IMAGE_SUBSYSTEM_WINDOWS_GUI: number;
export declare const IMAGE_SUBSYSTEM_WINDOWS_CUI: number;
export declare const RT: { ICON: number; GROUP_ICON: number; VERSION: number; MANIFEST: number };
export declare const SYSTEM_DLLS: string[];
export declare function isSystemDll(name: string): boolean;
export interface PeSection {
  name: string;
  virtualSize: number;
  virtualAddress: number;
  rawSize: number;
  rawOffset: number;
}
export interface PeImport {
  dll: string;
  functions: string[];
}
export interface PeResource {
  type: number | string;
  name: number | string;
  lang: number | string;
  data: Uint8Array;
}
export interface PeFile {
  machine: number;
  magic: 'PE32' | 'PE32+';
  subsystem: number;
  dllCharacteristics: number;
  characteristics: number;
  timeDateStamp: number;
  sections: PeSection[];
  imports: PeImport[];
  resources: PeResource[];
}
export declare function readPe(bytes: Uint8Array | ArrayBuffer): PeFile;
export declare function manifestOf(pe: PeFile): string | null;
export declare function versionStrings(pe: PeFile): Record<string, string>;
export declare function checkLauncher(bytes: Uint8Array, o?: { budget?: number }): string[];
