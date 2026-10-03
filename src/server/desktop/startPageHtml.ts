/**
 * The start page's one HTML document (spec §14.6; installers): a path field, **Up**, the subfolders, **New folder…**,
 * the recent folders and **Open**, the question of §14.5 (`confirmTitle`, `confirmYes`, `confirmNo`; the filled text
 * comes from the server) and the refusals. One inline `<script>` and one `<style>`, both constant, so the CSP
 * (`START_PAGE_CSP`) names their SHA-256 hashes, computed once at load. The UI's colours (src/ui/theme.ts), dark by
 * default and light by `prefers-color-scheme`; the UI's favicon as icon and mark (the only images: `data:` URIs).
 *
 * The script talks only to `/start/api/` (relative URLs, same origin), puts every server value into the page as
 * text, joins a folder name onto the shown path with that path's separator (`C:\…` and `\\server\share\…` take `\`),
 * and after a 200 shows the project's URL as a link and navigates there.
 *
 * Words of the page itself that the spec does not list are in `START_PAGE_WORDS` (§14.6 names Up, New folder… and
 * Open).
 */
import { createHash } from 'node:crypto';
import { DESKTOP_TEXT } from '../../shared/desktop';

/** The page's words (spec §14.6 and the confirm texts of §14.5). `<url>` in `opening` is the project's URL. */
export const START_PAGE_WORDS = {
  title: 'halugraph — open a project',
  brand: 'halugraph',
  heading: DESKTOP_TEXT.pickerTitle,
  folder: 'Folder',
  folders: 'Folders',
  up: 'Up',
  noFolders: 'No folders in here',
  newFolder: 'New folder…',
  newFolderName: 'Name of the new folder',
  create: 'Create and open',
  cancel: 'Cancel',
  open: 'Open',
  recent: 'Recent',
  opening: 'Opening <url> …',
  stopped: 'This start page has stopped. Open halugraph again.',
  confirmTitle: DESKTOP_TEXT.confirmTitle,
  confirmYes: DESKTOP_TEXT.confirmYes,
  confirmNo: DESKTOP_TEXT.confirmNo,
} as const;

/** The UI's favicon (src/ui/index.html; startPageHtml.test.ts compares them). */
const ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M6 7C12 7 10 17 18 17' fill='none' stroke='%238a7cf0' stroke-width='2' stroke-linecap='round'/%3E%3Crect x='2' y='4' width='7' height='6' rx='2' fill='%233794ff'/%3E%3Crect x='15' y='3' width='7' height='6' rx='2' fill='%238a7cf0'/%3E%3Crect x='15' y='14' width='7' height='6' rx='2' fill='%23c586c0'/%3E%3C/svg%3E";

/** A folder glyph, used as a CSS mask (coloured by the text colour). */
const FOLDER_MASK =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M1 3.5A1.5 1.5 0 0 1 2.5 2h3.4l1.6 1.6h6A1.5 1.5 0 0 1 15 5.1v7.4a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 12.5z'/%3E%3C/svg%3E";

export const START_PAGE_STYLE = `
:root{color-scheme:dark light;--bg:#181818;--card:#1f1f1f;--border:#2b2b2b;--text:#cccccc;--muted:#8b949e;--input:#313131;--input-border:#3c3c3c;--hover:#2a2d2e;--accent:#0078d4;--error:#f85149;--ask:rgba(0,120,212,.16)}
@media (prefers-color-scheme: light){:root{--bg:#f8f8f8;--card:#ffffff;--border:#e5e5e5;--text:#3b3b3b;--muted:#767676;--input:#ffffff;--input-border:#cecece;--hover:#f0f0f0;--accent:#005fb8;--error:#d1242f;--ask:rgba(0,95,184,.08)}}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{margin:0;min-height:100%;background:var(--bg);color:var(--text)}
body{font:13px/1.5 Inter,'Segoe UI',system-ui,-apple-system,BlinkMacSystemFont,Roboto,'Helvetica Neue',Arial,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:760px;margin:48px auto;padding:24px 28px 28px;background:var(--card);border:1px solid var(--border);border-radius:8px}
.brand{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600}
.brand img{width:22px;height:22px}
h1{margin:14px 0 20px;font-size:18px;font-weight:600;line-height:1.35}
h2{margin:0 0 8px;font-size:13px;font-weight:600}
.row{display:flex;gap:8px;align-items:center}
input[type=text]{flex:1;min-width:0;height:32px;padding:0 10px;border:1px solid var(--input-border);border-radius:4px;background:var(--input);color:var(--text);font:inherit}
#path,#recent button{font-family:'JetBrains Mono','Cascadia Code','Fira Code','SF Mono',Menlo,Consolas,'Liberation Mono',monospace;font-size:12px}
button{height:32px;padding:0 14px;border:1px solid var(--input-border);border-radius:4px;background:var(--input);color:var(--text);font:inherit;font-weight:500;white-space:nowrap;cursor:pointer}
button:hover:not(:disabled){background:var(--hover)}
button:disabled{opacity:.5;cursor:default}
button.primary{border-color:var(--accent);background:var(--accent);color:#ffffff}
button.primary:hover:not(:disabled){background:var(--accent);filter:brightness(1.12)}
input:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.list{margin:12px 0 0;padding:4px;list-style:none;border:1px solid var(--border);border-radius:4px;max-height:min(50vh,420px);overflow:auto}
.list button{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;border:0;border-radius:3px;background:transparent;font-weight:400;text-align:left}
.list button span{overflow:hidden;text-overflow:ellipsis}
#folders button::before{content:"";flex:none;width:16px;height:16px;background:currentColor;opacity:.7;-webkit-mask:url("${FOLDER_MASK}") center/contain no-repeat;mask:url("${FOLDER_MASK}") center/contain no-repeat}
#folders button.dot{color:var(--muted)}
.empty{margin:12px 0 0;padding:20px;border:1px dashed var(--border);border-radius:4px;color:var(--muted);text-align:center}
.actions{display:flex;justify-content:space-between;gap:8px;margin-top:16px;flex-wrap:wrap}
.newrow{margin-top:12px;flex-wrap:wrap}
.error{margin-top:16px;padding:10px 12px;border:1px solid var(--error);border-radius:4px;color:var(--error);overflow-wrap:anywhere}
.error span{display:block}
.error span+span{margin-top:4px;color:var(--text)}
.ask{margin-top:16px;padding:16px;border:1px solid var(--accent);border-radius:6px;background:var(--ask)}
.ask p{margin:0 0 14px;overflow-wrap:anywhere}
.ask .actions{justify-content:flex-end;margin-top:0}
.status{margin-top:16px;color:var(--muted);overflow-wrap:anywhere}
.status a{color:var(--accent)}
.recent{margin-top:24px;padding-top:16px;border-top:1px solid var(--border)}
.recent .list{margin-top:0;max-height:none}
@media (max-width:600px){main{margin:0;padding:16px;border:0;border-radius:0;min-height:100vh}h1{font-size:16px}.actions button,.newrow button{flex:1}.newrow input{flex-basis:100%}}
`;

/** The script's words, `<` escaped so nothing inside can end the script element. */
const SCRIPT_WORDS = JSON.stringify({ opening: START_PAGE_WORDS.opening, stopped: START_PAGE_WORDS.stopped }).replace(/</g, '\\u003c');

export const START_PAGE_SCRIPT =
  `
(function () {
  'use strict';
  var T = ${SCRIPT_WORDS};` +
  String.raw`
  function $(id) { return document.getElementById(id); }
  var pathField = $('path'), upBtn = $('up'), list = $('folders'), empty = $('empty'), newBtn = $('new'), openBtn = $('open');
  var newRow = $('newrow'), newName = $('newname'), createBtn = $('create'), cancelBtn = $('cancel');
  var errorBox = $('error'), askBox = $('ask'), askText = $('asktext'), yesBtn = $('yes'), noBtn = $('no');
  var statusBox = $('status'), recentBox = $('recentbox'), recentList = $('recent');
  var shown = null, busy = false, dead = false, pending = null;

  function sepOf(p) { return /^[A-Za-z]:[\\\/]/.test(p) || /^\\\\/.test(p) ? '\\' : '/'; }
  function joinPath(base, name) {
    var last = base.charAt(base.length - 1);
    return last === '/' || last === '\\' ? base + name : base + sepOf(base) + name;
  }
  function call(url, body) {
    var init = body === undefined
      ? { headers: { accept: 'application/json' } }
      : { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) };
    return fetch(url, init).then(function (res) {
      return res.json().then(function (data) { return { status: res.status, data: data }; }, function () { return { status: res.status, data: null }; });
    }, function () { return { status: 0, data: null }; });
  }
  function controls() {
    var all = [pathField, upBtn, newBtn, openBtn, newName, createBtn, cancelBtn, yesBtn, noBtn];
    var more = document.querySelectorAll('.list button');
    for (var i = 0; i < more.length; i++) all.push(more[i]);
    return all;
  }
  function setBusy(on) {
    busy = on;
    var all = controls();
    for (var i = 0; i < all.length; i++) all[i].disabled = on || dead;
    if (!on && !dead) upBtn.disabled = !shown || shown.parent === null;
  }
  function hideMessages() {
    errorBox.hidden = true;
    errorBox.replaceChildren();
    askBox.hidden = true;
    pending = null;
  }
  function showError(text, hint) {
    var parts = [text];
    if (typeof hint === 'string' && hint) parts.push(hint);
    errorBox.replaceChildren.apply(errorBox, parts.map(function (t) { var s = document.createElement('span'); s.textContent = t; return s; }));
    errorBox.hidden = false;
  }
  function stopped() {
    dead = true;
    hideMessages();
    showError(T.stopped);
    setBusy(true);
  }
  function folderButton(text, onClick, cls) {
    var b = document.createElement('button');
    b.type = 'button';
    if (cls) b.className = cls;
    b.title = text;
    var s = document.createElement('span');
    s.textContent = text;
    b.appendChild(s);
    b.addEventListener('click', onClick);
    var li = document.createElement('li');
    li.appendChild(b);
    return li;
  }
  function render(data) {
    shown = data;
    pathField.value = data.path;
    list.replaceChildren.apply(list, data.folders.map(function (name) {
      return folderButton(name, function () { listAt(joinPath(data.path, name)); }, name.charAt(0) === '.' ? 'dot' : '');
    }));
    list.hidden = data.folders.length === 0;
    empty.hidden = data.folders.length > 0;
    list.scrollTop = 0;
    setBusy(busy);
  }
  function listAt(p) {
    if (busy || dead) return;
    hideMessages();
    call('api/folders' + (p === undefined ? '' : '?path=' + encodeURIComponent(p))).then(function (r) {
      if (dead) return;
      if (r.status === 200 && r.data && typeof r.data.path === 'string' && Array.isArray(r.data.folders)) render(r.data);
      else if (r.status === 400 && r.data && typeof r.data.error === 'string') showError(r.data.error, r.data.hint);
      else stopped();
    });
  }
  function opening(url) {
    dead = true;
    var parts = T.opening.split('<url>');
    var a = document.createElement('a');
    a.href = url;
    a.textContent = url;
    statusBox.replaceChildren(document.createTextNode(parts[0]), a, document.createTextNode(parts.slice(1).join('<url>')));
    statusBox.hidden = false;
    setBusy(true);
    window.location.assign(url);
  }
  function openWith(body) {
    if (busy || dead) return;
    hideMessages();
    setBusy(true);
    call('api/open', body).then(function (r) {
      if (dead) return;
      if (r.status === 200 && r.data && typeof r.data.url === 'string') {
        if (/^https?:\/\//.test(r.data.url)) { opening(r.data.url); return; }
        stopped();
        return;
      }
      setBusy(false);
      if (r.status === 409 && r.data && typeof r.data.ask === 'string') {
        pending = body;
        askText.textContent = r.data.ask;
        askBox.hidden = false;
        yesBtn.focus();
      } else if (r.status !== 404 && r.data && typeof r.data.error === 'string') {
        showError(r.data.error, r.data.hint);
      } else {
        stopped();
      }
    });
  }
  function typedPath() { return pathField.value.trim(); }

  pathField.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); listAt(typedPath()); } });
  upBtn.addEventListener('click', function () { if (shown && shown.parent !== null) listAt(shown.parent); });
  openBtn.addEventListener('click', function () { openWith({ path: typedPath() }); });
  newBtn.addEventListener('click', function () { newRow.hidden = false; newName.value = ''; newName.focus(); });
  function create() { openWith({ path: typedPath(), newFolder: newName.value }); }
  createBtn.addEventListener('click', create);
  newName.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); create(); }
    else if (e.key === 'Escape') { newRow.hidden = true; newBtn.focus(); }
  });
  cancelBtn.addEventListener('click', function () { newRow.hidden = true; newBtn.focus(); });
  yesBtn.addEventListener('click', function () {
    var body = pending;
    if (!body) return;
    var again = { path: body.path, confirm: true };
    if (body.newFolder !== undefined) again.newFolder = body.newFolder;
    openWith(again);
  });
  noBtn.addEventListener('click', function () { askBox.hidden = true; pending = null; pathField.focus(); });
  askBox.addEventListener('keydown', function (e) { if (e.key === 'Escape') noBtn.click(); });

  listAt();
  call('api/recent').then(function (r) {
    if (dead || r.status !== 200 || !r.data || !Array.isArray(r.data.folders) || r.data.folders.length === 0) return;
    recentList.replaceChildren.apply(recentList, r.data.folders.map(function (f) {
      return folderButton(f, function () { openWith({ path: f }); });
    }));
    recentBox.hidden = false;
    setBusy(busy);
  });
})();
`;

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const W = START_PAGE_WORDS;

export const START_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="referrer" content="no-referrer">
<title>${esc(W.title)}</title>
<link rel="icon" type="image/svg+xml" href="${ICON}">
<style>${START_PAGE_STYLE}</style>
</head>
<body>
<main>
<div class="brand"><img class="mark" src="${ICON}" alt="" width="22" height="22"><span>${esc(W.brand)}</span></div>
<h1 id="heading">${esc(W.heading)}</h1>
<div class="row">
<button id="up" type="button" disabled>${esc(W.up)}</button>
<input id="path" type="text" aria-label="${esc(W.folder)}" spellcheck="false" autocomplete="off" autocapitalize="off">
</div>
<ul id="folders" class="list" aria-label="${esc(W.folders)}"></ul>
<p id="empty" class="empty" hidden>${esc(W.noFolders)}</p>
<div class="row newrow" id="newrow" hidden>
<input id="newname" type="text" aria-label="${esc(W.newFolderName)}" placeholder="${esc(W.newFolderName)}" spellcheck="false" autocomplete="off">
<button id="create" type="button" class="primary">${esc(W.create)}</button>
<button id="cancel" type="button">${esc(W.cancel)}</button>
</div>
<div class="actions">
<button id="new" type="button">${esc(W.newFolder)}</button>
<button id="open" type="button" class="primary">${esc(W.open)}</button>
</div>
<div id="error" class="error" role="alert" hidden></div>
<section id="ask" class="ask" role="alertdialog" aria-labelledby="asktitle" aria-describedby="asktext" hidden>
<h2 id="asktitle">${esc(W.confirmTitle)}</h2>
<p id="asktext"></p>
<div class="actions"><button id="no" type="button">${esc(W.confirmNo)}</button><button id="yes" type="button" class="primary">${esc(W.confirmYes)}</button></div>
</section>
<p id="status" class="status" role="status" hidden></p>
<section id="recentbox" class="recent" hidden>
<h2>${esc(W.recent)}</h2>
<ul id="recent" class="list"></ul>
</section>
</main>
<script>${START_PAGE_SCRIPT}</script>
</body>
</html>
`;

/** `'sha256-<base64>'` of a script or style source (a CSP source expression). */
export function sourceHash(source: string): string {
  return `'sha256-${createHash('sha256').update(source, 'utf8').digest('base64')}'`;
}

/** The page's Content-Security-Policy: only its own script and style, `data:` images, fetches to itself. */
export const START_PAGE_CSP = [
  "default-src 'none'",
  `script-src ${sourceHash(START_PAGE_SCRIPT)}`,
  `style-src ${sourceHash(START_PAGE_STYLE)}`,
  'img-src data:',
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');
