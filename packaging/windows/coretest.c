/*
 * coretest.c — test-only: hlgcore.h compiled natively (packaging/windows/core.test.ts builds it with
 * `zig cc -fsanitize=undefined`), driven over stdin. One command per line, every field hex-encoded bytes ("-" =
 * none, "=" = empty); one answer line per command: `<code> <hex>`.
 *
 *   set <file|-> <key> <value> [<key> <value> …]   → hlg_install_json_set: code, the new file
 *   get <file|-> <key>                              → hlg_install_json_get: code, the value as UTF-16LE bytes
 *   padd <value16le> <dir16le>                      → hlg_path_add (ASCII fold): code (0/1/-1 as 0/1/9), the value
 *   prem <value16le> <dir16le>                      → hlg_path_remove: the same
 *   quote <arg16le> [<arg16le> …]                   → the args quoted and joined by one space, UTF-16LE
 *   ver <text>                                      → hlg_version_text: major (or -1), the text
 *   rel <text>                                      → hlg_release_name_ok: 1/0, and hlg_current_release's text
 */
#include <stdio.h>
#include "hlgcore.h"

static int hexval(int c) { return c <= '9' ? c - '0' : (c | 0x20) - 'a' + 10; }

/** Decodes a hex field into a fresh 0-terminated buffer; NULL for "-", empty for "=". */
static unsigned char *unhex(const char *h, size_t *n) {
  size_t len = strlen(h), k;
  unsigned char *out;
  if (strcmp(h, "-") == 0) { *n = 0; return NULL; }
  if (strcmp(h, "=") == 0) len = 0;
  out = (unsigned char *)malloc(len / 2 + 2);
  if (!out) exit(70);
  for (k = 0; k + 1 < len; k += 2) out[k / 2] = (unsigned char)(hexval(h[k]) * 16 + hexval(h[k + 1]));
  *n = len / 2;
  out[*n] = 0;
  out[*n + 1] = 0;
  return out;
}

static void puthex(const unsigned char *p, size_t n) {
  size_t k;
  if (n == 0) { fputs("-", stdout); return; }
  for (k = 0; k < n; k++) printf("%02x", p[k]);
}

static void put16(const hlg_u16 *p, size_t n) {
  size_t k;
  if (n == 0) { fputs("-", stdout); return; }
  for (k = 0; k < n; k++) printf("%02x%02x", p[k] & 0xFF, p[k] >> 8);
}

static hlg_u16 *to16(const unsigned char *b, size_t n, size_t *un) {
  hlg_u16 *u = (hlg_u16 *)malloc((n / 2 + 1) * sizeof(hlg_u16));
  size_t k;
  if (!u) exit(70);
  for (k = 0; k + 1 < n; k += 2) u[k / 2] = (hlg_u16)(b[k] | (b[k + 1] << 8));
  *un = n / 2;
  return u;
}

#define MAX_FIELDS 64

int main(void) {
  static char line[1 << 22];
  while (fgets(line, sizeof line, stdin)) {
    char *field[MAX_FIELDS];
    int nf = 0;
    char *t = strtok(line, " \r\n");
    while (t && nf < MAX_FIELDS) { field[nf++] = t; t = strtok(NULL, " \r\n"); }
    if (nf == 0) continue;
    if (strcmp(field[0], "set") == 0) {
      size_t n, k;
      unsigned char *in = unhex(field[1], &n);
      int count = (nf - 2) / 2;
      char **kv = (char **)calloc((size_t)(2 * count + 1), sizeof(char *));
      hlg_buf out = {0};
      const char *why = "";
      int rc;
      for (k = 0; k < (size_t)(2 * count); k++) { size_t m; kv[k] = (char *)unhex(field[2 + k], &m); if (!kv[k]) kv[k] = (char *)calloc(1, 1); }
      rc = hlg_install_json_set(in, n, in == NULL, count, kv, &out, &why);
      printf("%d ", rc);
      if (rc == 0) puthex(out.p, out.n); else puthex((const unsigned char *)why, strlen(why));
      for (k = 0; k < (size_t)(2 * count); k++) free(kv[k]);
      free(kv);
      free(in);
      hlg_buf_free(&out);
    } else if (strcmp(field[0], "get") == 0) {
      size_t n, kn;
      unsigned char *in = unhex(field[1], &n);
      unsigned char *key = unhex(field[2], &kn);
      hlg_wbuf out = {0};
      const char *why = "";
      int rc = hlg_install_json_get(in, n, in == NULL, key ? (const char *)key : "", &out, &why);
      printf("%d ", rc);
      if (rc == 0) put16(out.p, out.n); else puthex((const unsigned char *)why, strlen(why));
      free(in);
      free(key);
      hlg_wbuf_free(&out);
    } else if (strcmp(field[0], "padd") == 0 || strcmp(field[0], "prem") == 0) {
      size_t vn, dn, vun, dun;
      unsigned char *vb = unhex(field[1], &vn), *db = unhex(field[2], &dn);
      hlg_u16 *v = to16(vb ? vb : (unsigned char *)"", vn, &vun), *d = to16(db ? db : (unsigned char *)"", dn, &dun);
      hlg_wbuf out = {0};
      int rc = field[0][1] == 'a' ? hlg_path_add(v, vun, d, dun, hlg_eqi_ascii, &out) : hlg_path_remove(v, vun, d, dun, hlg_eqi_ascii, &out);
      printf("%d ", rc < 0 ? 9 : rc);
      if (rc == HLG_PATH_CHANGED) put16(out.p, out.n); else fputs("-", stdout);
      free(vb); free(db); free(v); free(d);
      hlg_wbuf_free(&out);
    } else if (strcmp(field[0], "quote") == 0) {
      hlg_wbuf out = {0};
      int k;
      for (k = 1; k < nf; k++) {
        size_t bn, un;
        unsigned char *b = unhex(field[k], &bn);
        hlg_u16 *u = to16(b ? b : (unsigned char *)"", bn, &un);
        if (k > 1) hlg_wbuf_putc(&out, ' ');
        hlg_quote_arg(&out, u, un);
        free(b); free(u);
      }
      printf("0 ");
      put16(out.p, out.n);
      hlg_wbuf_free(&out);
    } else if (strcmp(field[0], "ver") == 0) {
      size_t n;
      unsigned char *s = unhex(field[1], &n);
      char v[32];
      size_t vn = hlg_version_text(s ? (const char *)s : "", n, v, sizeof v);
      printf("%d ", vn ? hlg_version_major(v) : -1);
      puthex((const unsigned char *)v, vn);
      free(s);
    } else if (strcmp(field[0], "rel") == 0) {
      size_t n;
      unsigned char *s = unhex(field[1], &n);
      char r[80];
      size_t rn = hlg_current_release(s ? s : (const unsigned char *)"", n, r, sizeof r);
      printf("%d ", hlg_release_name_ok(s ? (const char *)s : "", n));
      puthex((const unsigned char *)r, rn);
      free(s);
    } else {
      printf("99 -");
    }
    putchar('\n');
    fflush(stdout);
  }
  return 0;
}
