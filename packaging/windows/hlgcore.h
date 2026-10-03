/*
 * hlgcore.h — the portable parts of halugraph.exe (spec §14.3), header-only so that `launcher.c` stays one
 * translation unit (the build command of spec §14.9 names launcher.c and launcher.rc only) and so that
 * `coretest.c` can compile the very same code natively for the tests on Linux (packaging/windows/core.test.ts).
 *
 * No Windows header, no I/O: UTF-8 bytes for JSON, UTF-16 code units (`hlg_u16`) for PATH values and command lines,
 * so that a PATH holding an unpaired surrogate survives an edit unit for unit.
 *
 *   - install.json for NSIS (`--install-json … set|get`): `hlg_install_json_set` keeps every other key and its value
 *     byte for byte and writes Node's format (JSON.stringify(v, null, 2) + LF); `hlg_install_json_get` answers one
 *     value as UTF-16 for NSIS's FileReadUTF16LE.
 *   - PATH entries (`--path add|remove`): `hlg_path_add`, `hlg_path_remove` — entries compared ignoring case (the
 *     caller's comparator) and a trailing `\`; everything else kept unit for unit.
 *   - `hlg_quote_arg`: one argument for CreateProcessW's command line (the MSVC / CommandLineToArgvW rules).
 *   - `hlg_version_text`, `hlg_version_major`, `hlg_release_name_ok`, `hlg_path_split_next`.
 */
#ifndef HLG_CORE_H
#define HLG_CORE_H

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef uint16_t hlg_u16;

/* ------------------------------------------------------------------------------------------------ buffers */

/** A growable byte buffer; `oom` is set once an allocation failed (then every later write is dropped). */
typedef struct {
  unsigned char *p;
  size_t n, cap;
  int oom;
} hlg_buf;

static inline int hlg_buf_reserve(hlg_buf *b, size_t extra) {
  size_t cap;
  unsigned char *p;
  if (b->oom) return 0;
  if (extra > ((size_t)-1) / 4 - b->n) { b->oom = 1; return 0; }
  if (b->n + extra <= b->cap) return 1;
  cap = b->cap ? b->cap : 64;
  while (cap < b->n + extra) cap *= 2;
  p = (unsigned char *)realloc(b->p, cap);
  if (!p) { b->oom = 1; return 0; }
  b->p = p;
  b->cap = cap;
  return 1;
}
static inline void hlg_buf_put(hlg_buf *b, const void *s, size_t n) {
  if (n && hlg_buf_reserve(b, n)) { memcpy(b->p + b->n, s, n); b->n += n; }
}
static inline void hlg_buf_putc(hlg_buf *b, unsigned char c) { hlg_buf_put(b, &c, 1); }
static inline void hlg_buf_puts(hlg_buf *b, const char *s) { hlg_buf_put(b, s, strlen(s)); }
static inline void hlg_buf_free(hlg_buf *b) { free(b->p); b->p = NULL; b->n = b->cap = 0; b->oom = 0; }

/** A growable UTF-16 buffer (code units). */
typedef struct {
  hlg_u16 *p;
  size_t n, cap;
  int oom;
} hlg_wbuf;

static inline int hlg_wbuf_reserve(hlg_wbuf *b, size_t extra) {
  size_t cap;
  hlg_u16 *p;
  if (b->oom) return 0;
  if (extra > ((size_t)-1) / 8 - b->n) { b->oom = 1; return 0; }
  if (b->n + extra <= b->cap) return 1;
  cap = b->cap ? b->cap : 64;
  while (cap < b->n + extra) cap *= 2;
  p = (hlg_u16 *)realloc(b->p, cap * sizeof(hlg_u16));
  if (!p) { b->oom = 1; return 0; }
  b->p = p;
  b->cap = cap;
  return 1;
}
static inline void hlg_wbuf_put(hlg_wbuf *b, const hlg_u16 *s, size_t n) {
  if (n && hlg_wbuf_reserve(b, n)) { memcpy(b->p + b->n, s, n * sizeof(hlg_u16)); b->n += n; }
}
static inline void hlg_wbuf_putc(hlg_wbuf *b, hlg_u16 c) { hlg_wbuf_put(b, &c, 1); }
/** Appends an ASCII string. */
static inline void hlg_wbuf_puta(hlg_wbuf *b, const char *s) {
  while (*s) hlg_wbuf_putc(b, (hlg_u16)(unsigned char)*s++);
}
/** Keeps room for a terminating 0 after the units (the buffer can then be passed as a C wide string). */
static inline int hlg_wbuf_terminate(hlg_wbuf *b) {
  if (!hlg_wbuf_reserve(b, 1)) return 0;
  b->p[b->n] = 0;
  return 1;
}
static inline void hlg_wbuf_free(hlg_wbuf *b) { free(b->p); b->p = NULL; b->n = b->cap = 0; b->oom = 0; }

/* ------------------------------------------------------------------------------------------------ UTF-8 ↔ UTF-16 */

/** Appends code point `cp` (≤ 0x10FFFF; a surrogate value is written as that one unit) as UTF-16. */
static inline void hlg_put_cp16(hlg_wbuf *out, uint32_t cp) {
  if (cp >= 0x10000) {
    cp -= 0x10000;
    hlg_wbuf_putc(out, (hlg_u16)(0xD800 + (cp >> 10)));
    hlg_wbuf_putc(out, (hlg_u16)(0xDC00 + (cp & 0x3FF)));
  } else {
    hlg_wbuf_putc(out, (hlg_u16)cp);
  }
}

/**
 * Decodes one UTF-8 sequence at s[*i] (i < n) and advances *i. A malformed sequence gives U+FFFD and advances by its
 * maximal valid prefix (at least one byte) — the WHATWG decoder's rule, which Node's TextDecoder and
 * fs.readFile(…, 'utf8') follow.
 */
static inline uint32_t hlg_utf8_next(const unsigned char *s, size_t n, size_t *i) {
  unsigned char c = s[*i];
  uint32_t cp;
  size_t need, k;
  unsigned char lo = 0x80, hi = 0xBF;
  if (c < 0x80) { (*i)++; return c; }
  if (c >= 0xC2 && c <= 0xDF) { need = 1; cp = c & 0x1F; }
  else if (c >= 0xE0 && c <= 0xEF) {
    need = 2; cp = c & 0x0F;
    if (c == 0xE0) lo = 0xA0;
    if (c == 0xED) hi = 0x9F;
  } else if (c >= 0xF0 && c <= 0xF4) {
    need = 3; cp = c & 0x07;
    if (c == 0xF0) lo = 0x90;
    if (c == 0xF4) hi = 0x8F;
  } else { (*i)++; return 0xFFFD; }
  (*i)++;
  for (k = 0; k < need; k++) {
    unsigned char d;
    if (*i >= n) return 0xFFFD;
    d = s[*i];
    if (d < lo || d > hi) return 0xFFFD;
    lo = 0x80; hi = 0xBF;
    cp = (cp << 6) | (d & 0x3F);
    (*i)++;
  }
  return cp;
}

/** Appends the UTF-8 bytes s[0..n) as UTF-16 (malformed sequences as U+FFFD). */
static inline void hlg_utf8_to16(hlg_wbuf *out, const unsigned char *s, size_t n) {
  size_t i = 0;
  while (i < n) hlg_put_cp16(out, hlg_utf8_next(s, n, &i));
}

/* ------------------------------------------------------------------------------------------------ JSON */

#define HLG_JSON_MAX_DEPTH 256
/** NSIS's strings hold 1024 characters with the terminating 0 (NSIS_MAX_STRLEN): a `get` answer is at most this. */
#define HLG_NSIS_MAX_CHARS 1023

typedef struct {
  const unsigned char *s;
  size_t n, i;
} hlg_jp;

static inline void hlg_jws(hlg_jp *p) {
  while (p->i < p->n) {
    unsigned char c = p->s[p->i];
    if (c != ' ' && c != '\t' && c != '\n' && c != '\r') break;
    p->i++;
  }
}

static inline int hlg_is_hex(unsigned char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'); }
static inline unsigned hlg_hex_val(unsigned char c) { return c <= '9' ? (unsigned)(c - '0') : (unsigned)((c | 0x20) - 'a' + 10); }

/** A JSON string at p->i (which is `"`): 1 and p->i after the closing quote, or 0. Raw bytes ≥ 0x20 pass. */
static inline int hlg_jstring(hlg_jp *p) {
  if (p->i >= p->n || p->s[p->i] != '"') return 0;
  p->i++;
  while (p->i < p->n) {
    unsigned char c = p->s[p->i];
    if (c == '"') { p->i++; return 1; }
    if (c < 0x20) return 0;
    if (c == '\\') {
      unsigned char e;
      p->i++;
      if (p->i >= p->n) return 0;
      e = p->s[p->i];
      if (e == 'u') {
        int k;
        for (k = 1; k <= 4; k++) if (p->i + k >= p->n || !hlg_is_hex(p->s[p->i + k])) return 0;
        p->i += 5;
      } else if (e == '"' || e == '\\' || e == '/' || e == 'b' || e == 'f' || e == 'n' || e == 'r' || e == 't') {
        p->i++;
      } else {
        return 0;
      }
    } else {
      p->i++;
    }
  }
  return 0;
}

static inline int hlg_jdigits(hlg_jp *p) {
  size_t start = p->i;
  while (p->i < p->n && p->s[p->i] >= '0' && p->s[p->i] <= '9') p->i++;
  return p->i > start;
}

/** A JSON number (RFC 8259 grammar). */
static inline int hlg_jnumber(hlg_jp *p) {
  if (p->i < p->n && p->s[p->i] == '-') p->i++;
  if (p->i >= p->n) return 0;
  if (p->s[p->i] == '0') p->i++;
  else if (p->s[p->i] >= '1' && p->s[p->i] <= '9') hlg_jdigits(p);
  else return 0;
  if (p->i < p->n && p->s[p->i] == '.') { p->i++; if (!hlg_jdigits(p)) return 0; }
  if (p->i < p->n && (p->s[p->i] == 'e' || p->s[p->i] == 'E')) {
    p->i++;
    if (p->i < p->n && (p->s[p->i] == '+' || p->s[p->i] == '-')) p->i++;
    if (!hlg_jdigits(p)) return 0;
  }
  return 1;
}

static inline int hlg_jliteral(hlg_jp *p, const char *lit) {
  size_t k = strlen(lit);
  if (p->n - p->i < k || memcmp(p->s + p->i, lit, k) != 0) return 0;
  p->i += k;
  return 1;
}

/** Any JSON value at p->i (no surrounding whitespace), nested at most HLG_JSON_MAX_DEPTH deep. */
static inline int hlg_jvalue(hlg_jp *p, int depth) {
  unsigned char c;
  if (p->i >= p->n) return 0;
  c = p->s[p->i];
  if (c == '"') return hlg_jstring(p);
  if (c == '-' || (c >= '0' && c <= '9')) return hlg_jnumber(p);
  if (c == 't') return hlg_jliteral(p, "true");
  if (c == 'f') return hlg_jliteral(p, "false");
  if (c == 'n') return hlg_jliteral(p, "null");
  if (c != '{' && c != '[') return 0;
  if (depth >= HLG_JSON_MAX_DEPTH) return 0;
  p->i++;
  hlg_jws(p);
  if (p->i < p->n && p->s[p->i] == (c == '{' ? '}' : ']')) { p->i++; return 1; }
  for (;;) {
    if (c == '{') {
      if (!hlg_jstring(p)) return 0;
      hlg_jws(p);
      if (p->i >= p->n || p->s[p->i] != ':') return 0;
      p->i++;
      hlg_jws(p);
    }
    if (!hlg_jvalue(p, depth + 1)) return 0;
    hlg_jws(p);
    if (p->i >= p->n) return 0;
    if (p->s[p->i] == ',') { p->i++; hlg_jws(p); continue; }
    if (p->s[p->i] == (c == '{' ? '}' : ']')) { p->i++; return 1; }
    return 0;
  }
}

/** One member of the top-level object: the raw key [ks, ke) with its quotes and the raw value [vs, ve). */
typedef struct {
  size_t ks, ke, vs, ve;
} hlg_member;

typedef struct {
  hlg_member *m;
  size_t n, cap;
} hlg_members;

static inline void hlg_members_free(hlg_members *ms) { free(ms->m); ms->m = NULL; ms->n = ms->cap = 0; }

#define HLG_JSON_OK 0
#define HLG_JSON_NOT_JSON 1
#define HLG_JSON_NOT_OBJECT 2
#define HLG_JSON_NO_MEMORY 3

/** `s` with a UTF-8 byte order mark skipped: the offset of the text. */
static inline size_t hlg_skip_bom(const unsigned char *s, size_t n) {
  return n >= 3 && s[0] == 0xEF && s[1] == 0xBB && s[2] == 0xBF ? 3 : 0;
}

/**
 * The members of a JSON text whose top-level value is an object (a byte order mark skipped). HLG_JSON_OK, or
 * HLG_JSON_NOT_JSON (anything JSON.parse refuses, or nested deeper than HLG_JSON_MAX_DEPTH), HLG_JSON_NOT_OBJECT,
 * HLG_JSON_NO_MEMORY.
 */
static inline int hlg_json_members(const unsigned char *s, size_t n, hlg_members *out) {
  hlg_jp p;
  size_t check;
  p.s = s; p.n = n; p.i = hlg_skip_bom(s, n);
  out->m = NULL; out->n = out->cap = 0;
  hlg_jws(&p);
  /* validate the whole text first: anything JSON.parse refuses is "not JSON", whatever its top level is */
  check = p.i;
  if (!hlg_jvalue(&p, 0)) return HLG_JSON_NOT_JSON;
  hlg_jws(&p);
  if (p.i != p.n) return HLG_JSON_NOT_JSON;
  p.i = check;
  if (p.s[p.i] != '{') return HLG_JSON_NOT_OBJECT;
  p.i++;
  hlg_jws(&p);
  if (p.s[p.i] == '}') return HLG_JSON_OK;
  for (;;) {
    hlg_member m;
    m.ks = p.i;
    hlg_jstring(&p);
    m.ke = p.i;
    hlg_jws(&p);
    p.i++; /* ':' */
    hlg_jws(&p);
    m.vs = p.i;
    hlg_jvalue(&p, 1);
    m.ve = p.i;
    if (out->n == out->cap) {
      size_t cap = out->cap ? out->cap * 2 : 16;
      hlg_member *nm = (hlg_member *)realloc(out->m, cap * sizeof(hlg_member));
      if (!nm) { hlg_members_free(out); return HLG_JSON_NO_MEMORY; }
      out->m = nm;
      out->cap = cap;
    }
    out->m[out->n++] = m;
    hlg_jws(&p);
    if (p.s[p.i] == ',') { p.i++; hlg_jws(&p); continue; }
    return HLG_JSON_OK; /* '}' — validated above */
  }
}

/** Decodes the raw JSON string s[a..b) (with its quotes, already validated) into UTF-16 units, as JSON.parse does. */
static inline void hlg_json_decode16(const unsigned char *s, size_t a, size_t b, hlg_wbuf *out) {
  size_t i = a + 1, end = b - 1;
  while (i < end) {
    unsigned char c = s[i];
    if (c != '\\') {
      size_t j = i;
      /* a run of raw bytes up to the next escape: decoded as UTF-8 together (a sequence never spans an escape) */
      while (j < end && s[j] != '\\') j++;
      hlg_utf8_to16(out, s + i, j - i);
      i = j;
      continue;
    }
    c = s[i + 1];
    i += 2;
    switch (c) {
      case 'b': hlg_wbuf_putc(out, 0x08); break;
      case 'f': hlg_wbuf_putc(out, 0x0C); break;
      case 'n': hlg_wbuf_putc(out, 0x0A); break;
      case 'r': hlg_wbuf_putc(out, 0x0D); break;
      case 't': hlg_wbuf_putc(out, 0x09); break;
      case 'u':
        hlg_wbuf_putc(out, (hlg_u16)((hlg_hex_val(s[i]) << 12) | (hlg_hex_val(s[i + 1]) << 8) | (hlg_hex_val(s[i + 2]) << 4) | hlg_hex_val(s[i + 3])));
        i += 4;
        break;
      default: hlg_wbuf_putc(out, c); break; /* " \ / */
    }
  }
}

/** Appends `s` (UTF-8, from a UTF-16 argument) as a JSON string the way JSON.stringify writes it. */
static inline void hlg_json_encode(hlg_buf *out, const char *s) {
  static const char hex[] = "0123456789abcdef";
  const unsigned char *u = (const unsigned char *)s;
  hlg_buf_putc(out, '"');
  for (; *u; u++) {
    unsigned char c = *u;
    if (c == '"') hlg_buf_puts(out, "\\\"");
    else if (c == '\\') hlg_buf_puts(out, "\\\\");
    else if (c == '\b') hlg_buf_puts(out, "\\b");
    else if (c == '\f') hlg_buf_puts(out, "\\f");
    else if (c == '\n') hlg_buf_puts(out, "\\n");
    else if (c == '\r') hlg_buf_puts(out, "\\r");
    else if (c == '\t') hlg_buf_puts(out, "\\t");
    else if (c < 0x20) {
      char e[6] = {'\\', 'u', '0', '0', hex[c >> 4], hex[c & 15]};
      hlg_buf_put(out, e, 6);
    } else hlg_buf_putc(out, c);
  }
  hlg_buf_putc(out, '"');
}

/** Whether the raw key s[ks..ke) decodes to the same UTF-16 text as `key` (UTF-8). */
static inline int hlg_json_key_is(const unsigned char *s, size_t ks, size_t ke, const char *key, int *oom) {
  hlg_wbuf a = {0}, b = {0};
  int same;
  hlg_json_decode16(s, ks, ke, &a);
  hlg_utf8_to16(&b, (const unsigned char *)key, strlen(key));
  if (a.oom || b.oom) *oom = 1;
  same = !a.oom && !b.oom && a.n == b.n && (a.n == 0 || memcmp(a.p, b.p, a.n * sizeof(hlg_u16)) == 0);
  hlg_wbuf_free(&a);
  hlg_wbuf_free(&b);
  return same;
}

/** `true` / `false` keys and the integer key of install.json (spec §14.3 `--install-json … set`). */
static inline int hlg_json_key_kind(const char *key) {
  if (strcmp(key, "autoUpdate") == 0 || strcmp(key, "desktopIcon") == 0) return 1; /* boolean */
  if (strcmp(key, "schema") == 0) return 2;                                       /* integer */
  return 0;                                                                       /* string */
}

/** A decimal integer: -?(0|[1-9][0-9]*), at most 15 digits (an exact double). */
static inline int hlg_is_decimal_integer(const char *v) {
  size_t k = 0, digits;
  if (v[k] == '-') k++;
  if (v[k] < '0' || v[k] > '9') return 0;
  if (v[k] == '0' && v[k + 1] != 0) return 0;
  digits = strlen(v + k);
  if (digits > 15) return 0;
  for (; v[k]; k++) if (v[k] < '0' || v[k] > '9') return 0;
  return 1;
}

/** A known-length piece of text: into the input, or owned (to free). */
typedef struct {
  const unsigned char *p;
  size_t n;
  unsigned char *own;
} hlg_piece;

#define HLG_SET_OK 0
#define HLG_SET_FAILED 2

/**
 * `--install-json <file> set <key> <value> …` (spec §14.3): `in` is the file's bytes (`missing`: no file, read as
 * `{}`), `kv` the 2·count UTF-8 arguments. Each key is set — `true` / `false` for autoUpdate and desktopIcon, a decimal
 * integer for schema, a JSON string for every other key — at every place it occurs (JSON.parse reads the last);
 * a new key goes to the end, in argument order. Every other member keeps its raw key and value byte for byte. The
 * output is Node's format: `{`, LF, each member as two spaces, the raw key, `: `, the raw value, `,` between, LF,
 * `}`, LF (`{}` + LF when empty) — so a file Node wrote comes back as Node would write it.
 * HLG_SET_OK with `out` filled, or HLG_SET_FAILED with `*why` (not JSON, not an object, a bad value, out of memory).
 */
static inline int hlg_install_json_set(const unsigned char *in, size_t n, int missing, int count, char *const *kv, hlg_buf *out, const char **why) {
  hlg_members ms = {0};
  hlg_piece *keys = NULL, *vals = NULL;
  size_t total = 0, k;
  int a, rc = HLG_SET_FAILED, oom = 0;
  if (count <= 0) { *why = "nothing to set"; return HLG_SET_FAILED; }
  for (a = 0; a < count; a++) {
    const char *key = kv[2 * a], *val = kv[2 * a + 1];
    int kind = hlg_json_key_kind(key);
    if (key[0] == 0) { *why = "an empty key"; return HLG_SET_FAILED; }
    if (kind == 1 && strcmp(val, "true") != 0 && strcmp(val, "false") != 0) { *why = "autoUpdate and desktopIcon take true or false"; return HLG_SET_FAILED; }
    if (kind == 2 && !hlg_is_decimal_integer(val)) { *why = "schema takes a decimal integer"; return HLG_SET_FAILED; }
  }
  if (!missing) {
    int r = hlg_json_members(in, n, &ms);
    if (r == HLG_JSON_NOT_JSON) { *why = "the file is not JSON"; return HLG_SET_FAILED; }
    if (r == HLG_JSON_NOT_OBJECT) { *why = "the file is not a JSON object"; return HLG_SET_FAILED; }
    if (r != HLG_JSON_OK) { *why = "out of memory"; return HLG_SET_FAILED; }
  }
  keys = (hlg_piece *)calloc(ms.n + (size_t)count + 1, sizeof(hlg_piece));
  vals = (hlg_piece *)calloc(ms.n + (size_t)count + 1, sizeof(hlg_piece));
  if (!keys || !vals) { *why = "out of memory"; goto done; }
  for (k = 0; k < ms.n; k++) {
    keys[k].p = in + ms.m[k].ks; keys[k].n = ms.m[k].ke - ms.m[k].ks;
    vals[k].p = in + ms.m[k].vs; vals[k].n = ms.m[k].ve - ms.m[k].vs;
  }
  total = ms.n;
  for (a = 0; a < count; a++) {
    const char *key = kv[2 * a], *val = kv[2 * a + 1];
    hlg_buf v = {0};
    int found = 0;
    if (hlg_json_key_kind(key) == 0) hlg_json_encode(&v, val);
    else hlg_buf_puts(&v, val);
    if (v.oom) { hlg_buf_free(&v); oom = 1; break; }
    for (k = 0; k < total; k++) {
      int same;
      if (keys[k].own) {
        hlg_buf e = {0};
        hlg_json_encode(&e, key);
        same = !e.oom && e.n == keys[k].n && memcmp(e.p, keys[k].p, e.n) == 0;
        if (e.oom) oom = 1;
        hlg_buf_free(&e);
      } else {
        same = hlg_json_key_is(keys[k].p - 0, 0, keys[k].n, key, &oom);
      }
      if (!same) continue;
      found = 1;
      free(vals[k].own);
      vals[k].own = (unsigned char *)malloc(v.n ? v.n : 1);
      if (!vals[k].own) { oom = 1; break; }
      memcpy(vals[k].own, v.p, v.n);
      vals[k].p = vals[k].own;
      vals[k].n = v.n;
    }
    if (!found && !oom) {
      hlg_buf e = {0};
      hlg_json_encode(&e, key);
      if (e.oom) { oom = 1; hlg_buf_free(&e); hlg_buf_free(&v); break; }
      keys[total].own = e.p; keys[total].p = e.p; keys[total].n = e.n;
      vals[total].own = v.p; vals[total].p = v.p; vals[total].n = v.n;
      total++;
      continue; /* v's bytes now belong to vals[total - 1] */
    }
    hlg_buf_free(&v);
    if (oom) break;
  }
  if (oom) { *why = "out of memory"; goto done; }
  out->n = 0;
  if (total == 0) {
    hlg_buf_puts(out, "{}\n");
  } else {
    hlg_buf_puts(out, "{\n");
    for (k = 0; k < total; k++) {
      hlg_buf_puts(out, "  ");
      hlg_buf_put(out, keys[k].p, keys[k].n);
      hlg_buf_puts(out, ": ");
      hlg_buf_put(out, vals[k].p, vals[k].n);
      hlg_buf_puts(out, k + 1 < total ? ",\n" : "\n");
    }
    hlg_buf_puts(out, "}\n");
  }
  if (out->oom) { *why = "out of memory"; goto done; }
  rc = HLG_SET_OK;
done:
  if (keys) for (k = 0; k < total; k++) free(keys[k].own);
  if (vals) for (k = 0; k < total; k++) free(vals[k].own);
  free(keys);
  free(vals);
  hlg_members_free(&ms);
  return rc;
}

#define HLG_GET_OK 0
#define HLG_GET_NO_KEY 1
#define HLG_GET_FAILED 2

/**
 * `--install-json <file> get <key> <out>` (spec §14.3): the value of `key` (its last occurrence, as JSON.parse reads
 * it) as UTF-16 units in `out` — a string as it stands, true / false / a number as its text. HLG_GET_NO_KEY when the
 * key is absent or the file is `missing`. HLG_GET_FAILED with `*why`: not JSON, not an object, the value null, an
 * object or an array, longer than HLG_NSIS_MAX_CHARS, or holding a control character (U+0000–U+001F: NSIS's
 * FileReadUTF16LE would stop at a 0 or a line break and hand on a shorter path).
 */
static inline int hlg_install_json_get(const unsigned char *in, size_t n, int missing, const char *key, hlg_wbuf *out, const char **why) {
  hlg_members ms = {0};
  size_t k, found = (size_t)-1;
  int r, oom = 0;
  out->n = 0;
  if (missing) return HLG_GET_NO_KEY;
  r = hlg_json_members(in, n, &ms);
  if (r == HLG_JSON_NOT_JSON) { *why = "the file is not JSON"; return HLG_GET_FAILED; }
  if (r == HLG_JSON_NOT_OBJECT) { *why = "the file is not a JSON object"; return HLG_GET_FAILED; }
  if (r != HLG_JSON_OK) { *why = "out of memory"; return HLG_GET_FAILED; }
  for (k = 0; k < ms.n; k++) if (hlg_json_key_is(in, ms.m[k].ks, ms.m[k].ke, key, &oom)) found = k;
  if (oom) { hlg_members_free(&ms); *why = "out of memory"; return HLG_GET_FAILED; }
  if (found == (size_t)-1) { hlg_members_free(&ms); return HLG_GET_NO_KEY; }
  {
    const hlg_member *m = &ms.m[found];
    unsigned char c = in[m->vs];
    if (c == '"') hlg_json_decode16(in, m->vs, m->ve, out);
    else if (c == 't' || c == 'f' || c == '-' || (c >= '0' && c <= '9')) {
      size_t j;
      for (j = m->vs; j < m->ve; j++) hlg_wbuf_putc(out, in[j]);
    } else {
      hlg_members_free(&ms);
      *why = c == 'n' ? "the value is null" : "the value is an object or an array";
      return HLG_GET_FAILED;
    }
  }
  hlg_members_free(&ms);
  if (out->oom) { *why = "out of memory"; return HLG_GET_FAILED; }
  if (out->n > HLG_NSIS_MAX_CHARS) { *why = "the value is longer than 1023 characters"; return HLG_GET_FAILED; }
  for (k = 0; k < out->n; k++) {
    if (out->p[k] < 0x20) { *why = "the value holds a control character"; return HLG_GET_FAILED; }
  }
  return HLG_GET_OK;
}

/* ------------------------------------------------------------------------------------------------ PATH entries */

/** Compares two UTF-16 strings ignoring letter case. Windows passes CompareStringOrdinal; the tests an ASCII fold. */
typedef int (*hlg_eqi_fn)(const hlg_u16 *a, size_t an, const hlg_u16 *b, size_t bn);

static inline int hlg_eqi_ascii(const hlg_u16 *a, size_t an, const hlg_u16 *b, size_t bn) {
  size_t k;
  if (an != bn) return 0;
  for (k = 0; k < an; k++) {
    hlg_u16 x = a[k], y = b[k];
    if (x >= 'a' && x <= 'z') x = (hlg_u16)(x - 32);
    if (y >= 'a' && y <= 'z') y = (hlg_u16)(y - 32);
    if (x != y) return 0;
  }
  return 1;
}

/**
 * The next `;`-separated entry of v[0..n) from *at: its start and length; *at moves past the `;`. Returns 0 after the
 * last entry. Entries may be empty (`a;;b`, a trailing `;`).
 */
static inline int hlg_path_split_next(const hlg_u16 *v, size_t n, size_t *at, size_t *start, size_t *len) {
  size_t i = *at;
  if (i > n) return 0;
  *start = i;
  while (i < n && v[i] != ';') i++;
  *len = i - *start;
  *at = i + 1;
  return 1;
}

/** An entry as it is compared: surrounding double quotes removed, then trailing `\` and `/` removed. */
static inline void hlg_path_entry_core(const hlg_u16 *e, size_t n, const hlg_u16 **out, size_t *on) {
  if (n >= 2 && e[0] == '"' && e[n - 1] == '"') { e++; n -= 2; }
  while (n > 0 && (e[n - 1] == '\\' || e[n - 1] == '/')) n--;
  *out = e;
  *on = n;
}

static inline int hlg_path_entry_eq(const hlg_u16 *a, size_t an, const hlg_u16 *b, size_t bn, hlg_eqi_fn eqi) {
  const hlg_u16 *ca, *cb;
  size_t can, cbn;
  hlg_path_entry_core(a, an, &ca, &can);
  hlg_path_entry_core(b, bn, &cb, &cbn);
  if (can == 0 || cbn == 0) return 0;
  return eqi(ca, can, cb, cbn);
}

#define HLG_PATH_UNCHANGED 0
#define HLG_PATH_CHANGED 1
#define HLG_PATH_FAILED (-1)

/**
 * `--path add <dir>` on the raw value v[0..n): when no entry equals `dir` (ignoring case, surrounding quotes and a
 * trailing `\`), `out` = v + `;` + dir (just dir when v is empty; also after a trailing `;`, so that `--path remove`
 * gives back exactly the value before) and HLG_PATH_CHANGED; otherwise HLG_PATH_UNCHANGED. HLG_PATH_FAILED for an
 * empty `dir` or out of memory.
 */
static inline int hlg_path_add(const hlg_u16 *v, size_t n, const hlg_u16 *dir, size_t dn, hlg_eqi_fn eqi, hlg_wbuf *out) {
  size_t at = 0, s, l;
  const hlg_u16 *cd;
  size_t cdn;
  hlg_path_entry_core(dir, dn, &cd, &cdn);
  if (cdn == 0) return HLG_PATH_FAILED;
  while (hlg_path_split_next(v, n, &at, &s, &l)) {
    if (hlg_path_entry_eq(v + s, l, dir, dn, eqi)) return HLG_PATH_UNCHANGED;
  }
  out->n = 0;
  hlg_wbuf_put(out, v, n);
  if (n > 0) hlg_wbuf_putc(out, ';');
  hlg_wbuf_put(out, dir, dn);
  return out->oom ? HLG_PATH_FAILED : HLG_PATH_CHANGED;
}

/**
 * `--path remove <dir>`: every entry equal to `dir` (as `hlg_path_add` compares) removed with one `;`; all other
 * entries — empty ones included — and their order kept unit for unit. HLG_PATH_CHANGED with `out`, or
 * HLG_PATH_UNCHANGED when there was none; HLG_PATH_FAILED for an empty `dir` or out of memory.
 */
static inline int hlg_path_remove(const hlg_u16 *v, size_t n, const hlg_u16 *dir, size_t dn, hlg_eqi_fn eqi, hlg_wbuf *out) {
  size_t at = 0, s, l;
  int removed = 0, first = 1;
  const hlg_u16 *cd;
  size_t cdn;
  hlg_path_entry_core(dir, dn, &cd, &cdn);
  if (cdn == 0) return HLG_PATH_FAILED;
  out->n = 0;
  while (hlg_path_split_next(v, n, &at, &s, &l)) {
    if (hlg_path_entry_eq(v + s, l, dir, dn, eqi)) { removed = 1; continue; }
    if (!first) hlg_wbuf_putc(out, ';');
    hlg_wbuf_put(out, v + s, l);
    first = 0;
  }
  if (out->oom) return HLG_PATH_FAILED;
  return removed ? HLG_PATH_CHANGED : HLG_PATH_UNCHANGED;
}

/* ------------------------------------------------------------------------------------------------ command lines */

/**
 * Appends `a` as one argument of a CreateProcessW command line, so that the MSVC runtime (and CommandLineToArgvW,
 * and Node's argv) read it back exactly: as it is when it is not empty and holds no space, tab, LF, VT or `"`;
 * otherwise in double quotes, with each `"` written `\"` and every run of `\` before a `"` or the closing quote
 * doubled.
 */
static inline void hlg_quote_arg(hlg_wbuf *out, const hlg_u16 *a, size_t n) {
  size_t k, bs;
  int plain = n > 0;
  for (k = 0; k < n && plain; k++) {
    if (a[k] == ' ' || a[k] == '\t' || a[k] == '\n' || a[k] == '\v' || a[k] == '"') plain = 0;
  }
  if (plain) { hlg_wbuf_put(out, a, n); return; }
  hlg_wbuf_putc(out, '"');
  for (k = 0;; k++) {
    bs = 0;
    while (k < n && a[k] == '\\') { bs++; k++; }
    if (k == n) {
      size_t j;
      for (j = 0; j < 2 * bs; j++) hlg_wbuf_putc(out, '\\');
      break;
    }
    if (a[k] == '"') {
      size_t j;
      for (j = 0; j < 2 * bs + 1; j++) hlg_wbuf_putc(out, '\\');
      hlg_wbuf_putc(out, '"');
    } else {
      size_t j;
      for (j = 0; j < bs; j++) hlg_wbuf_putc(out, '\\');
      hlg_wbuf_putc(out, a[k]);
    }
  }
  hlg_wbuf_putc(out, '"');
}

/* ------------------------------------------------------------------------------------------------ small rules */

/**
 * The first version in a program's answer: a run of digits with `.`-separated digit groups (`v22.20.0` → `22.20.0`,
 * `git version 2.44.0.windows.1` → `2.44.0`, `Python 3.12.3` → `3.12.3`). Writes at most cap−1 bytes and a 0;
 * returns the length, 0 when there is none (or it does not fit).
 */
static inline size_t hlg_version_text(const char *s, size_t n, char *out, size_t cap) {
  size_t i = 0, j;
  while (i < n && !(s[i] >= '0' && s[i] <= '9')) i++;
  if (i == n) { if (cap) out[0] = 0; return 0; }
  j = i;
  for (;;) {
    while (j < n && s[j] >= '0' && s[j] <= '9') j++;
    if (j + 1 < n && s[j] == '.' && s[j + 1] >= '0' && s[j + 1] <= '9') { j++; continue; }
    break;
  }
  if (j - i + 1 > cap) { if (cap) out[0] = 0; return 0; }
  memcpy(out, s + i, j - i);
  out[j - i] = 0;
  return j - i;
}

/** The major number of a version text (`22.20.0` → 22), or -1. */
static inline int hlg_version_major(const char *v) {
  int major = 0, k = 0;
  if (!(v[0] >= '0' && v[0] <= '9')) return -1;
  while (v[k] >= '0' && v[k] <= '9') {
    if (major > 100000) return -1;
    major = major * 10 + (v[k] - '0');
    k++;
  }
  return major;
}

/** A release name (RELEASE_NAME_RE of src/shared/desktop.ts): ^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$. */
static inline int hlg_release_name_ok(const char *s, size_t n) {
  size_t k;
  if (n < 1 || n > 64) return 0;
  for (k = 0; k < n; k++) {
    char c = s[k];
    int alnum = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
    if (k == 0 ? !alnum : !(alnum || c == '.' || c == '+' || c == '-')) return 0;
  }
  return 1;
}

/** `current`'s text as a release name: the bytes up to the first CR / LF, which must be the whole name. */
static inline size_t hlg_current_release(const unsigned char *s, size_t n, char *out, size_t cap) {
  size_t k = 0;
  while (k < n && s[k] != '\n' && s[k] != '\r') k++;
  if (k >= cap || !hlg_release_name_ok((const char *)s, k)) { if (cap) out[0] = 0; return 0; }
  memcpy(out, s, k);
  out[k] = 0;
  return k;
}

#endif /* HLG_CORE_H */
