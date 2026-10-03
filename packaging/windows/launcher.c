/*
 * halugraph.exe — the Windows launcher and dialog helper (spec §14.3). GUI subsystem: it never opens a console.
 *
 *   halugraph.exe [args…]                                    start halugraph (`node <B>\versions\<R>\bin\halugraph.js
 *                                                            --desktop args…`, hidden, logged); 0 / 1 Node / 2 damaged
 *   --pick-folder --title <t> --start <dir>                  the folder dialog; the folder + LF on stdout; 0 / 1 / 2
 *   --confirm --title <t> --text <s> --yes <l> --no <l>      a task dialog with two buttons; 0 yes / 1 no or closed
 *   --message --title <t> --text <s> [--link <label>]        a task dialog with OK (+ a link button); 0 / 3 the link
 *   --path add|remove <dir> [--key <HKCU subkey>]            the user PATH (no length limit); 0 / 2
 *   --check-deps <file>                                      the installer's checks with the registry PATH; 0 / 2
 *   --lnk-target <file.lnk> [--out <file>]                   a shortcut's target, UTF-8 + LF (or UTF-16LE to --out); 0 / 1
 *   --install-json <file> set <key> <value> …                install.json for NSIS (unknown keys byte for byte); 0 / 2
 *   --install-json <file> get <key> <out>                    one value as UTF-16LE for FileReadUTF16LE; 0 / 1 / 2
 *   --run-node --limit <ms> --out <file> [--] <args…>        node (found as a start finds it) with args, hidden, its
 *                                                            output as UTF-16LE to <file>; node's code, 124 at the
 *                                                            limit, 125 no Node (the uninstaller's `stop --all`)
 *
 * Built (spec §14.9 step 5) with a copy of launcher.rc and launcher.manifest placed beside halugraph.ico (see
 * launcher.rc for why):
 *   zig cc -target x86_64-windows-gnu -Os -s -municode -Wl,--subsystem,windows launcher.c <tmp>/launcher.rc
 *          -lole32 -lshell32 -lcomctl32 -luuid -lversion
 * The portable parts (JSON, PATH entries, quoting) are in hlgcore.h, tested natively on Linux; the words in texts.h,
 * generated from DESKTOP_TEXT. Test-only environment: HALUGRAPH_TEST_PATH_KEY (an HKCU subkey whose `MachinePath`
 * and `Path` values stand for the registry PATH).
 */
#define COBJMACROS
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#undef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#undef NTDDI_VERSION
#define NTDDI_VERSION 0x0A000000
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <commctrl.h>

#include "hlgcore.h"
#include "texts.h"

typedef char hlg_wchar_is_utf16[sizeof(wchar_t) == sizeof(hlg_u16) ? 1 : -1];

#define PROBE_LIMIT_MS 10000
#define BTN_LINK 1003
#define EXIT_LIMIT 124
#define EXIT_NO_NODE 125

/* ================================================================================================ strings */

static size_t wlen(const wchar_t *s) { return s ? wcslen(s) : 0; }
static void wb_puts(hlg_wbuf *b, const wchar_t *s) { hlg_wbuf_put(b, (const hlg_u16 *)s, wlen(s)); }
/** The buffer as a 0-terminated wide string (NULL after an allocation failure). */
static wchar_t *wb_str(hlg_wbuf *b) { return hlg_wbuf_terminate(b) && !b->oom ? (wchar_t *)b->p : NULL; }

static wchar_t *wcat3(const wchar_t *a, const wchar_t *b, const wchar_t *c) {
  hlg_wbuf w = {0};
  wb_puts(&w, a);
  wb_puts(&w, b);
  wb_puts(&w, c);
  return wb_str(&w);
}

/** UTF-16 → UTF-8 (malloc'd, 0-terminated); *n gets the length. */
static char *to_utf8(const wchar_t *w, size_t wn, size_t *n) {
  int len = wn ? WideCharToMultiByte(CP_UTF8, 0, w, (int)wn, NULL, 0, NULL, NULL) : 0;
  char *s = (char *)malloc((size_t)len + 1);
  if (!s) return NULL;
  if (len) WideCharToMultiByte(CP_UTF8, 0, w, (int)wn, s, len, NULL, NULL);
  s[len] = 0;
  if (n) *n = (size_t)len;
  return s;
}

/** `text` with every `name` (e.g. L"<v>") replaced by `value`. */
static wchar_t *fill(const wchar_t *text, const wchar_t *name, const wchar_t *value) {
  hlg_wbuf w = {0};
  size_t nn = wcslen(name);
  const wchar_t *at;
  while ((at = wcsstr(text, name)) != NULL) {
    hlg_wbuf_put(&w, (const hlg_u16 *)text, (size_t)(at - text));
    wb_puts(&w, value);
    text = at + nn;
  }
  wb_puts(&w, text);
  return wb_str(&w);
}

static wchar_t *get_env(const wchar_t *name) {
  DWORD n = GetEnvironmentVariableW(name, NULL, 0);
  wchar_t *v;
  if (n == 0) return NULL;
  v = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
  if (!v) return NULL;
  if (GetEnvironmentVariableW(name, v, n) >= n) { free(v); return NULL; }
  return v;
}

static int is_absolute(const wchar_t *p) {
  if (!p) return 0;
  if (((p[0] >= L'A' && p[0] <= L'Z') || (p[0] >= L'a' && p[0] <= L'z')) && p[1] == L':' && (p[2] == L'\\' || p[2] == L'/')) return 1;
  return (p[0] == L'\\' || p[0] == L'/') && (p[1] == L'\\' || p[1] == L'/');
}

/** The folder part of a path (malloc'd), without the trailing separator. */
static wchar_t *dir_of(const wchar_t *p) {
  size_t n = wcslen(p);
  hlg_wbuf w = {0};
  while (n > 0 && p[n - 1] != L'\\' && p[n - 1] != L'/') n--;
  if (n > 0) n--;
  hlg_wbuf_put(&w, (const hlg_u16 *)p, n);
  return wb_str(&w);
}

static int eqi_ordinal(const hlg_u16 *a, size_t an, const hlg_u16 *b, size_t bn) {
  return CompareStringOrdinal((LPCWCH)a, (int)an, (LPCWCH)b, (int)bn, TRUE) == CSTR_EQUAL;
}

/* ================================================================================================ output */

static void write_handle(HANDLE h, const void *p, size_t n) {
  DWORD w;
  const char *c = (const char *)p;
  if (h == NULL || h == INVALID_HANDLE_VALUE) return;
  while (n > 0) {
    if (!WriteFile(h, c, n > 0x10000000 ? 0x10000000 : (DWORD)n, &w, NULL) || w == 0) return;
    c += w;
    n -= w;
  }
}

/** One line (UTF-8 + LF) on stdout or stderr. */
static void say(DWORD which, const wchar_t *text) {
  size_t n;
  char *s = to_utf8(text, wcslen(text), &n);
  HANDLE h = GetStdHandle(which);
  if (!s) return;
  write_handle(h, s, n);
  write_handle(h, "\n", 1);
  free(s);
}
static void fail_line(const wchar_t *what) {
  wchar_t *t = wcat3(L"halugraph.exe: ", what, L"");
  if (t) say(STD_ERROR_HANDLE, t);
  free(t);
}

/* ================================================================================================ files */

#define READ_OK 0
#define READ_MISSING 1
#define READ_FAILED 2

static int read_file(const wchar_t *path, unsigned char **data, size_t *n, size_t cap) {
  HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  LARGE_INTEGER size;
  DWORD got = 0;
  *data = NULL;
  *n = 0;
  if (h == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    return e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND ? READ_MISSING : READ_FAILED;
  }
  if (!GetFileSizeEx(h, &size) || size.QuadPart < 0 || (unsigned long long)size.QuadPart > cap) { CloseHandle(h); return READ_FAILED; }
  *data = (unsigned char *)malloc((size_t)size.QuadPart + 1);
  if (!*data) { CloseHandle(h); return READ_FAILED; }
  while (*n < (size_t)size.QuadPart) {
    if (!ReadFile(h, *data + *n, (DWORD)((size_t)size.QuadPart - *n), &got, NULL) || got == 0) break;
    *n += got;
  }
  CloseHandle(h);
  if (*n != (size_t)size.QuadPart) { free(*data); *data = NULL; return READ_FAILED; }
  return READ_OK;
}

static int write_new_file(const wchar_t *path, const void *data, size_t n) {
  HANDLE h = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  DWORD w;
  const char *c = (const char *)data;
  int ok = h != INVALID_HANDLE_VALUE;
  while (ok && n > 0) {
    if (!WriteFile(h, c, (DWORD)(n > 0x10000000 ? 0x10000000 : n), &w, NULL) || w == 0) ok = 0;
    else { c += w; n -= w; }
  }
  if (h != INVALID_HANDLE_VALUE) {
    if (ok && !FlushFileBuffers(h)) ok = 0;
    CloseHandle(h);
  }
  return ok;
}

/** Writes `path` through a temp file in the same folder (`.<name>.<pid>.partial`), then a rename over it. */
static int write_file_atomic(const wchar_t *path, const void *data, size_t n) {
  const wchar_t *name = path + wcslen(path);
  wchar_t pid[16];
  hlg_wbuf t = {0};
  wchar_t *tmp;
  int k, ok = 0;
  while (name > path && name[-1] != L'\\' && name[-1] != L'/') name--;
  wsprintfW(pid, L"%lu", (unsigned long)GetCurrentProcessId());
  hlg_wbuf_put(&t, (const hlg_u16 *)path, (size_t)(name - path));
  wb_puts(&t, L".");
  wb_puts(&t, name);
  wb_puts(&t, L".");
  wb_puts(&t, pid);
  wb_puts(&t, L".partial");
  tmp = wb_str(&t);
  if (!tmp) return 0;
  if (write_new_file(tmp, data, n)) {
    /* an antivirus or an indexer may hold the old file a moment: retry the rename, as §10's transient policy */
    for (k = 0; k < 20 && !ok; k++) {
      if (MoveFileExW(tmp, path, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) ok = 1;
      else Sleep(25 * (DWORD)(k + 1));
    }
  }
  if (!ok) DeleteFileW(tmp);
  hlg_wbuf_free(&t);
  return ok;
}

/** UTF-16LE without a byte order mark or a line end, for NSIS's FileReadUTF16LE. */
static int write_utf16_file(const wchar_t *path, const hlg_u16 *units, size_t n) {
  return write_new_file(path, units, n * sizeof(hlg_u16));
}

static int file_exists(const wchar_t *p) {
  DWORD a = GetFileAttributesW(p);
  return a != INVALID_FILE_ATTRIBUTES && !(a & FILE_ATTRIBUTE_DIRECTORY);
}

/* ================================================================================================ registry */

static const wchar_t *strip_hkcu(const wchar_t *key) {
  if (_wcsnicmp(key, L"HKCU\\", 5) == 0) return key + 5;
  if (_wcsnicmp(key, L"HKEY_CURRENT_USER\\", 18) == 0) return key + 18;
  return key;
}

/** A REG_SZ / REG_EXPAND_SZ value, raw (not expanded): READ_OK, READ_MISSING (no key or value), READ_FAILED. */
static int reg_read(HKEY root, const wchar_t *sub, const wchar_t *name, hlg_wbuf *out, DWORD *type) {
  int tries;
  out->n = 0;
  for (tries = 0; tries < 8; tries++) {
    DWORD size = 0;
    LSTATUS st = RegGetValueW(root, sub, name, RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND, type, NULL, &size);
    BYTE *buf;
    if (st == ERROR_FILE_NOT_FOUND) return READ_MISSING;
    if (st != ERROR_SUCCESS) return READ_FAILED;
    buf = (BYTE *)malloc((size_t)size + 4);
    if (!buf) return READ_FAILED;
    st = RegGetValueW(root, sub, name, RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND, type, buf, &size);
    if (st == ERROR_MORE_DATA) { free(buf); continue; }
    if (st != ERROR_SUCCESS) { free(buf); return READ_FAILED; }
    {
      size_t units = size / sizeof(hlg_u16);
      const hlg_u16 *u = (const hlg_u16 *)buf;
      while (units > 0 && u[units - 1] == 0) units--;
      hlg_wbuf_put(out, u, units);
    }
    free(buf);
    return out->oom ? READ_FAILED : READ_OK;
  }
  return READ_FAILED;
}

static void append_expanded(hlg_wbuf *out, hlg_wbuf *raw, DWORD type) {
  wchar_t *src = wb_str(raw);
  if (!src || raw->n == 0) return;
  if (type == REG_EXPAND_SZ) {
    DWORD n = ExpandEnvironmentStringsW(src, NULL, 0);
    wchar_t *dst = n ? (wchar_t *)malloc((size_t)n * sizeof(wchar_t)) : NULL;
    if (dst && ExpandEnvironmentStringsW(src, dst, n) && n > 0) {
      wb_puts(out, dst);
      free(dst);
      return;
    }
    free(dst);
  }
  wb_puts(out, src);
}

/**
 * The PATH Windows gives a new program: the machine `Path` then the user's, REG_EXPAND_SZ values expanded with the
 * current environment, joined with `;`, no length limit. (Test-only: HALUGRAPH_TEST_PATH_KEY names an HKCU subkey whose
 * `MachinePath` and `Path` values stand for the two.)
 */
static wchar_t *registry_path(void) {
  hlg_wbuf m = {0}, u = {0}, out = {0};
  DWORD tm = REG_SZ, tu = REG_SZ;
  wchar_t *test = get_env(L"HALUGRAPH_TEST_PATH_KEY");
  if (test && test[0]) {
    reg_read(HKEY_CURRENT_USER, strip_hkcu(test), L"MachinePath", &m, &tm);
    reg_read(HKEY_CURRENT_USER, strip_hkcu(test), L"Path", &u, &tu);
  } else {
    reg_read(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", L"Path", &m, &tm);
    reg_read(HKEY_CURRENT_USER, L"Environment", L"Path", &u, &tu);
  }
  free(test);
  append_expanded(&out, &m, tm);
  if (out.n > 0 && u.n > 0 && out.p[out.n - 1] != ';') hlg_wbuf_putc(&out, ';');
  append_expanded(&out, &u, tu);
  hlg_wbuf_free(&m);
  hlg_wbuf_free(&u);
  return wb_str(&out);
}

/* ================================================================================================ programs */

/**
 * The first `name` + an extension of `exts` (`;`-separated) in an absolute entry of `path` (relative entries are
 * skipped: they would search the working folder). Quotes and trailing `\` of an entry are ignored.
 */
static wchar_t *find_on_path(const wchar_t *path, const wchar_t *name, const wchar_t *exts) {
  size_t pn = wlen(path), at = 0, s, l;
  if (!path) return NULL;
  while (hlg_path_split_next((const hlg_u16 *)path, pn, &at, &s, &l)) {
    const hlg_u16 *e;
    size_t en, xn = wcslen(exts), xat = 0, xs, xl;
    hlg_wbuf dir = {0};
    wchar_t *d;
    hlg_path_entry_core((const hlg_u16 *)path + s, l, &e, &en);
    if (en == 0) continue;
    hlg_wbuf_put(&dir, e, en);
    d = wb_str(&dir);
    /* `C:\` comes out of hlg_path_entry_core as `C:`: a drive root, not a relative entry */
    if (!d || !(is_absolute(d) || (en == 2 && d[1] == L':' && ((d[0] >= L'A' && d[0] <= L'Z') || (d[0] >= L'a' && d[0] <= L'z'))))) {
      hlg_wbuf_free(&dir);
      continue;
    }
    while (hlg_path_split_next((const hlg_u16 *)exts, xn, &xat, &xs, &xl)) {
      hlg_wbuf c = {0};
      wchar_t *cand;
      if (xl == 0) continue;
      wb_puts(&c, d);
      wb_puts(&c, L"\\");
      wb_puts(&c, name);
      hlg_wbuf_put(&c, (const hlg_u16 *)exts + xs, xl);
      cand = wb_str(&c);
      if (cand && file_exists(cand)) { hlg_wbuf_free(&dir); return cand; }
      hlg_wbuf_free(&c);
    }
    hlg_wbuf_free(&dir);
  }
  return NULL;
}

static wchar_t *pathext(void) {
  wchar_t *v = get_env(L"PATHEXT");
  if (v && v[0]) return v;
  free(v);
  return wcat3(L".COM;.EXE;.BAT;.CMD", L"", L"");
}

static wchar_t *system_cmd(void) {
  wchar_t sys[MAX_PATH + 1];
  UINT n = GetSystemDirectoryW(sys, MAX_PATH);
  if (n == 0 || n >= MAX_PATH) return NULL;
  return wcat3(sys, L"\\cmd.exe", L"");
}

typedef struct {
  int started, timed_out;
  DWORD code;
  hlg_buf out;
} run_result;

/**
 * Runs `app` with `cmdline` hidden (CREATE_NO_WINDOW), stdin NUL, stdout (and stderr with `merge`) captured, in a job
 * that is closed — killing what is left of the tree — at the end. Waits up to `limit_ms`. `cap` bytes are kept.
 */
static void run_capture(const wchar_t *app, const wchar_t *cmdline, DWORD limit_ms, int merge, size_t cap, run_result *r) {
  SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
  HANDLE rd = NULL, wr = NULL, nul, job;
  STARTUPINFOW si;
  PROCESS_INFORMATION pi;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION li;
  wchar_t *line = wcat3(cmdline, L"", L"");
  ULONGLONG start;
  memset(r, 0, sizeof *r);
  if (!line) return;
  if (!CreatePipe(&rd, &wr, &sa, 65536)) { free(line); return; }
  SetHandleInformation(rd, HANDLE_FLAG_INHERIT, 0);
  nul = CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, NULL);
  memset(&si, 0, sizeof si);
  si.cb = sizeof si;
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdInput = nul;
  si.hStdOutput = wr;
  si.hStdError = merge ? wr : nul;
  job = CreateJobObjectW(NULL, NULL);
  if (job) {
    memset(&li, 0, sizeof li);
    li.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &li, sizeof li);
  }
  if (!CreateProcessW(app, line, NULL, NULL, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT, NULL, NULL, &si, &pi)) {
    CloseHandle(rd);
    CloseHandle(wr);
    if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
    if (job) CloseHandle(job);
    free(line);
    return;
  }
  r->started = 1;
  if (job) AssignProcessToJobObject(job, pi.hProcess);
  ResumeThread(pi.hThread);
  CloseHandle(pi.hThread);
  CloseHandle(wr);
  if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
  start = GetTickCount64();
  for (;;) {
    DWORD avail = 0, got = 0, wait;
    char chunk[4096];
    while (PeekNamedPipe(rd, NULL, 0, NULL, &avail, NULL) && avail > 0) {
      if (!ReadFile(rd, chunk, avail > sizeof chunk ? (DWORD)sizeof chunk : avail, &got, NULL) || got == 0) break;
      if (r->out.n < cap) hlg_buf_put(&r->out, chunk, got > cap - r->out.n ? cap - r->out.n : got);
    }
    wait = WaitForSingleObject(pi.hProcess, 15);
    if (wait == WAIT_OBJECT_0) {
      while (PeekNamedPipe(rd, NULL, 0, NULL, &avail, NULL) && avail > 0) {
        if (!ReadFile(rd, chunk, avail > sizeof chunk ? (DWORD)sizeof chunk : avail, &got, NULL) || got == 0) break;
        if (r->out.n < cap) hlg_buf_put(&r->out, chunk, got > cap - r->out.n ? cap - r->out.n : got);
      }
      GetExitCodeProcess(pi.hProcess, &r->code);
      break;
    }
    if (GetTickCount64() - start >= limit_ms) {
      r->timed_out = 1;
      if (job) TerminateJobObject(job, 1);
      else TerminateProcess(pi.hProcess, 1);
      break;
    }
  }
  CloseHandle(pi.hProcess);
  CloseHandle(rd);
  if (job) CloseHandle(job);
  free(line);
}

static int ends_with_i(const wchar_t *s, const wchar_t *suffix) {
  size_t n = wcslen(s), k = wcslen(suffix);
  return n >= k && _wcsicmp(s + n - k, suffix) == 0;
}

/** Runs a found program with `args` (a command-line tail) hidden; a .cmd / .bat through cmd.exe. 1 when it exits 0. */
static int run_program(const wchar_t *prog, const wchar_t *args, DWORD limit, run_result *r) {
  hlg_wbuf line = {0};
  wchar_t *app, *cl;
  int ok;
  memset(r, 0, sizeof *r);
  if (ends_with_i(prog, L".cmd") || ends_with_i(prog, L".bat")) {
    app = system_cmd();
    if (!app) return 0;
    hlg_quote_arg(&line, (const hlg_u16 *)app, wcslen(app));
    wb_puts(&line, L" /d /s /c \"\"");
    wb_puts(&line, prog);
    wb_puts(&line, L"\" ");
    wb_puts(&line, args);
    wb_puts(&line, L"\"");
  } else {
    app = wcat3(prog, L"", L"");
    hlg_quote_arg(&line, (const hlg_u16 *)prog, wcslen(prog));
    wb_puts(&line, L" ");
    wb_puts(&line, args);
  }
  cl = wb_str(&line);
  if (!cl || !app) { free(app); hlg_wbuf_free(&line); return 0; }
  run_capture(app, cl, limit, 0, 4096, r);
  ok = r->started && !r->timed_out && r->code == 0;
  free(app);
  hlg_wbuf_free(&line);
  return ok;
}

/* ================================================================================================ dialogs */

static HINSTANCE g_inst;

/**
 * The invisible top-most owner of a dialog (spec §14.3): a 1×1 fully transparent layered window at the centre of the
 * monitor under the cursor, with the dialog's title (its taskbar button) and the icon, brought to the foreground.
 */
static HWND make_owner(const wchar_t *title) {
  WNDCLASSW wc;
  POINT pt = {0, 0};
  MONITORINFO mi;
  HMONITOR mon;
  HWND w;
  int x = 0, y = 0;
  memset(&wc, 0, sizeof wc);
  wc.lpfnWndProc = DefWindowProcW;
  wc.hInstance = g_inst;
  wc.hIcon = LoadIconW(g_inst, MAKEINTRESOURCEW(1));
  wc.lpszClassName = L"halugraph-owner";
  RegisterClassW(&wc);
  GetCursorPos(&pt);
  mon = MonitorFromPoint(pt, MONITOR_DEFAULTTOPRIMARY);
  mi.cbSize = sizeof mi;
  if (GetMonitorInfoW(mon, &mi)) {
    x = (mi.rcWork.left + mi.rcWork.right) / 2;
    y = (mi.rcWork.top + mi.rcWork.bottom) / 2;
  }
  w = CreateWindowExW(WS_EX_TOPMOST | WS_EX_LAYERED, L"halugraph-owner", title ? title : L"halugraph", WS_POPUP, x, y, 1, 1, NULL, NULL, g_inst, NULL);
  if (!w) return NULL;
  SetLayeredWindowAttributes(w, 0, 0, LWA_ALPHA);
  ShowWindow(w, SW_SHOW);
  SetForegroundWindow(w);
  return w;
}

/** Hands the foreground right on (the next dialog, or the browser), then leaves. */
static void leave(int code) {
  AllowSetForegroundWindow(ASFW_ANY);
  ExitProcess((UINT)code);
}

/** A task dialog; *pressed gets the button id. 0, or 2 when it could not be shown. */
static int task_dialog(const wchar_t *title, const wchar_t *text, const TASKDIALOG_BUTTON *buttons, UINT count, int def, PCWSTR icon, int *pressed) {
  TASKDIALOGCONFIG c;
  HWND owner = make_owner(title);
  HRESULT hr;
  memset(&c, 0, sizeof c);
  c.cbSize = sizeof c;
  c.hwndParent = owner;
  c.hInstance = g_inst;
  c.dwFlags = TDF_ALLOW_DIALOG_CANCELLATION | TDF_POSITION_RELATIVE_TO_WINDOW;
  c.pszWindowTitle = title;
  c.pszMainIcon = icon;
  c.pszContent = text;
  c.pButtons = buttons;
  c.cButtons = count;
  c.nDefaultButton = def;
  if (count == 0 || def == IDOK) c.dwCommonButtons = TDCBF_OK_BUTTON;
  *pressed = 0;
  hr = TaskDialogIndirect(&c, pressed, NULL, NULL);
  if (owner) DestroyWindow(owner);
  return SUCCEEDED(hr) ? 0 : 2;
}

/** A message with OK and, when `link` is set, a second button: 0 OK or closed, 3 the link, 2 failed. */
static int show_message(const wchar_t *title, const wchar_t *text, const wchar_t *link) {
  TASKDIALOG_BUTTON b[1];
  int pressed = 0;
  b[0].nButtonID = BTN_LINK;
  b[0].pszButtonText = link;
  if (task_dialog(title, text, b, link ? 1 : 0, IDOK, TD_WARNING_ICON, &pressed) != 0) return 2;
  return pressed == BTN_LINK ? 3 : 0;
}

static void open_url(const wchar_t *url) {
  AllowSetForegroundWindow(ASFW_ANY);
  ShellExecuteW(NULL, L"open", url, NULL, NULL, SW_SHOWNORMAL);
}

/* ================================================================================================ arguments */

/** The value after `name` among argv[from..argc), or NULL. */
static const wchar_t *opt(int argc, wchar_t **argv, int from, const wchar_t *name) {
  int k;
  for (k = from; k + 1 < argc; k++) if (wcscmp(argv[k], name) == 0) return argv[k + 1];
  return NULL;
}

static int usage(const wchar_t *what) {
  fail_line(what);
  return 2;
}

/* ================================================================================================ the modes */

/** --install-json <file> set <key> <value> … | get <key> <out> */
static int mode_install_json(int argc, wchar_t **argv) {
  unsigned char *data = NULL;
  size_t n = 0;
  int rd, rc;
  const char *why = "";
  if (argc < 5) return usage(L"--install-json <file> set <key> <value> … | get <key> <out>");
  rd = read_file(argv[2], &data, &n, 1 << 20);
  if (rd == READ_FAILED) return usage(L"cannot read the file");
  if (wcscmp(argv[3], L"set") == 0) {
    int count = (argc - 4) / 2, k;
    char **kv;
    hlg_buf out = {0};
    if ((argc - 4) % 2 != 0 || count == 0) { free(data); return usage(L"set takes <key> <value> pairs"); }
    kv = (char **)calloc((size_t)(2 * count), sizeof(char *));
    if (!kv) { free(data); return 2; }
    for (k = 0; k < 2 * count; k++) {
      kv[k] = to_utf8(argv[4 + k], wcslen(argv[4 + k]), NULL);
      if (!kv[k]) { free(data); return 2; }
    }
    rc = hlg_install_json_set(data, n, rd == READ_MISSING, count, kv, &out, &why);
    if (rc == HLG_SET_OK && !write_file_atomic(argv[2], out.p, out.n)) { rc = 2; why = "cannot write the file"; }
    for (k = 0; k < 2 * count; k++) free(kv[k]);
    free(kv);
    hlg_buf_free(&out);
  } else if (wcscmp(argv[3], L"get") == 0) {
    hlg_wbuf out = {0};
    char *key;
    if (argc != 6) { free(data); return usage(L"get takes <key> <out>"); }
    key = to_utf8(argv[4], wcslen(argv[4]), NULL);
    if (!key) { free(data); return 2; }
    rc = hlg_install_json_get(data, n, rd == READ_MISSING, key, &out, &why);
    if (rc == HLG_GET_OK && !write_utf16_file(argv[5], out.p, out.n)) { rc = 2; why = "cannot write the answer"; }
    free(key);
    hlg_wbuf_free(&out);
  } else {
    free(data);
    return usage(L"--install-json takes set or get");
  }
  free(data);
  if (rc == 2) {
    wchar_t w[128];
    MultiByteToWideChar(CP_UTF8, 0, why, -1, w, 128);
    fail_line(w);
  }
  return rc;
}

/** --path add|remove <dir> [--key <HKCU subkey>] */
static int mode_path(int argc, wchar_t **argv) {
  const wchar_t *key = argc == 6 && wcscmp(argv[4], L"--key") == 0 ? argv[5] : NULL;
  const wchar_t *sub;
  int add, rc;
  HKEY hk;
  DWORD type = REG_EXPAND_SZ, disp;
  hlg_wbuf value = {0}, out = {0};
  LSTATUS st;
  /* exactly these forms: a stray --key without its value must never fall back to the real PATH */
  if ((argc != 4 && !(argc == 6 && key && key[0])) || (wcscmp(argv[2], L"add") != 0 && wcscmp(argv[2], L"remove") != 0)) {
    return usage(L"--path add|remove <dir> [--key <HKCU subkey>]");
  }
  add = wcscmp(argv[2], L"add") == 0;
  sub = key ? strip_hkcu(key) : L"Environment";
  if (add) st = RegCreateKeyExW(HKEY_CURRENT_USER, sub, 0, NULL, 0, KEY_QUERY_VALUE | KEY_SET_VALUE, NULL, &hk, &disp);
  else st = RegOpenKeyExW(HKEY_CURRENT_USER, sub, 0, KEY_QUERY_VALUE | KEY_SET_VALUE, &hk);
  if (st == ERROR_FILE_NOT_FOUND && !add) return 0;
  if (st != ERROR_SUCCESS) return usage(L"cannot open the key");
  rc = reg_read(hk, NULL, L"Path", &value, &type);
  if (rc == READ_FAILED) { RegCloseKey(hk); return usage(L"cannot read Path"); }
  if (rc == READ_MISSING) type = REG_EXPAND_SZ;
  rc = add ? hlg_path_add(value.p, value.n, (const hlg_u16 *)argv[3], wcslen(argv[3]), eqi_ordinal, &out)
           : hlg_path_remove(value.p, value.n, (const hlg_u16 *)argv[3], wcslen(argv[3]), eqi_ordinal, &out);
  if (rc == HLG_PATH_CHANGED) {
    hlg_wbuf_terminate(&out);
    st = out.oom ? ERROR_OUTOFMEMORY : RegSetValueExW(hk, L"Path", 0, type, (const BYTE *)out.p, (DWORD)((out.n + 1) * sizeof(hlg_u16)));
    if (st != ERROR_SUCCESS) rc = HLG_PATH_FAILED;
  }
  RegCloseKey(hk);
  hlg_wbuf_free(&value);
  hlg_wbuf_free(&out);
  if (rc == HLG_PATH_FAILED) return usage(L"cannot change Path");
  if (rc == HLG_PATH_CHANGED && _wcsicmp(sub, L"Environment") == 0) {
    SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, 0, (LPARAM)L"Environment", SMTO_ABORTIFHUNG, 5000, NULL);
  }
  return 0;
}

/** The version a program printed (`v22.20.0` → `22.20.0`) into `ver`; its major or -1. */
static int answer_version(const run_result *r, char *ver, size_t cap) {
  size_t n = hlg_version_text((const char *)r->out.p, r->out.n, ver, cap);
  return n ? hlg_version_major(ver) : -1;
}

#define PY_SCRIPT L"-S -c \"import sys; v = sys.version_info; print('.'.join(map(str, v[:3]))); sys.exit(0 if v[:2] >= (3, 8) else 1)\""

/** --check-deps <file>: the installer's checks (spec §14.3 page 2), one line per row, with the registry PATH. */
static int mode_check_deps(int argc, wchar_t **argv) {
  wchar_t *rp, *exts, *prog;
  hlg_buf f = {0};
  run_result r;
  char ver[64];
  int major, k;
  static const struct { const wchar_t *name, *args; } py[] = {{L"py", L"-3 " PY_SCRIPT}, {L"python", PY_SCRIPT}, {L"python3", PY_SCRIPT}};
  static const wchar_t *agents[] = {L"claude", L"codex", L"opencode"};
  int agentsFound = 0;
  if (argc != 3) return usage(L"--check-deps <file>");
  rp = registry_path();
  exts = pathext();
  if (!rp || !exts) return 2;
  SetEnvironmentVariableW(L"PATH", rp);

  prog = find_on_path(rp, L"node", exts);
  if (prog && run_program(prog, L"--version", PROBE_LIMIT_MS, &r) && (major = answer_version(&r, ver, sizeof ver)) >= 0) {
    hlg_buf_puts(&f, major >= HLG_NODE_MIN_MAJOR ? "node ok " : "node old ");
    hlg_buf_puts(&f, ver);
    hlg_buf_puts(&f, "\n");
  } else hlg_buf_puts(&f, "node missing\n");
  if (prog) hlg_buf_free(&r.out);
  free(prog);

  prog = find_on_path(rp, L"git", exts);
  if (prog && run_program(prog, L"--version", PROBE_LIMIT_MS, &r) && answer_version(&r, ver, sizeof ver) >= 0) {
    hlg_buf_puts(&f, "git ok ");
    hlg_buf_puts(&f, ver);
    hlg_buf_puts(&f, "\n");
  } else hlg_buf_puts(&f, "git missing\n");
  if (prog) hlg_buf_free(&r.out);
  free(prog);

  for (k = 0; k < 3; k++) {
    int ok;
    prog = find_on_path(rp, py[k].name, exts);
    if (!prog) continue;
    ok = run_program(prog, py[k].args, PROBE_LIMIT_MS, &r) && answer_version(&r, ver, sizeof ver) >= 0;
    hlg_buf_free(&r.out);
    free(prog);
    if (ok) break;
  }
  if (k < 3) {
    hlg_buf_puts(&f, "python ok ");
    hlg_buf_puts(&f, ver);
    hlg_buf_puts(&f, "\n");
  } else hlg_buf_puts(&f, "python missing\n");

  for (k = 0; k < 3; k++) {
    prog = find_on_path(rp, agents[k], exts);
    if (!prog) continue;
    free(prog);
    hlg_buf_puts(&f, agentsFound ? ", " : "agent ok ");
    {
      char *a = to_utf8(agents[k], wcslen(agents[k]), NULL);
      if (a) hlg_buf_puts(&f, a);
      free(a);
    }
    agentsFound = 1;
  }
  hlg_buf_puts(&f, agentsFound ? "\n" : "agent missing\n");

  free(rp);
  free(exts);
  if (f.oom || !write_file_atomic(argv[2], f.p, f.n)) { hlg_buf_free(&f); return usage(L"cannot write the file"); }
  hlg_buf_free(&f);
  return 0;
}

/** --lnk-target <file.lnk> [--out <file>] */
static int mode_lnk_target(int argc, wchar_t **argv) {
  IShellLinkW *sl = NULL;
  IPersistFile *pf = NULL;
  static wchar_t target[32768];
  const wchar_t *out = opt(argc, argv, 3, L"--out");
  int rc = 1;
  if (argc != 3 && !(argc == 5 && out)) return usage(L"--lnk-target <file.lnk> [--out <file>]");
  if (FAILED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE))) return 1;
  target[0] = 0;
  if (SUCCEEDED(CoCreateInstance(&CLSID_ShellLink, NULL, CLSCTX_INPROC_SERVER, &IID_IShellLinkW, (void **)&sl)) &&
      SUCCEEDED(IShellLinkW_QueryInterface(sl, &IID_IPersistFile, (void **)&pf)) &&
      SUCCEEDED(IPersistFile_Load(pf, argv[2], STGM_READ)) &&
      IShellLinkW_GetPath(sl, target, 32768, NULL, 0) == S_OK && target[0]) {
    if (out) rc = write_utf16_file(out, (const hlg_u16 *)target, wcslen(target)) ? 0 : 1;
    else {
      say(STD_OUTPUT_HANDLE, target);
      rc = 0;
    }
  }
  if (pf) IPersistFile_Release(pf);
  if (sl) IShellLinkW_Release(sl);
  CoUninitialize();
  return rc;
}

/** --pick-folder --title <t> --start <dir> */
static int mode_pick_folder(int argc, wchar_t **argv) {
  const wchar_t *title = opt(argc, argv, 2, L"--title"), *start = opt(argc, argv, 2, L"--start");
  IFileOpenDialog *d = NULL;
  IShellItem *item = NULL;
  FILEOPENDIALOGOPTIONS o = 0;
  PWSTR picked = NULL;
  HWND owner;
  HRESULT hr;
  if (FAILED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE))) { fail_line(L"COM is not available"); return 2; }
  if (FAILED(CoCreateInstance(&CLSID_FileOpenDialog, NULL, CLSCTX_INPROC_SERVER, &IID_IFileOpenDialog, (void **)&d))) { fail_line(L"the folder dialog is not available"); return 2; }
  IFileOpenDialog_GetOptions(d, &o);
  IFileOpenDialog_SetOptions(d, o | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR | FOS_PATHMUSTEXIST);
  IFileOpenDialog_SetOkButtonLabel(d, L"Open");
  if (title && title[0]) IFileOpenDialog_SetTitle(d, title);
  if (start && start[0] && SUCCEEDED(SHCreateItemFromParsingName(start, NULL, &IID_IShellItem, (void **)&item))) {
    IFileOpenDialog_SetFolder(d, item);
    IShellItem_Release(item);
    item = NULL;
  }
  owner = make_owner(title);
  hr = IFileOpenDialog_Show(d, owner);
  if (hr == HRESULT_FROM_WIN32(ERROR_CANCELLED)) leave(1);
  if (FAILED(hr)) { fail_line(L"the folder dialog failed"); leave(2); }
  if (FAILED(IFileOpenDialog_GetResult(d, &item)) || FAILED(IShellItem_GetDisplayName(item, SIGDN_FILESYSPATH, &picked)) || !picked) {
    fail_line(L"the chosen item is not a folder on disk");
    leave(2);
  }
  /* the answer first (unbuffered WriteFile), then nothing that could delay it: the caller never waits for the exit */
  say(STD_OUTPUT_HANDLE, picked);
  leave(0);
  return 0;
}

/** --confirm --title <t> --text <s> --yes <label> --no <label> */
static int mode_confirm(int argc, wchar_t **argv) {
  const wchar_t *title = opt(argc, argv, 2, L"--title"), *text = opt(argc, argv, 2, L"--text");
  const wchar_t *yes = opt(argc, argv, 2, L"--yes"), *no = opt(argc, argv, 2, L"--no");
  TASKDIALOG_BUTTON b[2];
  int pressed = 0;
  if (!title || !text || !yes || !no) return usage(L"--confirm --title <t> --text <s> --yes <label> --no <label>");
  if (FAILED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE))) return 2;
  b[0].nButtonID = IDYES;
  b[0].pszButtonText = yes;
  b[1].nButtonID = IDNO;
  b[1].pszButtonText = no;
  if (task_dialog(title, text, b, 2, IDYES, TD_WARNING_ICON, &pressed) != 0) { fail_line(L"the dialog failed"); leave(2); }
  leave(pressed == IDYES ? 0 : 1);
  return 0;
}

/** --message --title <t> --text <s> [--link <label>] */
static int mode_message(int argc, wchar_t **argv) {
  const wchar_t *title = opt(argc, argv, 2, L"--title"), *text = opt(argc, argv, 2, L"--text"), *link = opt(argc, argv, 2, L"--link");
  int rc;
  if (!title || !text) return usage(L"--message --title <t> --text <s> [--link <label>]");
  if (FAILED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE))) return 2;
  rc = show_message(title, text, link);
  if (rc == 2) fail_line(L"the dialog failed");
  leave(rc);
  return rc;
}

/* ------------------------------------------------------------------------------------------------ starting */

static wchar_t *module_path(void) {
  DWORD cap = MAX_PATH;
  for (;;) {
    wchar_t *p = (wchar_t *)malloc((size_t)cap * sizeof(wchar_t));
    DWORD n;
    if (!p) return NULL;
    n = GetModuleFileNameW(NULL, p, cap);
    if (n == 0) { free(p); return NULL; }
    if (n < cap) return p;
    free(p);
    if (cap > 32768) return NULL;
    cap *= 2;
  }
}

/** Node found as "Starting halugraph" step 1 finds it; the child's PATH set in this process's environment. */
static wchar_t *find_node(wchar_t **log_note) {
  wchar_t *path = get_env(L"PATH"), *node, *rp, *pf;
  *log_note = NULL;
  node = find_on_path(path, L"node", L".exe");
  if (node) { free(path); return node; }
  rp = registry_path();
  node = rp ? find_on_path(rp, L"node", L".exe") : NULL;
  if (node) {
    SetEnvironmentVariableW(L"PATH", rp);
    *log_note = wcat3(L"Node.js found on the PATH in the registry: ", node, L"");
    free(rp);
    free(path);
    return node;
  }
  free(rp);
  pf = get_env(L"ProgramFiles");
  if (pf && is_absolute(pf)) {
    wchar_t *cand = wcat3(pf, L"\\nodejs\\node.exe", L"");
    if (cand && file_exists(cand)) {
      wchar_t *dir = dir_of(cand);
      hlg_wbuf np = {0};
      wb_puts(&np, path ? path : L"");
      if (np.n > 0 && np.p[np.n - 1] != ';') hlg_wbuf_putc(&np, ';');
      wb_puts(&np, dir);
      if (wb_str(&np)) SetEnvironmentVariableW(L"PATH", (wchar_t *)np.p);
      hlg_wbuf_free(&np);
      *log_note = wcat3(L"Node.js found in ", dir, L" (added to the PATH)");
      free(dir);
      free(pf);
      free(path);
      return cand;
    }
    free(cand);
  }
  free(pf);
  free(path);
  return NULL;
}

/** Node's version: the version resource when its ProductName is Node.js, else `node -p process.versions.node`. */
static int node_major(const wchar_t *node, char *ver, size_t cap) {
  DWORD handle = 0, size = GetFileVersionInfoSizeW(node, &handle);
  ver[0] = 0;
  if (size > 0) {
    void *info = malloc(size);
    if (info && GetFileVersionInfoW(node, 0, size, info)) {
      struct { WORD lang, cp; } *tr = NULL;
      UINT trn = 0;
      if (VerQueryValueW(info, L"\\VarFileInfo\\Translation", (void **)&tr, &trn) && trn >= sizeof *tr) {
        wchar_t q[80];
        wchar_t *name = NULL, *version = NULL;
        UINT n1 = 0, n2 = 0;
        wsprintfW(q, L"\\StringFileInfo\\%04x%04x\\ProductName", tr->lang, tr->cp);
        if (VerQueryValueW(info, q, (void **)&name, &n1) && name && wcscmp(name, L"Node.js") == 0) {
          wsprintfW(q, L"\\StringFileInfo\\%04x%04x\\ProductVersion", tr->lang, tr->cp);
          if (VerQueryValueW(info, q, (void **)&version, &n2) && version) {
            size_t vn;
            char *v8 = to_utf8(version, wcslen(version), &vn);
            int major = -1;
            if (v8 && hlg_version_text(v8, vn, ver, cap)) major = hlg_version_major(ver);
            free(v8);
            free(info);
            if (major >= 0) return major;
          }
        }
      }
    }
    free(info);
  }
  /* a shim (Volta, Scoop, mise …) describes itself: ask the Node it runs */
  {
    hlg_wbuf line = {0};
    run_result r;
    int major = -1;
    hlg_quote_arg(&line, (const hlg_u16 *)node, wcslen(node));
    wb_puts(&line, L" -p process.versions.node");
    if (wb_str(&line)) {
      run_capture(node, (wchar_t *)line.p, PROBE_LIMIT_MS, 0, 4096, &r);
      if (r.started && !r.timed_out && r.code == 0) major = answer_version(&r, ver, cap);
      hlg_buf_free(&r.out);
    }
    hlg_wbuf_free(&line);
    return major;
  }
}

static int version_complete(const wchar_t *dir) {
  static const wchar_t *need[] = {L"\\bin\\halugraph.js", L"\\dist\\server\\cli.mjs", L"\\dist\\ui\\index.html", L"\\templates\\project\\AGENTS.md"};
  int k;
  for (k = 0; k < 4; k++) {
    wchar_t *p = wcat3(dir, need[k], L"");
    int ok = p && file_exists(p);
    free(p);
    if (!ok) return 0;
  }
  return 1;
}

/** The app folder to start: versions\<current> when its bin\halugraph.js exists, else the newest complete one. */
static wchar_t *pick_version(const wchar_t *base, wchar_t **log_note) {
  wchar_t *cur = wcat3(base, L"\\current", L""), *app = NULL, *pattern;
  unsigned char *data = NULL;
  size_t n = 0;
  char name[80];
  WIN32_FIND_DATAW fd;
  HANDLE h;
  FILETIME best = {0, 0};
  *log_note = NULL;
  if (cur && read_file(cur, &data, &n, 4096) == READ_OK && hlg_current_release(data, n, name, sizeof name)) {
    wchar_t wname[80], *script;
    MultiByteToWideChar(CP_UTF8, 0, name, -1, wname, 80);
    app = wcat3(base, L"\\versions\\", wname);
    script = app ? wcat3(app, L"\\bin\\halugraph.js", L"") : NULL;
    if (script && file_exists(script)) { free(script); free(data); free(cur); return app; }
    free(script);
    free(app);
    app = NULL;
  }
  free(data);
  free(cur);
  pattern = wcat3(base, L"\\versions\\*", L"");
  h = pattern ? FindFirstFileW(pattern, &fd) : INVALID_HANDLE_VALUE;
  free(pattern);
  if (h == INVALID_HANDLE_VALUE) return NULL;
  do {
    char *n8;
    size_t nn;
    wchar_t *dir;
    if (!(fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) continue;
    n8 = to_utf8(fd.cFileName, wcslen(fd.cFileName), &nn);
    if (!n8 || !hlg_release_name_ok(n8, nn)) { free(n8); continue; }
    free(n8);
    dir = wcat3(base, L"\\versions\\", fd.cFileName);
    if (dir && version_complete(dir) && (!app || CompareFileTime(&fd.ftLastWriteTime, &best) > 0)) {
      free(app);
      app = dir;
      best = fd.ftLastWriteTime;
    } else free(dir);
  } while (FindNextFileW(h, &fd));
  FindClose(h);
  if (app) *log_note = wcat3(L"current names no complete version; starting the newest one, ", app, L"");
  return app;
}

/** <H>\desktop\logs\desktop-<yyyymmdd>.log (the local date), opened for appending and inherited; or NULL. */
static HANDLE open_log(void) {
  wchar_t *home = get_env(L"HALUGRAPH_HOME"), *dir, *file;
  wchar_t name[32];
  SYSTEMTIME t;
  SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
  HANDLE h;
  if (!home || !home[0] || !is_absolute(home)) {
    wchar_t *profile = get_env(L"USERPROFILE");
    free(home);
    home = profile && is_absolute(profile) ? wcat3(profile, L"\\.halugraph", L"") : NULL;
    free(profile);
  }
  if (!home) return NULL;
  dir = wcat3(home, L"\\desktop\\logs", L"");
  free(home);
  if (!dir) return NULL;
  SHCreateDirectoryExW(NULL, dir, NULL);
  GetLocalTime(&t);
  wsprintfW(name, L"\\desktop-%04u%02u%02u.log", t.wYear, t.wMonth, t.wDay);
  file = wcat3(dir, name, L"");
  free(dir);
  if (!file) return NULL;
  h = CreateFileW(file, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, &sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  free(file);
  return h == INVALID_HANDLE_VALUE ? NULL : h;
}

static void log_line(HANDLE log, const wchar_t *text) {
  size_t n;
  char *s;
  if (!log || !text) return;
  s = to_utf8(text, wcslen(text), &n);
  if (!s) return;
  write_handle(log, "halugraph.exe: ", 15);
  write_handle(log, s, n);
  write_handle(log, "\n", 1);
  free(s);
}

/** <P> for installDamaged: install.json's `source`, else the download origin. */
static wchar_t *origin_of(const wchar_t *base) {
  wchar_t *file = wcat3(base, L"\\install.json", L"");
  unsigned char *data = NULL;
  size_t n = 0;
  hlg_wbuf v = {0};
  const char *why = "";
  if (file && read_file(file, &data, &n, 1 << 20) == READ_OK && hlg_install_json_get(data, n, 0, "source", &v, &why) == HLG_GET_OK) {
    wchar_t *s = wb_str(&v);
    if (s && (wcsncmp(s, L"https://", 8) == 0 || wcsncmp(s, L"http://", 7) == 0)) {
      size_t k = wcslen(s);
      while (k > 0 && s[k - 1] == L'/') s[--k] = 0;
      free(data);
      free(file);
      return s;
    }
  }
  hlg_wbuf_free(&v);
  free(data);
  free(file);
  return wcat3(HLG_DOWNLOAD_ORIGIN, L"", L"");
}

/** halugraph.exe with no mode: spec §14.3 "Starting halugraph". */
static int mode_start(int argc, wchar_t **argv) {
  wchar_t *exe = module_path(), *base, *node, *note = NULL, *app, *script, *cwd, *line;
  HANDLE log, nul;
  char ver[64];
  int major, k;
  hlg_wbuf cl = {0};
  STARTUPINFOW si;
  PROCESS_INFORMATION pi;
  SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
  if (!exe) return 2;
  base = dir_of(exe);
  if (!base) return 2;
  log = open_log();

  /* 1. Node, and the child's PATH */
  node = find_node(&note);
  log_line(log, note);
  free(note);
  if (!node) {
    log_line(log, HLG_TEXT_nodeMissingText);
    CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    if (show_message(HLG_TEXT_nodeMissingTitle, HLG_TEXT_nodeMissingText, HLG_TEXT_nodeLink) == 3) open_url(HLG_NODE_URL);
    leave(1);
  }
  /* 2. its version */
  major = node_major(node, ver, sizeof ver);
  if (major >= 0 && major < HLG_NODE_MIN_MAJOR) {
    wchar_t wver[64], *text;
    MultiByteToWideChar(CP_UTF8, 0, ver, -1, wver, 64);
    text = fill(HLG_TEXT_nodeTooOldText, L"<v>", wver);
    log_line(log, text);
    CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    if (show_message(HLG_TEXT_nodeMissingTitle, text ? text : HLG_TEXT_nodeMissingText, HLG_TEXT_nodeLink) == 3) open_url(HLG_NODE_URL);
    leave(1);
  }
  if (major < 0) log_line(log, L"Node.js did not tell its version within 10 s; starting it anyway");
  /* 3. the release */
  app = pick_version(base, &note);
  log_line(log, note);
  free(note);
  if (!app) {
    wchar_t *origin = origin_of(base), *text = origin ? fill(HLG_TEXT_installDamaged, L"<P>", origin) : NULL;
    log_line(log, text ? text : HLG_TEXT_installDamaged);
    CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    show_message(L"halugraph", text ? text : HLG_TEXT_installDamaged, NULL);
    leave(2);
  }
  script = wcat3(app, L"\\bin\\halugraph.js", L"");
  /* 4. the foreground right goes on to the picker and the browser */
  AllowSetForegroundWindow(ASFW_ANY);
  /* 5. node <script> --desktop <args…>, hidden, from the home folder, logged */
  SetEnvironmentVariableW(L"HALUGRAPH_LAUNCHER", exe);
  hlg_quote_arg(&cl, (const hlg_u16 *)node, wcslen(node));
  wb_puts(&cl, L" ");
  hlg_quote_arg(&cl, (const hlg_u16 *)script, wcslen(script));
  wb_puts(&cl, L" --desktop");
  for (k = 1; k < argc; k++) {
    wb_puts(&cl, L" ");
    hlg_quote_arg(&cl, (const hlg_u16 *)argv[k], wcslen(argv[k]));
  }
  line = wb_str(&cl);
  cwd = get_env(L"USERPROFILE");
  if (cwd && !is_absolute(cwd)) { free(cwd); cwd = NULL; }
  if (!cwd) {
    PWSTR profile = NULL;
    if (SUCCEEDED(SHGetKnownFolderPath(&FOLDERID_Profile, 0, NULL, &profile)) && profile) cwd = wcat3(profile, L"", L"");
    CoTaskMemFree(profile);
  }
  nul = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, NULL);
  memset(&si, 0, sizeof si);
  si.cb = sizeof si;
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdInput = nul;
  si.hStdOutput = log;
  si.hStdError = log;
  if (!line || !CreateProcessW(node, line, NULL, NULL, TRUE, CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, NULL, cwd, &si, &pi)) {
    log_line(log, L"Node.js could not be started");
    return 1;
  }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  /* 6. no wait */
  return 0;
}

/** --run-node --limit <ms> --out <file> [--] <args…> (the uninstaller's `stop --all --app-under <B>`). */
static int mode_run_node(int argc, wchar_t **argv) {
  const wchar_t *limit = NULL, *out = NULL;
  wchar_t *node, *note = NULL, *line;
  hlg_wbuf cl = {0}, text = {0};
  run_result r;
  int k = 2;
  for (; k + 1 < argc; k += 2) {
    if (wcscmp(argv[k], L"--limit") == 0) limit = argv[k + 1];
    else if (wcscmp(argv[k], L"--out") == 0) out = argv[k + 1];
    else break;
  }
  if (k < argc && wcscmp(argv[k], L"--") == 0) k++;
  if (!limit || !out || k >= argc || _wtoi(limit) <= 0) return usage(L"--run-node --limit <ms> --out <file> [--] <args…>");
  node = find_node(&note);
  free(note);
  if (!node) { write_utf16_file(out, NULL, 0); return EXIT_NO_NODE; }
  hlg_quote_arg(&cl, (const hlg_u16 *)node, wcslen(node));
  for (; k < argc; k++) {
    wb_puts(&cl, L" ");
    hlg_quote_arg(&cl, (const hlg_u16 *)argv[k], wcslen(argv[k]));
  }
  line = wb_str(&cl);
  if (!line) return 2;
  run_capture(node, line, (DWORD)_wtoi(limit), 1, 1 << 20, &r);
  hlg_utf8_to16(&text, r.out.p, r.out.n);
  write_utf16_file(out, text.p, text.n);
  hlg_wbuf_free(&text);
  hlg_buf_free(&r.out);
  if (!r.started) return EXIT_NO_NODE;
  if (r.timed_out) return EXIT_LIMIT;
  return (int)r.code;
}

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE prev, PWSTR cmd, int show) {
  int argc = 0, rc;
  wchar_t **argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  (void)prev;
  (void)cmd;
  (void)show;
  g_inst = inst;
  if (!argv) return 2;
  if (argc >= 2 && wcscmp(argv[1], L"--install-json") == 0) rc = mode_install_json(argc, argv);
  else if (argc >= 2 && wcscmp(argv[1], L"--path") == 0) rc = mode_path(argc, argv);
  else if (argc >= 2 && wcscmp(argv[1], L"--check-deps") == 0) rc = mode_check_deps(argc, argv);
  else if (argc >= 2 && wcscmp(argv[1], L"--lnk-target") == 0) rc = mode_lnk_target(argc, argv);
  else if (argc >= 2 && wcscmp(argv[1], L"--pick-folder") == 0) rc = mode_pick_folder(argc, argv);
  else if (argc >= 2 && wcscmp(argv[1], L"--confirm") == 0) rc = mode_confirm(argc, argv);
  else if (argc >= 2 && wcscmp(argv[1], L"--message") == 0) rc = mode_message(argc, argv);
  else if (argc >= 2 && wcscmp(argv[1], L"--run-node") == 0) rc = mode_run_node(argc, argv);
  else rc = mode_start(argc, argv);
  LocalFree(argv);
  return rc;
}
