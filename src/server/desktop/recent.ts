/**
 * `<H>/desktop/recent.json` (spec §14.5 step 5; installers): `{"folders": ["<canonical folder>", …]}`, newest first, at
 * most `RECENT_MAX`, written atomically as `JSON.stringify(value, null, 2)` + LF. The rules are `parseRecentJson` /
 * `addRecentFolder` (`src/shared/desktop.ts`); this is the file I/O, and the picker's start folder.
 */
import fsp from 'node:fs/promises';
import { addRecentFolder, parseRecentJson } from '../../shared/desktop';
import { atomicWrite } from '../fsutil';

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch {
    return undefined;
  }
}

/** The folders of `recent.json`, newest first; a missing or unusable file is `[]`. */
export async function readRecent(file: string): Promise<string[]> {
  return parseRecentJson(await readJson(file));
}

/** Put `folder` in front of `recent.json` (folders created as needed; keys this halugraph does not know are kept). */
export async function addRecent(file: string, folder: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const old = await readJson(file);
  const kept = typeof old === 'object' && old !== null && !Array.isArray(old) ? (old as Record<string, unknown>) : {};
  const folders = addRecentFolder(parseRecentJson(old), folder, platform);
  await atomicWrite(file, `${JSON.stringify({ ...kept, folders }, null, 2)}\n`);
}

/** Where the picker opens: the newest folder of `recent.json` that is still a folder, else `home`. */
export async function pickerStartFolder(file: string, home: string): Promise<string> {
  for (const folder of await readRecent(file)) {
    const st = await fsp.stat(folder).catch(() => null);
    if (st?.isDirectory()) return folder;
  }
  return home;
}
