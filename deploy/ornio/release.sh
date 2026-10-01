#!/bin/sh
# halugraph release on ornio (spec §13.9 "Releases"). Run as root, from the copied build:
#
#   sudo deploy/ornio/release.sh <dir>              install the build in <dir> as a new release and switch to it
#   sudo deploy/ornio/release.sh --rollback <name>  switch back to /opt/halugraph/releases/<name>
#   deploy/ornio/release.sh --help
#
# <dir> holds `npm run build`'s output plus the files it needs: bin/ dist/ deploy/ templates/ package.json
# (dist/build-info.json names the release <version>-<sha7>). The script:
#   1. checks the build (cloud bundle, UI, dashboard, launcher, templates, the workspace Dockerfile);
#   2. copies it, root-owned, to /opt/halugraph/releases/.<version>-<sha7>.partial/;
#   3. builds the workspace image natively: halugraph-workspace:<version>-<sha7> (cold 5–10 min; a release-only
#      rebuild < 1 min, the halugraph layer is last);
#   4. runs a smoke container (no network, read-only, every capability dropped): halugraph, node, git, claude and
#      codex answer --version; only then the image is tagged halugraph-workspace:<version> (what wsd starts) and the
#      copy becomes the release;
#   5. switches /opt/halugraph/current atomically and restarts halugraph-wsd and halugraph-gateway (running
#      workspaces keep their image until their next start; the UI offers "Restart workspace");
#   6. checks /_/health on the gateway socket reports the new version.
# Nothing is deleted: older releases stay for a rollback. Every command has fixed arguments; set -eu stops at the
# first failure, before `current` changes.
set -eu

RELEASES=/opt/halugraph/releases
CURRENT=/opt/halugraph/current
GATEWAY_SOCKET=/run/halugraph/gateway.sock
CONFIG=/etc/halugraph/cloud.yaml
IMAGE=halugraph-workspace

usage() {
  sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'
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
    version=${name%-*}
    docker image inspect "$IMAGE:$name" >/dev/null 2>&1 || die "the image $IMAGE:$name is gone — run release.sh on $RELEASES/$name instead"
    docker tag "$IMAGE:$name" "$IMAGE:$version"
    switch_current "$RELEASES/$name"
    restart_services
    check_health "$version"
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
  deploy/workspace/Dockerfile deploy/ornio/release.sh; do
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
dest="$RELEASES/$name"
[ ! -e "$dest" ] || die "$dest exists already — build from a new commit, or roll back with --rollback $name"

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

# 3. the workspace image, built natively (arm64 on ornio), never pulled from a registry
docker build --pull=false -f "$tmp/deploy/workspace/Dockerfile" -t "$IMAGE:$name" \
  --label org.halugraph.version="$version" --label org.halugraph.release="$name" "$tmp"

# 4. smoke container: no network, read-only, every capability dropped, nobody
smoke=$(docker run --rm --runtime runc --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges=true --pids-limit 256 --memory 1g \
  --env HOME=/tmp "$IMAGE:$name" sh -c 'halugraph --version && node --version && git --version && claude --version && codex --version') \
  || die "the smoke container failed:
$smoke"
echo "$smoke" | sed 's/^/release: smoke: /'
echo "$smoke" | grep -qx "halugraph $version" || die "the image reports another halugraph version (expected $version)"
# only a smoked image becomes the one new workspaces start (wsd starts halugraph-workspace:<version>)
docker tag "$IMAGE:$name" "$IMAGE:$version"
mv -T "$tmp" "$dest"
echo "release: installed $dest"

# 5. switch and restart (workspaces keep running; they get the new image at their next start)
warn_changed_units "$dest"
previous=$(readlink "$CURRENT" 2>/dev/null || true)
if [ -n "$previous" ]; then
  ROLLBACK_HINT="
release: back to the previous release: sudo sh $dest/deploy/ornio/release.sh --rollback $(basename "$previous")"
fi
switch_current "$dest"
restart_services

# 6. the gateway answers with the new version
check_health "$version"
echo "release: $name is live. Running workspaces switch at their next start;"
echo "release: to move them now: halugraph-cloud workspaces stop --outdated --grace 10m"
