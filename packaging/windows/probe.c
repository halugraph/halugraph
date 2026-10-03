/*
 * probe.exe — test-only (packaging/windows.test.ts, real Windows): looks at the top-level windows of ONE process tree
 * (never the whole desktop, so a test cannot touch the user's windows) and answers dialogs found by a run-keyed title.
 * Console subsystem; output UTF-8 lines.
 *
 *   probe tree <pid>                                  the tree's processes: `<pid> <parent> <exe>`
 *   probe windows <pid>                               the tree's visible top-level windows: `<hwnd> <pid> <class> <title>`
 *   probe press <pid> <title part> <action> [<ms>]    waits (default 30 s) for a visible top-level window of the tree
 *                                                     whose title holds <title part>, then:
 *                                                       task:<id>   TDM_CLICK_BUTTON <id> (a task dialog's button)
 *                                                       command:<id> WM_COMMAND <id> (the folder dialog: 1 OK, 2 Cancel)
 *                                                       wait        nothing (the dialog is up)
 *                                                     exit 0 pressed, 1 no such window in time, 2 usage
 *
 * Built with: zig cc -target x86_64-windows-gnu -Os -s -municode probe.c -o probe.exe
 */
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <tlhelp32.h>
#include <commctrl.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

#define MAX_TREE 4096

static DWORD tree[MAX_TREE];
static int treeCount;

/** The pids of `root` and of every process descended from it (repeated until no new one appears). */
static void load_tree(DWORD root) {
  int grew = 1;
  treeCount = 0;
  tree[treeCount++] = root;
  while (grew) {
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    PROCESSENTRY32W pe;
    grew = 0;
    if (snap == INVALID_HANDLE_VALUE) return;
    pe.dwSize = sizeof pe;
    if (Process32FirstW(snap, &pe)) {
      do {
        int k, known = 0, parentIn = 0;
        for (k = 0; k < treeCount; k++) {
          if (tree[k] == pe.th32ProcessID) known = 1;
          if (tree[k] == pe.th32ParentProcessID) parentIn = 1;
        }
        if (!known && parentIn && pe.th32ProcessID != pe.th32ParentProcessID && treeCount < MAX_TREE) {
          tree[treeCount++] = pe.th32ProcessID;
          grew = 1;
        }
      } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
  }
}

static int in_tree(DWORD pid) {
  int k;
  for (k = 0; k < treeCount; k++) if (tree[k] == pid) return 1;
  return 0;
}

static void out(const wchar_t *fmt, ...) {
  wchar_t w[2048];
  char u[8192];
  va_list ap;
  int n;
  DWORD written;
  va_start(ap, fmt);
  _vsnwprintf(w, 2047, fmt, ap);
  va_end(ap);
  w[2047] = 0;
  n = WideCharToMultiByte(CP_UTF8, 0, w, -1, u, sizeof u, NULL, NULL);
  if (n > 1) {
    WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), u, (DWORD)(n - 1), &written, NULL);
    WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), "\n", 1, &written, NULL);
  }
}

typedef struct {
  const wchar_t *part;
  HWND found;
  int list;
} search;

static BOOL CALLBACK each_window(HWND w, LPARAM lp) {
  search *s = (search *)lp;
  DWORD pid = 0;
  wchar_t title[512], cls[128];
  GetWindowThreadProcessId(w, &pid);
  if (!in_tree(pid) || !IsWindowVisible(w)) return TRUE;
  title[0] = cls[0] = 0;
  GetWindowTextW(w, title, 512);
  GetClassNameW(w, cls, 128);
  if (s->list) {
    out(L"%p %lu %ls %ls", (void *)w, (unsigned long)pid, cls, title);
    return TRUE;
  }
  /* a dialog (#32770): the folder dialog and task dialogs are; halugraph.exe's own owner window is not */
  if (wcscmp(cls, L"#32770") == 0 && wcsstr(title, s->part)) {
    s->found = w;
    return FALSE;
  }
  return TRUE;
}

int wmain(int argc, wchar_t **argv) {
  DWORD pid;
  if (argc < 3) return 2;
  pid = (DWORD)wcstoul(argv[2], NULL, 10);
  if (wcscmp(argv[1], L"tree") == 0) {
    HANDLE snap;
    PROCESSENTRY32W pe;
    load_tree(pid);
    snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 2;
    pe.dwSize = sizeof pe;
    if (Process32FirstW(snap, &pe)) {
      do {
        if (in_tree(pe.th32ProcessID)) out(L"%lu %lu %ls", (unsigned long)pe.th32ProcessID, (unsigned long)pe.th32ParentProcessID, pe.szExeFile);
      } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return 0;
  }
  if (wcscmp(argv[1], L"windows") == 0) {
    search s = {L"", NULL, 1};
    load_tree(pid);
    EnumWindows(each_window, (LPARAM)&s);
    return 0;
  }
  if (wcscmp(argv[1], L"press") == 0 && argc >= 5) {
    DWORD limit = argc >= 6 ? (DWORD)wcstoul(argv[5], NULL, 10) : 30000;
    ULONGLONG start = GetTickCount64();
    const wchar_t *action = argv[4];
    for (;;) {
      search s = {argv[3], NULL, 0};
      load_tree(pid);
      EnumWindows(each_window, (LPARAM)&s);
      if (s.found) {
        if (wcsncmp(action, L"task:", 5) == 0) PostMessageW(s.found, TDM_CLICK_BUTTON, (WPARAM)wcstoul(action + 5, NULL, 10), 0);
        else if (wcsncmp(action, L"command:", 8) == 0) PostMessageW(s.found, WM_COMMAND, MAKEWPARAM((WORD)wcstoul(action + 8, NULL, 10), BN_CLICKED), 0);
        else if (wcscmp(action, L"wait") != 0) return 2;
        return 0;
      }
      if (GetTickCount64() - start >= limit) return 1;
      Sleep(50);
    }
  }
  return 2;
}
