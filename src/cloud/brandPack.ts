/**
 * *(brands, spec §13.18)* The brand pack: the folder cloud.yaml's `brand:` names, read once at the gateway's start (and by
 * `halugraph-cloud brand check` and doctor) into a `Brand` and the bytes of its files. Nothing in a pack is ever run.
 *
 * - **Only the names of `PACK_FILES` are opened**, each without following a link, as a regular file and up to its size. The
 *   folder itself may be a link (a `current`): it is resolved once. With `rootOnly` (`backend: docker`) the folder and every
 *   file must be root's and not writable by others.
 * - **What the pack cannot be without** — the folder, a readable brand.yaml of `format: 1`, `name`, and the required colours
 *   of each mode — gives `{ok: false}`: the site does not start. Anything else that is wrong is left out, its default used, and
 *   named in `problems`; `problemLevel` says how `brand check` counts it. No problem quotes a value: only keys and files,
 *   and a key that is not ours is shortened to plain letters (`shownKey`: it goes into the log). Of a YAML error only its kind
 *   and place are given: the library's own message quotes the text.
 * - **`agents`** (which AIs a brand offers) is stricter than the other optional keys: its default is "all", so a list that is empty or
 *   mistyped would offer what the brand meant to leave out. It is refused, and so is a key that looks like a misspelled `agents`; only an
 *   id this release does not know is left out.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseDocument, visit } from 'yaml';
import { SNIFF_HEAD_BYTES, sniffAsset } from '../server/assetSniff';
import { BRAND_PLACEHOLDERS, BRAND_TEXTS, isRichKey, type Brand, type BrandLook, type BrandTextKey, type BrandTone, type RichText } from '../shared/brand';
import { BRAND_COLORS, completeColors, contrastProblems, REQUIRED_COLORS, type BrandColor, type BrandColors, type BrandMode } from '../shared/brandColors';
import { normalizeLogin } from '../shared/cloudNames';
import { isOfferedAi, OFFERED_AIS, type AgentOffer, type OfferedAi } from '../shared/offeredAgents';
import { CloudConfigError } from './config';
import type { CloudConfig } from './contracts';
import { OG_FILE, OG_FILE_2X, readOgImages, type OgImages } from './gateway/publicFiles';
import { LABEL_RE } from './loopback';

export const BRAND_FILE = 'brand.yaml';
export const BRAND_FORMAT = 1;
const KIB = 1024;
/** Every file a pack may hold, with its largest size (the pictures: `readOgImages`' own). Another name is never opened. */
export const PACK_FILES = {
  [BRAND_FILE]: 64 * KIB,
  'landing.css': 32 * KIB,
  'font.woff2': 300 * KIB,
  'logo.svg': 200 * KIB,
  'icon.svg': 100 * KIB,
  'favicon.ico': 100 * KIB,
  'apple-touch-icon.png': 100 * KIB,
} as const;
type PackFile = keyof typeof PACK_FILES;

export interface BrandProblem {
  /**
   * `bad`: wrong, left out; `contrast`: hard to read; `missing`: not in the pack, the default stands in; `unknown`: not
   * a key this release uses; `note`: worth a word.
   */
  kind: 'bad' | 'contrast' | 'missing' | 'unknown' | 'note';
  /** The key ("texts.landing.sub", "colors.dark.link") or the file. */
  key: string;
  message: string;
}

export interface BrandIcons {
  svg: Buffer;
  ico: Buffer;
  touch: Buffer;
}

export interface BrandPack {
  /** The folder, links resolved. */
  dir: string;
  brand: Brand;
  landingCss: string | null;
  font: Buffer | null;
  logo: Buffer | null;
  /** null: the pack has none (a neutral one is made of the name). */
  icons: BrandIcons | null;
  og: OgImages | null;
  problems: BrandProblem[];
}

export type BrandPackResult = { ok: true; pack: BrandPack } | { ok: false; problem: string };

/** How `halugraph-cloud brand check` counts a problem; with `strict` (a pack's own tests) a gap is an error too. */
export function problemLevel(p: BrandProblem, strict: boolean): 'error' | 'warning' {
  if (p.kind === 'note') return 'warning';
  return strict || p.kind === 'bad' || p.kind === 'contrast' ? 'error' : 'warning';
}

/** The pack cannot be used at all. */
class Unusable extends Error {}

const shownKey = (key: string) => key.replace(/[^\x20-\x7e]/g, '?').slice(0, 80);

/** A key that is not `agents` but was meant to be (`Agents`, `agent`, `AIs`, `offered_agents`, `agnets`): ignored, it would offer every AI. */
function looksLikeAgents(key: string): boolean {
  const k = key.toLowerCase().replace(/[^a-z]/g, '');
  return key !== 'agents' && (['agent', 'ai', 'ais', 'offeredagents', 'offeredais'].includes(k) || [...k].sort().join('') === 'aegnst');
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const absent = (v: unknown): v is null | undefined => v === undefined || v === null;

const TOP_KEYS = ['format', 'name', 'site', 'ai_name', 'agents', 'wordmark', 'modes', 'colors', 'shape', 'font', 'badge', 'links', 'attribution', 'downloads', 'reserved', 'texts'];
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 .&'-]{0,39}$/;
const WORDMARK_RE = /^[A-Za-z0-9 .&'-]{1,40}$/;
const FONT_RE = /^[A-Za-z0-9 -]{1,40}$/;
/** Control and bidi characters, line separators, a byte order mark, half a surrogate pair. */
const BAD_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const TEXT_MAX = 400;

/** Why `s` is not a text a pack may give, or null; `placeholders`: which `{…}` it may hold. */
function textProblem(s: unknown, max = TEXT_MAX, placeholders: readonly string[] = []): string | null {
  if (typeof s !== 'string') return 'must be a text';
  if (BAD_TEXT_RE.test(s)) return 'has a control, bidi or broken character';
  if (s.trim() === '' || [...s].length > max) return `must have 1 to ${max} characters`;
  if (/[{}]/.test(s.replace(/\{([a-z]+)\}/g, (all, k: string) => (placeholders.includes(k) ? '' : all)))) {
    return placeholders.length === 0 ? 'must not hold { or }' : `may only hold the placeholders ${placeholders.map((p) => `{${p}}`).join(' ')}`;
  }
  return null;
}

/** An `https:` URL of at most 300 characters, without credentials; null when it is not one. */
function httpsUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 300 || BAD_TEXT_RE.test(v) || /[\s"'<>\\^`{|}]/.test(v)) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  return /^https:\/\//i.test(v) && u.protocol === 'https:' && u.username === '' && u.password === '' ? u.href : null;
}

const isHost = (s: string) => s.length <= 200 && s.split('.').length >= 2 && s.split('.').every((l) => LABEL_RE.test(l)) && !/^\d+$/.test(s.split('.').pop()!);

/** The YAML as plain data: one document, unique keys, no alias, anchor or tag of its own. */
function parseYaml(bytes: Uint8Array): Obj {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Unusable(`${BRAND_FILE} is not UTF-8 text`);
  }
  const doc = parseDocument(text, { uniqueKeys: true, strict: true, prettyErrors: true });
  if (doc.errors.length > 0) {
    const { code, linePos } = doc.errors[0];
    const at = linePos ? ` at line ${linePos[0].line}, column ${linePos[0].col}` : '';
    throw new Unusable(`${BRAND_FILE} is not valid YAML: ${code.toLowerCase().replaceAll('_', ' ')}${at}`);
  }
  if (doc.warnings.length > 0) throw new Unusable(`${BRAND_FILE} uses YAML that is not allowed here (a tag)`);
  let alias = false;
  visit(doc, {
    Alias: () => {
      alias = true;
    },
    Node: (_k, n) => {
      if ((n as { anchor?: string }).anchor) alias = true;
    },
  });
  if (alias) throw new Unusable(`${BRAND_FILE} uses a YAML alias or anchor, which is not allowed here`);
  const root: unknown = doc.toJS({ maxAliasCount: 0 });
  if (!isObj(root)) throw new Unusable(`${BRAND_FILE} must be a mapping (key: value)`);
  return root;
}

/** `agents:` (`present`: the key is there) → the offered AIs in the brand's order, null for all; throws `Unusable`. */
function parseAgents(present: boolean, v: unknown, bad: (key: string, message: string) => void): AgentOffer {
  if (!present) return null;
  if (absent(v) || (Array.isArray(v) && v.length === 0)) throw new Unusable('"agents" is empty: name at least one AI, or remove the line to offer all');
  if (!Array.isArray(v)) throw new Unusable(`"agents" must be a list of ${OFFERED_AIS.join(', ')}`);
  if (v.length > 8) throw new Unusable('"agents" has more than 8 entries');
  const offer: OfferedAi[] = [];
  const seen = new Set<string>();
  v.forEach((x: unknown, i) => {
    if (typeof x !== 'string') throw new Unusable(`"agents": entry ${i + 1} is not a text`);
    if (seen.has(x)) throw new Unusable(`"agents" names ${shownKey(x)} twice`);
    seen.add(x);
    if (isOfferedAi(x)) offer.push(x);
    else bad(`agents.${shownKey(x)}`, 'is not an AI this release knows; it is not offered');
  });
  if (offer.length === 0) throw new Unusable(`"agents" names no AI this release knows (${OFFERED_AIS.join(', ')})`);
  return offer;
}

/** brand.yaml's bytes → the `Brand`; throws `Unusable`. `problems` gets everything that was left out. */
function parseBrand(bytes: Uint8Array, problems: BrandProblem[]): Brand {
  const root = parseYaml(bytes);
  const bad = (key: string, message: string) => void problems.push({ kind: 'bad', key, message });
  const unknown = (key: string, message = 'is not used by this release') => void problems.push({ kind: 'unknown', key: shownKey(key), message });
  if (root.format !== BRAND_FORMAT) throw new Unusable(`"format" must be ${BRAND_FORMAT}: this release reads no other`);
  const typo = Object.keys(root).find(looksLikeAgents);
  if (typo !== undefined) throw new Unusable(`"${shownKey(typo)}" is not a key of a pack: write "agents"`);
  const agents = parseAgents('agents' in root, root.agents, bad);
  for (const k of Object.keys(root)) if (!TOP_KEYS.includes(k)) unknown(k);
  const name = root.name;
  if (typeof name !== 'string' || !NAME_RE.test(name) || name.endsWith(' ')) throw new Unusable(`"name" must have 1 to 40 letters, digits, spaces or . & ' - and start with a letter or digit`);

  /** A mapping of the pack with only `keys` (another one is named); {} when absent or not a mapping. */
  const section = (key: string, keys: readonly string[], v: unknown = root[key]): Obj => {
    if (absent(v)) return {};
    if (!isObj(v)) {
      bad(key, 'must be a mapping (key: value)');
      return {};
    }
    for (const k of Object.keys(v)) if (!keys.includes(k)) unknown(`${key}.${k}`);
    return v;
  };
  const flag = (key: string, def: boolean): boolean => {
    const v = root[key];
    if (absent(v)) return def;
    if (typeof v === 'boolean') return v;
    bad(key, 'must be true or false');
    return def;
  };
  /** A link that may be left out. */
  const link = (key: string, v: unknown): string | null => {
    if (absent(v)) return null;
    const url = httpsUrl(v);
    if (url === null) bad(key, 'must be an https:// address of at most 300 characters, without a user name');
    return url;
  };

  let site: string | null = null;
  if (!absent(root.site)) {
    if (typeof root.site === 'string' && isHost(root.site.toLowerCase())) site = root.site.toLowerCase();
    else bad('site', 'must be a host name; the host of public_url is used');
  }
  let aiName = NAME_RE.test(`${name} AI`) ? `${name} AI` : 'AI';
  if (absent(root.ai_name)) problems.push({ kind: 'missing', key: 'ai_name', message: 'is not given; the name with " AI" is used' });
  else if (typeof root.ai_name === 'string' && NAME_RE.test(root.ai_name) && !root.ai_name.endsWith(' ')) aiName = root.ai_name;
  else bad('ai_name', "must have 1 to 40 letters, digits, spaces or . & ' - and start with a letter or digit");

  const TONES: readonly unknown[] = ['a', 'b', 'plain'];
  let wordmark: Brand['wordmark'] = [{ text: name, tone: 'plain' }];
  if (!absent(root.wordmark)) {
    const w = root.wordmark;
    const ok = Array.isArray(w) && w.length >= 1 && w.length <= 8 && w.every((x) => isObj(x) && typeof x.text === 'string' && WORDMARK_RE.test(x.text) && TONES.includes(x.tone) && Object.keys(x).length === 2);
    const parts = ok ? (w as { text: string; tone: BrandTone }[]) : [];
    const all = parts.map((x) => x.text).join('');
    if (ok && all.length <= 40 && all.trim() !== '') wordmark = parts.map((x) => ({ text: x.text, tone: x.tone }));
    else bad('wordmark', "must be a list of {text, tone} with the characters of a name, 40 in all, and the tones a, b or plain; the name is used");
  }

  // the look
  const colorsRaw = isObj(root.colors) ? root.colors : {};
  if (!isObj(root.colors)) throw new Unusable('"colors" must give the colours of at least one mode (dark or light)');
  const MODES: readonly BrandMode[] = ['dark', 'light'];
  for (const k of Object.keys(colorsRaw)) if (!(MODES as readonly string[]).includes(k)) unknown(`colors.${k}`);
  let modes = MODES.filter((m) => !absent(colorsRaw[m]));
  if (!absent(root.modes)) {
    const m = root.modes;
    if (Array.isArray(m) && m.length >= 1 && m.every((x) => (MODES as readonly unknown[]).includes(x)) && new Set(m).size === m.length) {
      for (const x of modes) if (!m.includes(x)) unknown(`colors.${x}`, `is not used: "modes" does not name ${x}`);
      modes = m as BrandMode[];
    } else bad('modes', 'must be a list of dark, light or both; the modes "colors" gives are used');
  }
  if (modes.length === 0) throw new Unusable('"colors" must give the colours of at least one mode (dark or light)');
  const colors: Partial<Record<BrandMode, BrandColors>> = {};
  for (const mode of modes) {
    const given = section(`colors.${mode}`, BRAND_COLORS, colorsRaw[mode] ?? {});
    const good: Partial<Record<BrandColor, string>> = {};
    for (const key of BRAND_COLORS) {
      const v = given[key];
      const where = `colors.${mode}.${key}`;
      const required = (REQUIRED_COLORS as readonly string[]).includes(key);
      if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)) good[key] = v.toLowerCase();
      else if (required) throw new Unusable(`"${where}" ${absent(v) ? 'is missing' : 'must be a colour like #1a2b3c'}`);
      else if (!absent(v)) bad(where, 'must be a colour like #1a2b3c');
    }
    const full = completeColors(good);
    for (const key of full.derived) if (absent(given[key])) problems.push({ kind: 'missing', key: `colors.${mode}.${key}`, message: 'is not given; it is made from the others' });
    for (const p of contrastProblems(full.colors)) {
      problems.push({ kind: p.note ? 'note' : 'contrast', key: `colors.${mode}.${p.color}`, message: `is hard to read ${p.on === 'white text' ? 'under white text' : `on ${p.on}`}: ${p.ratio.toFixed(2)}, at least ${p.min}` });
    }
    colors[mode] = full.colors;
  }
  const shape: BrandLook['shape'] = { button: 6, input: 4, card: 8 };
  const shapeRaw = section('shape', Object.keys(shape));
  for (const k of Object.keys(shape) as (keyof typeof shape)[]) {
    const v = shapeRaw[k];
    if (absent(v)) continue;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 999) shape[k] = v;
    else bad(`shape.${k}`, 'must be a whole number of pixels from 0 to 999');
  }
  let fontFamily: string | null = null;
  const family = section('font', ['family']).family;
  if (typeof family === 'string' && FONT_RE.test(family) && family.trim() === family) fontFamily = family;
  else if (!absent(root.font) && isObj(root.font)) bad('font.family', 'must have 1 to 40 letters, digits, spaces or hyphens');

  // around the texts
  let badge: Brand['badge'] = null;
  if (!absent(root.badge)) {
    const b = section('badge', ['text', 'href', 'note']);
    const problem = textProblem(b.text, 24);
    if (problem) bad('badge.text', problem);
    else {
      const note = absent(b.note) ? null : textProblem(b.note, 120);
      if (note) bad('badge.note', note);
      badge = { text: b.text as string, href: link('badge.href', b.href), note: absent(b.note) || note ? null : (b.note as string) };
    }
  }
  const l = section('links', ['home', 'privacy', 'terms']);
  let home: Brand['links']['home'] = null;
  if (!absent(l.home)) {
    const h = section('links.home', ['label', 'href'], l.home);
    const problem = textProblem(h.label, 60);
    const href = httpsUrl(h.href);
    if (problem) bad('links.home.label', problem);
    else if (href === null) bad('links.home.href', 'must be an https:// address of at most 300 characters, without a user name');
    else home = { label: h.label as string, href };
  }
  let reserved: string[] = [];
  if (!absent(root.reserved)) {
    const r = root.reserved;
    const names = Array.isArray(r) && r.length <= 200 ? r.map((x) => (typeof x === 'string' ? normalizeLogin(x) : null)) : [null];
    if (names.includes(null)) bad('reserved', 'must be a list of at most 200 names of letters, digits and hyphens');
    reserved = names.filter((n): n is string => n !== null);
  }

  // the texts
  const texts: Partial<Record<BrandTextKey, string | RichText>> = {};
  const raw = section('texts', Object.keys(BRAND_TEXTS));
  for (const key of Object.keys(BRAND_TEXTS) as BrandTextKey[]) {
    const v = raw[key];
    const where = `texts.${key}`;
    if (absent(v)) {
      problems.push({ kind: 'missing', key: where, message: 'is not given; the neutral text is used' });
      continue;
    }
    if (isRichKey(key) && isObj(v)) {
      const parts = ['lead', 'accent', 'tail'];
      for (const k of Object.keys(v)) if (!parts.includes(k)) unknown(`${where}.${k}`);
      const [lead, accent, tail] = parts.map((k) => (absent(v[k]) ? '' : v[k]));
      // the whole text, then each part that is not blank: a placeholder must stand in one of them
      const problem = [lead, accent, tail].every((x) => typeof x === 'string')
        ? [`${lead}${accent}${tail}`, lead, accent, tail].map((x, i) => (i > 0 && (x as string).trim() === '' ? null : textProblem(x, TEXT_MAX, BRAND_PLACEHOLDERS))).find((x) => x !== null)
        : 'must have texts for lead, accent and tail';
      if (problem) bad(where, problem);
      else texts[key] = { lead: lead as string, accent: accent as string, tail: tail as string };
      continue;
    }
    const problem = textProblem(v, TEXT_MAX, BRAND_PLACEHOLDERS);
    if (problem) bad(where, problem);
    else texts[key] = isRichKey(key) ? { lead: v as string, accent: '', tail: '' } : (v as string);
  }

  return {
    name,
    site,
    aiName,
    agents,
    wordmark,
    look: { modes, colors, shape, fontFamily },
    badge,
    links: { home, privacy: link('links.privacy', l.privacy), terms: link('links.terms', l.terms) },
    attribution: flag('attribution', true),
    downloads: flag('downloads', false),
    reserved,
    texts,
  };
}

/** Why the style sheet of the landing page is refused, or null. Its page has no script and loads nothing from elsewhere. */
export function landingCssProblem(css: string): string | null {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(css)) return 'has a control character';
  const no = /<\/|\\|@import|@font-face|url\(|src\(|image-set\(/i.exec(css);
  return no ? `must not hold ${no[0].toLowerCase()}` : null;
}

/** Why an SVG of a pack is refused, or null. It is only ever shown as a picture; this keeps out what does more. */
export function svgProblem(svg: string): string | null {
  if (!/<svg[\s>]/i.test(svg)) return 'is not an SVG';
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(svg)) return 'has a control character';
  // an element may carry a namespace prefix (<x:script>)
  const no = /<\s*(?:[^\s<>\/:]+:)?(?:script|foreignobject|iframe|object|embed|handler)|<!doctype|<!entity|<\?xml-stylesheet|@import|javascript:|&#/i.exec(svg);
  if (no) return `must not hold ${no[0].toLowerCase()}`;
  if (/[\s"'/]on[a-z]+\s*=/i.test(svg)) return 'must not hold an on… attribute';
  for (const m of svg.matchAll(/(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi)) {
    if (!/^\s*(?:#|data:image\/(?:png|jpeg|webp);base64,)/i.test(m[1] ?? m[2] ?? m[3] ?? '')) return 'must not refer to anything outside itself';
  }
  for (const m of svg.matchAll(/url\(\s*["']?([^)]*)/gi)) if (!m[1].startsWith('#')) return 'must not refer to anything outside itself';
  return null;
}

/** `uid` 0 and writable by nobody else. */
const rootsOwn = (st: fs.Stats) => st.uid === 0 && (st.mode & 0o022) === 0;
const errno = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

/** One file of the pack: its bytes, null when it is not there, or why it is refused. Throws `Unusable` for a wrong owner. */
async function readPackFile(dir: string, name: string, max: number, rootOnly: boolean): Promise<Buffer | { problem: string } | null> {
  let h: fsp.FileHandle;
  try {
    // no link is followed, and a FIFO is not waited for
    h = await fsp.open(path.join(dir, name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (e) {
    if (errno(e) === 'ENOENT') return null;
    return { problem: errno(e) === 'ELOOP' ? 'is a symbolic link' : `cannot be read (${errno(e)})` };
  }
  try {
    const st = await h.stat();
    if (!st.isFile()) return { problem: 'is not a regular file' };
    if (rootOnly && !rootsOwn(st)) throw new Unusable(`${path.join(dir, name)} must be owned by root and writable by nobody else (chown root:root, chmod 0644)`);
    const buf = Buffer.alloc(max + 1);
    let got = 0;
    for (;;) {
      const { bytesRead } = await h.read(buf, got, buf.length - got, got);
      got += bytesRead;
      if (bytesRead === 0 || got === buf.length) break;
    }
    return got > max ? { problem: `is larger than ${max / KIB} KiB` } : Buffer.from(buf.subarray(0, got));
  } catch (e) {
    if (e instanceof Unusable) throw e;
    return { problem: `cannot be read (${errno(e)})` };
  } finally {
    await h.close();
  }
}

export interface ReadBrandOptions {
  /** The folder and its files must be root's (`backend: docker`). */
  rootOnly?: boolean;
}

/** The pack in `dir` (see the module header). Never throws. */
export async function readBrandPack(dir: string, o: ReadBrandOptions = {}): Promise<BrandPackResult> {
  try {
    return { ok: true, pack: await read(dir, o.rootOnly === true) };
  } catch (e) {
    const problem = `the brand ${dir} cannot be used: ${e instanceof Unusable ? e.message : errno(e)}`;
    return { ok: false, problem: problem.replace(new RegExp(BAD_TEXT_RE, 'g'), '?') }; // it goes to a terminal and the log
  }
}

/**
 * `config` with the brand its `brandDir` names, as the gateway and the AI broker start with it (without the key: `config` as
 * it is). A pack that cannot be used is a `CloudConfigError`: neither starts.
 */
export async function brandedConfig(config: CloudConfig): Promise<{ config: CloudConfig; pack: BrandPack | null }> {
  if (config.brandDir === undefined) return { config, pack: null };
  const r = await readBrandPack(config.brandDir, { rootOnly: config.backend === 'docker' });
  if (!r.ok) throw new CloudConfigError(r.problem);
  return { config: { ...config, brand: r.pack.brand }, pack: r.pack };
}

async function read(given: string, rootOnly: boolean): Promise<BrandPack> {
  let dir: string;
  let st: fs.Stats;
  try {
    dir = await fsp.realpath(given);
    st = await fsp.stat(dir);
  } catch (e) {
    throw new Unusable(errno(e) === 'ENOENT' ? 'there is no such folder' : `the folder cannot be read (${errno(e)})`);
  }
  if (!st.isDirectory()) throw new Unusable('it is not a folder');
  if (rootOnly && !rootsOwn(st)) throw new Unusable(`${dir} must be owned by root and writable by nobody else (chown root:root, chmod 0755)`);

  const problems: BrandProblem[] = [];
  const yaml = await readPackFile(dir, BRAND_FILE, PACK_FILES[BRAND_FILE], rootOnly);
  if (yaml === null) throw new Unusable(`it has no ${BRAND_FILE}`);
  if ('problem' in yaml) throw new Unusable(`${BRAND_FILE} ${yaml.problem}`);
  let brand = parseBrand(yaml, problems);

  const refuse = (key: string, message: string) => void problems.push({ kind: 'bad', key, message });
  /** An optional file that passed `check` (a reason when it did not), or null; `present`: it is there, good or not. */
  const file = async (name: PackFile, check: (b: Buffer) => string | null): Promise<{ bytes: Buffer | null; present: boolean }> => {
    const b = await readPackFile(dir, name, PACK_FILES[name], rootOnly);
    if (b === null) return { bytes: null, present: false };
    const problem = 'problem' in b ? b.problem : check(b as Buffer);
    if (problem !== null) refuse(name, problem);
    return { bytes: problem === null ? (b as Buffer) : null, present: true };
  };
  const text = (check: (s: string) => string | null) => (b: Buffer) => {
    try {
      return check(new TextDecoder('utf-8', { fatal: true }).decode(b));
    } catch {
      return 'is not UTF-8 text';
    }
  };

  const css = await file('landing.css', text(landingCssProblem));
  const logo = await file('logo.svg', text(svgProblem));
  const font = await file('font.woff2', (b) => (b.subarray(0, 4).toString('latin1') === 'wOF2' ? null : 'is not a WOFF2 font'));
  if (font.present && brand.look!.fontFamily === null) problems.push({ kind: 'unknown', key: 'font.woff2', message: 'is not used: "font" does not name its family' });
  if (font.bytes === null && brand.look!.fontFamily !== null) {
    if (!font.present) refuse('font', 'names a family, but there is no font.woff2; the system font is used');
    brand = { ...brand, look: { ...brand.look!, fontFamily: null } };
  }

  const svg = await file('icon.svg', text(svgProblem));
  const ico = await file('favicon.ico', (b) => (b.length > 22 && b.readUInt32LE(0) === 0x00010000 ? null : 'is not an icon file (.ico)'));
  const touch = await file('apple-touch-icon.png', (b) => {
    const s = sniffAsset({ head: b.subarray(0, SNIFF_HEAD_BYTES), size: b.length, name: 'apple-touch-icon.png' });
    return s.mime === 'image/png' && s.width === 180 && s.height === 180 ? null : 'must be a PNG of 180 × 180';
  });
  const icons = svg.bytes && ico.bytes && touch.bytes ? { svg: svg.bytes, ico: ico.bytes, touch: touch.bytes } : null;
  const have = [svg, ico, touch].filter((x) => x.present).length;
  if (have === 0) problems.push({ kind: 'note', key: 'icon.svg', message: "is not given, nor favicon.ico and apple-touch-icon.png; an icon with the name's first letter is used" });
  else if (icons === null) refuse('icon.svg', "needs favicon.ico and apple-touch-icon.png beside it, all three good; an icon with the name's first letter is used");

  // the picture of link previews, by the rules of a release's own (never the release's own: that one shows halugraph)
  let og: OgImages | null = null;
  for (const name of [OG_FILE, OG_FILE_2X]) {
    const s = await fsp.lstat(path.join(dir, name)).catch(() => null);
    if (s && rootOnly && !rootsOwn(s)) throw new Unusable(`${path.join(dir, name)} must be owned by root and writable by nobody else (chown root:root, chmod 0644)`);
    if (name === OG_FILE && s === null) problems.push({ kind: 'note', key: OG_FILE, message: 'is not given; link previews and the landing page have no picture' });
    else if (name === OG_FILE) {
      const r = await readOgImages(dir);
      if ('reason' in r) refuse(OG_FILE, r.reason);
      else og = r;
    } else if (s !== null && og?.x2Problem) refuse(OG_FILE_2X, og.x2Problem);
    else if (s !== null && og === null) problems.push({ kind: 'unknown', key: OG_FILE_2X, message: `is not used without ${OG_FILE}` });
  }
  return { dir, brand, landingCss: css.bytes?.toString('utf8') ?? null, font: brand.look!.fontFamily === null ? null : font.bytes, logo: logo.bytes, icons, og, problems };
}
