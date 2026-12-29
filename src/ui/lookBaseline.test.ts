/**
 * *(brands, spec §13.18)* Without a brand the editor and the dashboard look as they did before brands reached them: the SHA-256 of
 * both themes, the styles made from them and the inline scripts of both pages stands in lookBaseline.json, taken from the code before.
 * Change a line only together with a wanted change of halugraph's own look.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { phoneTheme } from '../dashboard/phone/theme';
import { graphCanvasStyles } from './editors/graph/graphStyles';
import { phoneGlobalStyles } from './layout/phone/look';
import { terminalTheme } from './terminal/theme';
import { createAppTheme, dockviewGlobalStyles, dockviewVars, monoFont, uiFont } from './theme';

const sha = (v: unknown) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
const inlineScripts = (file: string) => [...fs.readFileSync(path.join(__dirname, file), 'utf8').matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => sha(m[1]));
/** The tokens of that time; those added since stand for colours that were written where they are used. */
const TOKENS = ['editor', 'sidebar', 'border', 'statusBar', 'statusBarBusy', 'statusBarText', 'widget', 'widgetBorder', 'input', 'inputBorder', 'hover', 'selection', 'textMuted', 'tabInactiveText'];

it('halugraph\'s look is the one from before brands', () => {
  const got: Record<string, unknown> = { fonts: sha([uiFont, monoFont]), 'editor page scripts': inlineScripts('index.html'), 'dashboard page scripts': inlineScripts('../dashboard/index.html') };
  for (const mode of ['dark', 'light'] as const) {
    const t = createAppTheme(mode);
    const plain = { ...t, palette: { ...t.palette, hlg: Object.fromEntries(TOKENS.map((k) => [k, (t.palette.hlg as unknown as Record<string, string>)[k]])) } };
    got[`${mode} theme`] = sha(plain);
    got[`${mode} dashboard on a phone`] = sha(phoneTheme(t).components);
    got[`${mode} dock`] = sha([dockviewVars(t), dockviewGlobalStyles(t)]);
    got[`${mode} graph`] = sha(graphCanvasStyles(t));
    got[`${mode} terminal`] = sha(terminalTheme(t));
    got[`${mode} editor on a phone`] = sha(phoneGlobalStyles(t));
  }
  expect(got).toEqual(JSON.parse(fs.readFileSync(path.join(__dirname, 'lookBaseline.json'), 'utf8')));
});
