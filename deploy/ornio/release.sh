#!/bin/sh
# halugraph release on ornio (spec §13.9 "Releases"). Run as root, from the copied build:
#
#   sudo deploy/ornio/release.sh [--force] <dir>              install the build in <dir> as a new release, switch to it
#   sudo deploy/ornio/release.sh [--force] --rollback <name>  switch to /opt/halugraph/releases/<name> (an older one, or
#                                                             one a refused switch left installed)
#   deploy/ornio/release.sh --help
#   --force: restart wsd even while it runs volume maintenance (its stop then waits for it, up to 6 h)
#
# <dir> holds `npm run build`'s output plus the files it needs: bin/ dist/ deploy/ templates/ package.json
# (dist/build-info.json names the release <version>-<sha7>). The release name is the version everything runs
# under (spec §13.9): the gateway's and wsd's config.version, the image wsd starts (halugraph-workspace:<name>), the
# workspace containers' label, data_dir/ui/<name>/ and what /_/health reports. The script:
#   1. checks the build (cloud bundle, UI, dashboard, launcher, templates, the workspace Dockerfile) and the pins of
#      deploy/workspace/versions.env (none UNSET: fill them in first, README.md step 7);
#   2. copies it, root-owned, to /opt/halugraph/releases/.<version>-<sha7>.partial/;
#   3. builds the workspace image natively with every pin as a --build-arg: halugraph-workspace:candidate-<name>
#      (cold 5–10 min; a release-only rebuild < 1 min, the halugraph layer is last);
#   4. runs a smoke container (no network, read-only, every capability dropped): halugraph, node, git, claude and
#      codex answer --version, halugraph init creates a project, Playwright's Chromium, Firefox and WebKit each
#      open a page (deploy/workspace/playwright-check.cjs), and the `chromium` / `firefox` wrappers on the PATH answer
#      --version; only then the image is tagged halugraph-workspace:<name> (what wsd starts) and the copy becomes the
#      release;
#   5. asks wsd (on /run/halugraph-wsd/admin.sock) whether a volume repair / shrink / grow / retire runs — before step 2
#      and again here — and refuses while one does, also while wsd is stopping on its own and waits for one (ping's
#      stopping: true), and when wsd does not answer while systemd says it is anything but inactive / failed (wsd's
#      stop would wait for it: resize2fs must never be cut short; --force restarts anyway, and the restart then
#      waits); switches /opt/halugraph/current atomically and restarts
#      halugraph-wsd and halugraph-gateway (running workspaces keep their image until their next start; the UI offers
#      "Restart workspace");
#   6. checks /_/health on the gateway socket reports the new release name.
# Nothing is deleted: older releases stay for a rollback. Every command has fixed arguments; set -eu stops at the
# first failure, before `current` changes.
set -eu

RELEASES=/opt/halugraph/releases
CURRENT=/opt/halugraph/current
GATEWAY_SOCKET=/run/halugraph/gateway.sock
CONFIG=/etc/halugraph/cloud.yaml
IMAGE=halugraph-workspace
WSD_ADMIN_SOCKET=/run/halugraph-wsd/admin.sock
NODE=/usr/bin/node
FORCE=0

usage() {
  sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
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

warn_changed_units() {
  for _unit in "$1"/deploy/ornio/systemd/*; do
    _uname=$(basename "$_unit")
    if ! cmp -s "$_unit" "/etc/systemd/system/$_uname"; then
      echo "release: note: $_uname differs from /etc/systemd/system/$_uname — review it and install it (README.md, step 6)" >&2
    fi
  done
}

if [ "${1:-}" = --force ]; then
  FORCE=1
  shift
fi

case "${1:-}" in
  -h | --help)
    usage
    exit 0
    ;;
  --rollback)
    need_root
    [ $# -eq 2 ] || die "usage: release.sh --rollback <version>-<sha7>"
    name=$2
    valid_name "$name" || die "not a release name: $name"
    [ -d "$RELEASES/$name" ] || die "no release $RELEASES/$name"
    # each release names its own image (halugraph-workspace:<name>): nothing to retag
    docker image inspect "$IMAGE:$name" >/dev/null 2>&1 || die "the image $IMAGE:$name is gone — run release.sh on $RELEASES/$name instead"
    check_maintenance
    switch_current "$RELEASES/$name"
    restart_services
    check_health "$name"
    echo "release: rolled back to $name"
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
  deploy/workspace/Dockerfile deploy/workspace/versions.env deploy/ornio/release.sh; do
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
# the pins of deploy/workspace/versions.env become the image build's arguments: "$@" = --build-arg KEY=VALUE …
# (file order; the Dockerfile checks each against its copy of the file). Every value must be filled in and plain
# (letters, digits, . _ : + -): it becomes one word of docker's argv, never shell text.
pins="$src/deploy/workspace/versions.env"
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
  set -- "$@" --build-arg "$key=$value"
done < "$pins"
[ $# -gt 0 ] || die "no pins in $pins"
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
chown -R root:root "$tmp"
chmod -R u+rwX,go+rX,go-w "$tmp"
echo "release: copied to $tmp"

# 3. the workspace image, built natively (arm64 on ornio), never pulled from a registry; a candidate until smoked
candidate="$IMAGE:candidate-$name"
docker build --pull=false -f "$tmp/deploy/workspace/Dockerfile" -t "$candidate" "$@" \
  --label org.halugraph.version="$name" --label org.halugraph.release="$name" "$tmp"

# 4. smoke container: no network, read-only, every capability dropped, nobody
smoke=$(docker run --rm --runtime runc --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m \
  --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges=true --pids-limit 1024 --memory 2g \
  --env HOME=/tmp "$candidate" sh -c 'halugraph --version && node --version && git --version && claude --version && codex --version && halugraph init /tmp/smoke-project >/dev/null && test -f /tmp/smoke-project/.hlg && echo "project: created" && playwright --version && { chromium --version || true; } && { firefox --version || true; } && node /usr/local/share/halugraph/playwright-check.cjs') \
  || die "the smoke container failed:
$smoke"
echo "$smoke" | sed 's/^/release: smoke: /'
echo "$smoke" | grep -qx "halugraph $version" || die "the image reports another halugraph version (expected $version)"
echo "$smoke" | grep -qx "project: created" || die "the image cannot create a project (halugraph init; is templates/project in the image?)"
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
# only a smoked image gets the name new workspaces start (wsd starts halugraph-workspace:<config.version> = <name>)
docker tag "$candidate" "$IMAGE:$name"
mv -T "$tmp" "$dest"
echo "release: installed $dest"

# 5. switch and restart (workspaces keep running; they get the new image at their next start)
warn_changed_units "$dest"
# again: maintenance may have started during the image build
check_maintenance "
release: $name is installed; switch to it once the maintenance is done: sudo sh $dest/deploy/ornio/release.sh --rollback $name"
previous=$(readlink "$CURRENT" 2>/dev/null || true)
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
