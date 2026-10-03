/**
 * The one reader of Windows PE files, for the static checks of halugraph.exe (spec §14.9 step 5, §14.10: PE headers,
 * the GUI subsystem, the imported DLLs, RT_MANIFEST) on a machine without Windows. Plain JavaScript: the build
 * (`scripts/package.mjs` `inspectPe` / `launcherProblems`, the gate of step 5) and the tests (`checkLauncher`, the
 * stricter check of the real launcher) both read through it.
 *
 *   readPe(bytes)        → { machine, magic, subsystem, timeDateStamp, sections, imports, resources }
 *   manifestOf(pe)       → the RT_MANIFEST text (resource id 1), or null
 *   versionStrings(pe)   → the StringFileInfo values of the version resource
 *   checkLauncher(bytes, { budget }) → a list of problems (empty: halugraph.exe as spec §14.3 wants it)
 */

export const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
export const IMAGE_SUBSYSTEM_WINDOWS_GUI = 2;
export const IMAGE_SUBSYSTEM_WINDOWS_CUI = 3;
export const RT = { ICON: 3, GROUP_ICON: 14, VERSION: 16, MANIFEST: 24 };

/** The DLLs halugraph.exe may import: Windows' own (the Universal CRT is part of Windows 10 and later). */
export const SYSTEM_DLLS = ['kernel32.dll', 'user32.dll', 'advapi32.dll', 'shell32.dll', 'ole32.dll', 'comctl32.dll', 'version.dll'];
export function isSystemDll(name) {
  const n = name.toLowerCase();
  return SYSTEM_DLLS.includes(n) || /^api-ms-win-crt-[a-z]+-l1-1-0\.dll$/.test(n);
}

function fail(why) {
  throw new Error(`not a PE file: ${why}`);
}

/** Parses the headers, the import table and the resource tree of a PE32 / PE32+ image. */
export function readPe(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (o) => v.getUint16(o, true);
  const u32 = (o) => v.getUint32(o, true);
  if (b.length < 64 || u16(0) !== 0x5a4d) fail('no MZ header');
  const pe = u32(0x3c);
  if (pe + 24 > b.length || u32(pe) !== 0x00004550) fail('no PE signature');
  const coff = pe + 4;
  const machine = u16(coff);
  const sectionCount = u16(coff + 2);
  const timeDateStamp = u32(coff + 4);
  const optSize = u16(coff + 16);
  const characteristics = u16(coff + 18);
  const opt = coff + 20;
  const magicWord = u16(opt);
  if (magicWord !== 0x10b && magicWord !== 0x20b) fail(`unknown optional header magic 0x${magicWord.toString(16)}`);
  const plus = magicWord === 0x20b;
  const subsystem = u16(opt + 68);
  const dllCharacteristics = u16(opt + 70);
  const dirCount = u32(opt + (plus ? 108 : 92));
  const dirs = [];
  for (let i = 0; i < dirCount && i < 16; i++) {
    const at = opt + (plus ? 112 : 96) + i * 8;
    dirs.push({ rva: u32(at), size: u32(at + 4) });
  }
  const sections = [];
  const st = opt + optSize;
  for (let i = 0; i < sectionCount; i++) {
    const at = st + i * 40;
    let name = '';
    for (let k = 0; k < 8 && b[at + k]; k++) name += String.fromCharCode(b[at + k]);
    sections.push({ name, virtualSize: u32(at + 8), virtualAddress: u32(at + 12), rawSize: u32(at + 16), rawOffset: u32(at + 20) });
  }
  const off = (rva) => {
    for (const s of sections) {
      if (rva >= s.virtualAddress && rva < s.virtualAddress + Math.max(s.virtualSize, s.rawSize)) {
        const o = s.rawOffset + (rva - s.virtualAddress);
        if (o >= b.length) fail(`RVA 0x${rva.toString(16)} beyond the file`);
        return o;
      }
    }
    fail(`RVA 0x${rva.toString(16)} in no section`);
  };
  const cstr = (o) => {
    let s = '';
    while (o < b.length && b[o]) s += String.fromCharCode(b[o++]);
    return s;
  };

  const imports = [];
  if (dirs[1] && dirs[1].rva) {
    for (let d = off(dirs[1].rva); ; d += 20) {
      const lookup = u32(d), nameRva = u32(d + 12), thunk = u32(d + 16);
      if (!lookup && !nameRva && !thunk) break;
      const dll = cstr(off(nameRva));
      const functions = [];
      // a descriptor without thunks (no linker writes one; a hand-made test PE can) names its DLL and no function
      let t = lookup || thunk ? off(lookup || thunk) : -1;
      for (; t >= 0; ) {
        if (plus) {
          const lo = u32(t), hi = u32(t + 4);
          if (!lo && !hi) break;
          functions.push(hi & 0x80000000 ? `#${lo & 0xffff}` : cstr(off(lo) + 2));
          t += 8;
        } else {
          const e = u32(t);
          if (!e) break;
          functions.push(e & 0x80000000 ? `#${e & 0xffff}` : cstr(off(e) + 2));
          t += 4;
        }
      }
      imports.push({ dll, functions });
    }
  }

  const resources = [];
  if (dirs[2] && dirs[2].rva) {
    const root = off(dirs[2].rva);
    const nameOf = (entry) => {
      const id = u32(entry);
      if (!(id & 0x80000000)) return id;
      const o = root + (id & 0x7fffffff);
      const len = u16(o);
      let s = '';
      for (let k = 0; k < len; k++) s += String.fromCharCode(u16(o + 2 + 2 * k));
      return s;
    };
    const walk = (dirOff, path) => {
      const count = u16(dirOff + 12) + u16(dirOff + 14);
      for (let i = 0; i < count; i++) {
        const entry = dirOff + 16 + i * 8;
        const key = nameOf(entry);
        const target = u32(entry + 4);
        if (target & 0x80000000) {
          if (path.length >= 3) fail('resource tree too deep');
          walk(root + (target & 0x7fffffff), [...path, key]);
        } else {
          const data = root + target;
          const rva = u32(data), size = u32(data + 4);
          const at = off(rva);
          resources.push({ type: path[0], name: path[1], lang: key, data: b.subarray(at, at + size) });
        }
      }
    };
    walk(root, []);
  }
  return { machine, magic: plus ? 'PE32+' : 'PE32', subsystem, dllCharacteristics, characteristics, timeDateStamp, sections, imports, resources };
}

/** The manifest (RT_MANIFEST, id 1) as text, or null. */
export function manifestOf(pe) {
  const r = pe.resources.find((x) => x.type === RT.MANIFEST && x.name === 1);
  return r ? new TextDecoder().decode(r.data) : null;
}

/** The StringFileInfo values of the version resource (VS_VERSIONINFO), or {} without one. */
export function versionStrings(pe) {
  const r = pe.resources.find((x) => x.type === RT.VERSION);
  const out = {};
  if (!r) return out;
  const b = r.data;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const align = (o) => (o + 3) & ~3;
  const key = (o) => {
    let s = '';
    let k = o;
    while (k + 1 < b.length && v.getUint16(k, true)) {
      s += String.fromCharCode(v.getUint16(k, true));
      k += 2;
    }
    return { s, end: k + 2 };
  };
  const node = (o, depth) => {
    const len = v.getUint16(o, true), valueLen = v.getUint16(o + 2, true), type = v.getUint16(o + 4, true);
    const { s, end } = key(o + 6);
    let at = align(end);
    if (depth === 3 && type === 1) {
      let text = '';
      for (let k = 0; k < valueLen && at + 2 * k + 1 < o + len; k++) {
        const c = v.getUint16(at + 2 * k, true);
        if (!c) break;
        text += String.fromCharCode(c);
      }
      out[s] = text;
      return;
    }
    at = align(at + (type === 1 ? valueLen * 2 : valueLen));
    while (at + 6 < o + len) {
      const childLen = v.getUint16(at, true);
      if (!childLen) break;
      node(at, depth + 1);
      at = align(at + childLen);
    }
  };
  node(0, 0);
  return out;
}

/**
 * What spec §14.3 / §14.9 step 5 require of halugraph.exe, as problems (empty when all hold): PE32+ for x86-64, the
 * GUI subsystem, only Windows' own DLLs imported (COMCTL32.dll among them, with TaskDialogIndirect), one RT_MANIFEST
 * that names Microsoft.Windows.Common-Controls 6.0.0.0 and asInvoker (and PerMonitorV2), an icon, a version resource,
 * and at most `budget` bytes.
 */
export function checkLauncher(bytes, { budget } = {}) {
  const problems = [];
  let pe;
  try {
    pe = readPe(bytes);
  } catch (e) {
    return [String(e.message ?? e)];
  }
  if (budget !== undefined && bytes.length > budget) problems.push(`halugraph.exe is ${bytes.length} bytes, over its budget of ${budget}`);
  if (pe.machine !== IMAGE_FILE_MACHINE_AMD64) problems.push(`machine 0x${pe.machine.toString(16)}, not x86-64`);
  if (pe.magic !== 'PE32+') problems.push(`${pe.magic}, not PE32+`);
  if (pe.subsystem !== IMAGE_SUBSYSTEM_WINDOWS_GUI) problems.push(`subsystem ${pe.subsystem}, not the GUI subsystem (2)`);
  for (const imp of pe.imports) if (!isSystemDll(imp.dll)) problems.push(`imports ${imp.dll}, which is not a Windows DLL`);
  const comctl = pe.imports.find((i) => i.dll.toLowerCase() === 'comctl32.dll');
  if (!comctl) problems.push('does not import COMCTL32.dll');
  else if (!comctl.functions.includes('TaskDialogIndirect')) problems.push('does not import TaskDialogIndirect from COMCTL32.dll');
  const manifests = pe.resources.filter((r) => r.type === RT.MANIFEST);
  if (manifests.length !== 1) problems.push(`${manifests.length} RT_MANIFEST resources, not 1`);
  const manifest = manifestOf(pe) ?? '';
  if (!/name="Microsoft\.Windows\.Common-Controls"[^>]*version="6\.0\.0\.0"/.test(manifest)) problems.push('the manifest does not depend on Microsoft.Windows.Common-Controls 6.0.0.0');
  if (!/requestedExecutionLevel\s+level="asInvoker"/.test(manifest)) problems.push('the manifest does not request asInvoker');
  if (!/PerMonitorV2/.test(manifest)) problems.push('the manifest does not declare PerMonitorV2');
  if (!pe.resources.some((r) => r.type === RT.GROUP_ICON)) problems.push('no icon');
  if (!pe.resources.some((r) => r.type === RT.VERSION)) problems.push('no version resource');
  return problems;
}
