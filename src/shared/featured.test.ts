import {
  ARTIST_FILLER_WORDS,
  ARTIST_NAME_MAX,
  ARTIST_NAME_PROBLEM_TEXT,
  ARTIST_STAFF_WORDS,
  artistByline,
  artistNameProblem,
  artistNameSkeleton,
  artistOf,
  CARD_ALT_MAX,
  CARD_DESCRIPTION_MAX,
  CARD_IMAGE_MAX_BYTES,
  CARD_IMAGE_MAX_PX,
  CARD_IMAGE_MIN_PX,
  CARD_TITLE_MAX,
  cleanDisplayText,
  FEATURED_BY_HOST,
  FEATURED_MAX_DEFAULT,
  FEATURED_MAX_LIMIT,
  FEATURED_REFUSAL_TEXT,
  FEATURED_STATE_TEXT,
  FEATURED_TEXT,
  FEATURED_UNPIN_GRACE_MS,
  FEATURED_WRITE_WARNING,
  featuredLabel,
  featuredMax,
  featuredWaitingLabel,
  HOMEPAGE_LABEL_MAX,
  HOMEPAGE_MAX,
  HOMEPAGE_PROBLEM_TEXT,
  homepageLabel,
  homepageProblem,
  LATIN_LOOKALIKES,
  MAX_COMBINING_MARKS,
  normalizeArtistName,
  normalizeHomepage,
  type ArtistProfileFields,
} from './featured';
import { cpuMs, makeRng, type Rng } from './testHelpers';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Every invisible or look-alike character in this file is written as an escape, never literally.

const T = ARTIST_NAME_PROBLEM_TEXT;
const H = HOMEPAGE_PROBLEM_TEXT;
/** Code points. */
const cps = (s: string) => [...s].length;
const hex = (s: string) => [...s].map((c) => c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')).join(' ');

/** Runs `fn` as on a runtime without `Intl.Segmenter` (the fallback cut). */
function withoutSegmenter<R>(fn: () => R): R {
  const intl = Intl as unknown as { Segmenter?: unknown };
  const saved = intl.Segmenter;
  intl.Segmenter = undefined;
  try {
    return fn();
  } finally {
    intl.Segmenter = saved;
  }
}

const ZWJ = '\u200d';
const ZWNJ = '\u200c';
const FAMILY = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466}'; // 7 code points, one grapheme
const TECHNOLOGIST = '\u{1f469}\u200d\u{1f4bb}';
const FLAG_JP = '\u{1f1ef}\u{1f1f5}';
const PERSIAN = '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'; // a ZWNJ inside a word
const KSI = '\u0915\u094d\u0937\u093f'; // Devanagari KA VIRAMA SSA I: a conjunct with a vowel sign

describe('the limits and labels (spec §13.16)', () => {
  it('are the numbers of the spec', () => {
    expect([FEATURED_MAX_DEFAULT, FEATURED_MAX_LIMIT, FEATURED_UNPIN_GRACE_MS]).toEqual([50, 200, 600_000]);
    expect([ARTIST_NAME_MAX, HOMEPAGE_MAX, HOMEPAGE_LABEL_MAX, MAX_COMBINING_MARKS]).toEqual([60, 200, 40, 3]);
    expect([CARD_TITLE_MAX, CARD_DESCRIPTION_MAX, CARD_ALT_MAX]).toEqual([120, 300, 200]);
    expect([CARD_IMAGE_MAX_BYTES, CARD_IMAGE_MIN_PX, CARD_IMAGE_MAX_PX]).toEqual([4 * 1024 * 1024, 100, 4096]);
    expect(FEATURED_BY_HOST).toBe('halugraph-cloud (host)');
  });

  it('featuredLabel / featuredWaitingLabel name the publish domain', () => {
    expect(featuredLabel('halugraph.cc')).toBe('Featured at halugraph.cc');
    expect(featuredWaitingLabel('halugraph.cc')).toBe('Awaiting review at halugraph.cc');
    expect(FEATURED_TEXT.siteFeatured('halugraph.cc')).toBe('Featured at halugraph.cc: an administrator pinned it to that page.');
    expect(FEATURED_REFUSAL_TEXT.notServed('blocked')).toBe("it can't be shown: the owner's publishing is blocked");
    expect(FEATURED_REFUSAL_TEXT.pinsChanged('ann', 'synth')).toBe('ann/synth was pinned or unpinned since this page loaded — reload the page');
    expect(FEATURED_TEXT.optOutConfirm(1, 'd.cc')).toContain('your featured work off d.cc');
    expect(FEATURED_TEXT.optOutConfirm(3, 'd.cc')).toContain('your 3 featured works off d.cc');
  });

  it('every featured state has its sentence', () => {
    for (const [state, text] of Object.entries(FEATURED_STATE_TEXT)) expect(text.length, state).toBeGreaterThan(10);
    expect(Object.keys(FEATURED_STATE_TEXT)).toHaveLength(10);
  });

  it('featuredMax: publishing.max_featured, else 50', () => {
    expect(featuredMax(undefined)).toBe(50);
    expect(featuredMax(null)).toBe(50);
    expect(featuredMax({})).toBe(50);
    expect(featuredMax({ maxFeatured: 0 })).toBe(0);
    expect(featuredMax({ maxFeatured: 1 })).toBe(1);
    expect(featuredMax({ maxFeatured: 200 })).toBe(200);
    // the config refuses these; a value that slipped through reads as absent
    for (const bad of [-1, 201, 1.5, Number.NaN, Infinity, '10', null, true]) {
      expect(featuredMax({ maxFeatured: bad as unknown as number }), String(bad)).toBe(50);
    }
  });
});

describe('artistNameProblem (spec §13.16 The artist-name rule)', () => {
  it('accepts names in many scripts', () => {
    const good = [
      'Ann', 'Ann Lee', 'Team Rocket', 'hlgx', 'xhlg', 'Am\u00e9lie Poulain', '\u041f\u0430\u0432\u0435\u043b \u0414\u0443\u0440\u043e\u0432',
      '\u03a0\u03b1\u03c0\u03b1\u03b4\u03cc\u03c0\u03bf\u03c5\u03bb\u03bf\u03c2', 'Mr. \u03a0\u03b1\u03c0\u03b1\u03c2',
      '\u0533\u0580\u056b\u0563\u0578\u0580', '\u13e3\u13b3\u13a9', '\u845b\u98fe\u5317\u658e', 'Nguy\u1ec5n V\u0103n A',
      `${KSI}\u0924\u093f\u091c`, '\u0e20\u0e32\u0e29\u0e32\u0e44\u0e17\u0e22', '\u0623\u062d\u0645\u062f', PERSIAN, `Ann ${TECHNOLOGIST}`,
      '7', 'Ann (she/her)', "O'Brien", 'Jean-Luc', 'Ann-\u041f\u0430\u0432\u0435\u043b', 'The The', 'Mod Squad', 'Root Beer Band', 'Trust Me',
      'Admiral', 'Teamwork', 'Hilgard', 'Ann\u00a0Lee', 'Ann\u3000Lee',
    ];
    for (const name of good) expect(artistNameProblem(name), `${name} (${hex(name)})`).toBeNull();
  });

  it('1…60 code points after NFC and trimming', () => {
    expect(artistNameProblem('a'.repeat(60))).toBeNull();
    expect(artistNameProblem('a'.repeat(61))).toBe(T.length);
    // code points, not UTF-16 units (MATHEMATICAL SCRIPT CAPITAL A)
    expect(artistNameProblem('\u{1d49c}'.repeat(60))).toBeNull();
    expect(artistNameProblem('\u{1d49c}'.repeat(61))).toBe(T.length);
    // NFD counts as its NFC
    expect(artistNameProblem('e\u0301'.repeat(60))).toBeNull();
    expect(artistNameProblem('e\u0301'.repeat(61))).toBe(T.length);
    // white space at the ends does not count
    expect(artistNameProblem(` \t${'a'.repeat(60)}\u3000\n`)).toBeNull();
    expect(artistNameProblem('')).toBe(T.noLetter);
    expect(artistNameProblem(' \u3000\t ')).toBe(T.noLetter);
  });

  it('normalizeArtistName: NFC, trimmed; null when refused', () => {
    expect(normalizeArtistName('Ame\u0301lie')).toBe('Am\u00e9lie');
    expect(normalizeArtistName('  Ann Lee \n')).toBe('Ann Lee');
    expect(normalizeArtistName('Ann\u200bLee')).toBeNull();
    expect(normalizeArtistName('halugraph')).toBeNull();
    expect(normalizeArtistName(42 as unknown as string)).toBeNull();
  });

  it('refuses controls, format characters, private use, unassigned, separators and blank-looking letters anywhere', () => {
    const bad = [
      // C0, DEL, C1 (NEL), tab and line breaks inside a name
      '\u0000', '\u0007', '\t', '\n', '\r', '\u001f', '\u007f', '\u0080', '\u0085', '\u009f',
      // bidi controls
      '\u061c', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069',
      // other format characters
      '\u00ad', '\u2060', '\u200b', '\ufeff', '\u180e', '\u2061', '\u{e0001}', '\u{e0041}', '\u{e007f}', '\u{1d173}',
      // blank-looking letters
      '\u3164', '\u115f', '\u1160', '\uffa0', '\u2800',
      // line / paragraph separators, private use, unassigned, noncharacters, lone surrogates
      '\u2028', '\u2029', '\ue000', '\u{f0000}', '\u{10fffd}', '\u0378', '\ufdd0', '\ufffe', '\uffff', '\ud800', '\udfff',
    ];
    for (const c of bad) {
      expect(artistNameProblem(`Ann${c}Lee`), hex(c)).toBe(T.invisible);
      expect(normalizeArtistName(`Ann${c}Lee`), hex(c)).toBeNull();
    }
    // at the ends: trimmed when white space, refused otherwise
    for (const c of ['\u200b', '\u202e', '\ufeff', '\u3164', '\u2800', '\ud800', '\u0007']) {
      expect(artistNameProblem(`${c}Ann`), hex(c)).toBe(T.invisible);
      expect(artistNameProblem(`Ann${c}`), hex(c)).toBe(T.invisible);
    }
    for (const c of ['\t', '\n', '\u2028', '\u0085']) expect(artistNameProblem(`${c}Ann${c}`), hex(c)).toBeNull();
  });

  it('allows ZWJ / ZWNJ only between two letters, marks or emoji', () => {
    expect(artistNameProblem(`Ann ${TECHNOLOGIST}`)).toBeNull();
    expect(artistNameProblem('Ann \u{1f469}\u{1f3fd}\u200d\u{1f4bb}')).toBeNull(); // with a skin tone
    expect(artistNameProblem('Ann \u{1f3f3}\ufe0f\u200d\u{1f308}')).toBeNull(); // rainbow flag (VS16 is a mark)
    expect(artistNameProblem(PERSIAN)).toBeNull();
    expect(artistNameProblem('\u0915\u094d\u200d\u0937')).toBeNull(); // Devanagari half form
    expect(artistNameProblem(`a${ZWJ}b`)).toBeNull();
    for (const name of [`Ann${ZWJ}`, `${ZWJ}Ann`, `Ann ${ZWJ} Lee`, `Ann${ZWJ}${ZWJ}Lee`, `1${ZWJ}2`, `Ann${ZWNJ}`, `a${ZWNJ}.b`, `a\u200b${ZWJ}b`]) {
      expect(artistNameProblem(name), hex(name)).toBe(T.invisible);
    }
  });

  it('allows 3 combining marks in a row, not 4', () => {
    expect(artistNameProblem('x\u0301\u0302\u0303')).toBeNull();
    expect(artistNameProblem('x\u0301\u0302\u0303\u0304')).toBe(T.marks);
    expect(artistNameProblem(`Z${'\u0336\u0335\u0334\u0333'.repeat(5)}algo`)).toBe(T.marks);
    // NFC first: e + acute composes, leaving a run of 3
    expect(artistNameProblem('e\u0301\u0302\u0303\u0304')).toBeNull();
  });

  it('needs a letter or a digit', () => {
    for (const name of ['!!!', '\u2014', '...', TECHNOLOGIST, '\u0301\u0302', '\u2605 \u2605', '(_)']) {
      expect(artistNameProblem(name), hex(name)).toBe(T.noLetter);
    }
    expect(artistNameProblem('7')).toBeNull();
    expect(artistNameProblem('\u0663')).toBeNull(); // ARABIC-INDIC DIGIT THREE
  });

  it('refuses Latin letters with Cyrillic, Greek, Armenian or Cherokee letters in one word', () => {
    const mixed = [
      'P\u0430vel', // Cyrillic a
      '\u04bb\u0430lugraph', // Cyrillic shha, a (the plan's case: refused before the reserved check)
      'p\u03b1ypal', // Greek alpha
      '\u13aann', // Cherokee GO
      '\u0561nn', // Armenian ayb
      `Ann${ZWJ}\u041f\u0430\u0432\u0435\u043b`, // a joiner does not split a word
      '\u029calugrap\u0570', // Latin small capital H with Armenian ho
    ];
    for (const name of mixed) expect(artistNameProblem(name), hex(name)).toBe(T.mixed);
    // one alphabet per word is fine; punctuation and white space separate words
    const pavel = '\u041f\u0430\u0432\u0435\u043b';
    for (const name of [`${pavel} Durov`, `Ann-${pavel}`, `Ann\u00b7${pavel}`, 'Ann/\u1f08\u03bb\u03ad\u03be', 'Ann \u13aa\u13b3']) {
      expect(artistNameProblem(name), hex(name)).toBeNull();
    }
  });

  it('reserves halugraph, hlg as a word, and names made only of staff words', () => {
    const reserved = [
      // the plan's cases
      'halugraph', 'HaluGraph', '\uff48\uff41\uff4c\uff55\uff47\uff52\uff41\uff50\uff48', 'Halu Graph', 'hlg', 'hlg art',
      'Security Team', 'The Admin', 'Support',
      // halugraph anywhere once spaces are removed
      'h a l u g r a p h', 'halu.graph', 'halu-graph', 'MyHalugraphFan', 'halugraph2', 'Official Halugraph',
      // look-alikes: Cyrillic + Armenian only (no Latin, so no mixed word), Latin small capitals, circled letters
      '\u04bb\u0430\u04cf\u057d\u0581\u0433\u0430\u0440\u04bb',
      '\u029c\u1d00\u029f\u1d1c\u0262\u0280\u1d00\u1d18\u029c',
      'Ann \u24d7\u24d0\u24db\u24e4\u24d6\u24e1\u24d0\u24df\u24d7', // circled letters are symbols: Ann gives the letter
      // an accent, a capital I or a 1 for the l
      'H\u00e4lugraph', 'HaIugraph', 'Ha1ugraph',
      // hlg as a word
      'HLG-Art', 'Art by HLG', 'h1g', '\u029c\u029f\u0262',
      // only staff words (fillers ignored), also written together, with digits for letters, or in another alphabet
      'Admin', 'ADMIN', 'The Official Staff', 'helpdesk', 'No-Reply', 'Trust & Safety', 'Helpdesk Team', 'Admin of the Moderators',
      'TheAdmin', 'SupportTeam', 'R00T', 'Admins', 'The Admins',
      '\u03a4\u0395\u0391\u039c', // Greek TEAM
      '\u0405\u0443\u0455\u0442\u0435\u043c', // Cyrillic System
    ];
    for (const name of reserved) expect(artistNameProblem(name), `${name} (${hex(name)})`).toBe(T.reserved);
    expect(artistNameProblem('Team Rocket')).toBeNull();
    expect(artistNameProblem('hlgx')).toBeNull();
    expect(artistNameProblem('The The')).toBeNull(); // only fillers: no staff word
    expect(artistNameProblem('Admin 2')).toBeNull();
    expect(artistNameProblem('Support Group')).toBeNull();
  });

  it('the staff and filler words are those of the spec', () => {
    expect(ARTIST_STAFF_WORDS).toContain('noreply');
    expect(ARTIST_STAFF_WORDS).toContain('admins');
    expect(ARTIST_STAFF_WORDS).toHaveLength(35);
    expect(ARTIST_FILLER_WORDS).toEqual(['the', 'of', 'and', 'for', 'at', 'on', 'by']);
    for (const w of ARTIST_STAFF_WORDS) expect(artistNameProblem(w), w).toBe(T.reserved);
  });

  it('applies the rules in the order of the spec', () => {
    expect(artistNameProblem(`halugraph${'\u200b'.repeat(60)}`)).toBe(T.length);
    expect(artistNameProblem('halu\u200bgraph')).toBe(T.invisible);
    expect(artistNameProblem('!\u0301\u0302\u0303\u0304')).toBe(T.marks);
    expect(artistNameProblem('\u04bb\u0430lugraph')).toBe(T.mixed);
  });

  it('never throws and never quotes the name: the answer is one of the hints', () => {
    for (const v of [undefined, null, 42, {}, [], true]) {
      expect(() => artistNameProblem(v as unknown as string)).not.toThrow();
      expect(artistNameProblem(v as unknown as string)).toBe(T.noLetter);
    }
    const hints = new Set<string | null>([null, ...Object.values(T)]);
    const rng = makeRng(1609);
    for (let i = 0; i < 500; i++) {
      const s = hostileText(rng, rng.int(70));
      expect(hints.has(artistNameProblem(s)), `seed 1609, case ${i}: ${hex(s)}`).toBe(true);
    }
    for (const text of Object.values(T)) expect(text).toMatch(/^[a-z][^.]*[a-z]$/);
  });
});

describe('LATIN_LOOKALIKES (from Unicode confusables.txt)', () => {
  const entries = Object.entries(LATIN_LOOKALIKES);

  it('maps about 100 lower-case Cyrillic, Greek, Armenian, Cherokee and Latin-extended letters to a–z', () => {
    expect(entries.length).toBeGreaterThanOrEqual(60);
    expect(entries.length).toBeLessThanOrEqual(120);
    const script = /^[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Latin}]$/u;
    for (const [k, v] of entries) {
      expect(cps(k), hex(k)).toBe(1);
      expect(k, hex(k)).toMatch(/^\p{L}$/u);
      expect(k, hex(k)).toMatch(script);
      expect(k, hex(k)).not.toMatch(/^[a-z]$/);
      // the skeleton lower-cases and decomposes before it maps: a key that changes there would never be met
      expect(k.toLowerCase(), hex(k)).toBe(k);
      expect(k.normalize('NFKD'), hex(k)).toBe(k);
      expect(v, hex(k)).toMatch(/^[a-z]$/);
    }
    // every letter of halugraph has look-alikes outside Latin
    for (const letter of 'halugrp') expect(entries.some(([k, v]) => v === letter && !/\p{Script=Latin}/u.test(k)), letter).toBe(true);
  });

  it('each look-alike, and its capital, reads as its letter in the skeleton', () => {
    const read = (v: string) => (v === 'i' ? 'l' : v); // i, l and 1 read alike
    for (const [k, v] of entries) {
      expect(artistNameSkeleton(k), hex(k)).toBe(read(v));
      const upper = k.toUpperCase();
      if (cps(upper) === 1 && upper.toLowerCase() === k) expect(artistNameSkeleton(upper), hex(upper)).toBe(read(v));
    }
  });

  it('artistNameSkeleton: NFKD, no marks or default-ignorables, lower case, look-alikes mapped, the rest spaces', () => {
    expect(artistNameSkeleton('\u029c\u1d00\u029f\u1d1c\u0262\u0280\u1d00\u1d18\u029c')).toBe('halugraph');
    expect(artistNameSkeleton('\uff28\uff41\uff4c\uff55\u3000\uff27\uff52\uff41\uff50\uff48!')).toBe('halu graph ');
    expect(artistNameSkeleton('Ha\u0308\u034flu\ufe0fgraph')).toBe('halugraph');
    expect(artistNameSkeleton('Team-Rocket')).toBe('team rocket');
    expect(artistNameSkeleton('R00T 1')).toBe('root l');
    expect(artistNameSkeleton('\u845b\u98fe')).toBe('  ');
    expect(artistNameSkeleton(7 as unknown as string)).toBe('');
  });
});

describe('homepageProblem / normalizeHomepage (spec §13.16 Artist profile)', () => {
  it('accepts an https address with a DNS host; stores the href (lower case, punycode)', () => {
    const cases: [string, string][] = [
      ['https://example.com', 'https://example.com/'],
      ['https://Ann.Example.COM/Works?x=1#top', 'https://ann.example.com/Works?x=1#top'],
      ['https://b\u00fccher.example/', 'https://xn--bcher-kva.example/'],
      ['https://example.com:8443/a', 'https://example.com:8443/a'],
      ['https://example.com:443/', 'https://example.com/'],
      ['  https://example.com/a b  ', 'https://example.com/a%20b'],
      ['https://ann-lee.co.uk/', 'https://ann-lee.co.uk/'],
    ];
    for (const [input, href] of cases) {
      expect(homepageProblem(input), input).toBeNull();
      expect(normalizeHomepage(input), input).toBe(href);
    }
  });

  it('https only', () => {
    for (const url of ['http://example.com/', 'ftp://example.com/', 'javascript:alert(1)', 'data:text/html,x', 'mailto:a@example.com', 'wss://example.com/']) {
      expect(homepageProblem(url), url).toBe(H.https);
      expect(normalizeHomepage(url), url).toBeNull();
    }
  });

  it('a WHATWG URL', () => {
    for (const url of ['', 'example.com', '//example.com/', 'not a url', 'https://', 'https://exa mple.com/', 'https://xn--a.com/']) {
      expect(homepageProblem(url), url).toBe(H.url);
    }
  });

  it('no user name or password', () => {
    for (const url of ['https://user:pw@example.com/', 'https://user@example.com/', 'https://:pw@example.com/']) {
      expect(homepageProblem(url), url).toBe(H.credentials);
    }
  });

  it('not an IP literal, in any form the URL parser takes', () => {
    for (const url of ['https://127.0.0.1/', 'https://0x7f.1/', 'https://2130706433/', 'https://0177.0.0.1/', 'https://127.1/', 'https://[::1]/', 'https://[2001:db8::1]/', 'https://1.2.3.4:8443/']) {
      expect(homepageProblem(url), url).toBe(H.ip);
    }
  });

  it('a DNS name with a dot', () => {
    for (const url of ['https://localhost/', 'https://intranet:8443/', 'https://example.com./', 'https://a..b.com/', 'https://a_b.example.com/', 'https://-a.example.com/', 'https://a-.example.com/', `https://${'a'.repeat(64)}.com/`]) {
      expect(homepageProblem(url), url).toBe(H.host);
    }
    expect(homepageProblem(`https://${'a'.repeat(63)}.com/`)).toBeNull();
  });

  it('at most 200 characters, as written and as stored', () => {
    const base = 'https://example.com/';
    expect(homepageProblem(base + 'a'.repeat(200 - base.length))).toBeNull();
    expect(homepageProblem(base + 'a'.repeat(201 - base.length))).toBe(H.length);
    // 80 characters written, 380 stored: percent-encoding (e acute is %C3%A9) makes the href too long
    const wide = base + '\u00e9'.repeat(60);
    expect(wide.length).toBeLessThanOrEqual(200);
    expect(homepageProblem(wide)).toBe(H.length);
    expect(homepageProblem(base + '\u00e9'.repeat(30))).toBeNull();
    expect(normalizeHomepage(base + '\u00e9'.repeat(30))!.length).toBe(200);
  });

  it('never throws', () => {
    for (const v of [undefined, null, 42, {}, [], true]) {
      expect(homepageProblem(v as unknown as string)).toBe(H.url);
      expect(normalizeHomepage(v as unknown as string)).toBeNull();
    }
    const rng = makeRng(2026);
    for (let i = 0; i < 300; i++) {
      const s = `https://${hostileText(rng, rng.int(30))}`;
      expect(() => normalizeHomepage(s), `seed 2026, case ${i}: ${hex(s)}`).not.toThrow();
    }
  });
});

describe('homepageLabel (the host never cut from the right)', () => {
  it('the host plus the path when not /', () => {
    expect(homepageLabel('https://example.com/')).toBe('example.com');
    expect(homepageLabel('https://example.com/works/sea')).toBe('example.com/works/sea');
    expect(homepageLabel('https://example.com/works?x=1#top')).toBe('example.com/works');
    expect(homepageLabel('https://example.com:8443/')).toBe('example.com:8443');
    expect(homepageLabel('https://xn--bcher-kva.example/')).toBe('xn--bcher-kva.example');
  });

  it('a long path is cut with "…" to 40 characters', () => {
    const label = homepageLabel(`https://example.com/${'a'.repeat(100)}`);
    expect(label).toBe(`example.com/${'a'.repeat(27)}\u2026`);
    expect(label.length).toBe(40);
    // a host of 40 shows whole, without its path; 39 + "/…" do not fit either: no "…" glued to the host
    expect(homepageLabel('https://halugraph.com.sign-in-verify.example.net/')).toBe('halugraph.com.sign-in-verify.example.net');
    expect(homepageLabel('https://halugraph.com.sign-in-verify.example.net/x')).toBe('halugraph.com.sign-in-verify.example.net');
    expect(homepageLabel('https://halugraph.co.sign-in-verify.example.net/xyz')).toBe('halugraph.co.sign-in-verify.example.net');
    expect(homepageLabel('https://halugraph.c.sign-in-verify.example.net/xyz')).toBe('halugraph.c.sign-in-verify.example.net/\u2026');
  });

  it('a host over 40 characters shows as "…" plus its last labels and no path', () => {
    expect(homepageLabel('https://www.halugraph.com.sign-in-verify.example.net/')).toBe('\u2026com.sign-in-verify.example.net');
    expect(homepageLabel('https://login.halugraph.com.verify.account.example.net/x/y')).toBe('\u2026com.verify.account.example.net');
    // whole labels while two or more fit; else the right end of the host, cut from the left
    const long = `https://${'a'.repeat(50)}.example.net/`;
    expect(homepageLabel(long)).toBe('\u2026example.net');
    const one = `https://${'a'.repeat(45)}.com/`;
    expect(homepageLabel(one)).toBe(`\u2026${'a'.repeat(35)}.com`);
    const huge = `https://${'b'.repeat(63)}.${'c'.repeat(63)}/`;
    expect(homepageLabel(huge)).toBe(`\u2026${'c'.repeat(39)}`);
    for (const url of ['https://www.halugraph.com.sign-in-verify.example.net/', long, one, huge]) {
      const label = homepageLabel(url);
      expect(label.length, url).toBeLessThanOrEqual(40);
      expect(new URL(url).host.endsWith(label.slice(1)), url).toBe(true);
    }
  });

  it('never throws', () => {
    for (const v of ['', 'not a url', 'javascript:alert(1)', undefined, null, 42]) expect(homepageLabel(v as unknown as string)).toBe('');
  });
});

describe('artistOf / artistByline (spec §13.16 The shown name)', () => {
  const p = (extra: Partial<ArtistProfileFields> = {}): ArtistProfileFields => ({ login: 'ann', ...extra });

  it('artistName, else the GitHub name when it passes the rule, else the login', () => {
    expect(artistOf(p())).toEqual({ shownName: 'ann', noFeature: false });
    expect(artistOf(p({ name: 'Ann Lee' }))).toEqual({ shownName: 'Ann Lee', noFeature: false });
    expect(artistOf(p({ name: 'Ann Lee', artistName: 'Sea Painter' }))).toEqual({ shownName: 'Sea Painter', artistName: 'Sea Painter', noFeature: false });
    expect(artistOf(p({ name: 'Halugraph Support' })).shownName).toBe('ann');
    expect(artistOf(p({ name: 'Ann', artistName: 'Admin' }))).toEqual({ shownName: 'Ann', noFeature: false });
    expect(artistOf(p({ name: 'Ann', artistName: '\u202eAnn' })).shownName).toBe('Ann');
    expect(artistOf(p({ artistName: '  Sea  Painter \n' })).artistName).toBe('Sea  Painter');
    expect(artistOf(p({ artistName: 'Ame\u0301lie' })).shownName).toBe('Am\u00e9lie');
  });

  it('a homepage that fails its rule is left out; a valid one is normalised', () => {
    expect(artistOf(p({ homepage: 'https://Ann.Example/' })).homepage).toBe('https://ann.example/');
    expect(artistOf(p({ homepage: 'http://ann.example/' }))).not.toHaveProperty('homepage');
    expect(artistOf(p({ homepage: 'https://127.0.0.1/' }))).not.toHaveProperty('homepage');
  });

  it('noFeature is true only for true', () => {
    expect(artistOf(p({ noFeature: true })).noFeature).toBe(true);
    for (const v of [false, 'yes', 1, null, {}]) expect(artistOf(p({ noFeature: v as unknown as boolean })).noFeature).toBe(false);
  });

  it('never throws on garbage', () => {
    const garbage: unknown[] = [
      null, undefined, 42, 'ann', [], {}, { login: 5 }, { login: 'ann', name: {}, artistName: [], homepage: 7, noFeature: {} },
      { login: 'ann', artistName: '\ud800', homepage: 'https://\ud800/' }, Object.create(null),
      { get login(): string { throw new Error('boom'); } },
    ];
    for (const g of garbage) {
      const a = artistOf(g as ArtistProfileFields);
      expect(typeof a.shownName).toBe('string');
      expect(a.noFeature).toBe(false);
    }
    expect(artistOf({ login: 'ann', name: 3 } as unknown as ArtistProfileFields).shownName).toBe('ann');
  });

  it('artistByline: "by <shown name> (<login>)", or "by <login>" when equal ignoring case', () => {
    expect(artistByline('Ann Lee', 'ann')).toBe('by Ann Lee (ann)');
    expect(artistByline('Ann', 'ann')).toBe('by ann');
    expect(artistByline('ANN', 'ann')).toBe('by ann');
    expect(artistByline('ann', 'ann')).toBe('by ann');
    expect(artistByline('', 'ann')).toBe('by ann');
    expect(artistByline('\u041f\u0430\u0432\u0435\u043b', 'pavel')).toBe('by \u041f\u0430\u0432\u0435\u043b (pavel)');
  });
});

describe('cleanDisplayText (spec §13.16 Cleaning)', () => {
  it('NFC', () => {
    expect(cleanDisplayText('Ame\u0301lie', 100)).toBe('Am\u00e9lie');
  });

  it('removes controls, lone surrogates, private use, unassigned, format characters and blank-looking letters', () => {
    const removed = [
      '\u0000', '\u0007', '\u001f', '\u007f', '\u0080', '\u009f', '\ud800', '\udbff', '\udc00', '\udfff',
      '\ue000', '\uf8ff', '\u{f0000}', '\u{10fffd}', '\u0378', '\ufdd0', '\ufffe', '\uffff', '\u{e0080}',
      '\u061c', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069',
      '\u00ad', '\u2060', '\u2061', '\u2064', '\u200b', '\ufeff', '\u180e', '\u{e0001}', '\u{e0020}', '\u{e0041}', '\u{e007f}', '\u{1d173}', '\u0600',
      '\u115f', '\u1160', '\u3164', '\uffa0', '\u2800',
    ];
    for (const c of removed) {
      expect(cleanDisplayText(`ab${c}cd`, 100), hex(c)).toBe('abcd');
      expect(cleanDisplayText(c.repeat(3), 100), hex(c)).toBeUndefined();
    }
    // a surrogate pair is a character, not two lone halves
    expect(cleanDisplayText('a\u{1f600}b', 100)).toBe('a\u{1f600}b');
    expect(cleanDisplayText('a\udc00\ud83d\ude00\ud83db', 100)).toBe('a\u{1f600}b');
  });

  it('white space: line breaks, tabs, U+2028 / U+2029 and runs become one space; the ends are trimmed', () => {
    for (const s of ['a\tb', 'a\nb', 'a\r\nb', 'a\u0085b', 'a\u2028b', 'a\u2029b', 'a \u00a0\u3000 b', 'a\u000b\u000cb', 'a \u200b b']) {
      expect(cleanDisplayText(s, 100), hex(s)).toBe('a b');
    }
    expect(cleanDisplayText('  \n a  b \t ', 100)).toBe('a b');
  });

  it('keeps ZWJ and ZWNJ only between letters, marks or emoji', () => {
    const three = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}';
    expect(cleanDisplayText(three, 100)).toBe(three);
    expect(cleanDisplayText(PERSIAN, 100)).toBe(PERSIAN);
    expect(cleanDisplayText(`a${ZWJ}b`, 100)).toBe(`a${ZWJ}b`);
    expect(cleanDisplayText(`a ${ZWJ} b`, 100)).toBe('a b');
    expect(cleanDisplayText(`${ZWJ}a`, 100)).toBe('a');
    expect(cleanDisplayText(`a${ZWJ}`, 100)).toBe('a');
    expect(cleanDisplayText(`a${ZWJ}${ZWJ}b`, 100)).toBe('ab');
    expect(cleanDisplayText(`1${ZWNJ}2`, 100)).toBe('12');
    // judged after the other removals
    expect(cleanDisplayText(`a\u200b${ZWJ}b`, 100)).toBe(`a${ZWJ}b`);
    expect(cleanDisplayText(`\u3164${ZWJ}\u3164`, 100)).toBeUndefined();
    // and after composing: = + U+0338 is a symbol (not equal to), so the joiner after it goes
    expect(cleanDisplayText(`=\u0338${ZWJ}a`, 100)).toBe('\u2260a');
    expect(cleanDisplayText(`=${ZWJ}\u0338${ZWJ}a`, 100)).toBe('\u2260a');
  });

  it('cuts a run of more than 3 marks to its first 3 (Zalgo)', () => {
    expect(cleanDisplayText(`x${'\u0301'.repeat(50)}y`, 100)).toBe('x\u0301\u0301\u0301y');
    const zalgo = [...'Zalgo'].map((c) => `${c}\u0336\u0335\u0334\u0333\u0332\u0331`).join('');
    const out = cleanDisplayText(zalgo, 100)!;
    expect(out.match(/\p{M}+/gu)!.every((run) => cps(run) === 3)).toBe(true);
    expect(out.replace(/\p{M}/gu, '')).toBe('Zalgo');
    // a removed character in between does not split a run
    expect(cleanDisplayText('x\u0301\u0302\u200b\u0303\u0304', 100)).toBe('x\u0301\u0302\u0303');
  });

  it('composes what a removal brought together', () => {
    expect(cleanDisplayText('e\u200b\u0301', 100)).toBe('\u00e9');
  });

  it('cuts on a grapheme boundary to at most max code points and adds "…"', () => {
    expect(cleanDisplayText('abcdef', 3)).toBe('abc\u2026');
    expect(cleanDisplayText('abc', 3)).toBe('abc');
    expect(cleanDisplayText('hello world', 6)).toBe('hello\u2026');
    // a flag (two regional indicators)
    expect(cleanDisplayText(`ab${FLAG_JP}c`, 3)).toBe('ab\u2026');
    expect(cleanDisplayText(`ab${FLAG_JP}c`, 4)).toBe(`ab${FLAG_JP}\u2026`);
    // a family emoji: 7 code points, one grapheme
    for (let max = 2; max <= 8; max++) expect(cleanDisplayText(`ab${FAMILY}c`, max), String(max)).toBe('ab\u2026');
    expect(cleanDisplayText(`ab${FAMILY}c`, 9)).toBe(`ab${FAMILY}\u2026`);
    // a Devanagari cluster (a conjunct with a vowel sign) at the limit
    for (let max = 2; max <= 5; max++) expect(cleanDisplayText(`ab${KSI}c`, max), String(max)).toBe('ab\u2026');
    expect(cleanDisplayText(`ab${KSI}c`, 6)).toBe(`ab${KSI}\u2026`);
    // a skin tone, a letter with marks
    expect(cleanDisplayText('ab\u{1f469}\u{1f3fd}c', 3)).toBe('ab\u2026');
    expect(cleanDisplayText('abx\u0301\u0302c', 4)).toBe('ab\u2026');
    // letters joined by ZWJ: no joiner is left before the "…"
    expect(cleanDisplayText(`a${ZWJ}b${ZWJ}c${ZWJ}d`, 4)).toBe(`a${ZWJ}b\u2026`);
  });

  it('without Intl.Segmenter: never inside a surrogate pair, before a mark or around a ZWJ', () => {
    withoutSegmenter(() => {
      expect(typeof (Intl as unknown as { Segmenter?: unknown }).Segmenter).toBe('undefined');
      expect(cleanDisplayText('\u{1f600}\u{1f600}\u{1f600}', 2)).toBe('\u{1f600}\u{1f600}\u2026');
      expect(cleanDisplayText('abx\u0301\u0302c', 3)).toBe('ab\u2026');
      expect(cleanDisplayText('abx\u0301\u0302c', 4)).toBe('ab\u2026');
      expect(cleanDisplayText('abx\u0301\u0302c', 5)).toBe('abx\u0301\u0302\u2026');
      for (let max = 2; max <= 8; max++) expect(cleanDisplayText(`ab${FAMILY}c`, max), String(max)).toBe('ab\u2026');
      expect(cleanDisplayText(`ab${FLAG_JP}c`, 3)).toBe('ab\u2026');
      expect(cleanDisplayText('ab\u{1f469}\u{1f3fd}c', 3)).toBe('ab\u2026');
      // the fallback may split a conjunct after its virama (Intl.Segmenter keeps it whole: see above)
      expect(cleanDisplayText(`ab${KSI}c`, 4)).toBe('ab\u0915\u094d\u2026');
      // no place is allowed (a chain of joined letters): cut at the limit, the joiner dropped
      expect(cleanDisplayText(`a${ZWJ}b${ZWJ}c${ZWJ}d`, 4)).toBe(`a${ZWJ}b\u2026`);
      expect(cleanDisplayText('hello world', 6)).toBe('hello\u2026');
    });
    expect(typeof Intl.Segmenter).toBe('function');
  });

  it('a text empty after cleaning is absent', () => {
    for (const s of ['', '   ', '\u200b\u202e\u2066', '\u3164', '\n\t', '\ud800']) expect(cleanDisplayText(s, 100), hex(s)).toBeUndefined();
    for (const v of [undefined, null, 42, {}, []]) expect(cleanDisplayText(v as unknown as string, 100)).toBeUndefined();
  });

  it('odd limits never throw: below 1 counts as 1, Infinity never cuts', () => {
    expect(cleanDisplayText('abc', 0)).toBe('a\u2026');
    expect(cleanDisplayText('abc', -5)).toBe('a\u2026');
    expect(cleanDisplayText('abc', Number.NaN)).toBe('a\u2026');
    expect(cleanDisplayText('abc', 1.9)).toBe('a\u2026');
    expect(cleanDisplayText('a'.repeat(5000), Infinity)).toBe('a'.repeat(5000));
  });

  it('2000 seeded random strings: never throws; at most max + 1 code points; the output passes the name policy and is clean', () => {
    const seed = 20261009;
    const rng = makeRng(seed);
    for (let i = 0; i < 2000; i++) {
      const s = hostileText(rng, rng.int(90));
      const max = 1 + rng.int(59);
      const where = `seed ${seed}, case ${i}, max ${max}: ${hex(s)}`;
      const segmenter = i % 4 !== 3;
      let out: string | undefined;
      expect(() => {
        out = segmenter ? cleanDisplayText(s, max) : withoutSegmenter(() => cleanDisplayText(s, max));
      }, where).not.toThrow();
      if (out === undefined) continue;
      expect(out.length, where).toBeGreaterThan(0);
      expect(cps(out), where).toBeLessThanOrEqual(max + 1);
      const problem = artistNameProblem(out);
      expect(problem === T.invisible || problem === T.marks || problem === T.length, `${where} -> ${hex(out)}: ${problem}`).toBe(false);
      expect(out, where).toBe(out.normalize('NFC'));
      expect(out, where).not.toMatch(/^\s|\s$|\s\s|[\t\n\r\u2028\u2029]/u);
      expect(cleanDisplayText(out, Infinity), `${where}: idempotent`).toBe(out);
    }
  });

  it('64 KiB of hostile text is linear (marks, ZWJ chains, surrogates, format characters)', () => {
    const unit = `x${'\u0301'.repeat(40)}${'\u{1f469}\u200d'.repeat(20)}\ud800\udc00\udc00\u200b\u202e \t${'\u200d'.repeat(30)}a\u200cb\u{1f1ef}=\u0338\u200d`;
    let text = '';
    while (text.length < 64 * 1024) text += unit;
    const inputs = [text, '\u0301'.repeat(64 * 1024), '\u{1f469}\u200d'.repeat(16 * 1024), 'a\u200d'.repeat(32 * 1024), '\ud800'.repeat(64 * 1024), '=\u0338\u200d'.repeat(20 * 1024)];
    for (const [n, s] of inputs.entries()) {
      // best of 5 on this thread's CPU clock (after a JIT warm-up): a loaded machine does not fail it
      const { ms, result } = cpuMs(() => cleanDisplayText(s, 300));
      expect(result === undefined || cps(result) <= 301, String(n)).toBe(true);
      expect(ms, `input ${n}`).toBeLessThan(40); // 3\u201312 ms measured; a pass per joiner or per mark run takes seconds
    }
    // a name is refused by its length before anything costly; trimming is one pass from each end
    for (const name of ['a\u0301'.repeat(32 * 1024), `${' '.repeat(64 * 1024)}a${' '.repeat(64 * 1024)}`]) {
      expect(cpuMs(() => artistNameProblem(name)).ms).toBeLessThan(20); // 2\u20135 ms measured
    }
  });
});

/** Random text over the characters that matter here: every class the cleaning treats, in every script it names. */
function hostileText(rng: Rng, length: number): string {
  const pool = [
    'a', 'b', 'Z', 'h', 'l', 'g', '1', '0', '7', ' ', ' ', '.', '-', '!', '=', '\u2026', '\u00e9', 'e\u0301', '\u00df', '\u00a8',
    '\u0430', '\u04bb', '\u04cf', '\u0416', '\u03b1', '\u03a9', '\u057d', '\u0581', '\u13aa', '\uab7a', '\u029c', '\u0131',
    '\u845b', '\u0649', '\u062e', '\u0915', '\u094d', '\u0937', '\u093f', '\u0e01', '\u0e48', '\u0e49', '\u1100', '\u1161', '\u11a8',
    '\u0301', '\u0302', '\u0336', '\u0338', '\u034f', '\u20e3', '\ufe0f', '\u{e0100}',
    '\u200d', '\u200d', '\u200c', '\u200b', '\u200e', '\u202e', '\u2066', '\ufeff', '\u00ad', '\u2060', '\u{e0041}', '\u061c', '\u180e',
    '\u0000', '\u0007', '\t', '\n', '\r', '\u0085', '\u009f', '\u007f', '\u2028', '\u2029', '\u00a0', '\u3000', '\u2003',
    '\ud800', '\udc00', '\ud83d', '\ude00', '\u{1f600}', '\u{1f469}', '\u{1f4bb}', '\u{1f3fd}', '\u{1f1ef}', '\u{1f1f5}', '\u{1f3f3}',
    '\ue000', '\u{f0000}', '\u0378', '\ufffe', '\ufdd0',
    '\u115f', '\u1160', '\u3164', '\uffa0', '\u2800',
  ];
  let s = '';
  for (let i = 0; i < length; i++) s += rng.pick(pool);
  return s;
}

describe('FEATURED_WRITE_WARNING (spec §13.16 What unpins a work)', () => {
  it("is the host CLI's warning, word for word: sites unpublish / block and users retire print it", () => {
    expect(FEATURED_WRITE_WARNING).toBe('the pin could not be removed from featured.json; the gateway removes it within 10 minutes');
  });
});

describe('docs/spec.md §13.16 quotes the texts word for word', () => {
  const spec = readFileSync(join(__dirname, '..', '..', 'docs', 'spec.md'), 'utf8');
  const start = spec.indexOf('\n### 13.16 ');
  const end = spec.indexOf('\n## 14. ', start);
  // the section with its line breaks (and the indentation after them) read as one space
  const section = spec.slice(start, end).replace(/\n\s*/g, ' ').replace(/ {2,}/g, ' ');
  const D = '<d>';
  const call = (f: unknown, ...a: unknown[]) => (f as (...x: unknown[]) => string)(...a);

  it('finds the section', () => {
    expect(start, 'docs/spec.md has "### 13.16"').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
  });

  it('every FEATURED_TEXT sentence, the labels and every FEATURED_REFUSAL_TEXT sentence', () => {
    const want: [string, string][] = [
      ['featuredLabel', featuredLabel(D)],
      ['featuredWaitingLabel', featuredWaitingLabel(D)],
      ['optedOut', FEATURED_REFUSAL_TEXT.optedOut('<login>')],
      ['tooMany', call(FEATURED_REFUSAL_TEXT.tooMany, 'N', 'M')],
      ['turnedOff', FEATURED_REFUSAL_TEXT.turnedOff],
      ['buildChanged', FEATURED_REFUSAL_TEXT.buildChanged('<login>', '<slug>')],
      ['pinsChanged', FEATURED_REFUSAL_TEXT.pinsChanged('<login>', '<slug>')],
      ['notServed', FEATURED_REFUSAL_TEXT.notServed('not-allowed')],
      ['FEATURED_WRITE_WARNING', FEATURED_WRITE_WARNING],
    ];
    for (const [k, v] of Object.entries(FEATURED_TEXT)) {
      if (typeof v === 'string') want.push([k, v]);
      else if (k === 'homepageHelp') want.push([k, call(v, '<login>', D)]);
      else if (k === 'optOutConfirm') want.push([`${k}(1)`, call(v, 1, D)], [`${k}(N)`, call(v, 'N', D)]);
      else if (k === 'adminPinned') want.push([k, call(v, 'N', D)]);
      else want.push([k, call(v, D)]);
    }
    const missing = want.filter(([, t]) => !section.includes(t)).map(([k, t]) => `${k}: ${t}`);
    expect(missing).toEqual([]);
  });

  it('the FEATURED_STATE_TEXT table is the constant, row for row', () => {
    const at = section.indexOf('| state | `FEATURED_STATE_TEXT` |');
    expect(at).toBeGreaterThan(-1);
    const rows = [...spec.slice(spec.indexOf('| state | `FEATURED_STATE_TEXT` |')).matchAll(/^\| `([a-z-]+)` \| (.+) \|$/gm)];
    const table: [string, string][] = [];
    for (const m of rows) {
      if (table.length === Object.keys(FEATURED_STATE_TEXT).length) break;
      table.push([m[1], m[2]]);
    }
    expect(table).toEqual(Object.entries(FEATURED_STATE_TEXT));
  });
});

describe("(brands, spec §13.18) artistNameProblem with a brand's reserved names", () => {
  const T = ARTIST_NAME_PROBLEM_TEXT;
  const reserved = ['sample', 'sample-studio'];
  it.each(['Sample', 'SAMPLE Studio', 'The Sample Team', 'SampleStudio', 'S\u00e1mple'])('%s is the brand', (name) => {
    expect(artistNameProblem(name, reserved)).toBe(T.brand);
    expect(artistNameProblem(name)).toBeNull();
  });
  it.each(['Sampler', 'Studio Ghost', 'Exsample'])('%s is not', (name) => {
    expect(artistNameProblem(name, reserved)).toBeNull();
  });
  it('halugraph stays reserved on every site; with a brand the reason does not name it', () => {
    expect(artistNameProblem('halugraph', reserved)).toBe(T.brand);
  });
});
