#!/bin/sh
# halugraph release on ornio (spec §13.9 "Releases"). Run as root, from the copied build:
#
#   sudo deploy/ornio/release.sh [--force] [--no-downloads] <dir>
#                                                             install the build in <dir> as a new release, switch to it
#   sudo deploy/ornio/release.sh [--force] --rollback <name>  switch to /opt/halugraph/releases/<name> (an older one, or
#                                                             one a refused switch left installed)
#   sudo deploy/ornio/release.sh --og <name>                  take the editor screenshot of an installed release again
#   deploy/ornio/release.sh --help
#   --force: restart wsd even while it runs volume maintenance (its stop then waits for it, up to 6 h)
#   --no-downloads: release without the desktop packages (dist/downloads/ is not copied; spec §14.9) — before the first
#                   packaged release, or a cloud hotfix
#
# <dir> holds `npm run build`'s output plus the files it needs: bin/ dist/ deploy/ templates/ package.json
# (dist/build-info.json names the release <version>-<sha7>). The release name is the version everything runs
# under (spec §13.9): the gateway's and wsd's config.version, the image wsd starts (halugraph-workspace:<name>), the
# workspace containers' label, data_dir/ui/<name>/ and what /_/health reports. The script:
#   1. checks the build (cloud bundle, UI, dashboard, launcher, templates, the workspace Dockerfile, (plugins) the
#      plugin catalogue, seed script and check, the screenshot script), (installers) the desktop packages of
#      `npm run package` + `npm run sign-release` — dist/downloads/latest.json, latest.json.sig and every file it
#      names, then the build's own `halugraph-cloud downloads --check` (the gateway's reader, spec §13.14
#      Downloads), so a release never goes live with downloads its gateway would drop (--no-downloads skips this) —
#      and the pins of deploy/workspace/versions.env (none UNSET: fill them in first, README.md step 7; (plugins) the
#      two plugin pins both commits or both none);
#   2. copies it, root-owned, to /opt/halugraph/releases/.<version>-<sha7>.partial/;
#   3. builds the workspace image natively with every pin as a --build-arg: halugraph-workspace:candidate-<name>
#      (cold 5–10 min; a release-only rebuild < 1 min, the halugraph layer is last);
#   4. runs a smoke container (no network, read-only, every capability dropped; named, with --init, ended by the host
#      after SMOKE_LIMIT = 15 min): halugraph, node, git, claude, codex and opencode answer --version (opencode: a 1.x,
#      with its update check off), halugraph init creates a project,
#      (plugins) Claude Code's plugin seed passes deploy/workspace/claude-plugins-check.cjs on that project (its static
#      checks, then two `claude -p` sessions — with and without CLAUDE_CODE_SYNC_PLUGIN_INSTALL — against a
#      local stub that must load the seed's plugins and skills: "claude plugins: ok …" for versions.env's two plugin
#      pins, or "claude plugins: none …" when both are none),
#      Playwright's Chromium, Firefox and WebKit each open a page (deploy/workspace/playwright-check.cjs), and the
#      `chromium` / `firefox` wrappers on the PATH answer --version; only then the image is tagged
#      halugraph-workspace:<name> (what wsd starts) and the copy becomes the release;
#   4b. (before the tag) takes the editor screenshot for halugraph.com's link previews (spec §13.14): the release's
#      deploy/workspace/og-shot.mjs, mounted read-only into two more containers of the candidate (the smoke's
#      restrictions plus --init and --shm-size, a host time limit each), prints a 1200 × 630 and a 2400 × 1260 PNG on
#      stdout, captured with caps into a root-only work folder and checked here; they become og/editor.png and
#      og/editor@2x.png with og/shot.json and og/source (shot). A failed or invalid shot never stops the release: it
#      keeps the previous release's picture (source: previous <the release that took it>) or none, and says so;
#      `--og <name>` takes it again for an installed release (restarting only the gateway if that release is current);
#   5. asks wsd (on /run/halugraph-wsd/admin.sock) whether a volume repair / shrink / grow / retire runs — before step 2
#      and again here — and refuses while one does, also while wsd is stopping on its own and waits for one (ping's
#      stopping: true), and when wsd does not answer while systemd says it is anything but inactive / failed (wsd's
#      stop would wait for it: resize2fs must never be cut short; --force restarts anyway, and the restart then
#      waits); switches /opt/halugraph/current atomically and restarts halugraph-wsd, halugraph-ai (where it is enabled)
#      and halugraph-gateway (running workspaces keep their image until their next start; the UI offers "Restart
#      workspace"). halugraph-ai.service is enabled only where the owner turned halugraph AI on (spec §13.17); its stop
#      drains requests up to 30 s. A unit, drop-in or tmpfiles snippet of the release that differs from the installed
#      one is a note (halugraph-ai.service only when installed);
#   6. checks /_/health on the gateway socket reports the new release name.
# --rollback first runs the target release's own `halugraph-cloud doctor --no-probe --json --config
# /etc/halugraph/cloud.yaml` and refuses to switch when its configuration check fails, naming the reason: an older
# gateway refuses keys it does not know (publish_domain, publishing, project_templates, ai …) and would not start, and
# an ACL entry key it does not know (publish, ai_daily_usd) denies every login (spec §13.13 "Upgrades and rollbacks",
# §13.17); remove them first (README.md "Rollback"). It also refuses when that doctor's brand check fails (a pack its
# gateway would not start with, spec §13.18); while cloud.yaml has brand:, step 5 asks a new release the same before it switches. It refuses while halugraph-ai.service is enabled and the target
# release has no ai-broker (a release from before halugraph AI: stop and disable the unit first). It also refuses a
# release that caps the uplink through an IFB while net_up_mbit is set — in limits of cloud.yaml or in an ACL entry; an
# ACL it cannot read refuses too (spec §13.4, §13.9: such a release's bundle names hlgup<n>; ornio's kernel has no IFB,
# so its wsd would fail every start with an uplink cap).
# Nothing is deleted: older releases stay for a rollback (each with its own og/). Every command has fixed arguments;
# set -eu stops at the first failure, before `current` changes — except inside the screenshot step, which falls back.
set -eu

RELEASES=/opt/halugraph/releases
CURRENT=/opt/halugraph/current
GATEWAY_SOCKET=/run/halugraph/gateway.sock
CONFIG=/etc/halugraph/cloud.yaml
# the ACL of a cloud.yaml without an acl: key (the gateway's default)
ACL_DEFAULT=/etc/halugraph/acl.yaml
# where the installed units, their drop-ins and the tmpfiles snippet are (warn_changed_units)
SYSTEMD_DIR=/etc/systemd/system
TMPFILES_DIR=/etc/tmpfiles.d
SSHD_DIR=/etc/ssh/sshd_config.d
IMAGE=halugraph-workspace
WSD_ADMIN_SOCKET=/run/halugraph-wsd/admin.sock
NODE=/usr/bin/node
# the screenshot step's host time limits (seconds, per container; og-shot's own --timeout-ms is 30 s less)
OG_LIMIT_1=300
OG_LIMIT_2=180
# the smoke container's host time limit (seconds; a smoke takes about a minute, each plugin check session up to 65 s)
SMOKE_LIMIT=900
FORCE=0
NO_DOWNLOADS=0

usage() {
  sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
}

die() {
  echo "release: $*" >&2
  exit 1
}

need_root() {
  [ "$(id -u)" = 0 ] || die "run me as root (sudo deploy/ornio/release.sh …)"
}

# POSIX sh has no local variables: function variables start with "_" so they never clobber the script's own.

# Read one string field of a small JSON file without a JSON parser (the file is our own build output).
json_field() {
  grep -o "\"$2\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" "$1" | head -n 1 | sed 's/.*:[[:space:]]*"\([^"]*\)"$/\1/'
}

valid_name() {
  # <version>-<sha7>: digits, letters, dots, hyphens; never a path
  printf '%s' "$1" | grep -Eq '^[0-9A-Za-z][0-9A-Za-z.+-]{0,62}-([0-9a-f]{7}|nogit)$'
}

switch_current() {
  _target=$1
  ln -sfn "$_target" "$CURRENT.new"
  mv -T "$CURRENT.new" "$CURRENT"
  echo "release: current -> $_target"
}

restart_services() {
  systemctl daemon-reload
  systemctl restart halugraph-wsd.service
  # (halugraph AI, spec §13.17) the broker only where the owner turned it on (README.md "halugraph AI"); it drains ≤ 30 s
  if systemctl is-enabled --quiet halugraph-ai.service; then
    systemctl restart halugraph-ai.service
  fi
  systemctl restart halugraph-gateway.service
}

# Which volume maintenance wsd runs, asked on its admin socket (ping's "maintenance" rows; wsd is the only one that
# knows): one line per item. Exit 0 none, 3 some, 4 wsd did not say (no list in its answer, no answer in 10 s), 5 its
# socket does not answer (wsd not running, starting, hung, or an older wsd that closes it while it stops), 6 wsd is
# stopping and waits for the maintenance listed (ping's "stopping": while it waits, admin.sock answers ping only),
# 7 wsd is stopping with nothing to wait for (it exits in a moment).
wsd_maintenance() {
  "$NODE" -e '
const net = require("net");
const sock = net.createConnection(process.argv[1]);
let buf = "";
const timer = setTimeout(() => { console.log("no answer in 10 s"); process.exit(4); }, 10000);
sock.on("error", (e) => {
  clearTimeout(timer);
  if (e.code === "ENOENT" || e.code === "ECONNREFUSED") process.exit(5);
  console.log(e.message);
  process.exit(4);
});
sock.on("connect", () => sock.end("{\"verb\":\"ping\"}\n"));
sock.on("data", (c) => (buf += c));
sock.on("end", () => {
  clearTimeout(timer);
  let a = null;
  try { a = JSON.parse(buf.split("\n")[0]); } catch {}
  if (!a || a.ok !== true || !Array.isArray(a.maintenance)) { console.log("no maintenance list in its answer: " + buf.slice(0, 200).trim()); process.exit(4); }
  for (const m of a.maintenance) console.log("  #" + m.seq + " " + m.verb + " since " + m.since + (m.running ? "" : " (waiting for its lock)"));
  if (a.stopping === true) process.exit(a.maintenance.length > 0 ? 6 : 7);
  process.exit(a.maintenance.length > 0 ? 3 : 0);
});
' "$WSD_ADMIN_SOCKET"
}

# Refuse (die) while wsd runs volume maintenance, unless --force. $1: what to add to the refusal.
check_maintenance() {
  if [ "$FORCE" = 1 ]; then
    echo "release: --force: not asking wsd about volume maintenance (a restart of wsd waits for a running one, up to 6 h)" >&2
    return 0
  fi
  _status=0
  _list=$(wsd_maintenance) || _status=$?
  case "$_status" in
    0) echo "release: wsd: no volume maintenance runs" ;;
    3) die "wsd is running volume maintenance:
$_list
release: restarting wsd now would wait for it (resize2fs must never be cut short; up to 6 h). Run this again when it is
release: done (journalctl -u halugraph-wsd), or pass --force to restart anyway (the restart then waits for it).${1:-}" ;;
    6) die "wsd is stopping and waits for volume maintenance:
$_list
release: a restart now would put systemd's stop timeout (6 h, then SIGKILL) on it — resize2fs must never be cut short.
release: wsd exits by itself once it is done (journalctl -u halugraph-wsd); run this again then, or pass --force.${1:-}" ;;
    7) echo "release: wsd is stopping (no volume maintenance to wait for)" ;;
    5)
      # no answer: only a unit that is inactive or failed is surely not running maintenance; anything else (stopping —
      # an older wsd closes admin.sock while it waits —, starting, hung, or no answer from systemctl) is refused
      _state=$(systemctl is-active halugraph-wsd.service 2>/dev/null || true)
      case "$_state" in
        inactive | failed) echo "release: wsd is not running ($_state; no volume maintenance to wait for)" ;;
        *) die "wsd does not answer on $WSD_ADMIN_SOCKET, but systemd says it is ${_state:-in an unknown state}: it may be
release: stopping and waiting for volume maintenance, or starting. Look at journalctl -u halugraph-wsd and run this again
release: in a moment, or pass --force (a restart of a wsd that runs maintenance waits for it, up to 6 h).${1:-}" ;;
      esac
      ;;
    *) die "wsd did not say whether volume maintenance runs ($_list); look at journalctl -u halugraph-wsd, or pass --force${1:-}" ;;
  esac
}

# The public host of cloud.yaml (the gateway answers 421 to any other Host).
public_host() {
  _host=$(sed -n 's|^public_url:[[:space:]]*https\{0,1\}://\([A-Za-z0-9.-]*\).*|\1|p' "$CONFIG" 2>/dev/null | head -n 1)
  echo "${_host:-halugraph.com}"
}

check_health() {
  _version=$1
  _host=$(public_host)
  _i=0
  while [ $_i -lt 30 ]; do
    if _body=$(curl -fsS --max-time 3 --unix-socket "$GATEWAY_SOCKET" -H "Host: $_host" http://halugraph.invalid/_/health 2>/dev/null); then
      case "$_body" in
        *"\"version\":\"$_version\""*) echo "release: /_/health answers $_body"; return 0 ;;
        *) die "/_/health answers $_body — expected version $_version${ROLLBACK_HINT:-}" ;;
      esac
    fi
    _i=$((_i + 1))
    sleep 1
  done
  die "the gateway does not answer /_/health on $GATEWAY_SOCKET (journalctl -u halugraph-gateway)${ROLLBACK_HINT:-}"
}

# The target release's own doctor must accept $CONFIG and the ACL before a rollback switches to it (spec §13.13
# "Upgrades and rollbacks"): its `config` and `acl` checks count — an ACL it refuses (an entry key it does not know,
# such as publish:) denies every login while /_/health still passes. The other checks run too (a few network probes,
# at most 5 min), and their findings are not this script's business. A detail is the parser's message (control
# characters masked). (brands, spec §13.18) A failed `brand` check counts as well, when there is one. $2: what to add to a
# refusal.
check_target_config() {
  _name=$1
  _cli="$RELEASES/$_name/bin/halugraph-cloud.js"
  [ -f "$_cli" ] || die "$RELEASES/$_name has no bin/halugraph-cloud.js — not a release to roll back to"
  _report=$(timeout 300 "$NODE" "$_cli" doctor --no-probe --json --config "$CONFIG" 2>/dev/null) || true
  _status=0
  _verdict=$(printf '%s' "$_report" | "$NODE" -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  let r = null;
  try { r = JSON.parse(s); } catch {}
  const find = (id) => (r && Array.isArray(r.findings) ? r.findings.find((x) => x && x.id === id) : null);
  const text = (f) => String(f.detail || f.status).replace(/[\u0000-\u001f\u007f-\u009f]/g, "?").slice(0, 800);
  const f = find("config");
  if (!f) { console.log("no configuration check in its answer"); process.exit(4); }
  if (f.status !== "pass") { console.log(text(f)); process.exit(3); }
  // the ACL as that release reads it: one it refuses denies every login (an entry key it does not know: publish)
  const a = find("acl");
  if (!a) { console.log("no ACL check in its answer"); process.exit(4); }
  if (a.status !== "pass") { console.log(text(a)); process.exit(5); }
  // (brands) only there while cloud.yaml has brand: and the release knows it; its gateway does not start with a pack it refuses
  const b = find("brand");
  if (b && b.status === "fail") { console.log(text(b)); process.exit(6); }
  process.exit(0);
});
') || _status=$?
  case "$_status" in
    0) echo "release: $_name's doctor accepts $CONFIG and the ACL" ;;
    3) die "$_name cannot read $CONFIG: $_verdict
release: remove the keys that release does not know first (e.g. publish_domain, publishing, project_templates, ai, brand;
release: README.md \"Rollback\"), then run this again — nothing was switched${2:-}" ;;
    5) die "$_name cannot read the ACL: $_verdict
release: its gateway would deny every login: remove the entry keys it does not know from /etc/halugraph/acl.yaml first
release: (publish: before publishing, ai_daily_usd: before halugraph AI; README.md \"Rollback\"), then run this
release: again — nothing was switched${2:-}" ;;
    6) die "$_name cannot use the brand pack: $_verdict
release: its gateway would not start: put a pack it takes in place, or remove brand: from $CONFIG
release: (README.md \"A brand of your own\"), then run this again — nothing was switched${2:-}" ;;
    *) die "$_name's doctor did not check $CONFIG ($_verdict) — nothing was switched; see why with:
release: sudo $NODE $_cli doctor --no-probe --config $CONFIG${2:-}" ;;
  esac
}

# (spec §13.4, §13.9) A release from 0.1.0-3f75389 to the last one before the container-egress uplink caps the uplink
# through an IFB device (its bundle names hlgup<n>): on a kernel without IFB (ornio's) its wsd fails every workspace
# start with an uplink cap, and its round stops those running with one. Refused while limits.net_up_mbit (cloud.yaml)
# or a net_up_mbit override (the ACL) is set — limits_max's is no cap. Comments are ignored. The ACL is the one
# cloud.yaml's acl: names (quotes dropped), else ACL_DEFAULT; one that cannot be read refuses too (fail closed: the
# target's doctor read an ACL, so a path this cannot follow is never taken for one without the override).
check_target_uplink() {
  grep -q 'hlgup' "$RELEASES/$1/dist/server/cloud.mjs" 2>/dev/null || return 0
  _acl=$(sed -n 's|^acl:[[:space:]]*\([^[:space:]#]*\).*|\1|p' "$CONFIG" 2>/dev/null | head -n 1 | tr -d "\"'")
  [ -n "$_acl" ] || _acl=$ACL_DEFAULT
  [ -f "$_acl" ] && [ -r "$_acl" ] || die "$1 caps the uplink through an IFB device (its bundle names hlgup<n>), and this script
release: cannot read the ACL $_acl to look for a net_up_mbit override — nothing was switched"
  _where=""
  if awk '/^[A-Za-z_][A-Za-z0-9_]*:/ { key = $0; sub(/:.*/, "", key) }
          { line = $0; sub(/#.*/, "", line) }
          key == "limits" && line ~ /net_up_mbit[[:space:]]*:/ { found = 1 }
          END { exit found ? 0 : 1 }' "$CONFIG" 2>/dev/null; then _where="limits in $CONFIG"; fi
  if grep -Eq '^[^#]*net_up_mbit[[:space:]]*:' "$_acl"; then _where="${_where:+$_where and }$_acl"; fi
  [ -z "$_where" ] || die "$1 caps the uplink through an IFB device (its bundle names hlgup<n>), which this host's kernel may lack:
release: its wsd would fail every workspace start with an uplink cap. Remove net_up_mbit from $_where first
release: (README.md \"Rollback\"), then run this again — nothing was switched"
}

# (halugraph AI, spec §13.17) While halugraph-ai.service is enabled, the target release must have the broker: one from
# before halugraph AI has no `ai-broker` subcommand (its bundle does not name it), and systemd would restart a unit it
# cannot run, again and again. The owner stops and disables the unit first (README.md "halugraph AI").
check_target_ai() {
  systemctl is-enabled --quiet halugraph-ai.service || return 0
  grep -q 'ai-broker' "$RELEASES/$1/dist/server/cloud.mjs" 2>/dev/null && return 0
  die "$1 has no halugraph AI broker (its bundle does not name ai-broker) while halugraph-ai.service is enabled:
release: stop and disable halugraph-ai.service first (README.md \"halugraph AI\") — nothing was switched"
}

# (installers) The desktop packages of the build in $1 for the release $2 (spec §14.9): dist/downloads/latest.json, its
# signature and every file it names, then the build's own `halugraph-cloud downloads --check` — the gateway's reader
# (spec §13.14 Downloads), with the trusted keys built into that release. Through its launcher, never by running
# dist/server/cloud.mjs: that bundle is a module, and run directly it does nothing (exit 0, no output).
downloads_refused() {
  die "dist/downloads/ would be refused: $1 — run npm run package and npm run sign-release (DEPLOY.md)"
}

check_downloads() {
  _dl="$1/dist/downloads"
  [ -f "$_dl/latest.json" ] || downloads_refused "there is no dist/downloads/latest.json"
  [ -f "$_dl/latest.json.sig" ] || downloads_refused "latest.json is not signed (no dist/downloads/latest.json.sig)"
  # the names latest.json lists, one per line: plain file names only (never a path), checked here before any is used
  _names=$("$NODE" -e '
let m = null;
try { m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch { console.log("latest.json is not JSON"); process.exit(3); }
if (!m || !Array.isArray(m.files) || m.files.length === 0) { console.log("latest.json lists no files"); process.exit(3); }
for (const f of m.files) {
  const n = f && typeof f.name === "string" ? f.name : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/.test(n)) { console.log("latest.json names a file that is not a plain name"); process.exit(3); }
  console.log(n);
}
' "$_dl/latest.json") || downloads_refused "$_names"
  for _f in $_names; do
    [ -f "$_dl/$_f" ] || downloads_refused "dist/downloads/$_f is missing (latest.json names it)"
  done
  _status=0
  _out=$(timeout 120 "$NODE" "$1/bin/halugraph-cloud.js" downloads --check "$_dl" --release "$2" 2>&1) || _status=$?
  _line=$(printf '%s\n' "$_out" | grep '^downloads: ' | tail -n 1 || true)
  case "$_status:$_line" in
    "0:downloads: ok — "*) echo "release: $_line" ;;
    "1:downloads: refused — "*) downloads_refused "${_line#downloads: refused — }" ;;
    *) downloads_refused "its check did not answer ($(printf '%s\n' "$_out" | LC_ALL=C tr -d '\000-\011\013-\037\177' | tail -n 3 | LC_ALL=C cut -c 1-300 | tr '\n' ' ' | sed 's/ *$//'))" ;;
  esac
}

# Notes for the operator, never a refusal: a file of the release in $1 that differs from the installed one. Each unit;
# (halugraph AI, spec §13.17) halugraph-ai.service only when it is installed (the owner installs it when turning
# halugraph AI on); each installed drop-in halugraph-*.service.d/*.conf against the release's file of the same name
# under deploy/ornio/*/ (a drop-in of the owner's own, with no such file, is not ours to judge); and
# /etc/tmpfiles.d/halugraph.conf when installed; (the local model) its tmpfiles file and sshd block when installed.
warn_changed_units() {
  for _unit in "$1"/deploy/ornio/systemd/*; do
    _uname=$(basename "$_unit")
    if [ "$_uname" = halugraph-ai.service ] && [ ! -e "$SYSTEMD_DIR/$_uname" ]; then
      continue
    fi
    if ! cmp -s "$_unit" "$SYSTEMD_DIR/$_uname"; then
      echo "release: note: $_uname differs from $SYSTEMD_DIR/$_uname — review it and install it (README.md, step 6)" >&2
    fi
  done
  for _drop in "$SYSTEMD_DIR"/halugraph-*.service.d/*.conf; do
    [ -f "$_drop" ] || continue
    _dname="$(basename "$(dirname "$_drop")")/$(basename "$_drop")"
    for _ours in "$1"/deploy/ornio/*/"$_dname"; do
      [ -f "$_ours" ] || continue
      if ! cmp -s "$_ours" "$_drop"; then
        echo "release: note: $_drop differs from this release's ${_ours#"$1"/} — review it and install it (README.md)" >&2
      fi
    done
  done
  if [ -e "$TMPFILES_DIR/halugraph.conf" ] && ! cmp -s "$1/deploy/ornio/tmpfiles/halugraph.conf" "$TMPFILES_DIR/halugraph.conf"; then
    echo "release: note: $TMPFILES_DIR/halugraph.conf differs from this release's deploy/ornio/tmpfiles/halugraph.conf — review it and install it (README.md \"halugraph AI\")" >&2
  fi
  if [ -e "$TMPFILES_DIR/halugraph-local.conf" ] && ! cmp -s "$1/deploy/ornio/tmpfiles/halugraph-local.conf" "$TMPFILES_DIR/halugraph-local.conf"; then
    echo "release: note: $TMPFILES_DIR/halugraph-local.conf differs from this release's deploy/ornio/tmpfiles/halugraph-local.conf — review it and install it (README.md \"A local model\")" >&2
  fi
  if [ -e "$SSHD_DIR/00-halugraph-local.conf" ] && ! cmp -s "$1/deploy/ornio/sshd/halugraph-local.conf" "$SSHD_DIR/00-halugraph-local.conf"; then
    echo "release: note: $SSHD_DIR/00-halugraph-local.conf differs from this release's deploy/ornio/sshd/halugraph-local.conf — review it and install it (README.md \"A local model\", step 3)" >&2
  fi
}

# ---------------------------------------------------------------------------------------------------------------------
# 4b. The editor screenshot (spec §13.14). og_step runs as `og_step … || og_fallback …`: on the left of || errexit is
# off, so every command in it and its helpers ends in `|| return 1` (scripts/deploy-blocks.test.ts checks each line), and
# any failure falls back. Nothing here is writable from a container: the picture comes back on stdout.

# og_capture <dir> <command…>: stdout capped into <dir>/png ($_cap bytes), stderr into <dir>/log (64 KiB), the exit
# status into <dir>/status. A runaway stream ends the command through SIGPIPE; its oversize picture is refused.
og_capture() {
  _d=$1
  shift
  { { "$@" 2>&1 1>&3 3>&-; echo $? >"$_d/status"; } | head -c 65536 >"$_d/log"; } 3>&1 | head -c "$_cap" >"$_d/png"
}

# og_png_ok <file> <width> <height> <max bytes>: a regular file of 1024 B to <max>, a PNG signature and an IHDR chunk
# of exactly <width> × <height>.
og_png_ok() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  _og_size=$(wc -c <"$1" | tr -d ' ') || return 1
  [ "$_og_size" -ge 1024 ] && [ "$_og_size" -le "$4" ] || return 1
  _og_head=$(od -An -tx1 -N24 "$1" | tr -d ' \n') || return 1
  [ "$_og_head" = "89504e470d0a1a0a0000000d49484452$(printf '%08x%08x' "$2" "$3")" ]
}

# The last 20 lines of a container's log as "release: og: …", each cut to 300 characters, every byte outside printable
# ASCII as "?". tail reads a pipe, never the file: uutils' tail (Ubuntu 25.10 and later) prints nothing for a seekable
# file of exactly 64 KiB without a newline — the size of a flooded log (og_capture's cap).
og_log() {
  [ -f "$1" ] || return 0
  LC_ALL=C tr -c '\n -~' '?' <"$1" | tail -n 20 | LC_ALL=C cut -c 1-300 | sed 's/^/release: og: /'
}

# The last facts line of a container's log ("og-shot: facts <JSON>"), printable ASCII only, at most 4 KiB.
og_facts() {
  LC_ALL=C grep -a '^og-shot: facts ' "$1" | tail -n 1 | LC_ALL=C sed 's/^og-shot: facts //' | LC_ALL=C tr -cd ' -~' | head -c 4096
  echo
}

# og_shoot <image> <og-shot.mjs on the host> <scale> <work dir>: one screenshot container; 0 when it exited 0 and its
# picture (<work dir>/png) passes og_png_ok. Named (Docker refuses a + in a name: this script's pid), removed by name
# before and after; the host ends it after OG_LIMIT_<scale> s (docker run forwards the SIGTERM, --init passes it on).
og_shoot() {
  _og_scale=$3
  _og_dir=$4
  if [ "$_og_scale" = 1 ]; then
    _og_limit=$OG_LIMIT_1 _og_w=1200 _og_h=630 _og_max=4194304
  else
    _og_limit=$OG_LIMIT_2 _og_w=2400 _og_h=1260 _og_max=8388608
  fi
  # og-shot's own limit ends it first in the normal case, with its server and browser stopped cleanly
  if [ "$_og_limit" -gt 60 ]; then _og_ms=$(((_og_limit - 30) * 1000)); else _og_ms=$((_og_limit * 500)); fi
  _cap=$((_og_max + 1))
  install -d -m 0700 "$_og_dir" || return 1
  _og_container="hlg-og-$$-$_og_scale"
  docker rm -f "$_og_container" >/dev/null 2>&1 || true
  og_capture "$_og_dir" timeout -k 30 "$_og_limit" docker run --rm --name "$_og_container" --runtime runc --init \
    --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m --shm-size 256m --user 65534:65534 \
    --cap-drop ALL --security-opt no-new-privileges=true --pids-limit 1024 --memory 2g --env HOME=/tmp \
    --mount "type=bind,source=$2,target=/og/og-shot.mjs,readonly" \
    "$1" node /og/og-shot.mjs --stdout --scale "$_og_scale" --timeout-ms "$_og_ms" \
    --halugraph /opt/halugraph/bin/halugraph.js --playwright /usr/local/lib/node_modules/@playwright/test || return 1
  docker rm -f "$_og_container" >/dev/null 2>&1 || true
  og_log "$_og_dir/log" || true
  [ "$(cat "$_og_dir/status" 2>/dev/null)" = 0 ] || return 1
  og_png_ok "$_og_dir/png" "$_og_w" "$_og_h" "$_og_max"
}

# Root-owned, 0644 in a 0755 folder; the work folder removed.
og_finish() {
  rm -rf "$og_work" || return 1
  chown -R root:root "$1" || return 1
  chmod 0755 "$1" || return 1
  chmod 0644 "$1"/* || return 1
}

# og_step <image> <release folder> <og folder>: the screenshot of the image (the release's own og-shot.mjs) into the og
# folder (created here): editor.png, editor@2x.png when the 2× shot passes too, shot.json, source = shot.
og_step() {
  _og_out=$3
  # the worst case: both runs to their host limit plus timeout's 30 s kill grace each (300 + 30 + 180 + 30 s)
  echo "release: og: taking the editor screenshot (up to 9 min)"
  rm -rf "$og_work" || return 1
  install -d -m 0700 "$og_work" || return 1
  rm -rf "$_og_out" || return 1
  install -d -m 0700 "$_og_out" || return 1
  og_shoot "$1" "$2/deploy/workspace/og-shot.mjs" 1 "$og_work/1" || return 1
  mv "$og_work/1/png" "$_og_out/editor.png" || return 1
  og_facts "$og_work/1/log" >"$_og_out/shot.json" || return 1
  printf 'shot\n' >"$_og_out/source" || return 1
  _og_bytes=$(wc -c <"$_og_out/editor.png" | tr -d ' ') || return 1
  if og_shoot "$1" "$2/deploy/workspace/og-shot.mjs" 2 "$og_work/2"; then
    mv "$og_work/2/png" "$_og_out/editor@2x.png" || return 1
  else
    echo "release: og: warning: no 2× picture — the landing page uses the 1200 × 630 one"
  fi
  og_finish "$_og_out" || return 1
  echo "release: og: editor screenshot taken ($_og_bytes bytes)"
  if [ "$_og_bytes" -gt 300000 ]; then
    echo "release: og: warning: the picture is $_og_bytes bytes; WhatsApp shows no picture above about 300 KB"
  fi
}

# og_copy_previous <previous og folder> <og folder>: its editor.png (checked by the caller), and its editor@2x.png and
# shot.json when they pass; og_from = the release that took the shot (an inherited "previous X" stays X).
og_copy_previous() {
  cp "$1/editor.png" "$2/editor.png" || return 1
  if og_png_ok "$1/editor@2x.png" 2400 1260 8388608; then
    cp "$1/editor@2x.png" "$2/editor@2x.png" || return 1
  fi
  if [ -f "$1/shot.json" ] && [ ! -L "$1/shot.json" ]; then
    cp "$1/shot.json" "$2/shot.json" || return 1
  fi
  og_from=$(basename "$(dirname "$1")")
  _og_line=$(head -n 1 "$1/source" 2>/dev/null || true)
  case "$_og_line" in
    "previous "*) if valid_name "${_og_line#previous }"; then og_from=${_og_line#previous }; fi ;;
  esac
  valid_name "$og_from" || return 1
}

# og_fallback <og folder> <previous release folder or "">: the screenshot failed. The previous release's pictures
# (source: previous <name>), else none. Each command is guarded: only writing og/source can stop the release.
og_fallback() {
  _og_out=$1
  rm -rf "$og_work" || true
  rm -rf "$_og_out" || true
  install -d -m 0755 "$_og_out" || true
  if [ -n "$2" ] && og_png_ok "$2/og/editor.png" 1200 630 4194304; then
    if og_copy_previous "$2/og" "$_og_out"; then
      printf 'previous %s\n' "$og_from" >"$_og_out/source" || return 1
      echo "release: warning: the editor screenshot failed — link previews keep the picture of $og_from"
    else
      rm -f "$_og_out/editor.png" "$_og_out/editor@2x.png" "$_og_out/shot.json" || true
      printf 'none\n' >"$_og_out/source" || return 1
      echo "release: warning: the editor screenshot failed and the picture of $(basename "$2") could not be copied — link previews have no picture until a shot succeeds (release.sh --og $name)"
    fi
  else
    printf 'none\n' >"$_og_out/source" || return 1
    echo "release: warning: the editor screenshot failed and no earlier release has one — link previews have no picture until a shot succeeds (release.sh --og $name)"
  fi
  chown -R root:root "$_og_out" || true
  chmod 0755 "$_og_out" || true
  chmod 0644 "$_og_out"/* || true
}

while :; do
  case "${1:-}" in
    --force) FORCE=1 ;;
    --no-downloads) NO_DOWNLOADS=1 ;;
    *) break ;;
  esac
  shift
done

case "${1:-}" in
  -h | --help)
    usage
    exit 0
    ;;
  --rollback)
    need_root
    [ "$NO_DOWNLOADS" = 0 ] || die "--no-downloads goes with a new release only (release.sh --no-downloads <dir>)"
    [ $# -eq 2 ] || die "usage: release.sh --rollback <version>-<sha7>"
    name=$2
    valid_name "$name" || die "not a release name: $name"
    [ -d "$RELEASES/$name" ] || die "no release $RELEASES/$name"
    # each release names its own image (halugraph-workspace:<name>): nothing to retag
    docker image inspect "$IMAGE:$name" >/dev/null 2>&1 || die "the image $IMAGE:$name is gone — run release.sh on $RELEASES/$name instead"
    check_target_config "$name"
    check_target_uplink "$name"
    check_target_ai "$name"
    check_maintenance
    switch_current "$RELEASES/$name"
    restart_services
    check_health "$name"
    echo "release: rolled back to $name"
    exit 0
    ;;
  --og)
    # take the editor screenshot of an installed release again (spec §13.14): its own image and og-shot.mjs; the new
    # og/ replaces the old one only when the shot passes (the operator asked for it: a failure is an error here)
    need_root
    [ "$NO_DOWNLOADS" = 0 ] || die "--no-downloads goes with a new release only (release.sh --no-downloads <dir>)"
    [ $# -eq 2 ] || die "usage: release.sh --og <version>-<sha7>"
    name=$2
    valid_name "$name" || die "not a release name: $name"
    dest="$RELEASES/$name"
    [ -d "$dest" ] || die "no release $dest"
    [ -f "$dest/deploy/workspace/og-shot.mjs" ] || die "$dest has no deploy/workspace/og-shot.mjs (a release from before the editor screenshot) — release a newer build instead"
    docker image inspect "$IMAGE:$name" >/dev/null 2>&1 || die "the image $IMAGE:$name is gone — release a newer build instead"
    og_work="$RELEASES/.$name.og"
    if ! og_step "$IMAGE:$name" "$dest" "$dest/og.new"; then
      rm -rf "$og_work" "$dest/og.new"
      die "the editor screenshot failed — $dest/og is unchanged"
    fi
    rm -rf "$dest/og.old"
    if [ -e "$dest/og" ]; then
      mv -T "$dest/og" "$dest/og.old"
    fi
    mv -T "$dest/og.new" "$dest/og"
    rm -rf "$dest/og.old"
    echo "release: og: $dest/og replaced"
    # the gateway reads the picture at start: restart it (only it) when this release is the current one
    if [ "$(readlink "$CURRENT" 2>/dev/null || true)" = "$dest" ]; then
      systemctl restart halugraph-gateway.service
      check_health "$name"
    fi
    exit 0
    ;;
  "" | -*)
    usage >&2
    exit 2
    ;;
esac

need_root
[ $# -eq 1 ] || die "usage: release.sh <dir>"
src=$1
[ -d "$src" ] || die "no folder $src"
src=$(cd "$src" && pwd -P)

# 1. the build is complete
for f in bin/halugraph.js bin/halugraph-cloud.js dist/server/cli.mjs dist/server/cloud.mjs dist/ui/index.html \
  dist/dashboard/index.html dist/build-info.json templates/project/AGENTS.md package.json \
  deploy/workspace/Dockerfile deploy/workspace/versions.env templates/claude-plugins-catalog.json \
  deploy/workspace/claude-plugins-seed.sh deploy/workspace/claude-plugins-check.cjs deploy/workspace/og-shot.mjs \
  deploy/ornio/release.sh; do
  [ -f "$src/$f" ] || die "$src/$f is missing — run npm run build and copy bin dist deploy templates package.json"
done
version=$(json_field "$src/dist/build-info.json" version)
commit=$(json_field "$src/dist/build-info.json" commit)
pkg_version=$(json_field "$src/package.json" version)
[ -n "$version" ] && [ "$version" = "$pkg_version" ] || die "dist/build-info.json ($version) does not match package.json ($pkg_version) — rebuild"
name="$version-$commit"
valid_name "$name" || die "not a release name: $name"
if grep -q '"dirty": *true' "$src/dist/build-info.json"; then
  echo "release: warning: this build had uncommitted changes ($name names the commit, not the files)" >&2
fi
# (installers) the desktop packages (spec §14.9): complete, signed and accepted by this build's own gateway reader;
# --no-downloads is the owner's explicit way past this (the release then has none)
if [ "$NO_DOWNLOADS" = 1 ]; then
  echo "release: --no-downloads: this release has no desktop packages — dist/downloads/ is not copied; halugraph.com shows no downloads (the gateway logs \"gateway: no downloads\", doctor's downloads row warns)"
else
  check_downloads "$src" "$name"
fi
# the pins of deploy/workspace/versions.env become the image build's arguments: "$@" = --build-arg KEY=VALUE …
# (file order; the Dockerfile checks each against its copy of the file). Every value must be filled in and plain
# (letters, digits, . _ : + -): it becomes one word of docker's argv, never shell text.
pins="$src/deploy/workspace/versions.env"
plugins_official=
plugins_skills=
set --
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    '' | '#'*) continue ;;
  esac
  key=${line%%=*}
  [ "$key" != "$line" ] || die "$pins: not a KEY=VALUE line: $line"
  value=${line#*=}
  printf '%s' "$key" | grep -Eq '^[A-Z0-9_]+$' || die "$pins: not a pin name: $key"
  if [ -z "$value" ] || [ "$value" = UNSET ]; then
    die "$key is not pinned in $pins — fill in every UNSET value on this host first (deploy/ornio/README.md, step 7; the file's header says how)"
  fi
  printf '%s' "$value" | grep -Eq '^[A-Za-z0-9._:+-]{1,200}$' || die "$key has an unexpected value in $pins: $value"
  case "$key" in
    CLAUDE_PLUGINS_OFFICIAL_COMMIT) plugins_official=$value ;;
    CLAUDE_AGENT_SKILLS_COMMIT) plugins_skills=$value ;;
  esac
  set -- "$@" --build-arg "$key=$value"
done < "$pins"
[ $# -gt 0 ] || die "no pins in $pins"
# (plugins) Claude Code's plugin seed (spec §13.4): both pins commits, or both none — an image without a seed, whose
# smoke must then report none (the image build refuses one none alone, too)
if [ "$plugins_official $plugins_skills" != "none none" ]; then
  printf '%s %s' "$plugins_official" "$plugins_skills" | grep -Eqx '[0-9a-f]{40} [0-9a-f]{40}' \
    || die "CLAUDE_PLUGINS_OFFICIAL_COMMIT ($plugins_official) and CLAUDE_AGENT_SKILLS_COMMIT ($plugins_skills) in $pins must both be commits (40 hex) or both none (an image without Claude Code's plugin seed)"
fi
echo "release: $(($# / 2)) pins from deploy/workspace/versions.env"

dest="$RELEASES/$name"
[ ! -e "$dest" ] || die "$dest exists already — build from a new commit, or roll back with --rollback $name"
# before anything is copied or built: a volume repair / shrink must not be cut short by the restart (step 5)
check_maintenance

# 2. copy (root-owned; the gateway and wsd run this code) into a partial folder: it becomes the release only
#    after the image built and the smoke test passed (a failed run leaves nothing a rerun trips over)
install -d -m 0755 "$RELEASES"
tmp="$RELEASES/.$name.partial"
rm -rf "$tmp"
install -d -m 0755 "$tmp"
for part in bin dist deploy templates package.json; do
  cp -R "$src/$part" "$tmp/"
done
if [ "$NO_DOWNLOADS" = 1 ]; then
  rm -rf "$tmp/dist/downloads"
fi
chown -R root:root "$tmp"
chmod -R u+rwX,go+rX,go-w "$tmp"
echo "release: copied to $tmp"

# 3. the workspace image, built natively (arm64 on ornio), never pulled from a registry; a candidate until smoked
candidate="$IMAGE:candidate-$name"
docker build --pull=false -f "$tmp/deploy/workspace/Dockerfile" -t "$candidate" "$@" \
  --label org.halugraph.version="$name" --label org.halugraph.release="$name" "$tmp"

# 4. smoke container: no network, read-only, every capability dropped, nobody; named (this script's pid), removed by
#    name before and after, and ended by the host after SMOKE_LIMIT s (docker run forwards the SIGTERM, --init passes it
#    on): a session that never ends must not stall the release with its .partial copy left
smoke_container="hlg-smoke-$$"
docker rm -f "$smoke_container" >/dev/null 2>&1 || true
smoke_status=0
smoke_start=$(date +%s)
smoke=$(timeout -k 30 "$SMOKE_LIMIT" docker run --rm --name "$smoke_container" --runtime runc --init --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m \
  --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges=true --pids-limit 1024 --memory 2g \
  --env HOME=/tmp "$candidate" sh -c 'halugraph --version && node --version && git --version && claude --version && codex --version && echo "opencode $(opencode --version)" && { [ "${OPENCODE_DISABLE_AUTOUPDATE:-}" = 1 ] && echo "opencode autoupdate: off" || echo "opencode autoupdate: ON"; } && halugraph init /tmp/smoke-project >/dev/null && test -f /tmp/smoke-project/.hlg && echo "project: created" && { node /usr/local/share/halugraph/claude-plugins-check.cjs --project /tmp/smoke-project 2>&1 || true; } && playwright --version && { chromium --version || true; } && { firefox --version || true; } && node /usr/local/share/halugraph/playwright-check.cjs') \
  || smoke_status=$?
docker rm -f "$smoke_container" >/dev/null 2>&1 || true
# timeout: 124 when the SIGTERM ended it, 137 when it needed the KILL 30 s later (a container that ignored the SIGTERM);
# a 137 before the limit is the container's own (the kernel killed it: out of memory), a failed smoke
if [ "$smoke_status" = 124 ] || { [ "$smoke_status" = 137 ] && [ $(($(date +%s) - smoke_start)) -ge "$SMOKE_LIMIT" ]; }; then
  die "the smoke container did not end within $SMOKE_LIMIT s (stopped):
$smoke"
fi
[ "$smoke_status" = 0 ] || die "the smoke container failed:
$smoke"
echo "$smoke" | sed 's/^/release: smoke: /'
echo "$smoke" | grep -qx "halugraph $version" || die "the image reports another halugraph version (expected $version)"
echo "$smoke" | grep -qx "project: created" || die "the image cannot create a project (halugraph init; is templates/project in the image?)"
# (plugins) Claude Code's plugin seed (spec §13.4): deploy/workspace/claude-plugins-check.cjs printed its ok line for
# versions.env's two plugin pins (their first 7 characters) — or, when both are none, its none line. A failing check
# does not end the smoke (`|| true` above): its own lines are in the smoke's output, and this names it
if [ "$plugins_official" = none ]; then
  echo "$smoke" | grep -Eqx 'claude plugins: none \(no seed\), [0-9]+ skills' \
    || die "the image's Claude Code plugin check did not report \"claude plugins: none (no seed), <n> skills\" (versions.env's plugin pins are none; deploy/workspace/claude-plugins-check.cjs: see its lines in the smoke's output)"
else
  echo "$smoke" | grep -Eqx "claude plugins: ok \\([0-9]+ plugins, [0-9]+ skills @ $(printf '%.7s' "$plugins_official") $(printf '%.7s' "$plugins_skills")\\)" \
    || die "the image's Claude Code plugins do not load from its seed (deploy/workspace/claude-plugins-check.cjs: see its lines in the smoke's output)"
fi
# OpenCode (spec §13.9): `opencode --version` prints a bare version; a placeholder of an install without its install
# script prints no version (and its failure does not end the smoke: it is inside the echo), the archived Go program 0.x
echo "$smoke" | grep -Eqx 'opencode [1-9][0-9]*\.[0-9]+\.[0-9]+.*' \
  || die "the image's opencode does not start or is not OpenCode 1.x (opencode --version)"
echo "$smoke" | grep -qx 'opencode autoupdate: off' \
  || die "the image lets OpenCode check for updates: ENV OPENCODE_DISABLE_AUTOUPDATE=1 is missing"
for browser in chromium firefox webkit; do
  echo "$smoke" | grep -qx "playwright $browser: ok" || die "the image's Playwright $browser does not open a page"
done
# `chromium` and `firefox` on the PATH (deploy/workspace/chromium.sh, firefox.sh) print their browser's version; a
# failing one does not end the smoke (`|| true` above), so it is named here (x64: "Google Chrome for Testing 153.…",
# arm64: Playwright's own "Chromium 153.…")
echo "$smoke" | grep -Eq '^(Chromium|Google Chrome for Testing) [0-9]+\.[0-9]' \
  || die "the image's chromium wrapper does not start (/usr/local/bin/chromium --version)"
echo "$smoke" | grep -Eq '^Mozilla Firefox [0-9]+\.[0-9]' \
  || die "the image's firefox wrapper does not start (/usr/local/bin/firefox --version)"
# 4b. the editor screenshot (spec §13.14), from the candidate's own UI and Chromium into the copy's og/; it never
#     stops the release (only a failed write of og/source would, like any other copy failure of step 2)
previous=$(readlink "$CURRENT" 2>/dev/null || true)
og_work="$RELEASES/.$name.og"
og_step "$candidate" "$tmp" "$tmp/og" || og_fallback "$tmp/og" "$previous" || die "cannot write $tmp/og/source"

# only a smoked image gets the name new workspaces start (wsd starts halugraph-workspace:<config.version> = <name>)
docker tag "$candidate" "$IMAGE:$name"
mv -T "$tmp" "$dest"
echo "release: installed $dest"

# 5. switch and restart (workspaces keep running; they get the new image at their next start)
warn_changed_units "$dest"
# (brands, spec §13.18) a gateway does not start with a pack it cannot use, and a new release may ask more of one
if grep -q '^brand:' "$CONFIG" 2>/dev/null; then
  check_target_config "$name" "
release: $name is installed; switch to it afterwards: sudo sh $dest/deploy/ornio/release.sh --rollback $name"
fi
# again: maintenance may have started during the image build
check_maintenance "
release: $name is installed; switch to it once the maintenance is done: sudo sh $dest/deploy/ornio/release.sh --rollback $name"
# ($previous: read before step 4b)
if [ -n "$previous" ]; then
  ROLLBACK_HINT="
release: back to the previous release: sudo sh $dest/deploy/ornio/release.sh --rollback $(basename "$previous")"
fi
switch_current "$dest"
restart_services

# 6. the gateway answers with the new release name
check_health "$name"
echo "release: $name is live. Running workspaces switch at their next start;"
echo "release: to move them now: halugraph-cloud workspaces stop --outdated --grace 10m"
