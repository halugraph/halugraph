#!/bin/sh
# halugraph's uninstaller on Linux and macOS (docs/spec.md §14.4): <B>/uninstall.sh, also run by
# `halugraph uninstall [--yes]` and `install.sh --uninstall`. It stops this install's servers and removes an allow
# list of what the install made — never a version folder that holds a project, never a folder that is not empty.
# Everything runs from main(), called on the last line. The build writes the texts in, install.sh <B> and <H>.

hlg_B=@@B@@
hlg_H=@@H@@
hlg_t_uninstallConfirmPosix=@@TEXT_uninstallConfirmPosix@@
hlg_t_uninstallDetached=@@TEXT_uninstallDetached@@
hlg_t_uninstallNotInstall=@@TEXT_uninstallNotInstall@@
hlg_t_uninstallKeptProject=@@TEXT_uninstallKeptProject@@
hlg_t_uninstallLeftovers=@@TEXT_uninstallLeftovers@@
hlg_t_uninstallDone=@@TEXT_uninstallDone@@

# ---- shared with install.sh (a test keeps these functions equal) ----

hlg_init() {
  hlg_nl='
'
  hlg_ctl=$(printf '\1\2\3\4\5\6\7\10\11\12\13\14\15\16\17\20\21\22\23\24\25\26\27\30\31\32\33\34\35\36\37\177')
  hlg_bom=$(printf '\357\273\277')
}

hlg_err() {
  printf 'halugraph: %s\n' "$1" >&2
}

# hlg_subst <text> <from> <to>: every <from> replaced, in one pass → hlg_r
hlg_subst() {
  _s=$1 _o=
  while :; do
    case $_s in
      *"$2"*) _o=$_o${_s%%"$2"*}$3 _s=${_s#*"$2"} ;;
      *) hlg_r=$_o$_s; return 0 ;;
    esac
  done
}

# hlg_shquote <value>: one sh word in single quotes (shQuote) → hlg_r
hlg_shquote() {
  hlg_subst "$1" "'" "'\\''"
  hlg_r="'$hlg_r'"
}

# hlg_fill <text> [<name> <value>]…: each <name> placeholder replaced (fillText; callers fill <B> last) → hlg_r
hlg_fill() {
  _f=$1
  shift
  while [ $# -ge 2 ]; do
    hlg_subst "$_f" "<$1>" "$2"
    _f=$hlg_r
    shift 2
  done
  hlg_r=$_f
}

# hlg_entry_exec <path>: the Desktop Entry Exec= argument (desktopEntryExec) → hlg_r; 1 on a control character or a %
# (GLib looks for the program before it expands %%: such an entry would never show)
hlg_entry_exec() {
  case $1 in *[$hlg_ctl]* | *%*) return 1 ;; esac
  hlg_subst "$1" '\' '\\'
  hlg_subst "$hlg_r" '"' '\"'
  hlg_subst "$hlg_r" '`' '\`'
  hlg_subst "$hlg_r" '$' '\$'
  hlg_subst "\"$hlg_r\"" '\' '\\'
}

# hlg_list_has <words> <value>: whether the sh words (shQuoted values) hold <value>
hlg_list_has() {
  _n=$2
  eval "set -- $1"
  for _x do [ "$_x" = "$_n" ] && return 0; done
  return 1
}

# hlg_json_unstr <body>: a JSON string's body decoded → hlg_r; 1 when it cannot be (\u0000, \u0080 and up)
hlg_json_unstr() {
  _s=$1 hlg_r=
  while :; do
    case $_s in *\\*) ;; *) hlg_r=$hlg_r$_s; return 0 ;; esac
    hlg_r=$hlg_r${_s%%\\*} _s=${_s#*\\}
    case $_s in
      '"'* | '\'* | /*) hlg_r=$hlg_r${_s%"${_s#?}"} ;;
      n*) hlg_r=$hlg_r$hlg_nl ;;
      [btfr]*) case $_s in b*) _c=8 ;; t*) _c=9 ;; f*) _c=12 ;; *) _c=13 ;; esac
        hlg_r=$hlg_r$(printf "\\$(printf %o $_c)") ;;
      u00[0-7][0-9a-fA-F]*) _c=${_s#u00} _c=${_c%"${_c#??}"} _s=${_s#????}
        case $_c in 00) return 1 ;; 0[aA]) hlg_r=$hlg_r$hlg_nl ;; *) hlg_r=$hlg_r$(printf "\\$(printf %o $((0x$_c)))") ;; esac ;;
      *) return 1 ;;
    esac
    _s=${_s#?}
  done
}

# hlg_json_read <file>: <B>/install.json as JSON.stringify(v, null, 2) writes it → hlg_auto (true, false or empty),
# hlg_old (sh words: "created"), hlg_extra (the other members' lines, for a rewrite that keeps them)
hlg_json_read() {
  hlg_auto= hlg_old= hlg_extra= _st=
  [ -f "$1" ] || return 0
  while IFS= read -r _l || [ -n "$_l" ]; do
    _l=${_l#"$hlg_bom"}
    case $_st in
      c) case $_l in
          '  ]' | '  ],') _st= ;;
          '    "'*) _l=${_l#'    "'} _l=${_l%,} _l=${_l%'"'}
            if hlg_json_unstr "$_l" && ! hlg_list_has "$hlg_old" "$hlg_r"; then hlg_shquote "$hlg_r"; hlg_old="$hlg_old $hlg_r"; fi ;;
        esac ;;
      x) case $_l in
          '  }' | '  },' | '  ]' | '  ],') hlg_extra=$hlg_extra$hlg_nl${_l%,} _st= ;;
          *) hlg_extra=$hlg_extra$hlg_nl$_l ;;
        esac ;;
      *) case $_l in
          '  "autoUpdate": true' | '  "autoUpdate": true,') hlg_auto=true ;;
          '  "autoUpdate": false' | '  "autoUpdate": false,') hlg_auto=false ;;
          '  "created": [') _st=c ;;
          '  "schema": '* | '  "source": '* | '  "installer": '* | '  "home": '* | '  "desktopIcon": '* | '  "created": '* | '  "autoUpdate": '* | '  "base": '*) ;;
          '  "'*) [ -z "$hlg_extra" ] || hlg_extra=$hlg_extra,$hlg_nl
            case $_l in *'{' | *'[') hlg_extra=$hlg_extra$_l _st=x ;; *) hlg_extra=$hlg_extra${_l%,} ;; esac ;;
        esac ;;
    esac
  done <"$1"
}

# ---- shared with the launcher (a test keeps these functions equal) ----

# hlg_newer <a> <b>: whether version a (x.y.z) is newer than b
hlg_newer() {
  _a=$1 _b=$2
  while [ -n "$_a$_b" ]; do
    _x=${_a%%.*} _y=${_b%%.*}
    [ "${_x:-0}" -eq "${_y:-0}" ] 2>/dev/null || { [ "${_x:-0}" -gt "${_y:-0}" ] 2>/dev/null; return; }
    case $_a in *.*) _a=${_a#*.} ;; *) _a= ;; esac
    case $_b in *.*) _b=${_b#*.} ;; *) _b= ;; esac
  done
  return 1
}

# hlg_find_node: hlg_node = the first Node.js 22 or newer, in spec §14.4's order; 1 when there is none
hlg_find_node() {
  hlg_node= _nvm= _nv=
  for _c in "$HOME"/.nvm/versions/node/v*/bin/node; do
    _w=${_c%/bin/node} _w=${_w##*/v}
    [ -x "$_c" ] && { [ -z "$_nvm" ] || hlg_newer "$_w" "$_nv"; } && _nvm=$_c _nv=$_w
  done
  for _c in "${HALUGRAPH_NODE-}" "$(command -v node 2>/dev/null)" "$(cat "$hlg_B/node-path" 2>/dev/null)" \
    /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$_nvm" \
    "$HOME/.local/share/fnm/aliases/default/bin/node" "$HOME/.asdf/shims/node" "$HOME/.local/bin/node" /usr/bin/node; do
    [ -n "$_c" ] && [ -f "$_c" ] && [ -x "$_c" ] || continue
    _w=$("$_c" -e 'process.stdout.write(process.versions.node)' 2>/dev/null) || continue
    case $_w in [0-9]*) ;; *) continue ;; esac
    [ "${_w%%.*}" -ge 22 ] 2>/dev/null && { hlg_node=$_c; return 0; }
  done
  return 1
}

# ---- uninstall.sh only ----

hlg_say() {
  printf '%s\n' "$1"
}

# hlg_has_project <folder>: true when a .hlg lies anywhere below it, or when that cannot be known
hlg_has_project() {
  _f=$(find "$1" -name .hlg 2>/dev/null) || return 0
  [ -n "$_f" ]
}

# hlg_rm_entry <what> <file>: removes a .desktop file that holds this install's Exec= line
hlg_rm_entry() {
  [ -f "$2" ] && [ ! -L "$2" ] && grep -F -x -q -e "$hlg_exec_line" "$2" 2>/dev/null || {
    [ -e "$2" ] && hlg_say "kept $2: it is not this halugraph's"
    return 0
  }
  rm -f "$2" && hlg_say "removed $1 $2"
}

# hlg_stop: halugraph stop --all --app-under <B> through the launcher, ended after hlg_limit seconds
hlg_stop() {
  hlg_find_node && [ -x "$hlg_B/halugraph" ] || return 0
  HALUGRAPH_HOME=$hlg_H "$hlg_B/halugraph" stop --all --app-under "$hlg_B" </dev/null &
  _p=$!
  (
    trap 'kill $_z 2>/dev/null; exit 0' TERM
    _i=0
    while [ $_i -lt "$hlg_limit" ]; do sleep 1 & _z=$!; wait $_z; _i=$((_i + 1)); done
    kill $_p 2>/dev/null
  ) >/dev/null 2>&1 &
  _w=$!
  wait $_p
  kill $_w 2>/dev/null
  wait $_w 2>/dev/null
}

# hlg_release_name <name>: whether it is a release name (RELEASE_NAME_RE: [0-9A-Za-z][0-9A-Za-z.+-]{0,63})
hlg_release_name() {
  case $1 in '' | [!0-9A-Za-z]* | *[!0-9A-Za-z.+-]*) return 1 ;; esac
  [ ${#1} -le 64 ]
}

# hlg_made_version <folder>: whether halugraph made this version folder — its desktop/release.json names it, or it
# holds bin/halugraph.js and dist/server/cli.mjs (a release-like name alone is not enough: photos, backup-2024)
hlg_made_version() {
  _n=${1##*/}
  grep -F -q -e "\"release\": \"$_n\"" -e "\"release\":\"$_n\"" "$1/desktop/release.json" 2>/dev/null && return 0
  [ -f "$1/bin/halugraph.js" ] && [ -f "$1/dist/server/cli.mjs" ]
}

hlg_remove() {
  # the version folders halugraph made (one holding a project stays) — none through a link: versions/ moved to another
  # disk and linked back holds only what the user put there — then the files of <B>
  if [ -L "$hlg_B/versions" ]; then
    hlg_say "kept $hlg_B/versions: it is a link — nothing in it was removed"
  else
    for _v in "$hlg_B"/versions/* "$hlg_B"/versions/.[!.]*; do
      [ -e "$_v" ] || [ -L "$_v" ] || continue
      [ ! -L "$_v" ] || continue
      _n=${_v##*/}
      case $_n in
        .*.partial | .*.download)
          _m=${_n#.} _m=${_m%.*}
          hlg_release_name "$_m" || continue
          if [ -d "$_v" ]; then rm -rf "$_v"; else rm -f "$_v"; fi ;;
        *)
          [ -d "$_v" ] && hlg_release_name "$_n" || continue
          if ! hlg_made_version "$_v"; then hlg_say "kept $_v: it is not halugraph's"
          elif hlg_has_project "$_v"; then hlg_fill "$hlg_t_uninstallKeptProject" path "$_v"; hlg_say "$hlg_r"
          elif rm -rf "$_v"; then hlg_say "removed $_v"; fi ;;
      esac
    done
  fi
  for _f in halugraph uninstall.sh current install.json update-state.json update.lock node-path; do
    [ -L "$hlg_B/$_f" ] || rm -f "$hlg_B/$_f"
  done
  for _f in "$hlg_B"/*.old-* "$hlg_B"/.*.tmp-*; do [ -f "$_f" ] && [ ! -L "$_f" ] && rm -f "$_f"; done

  # the command, if it is this install's
  _c=$HOME/.local/bin/halugraph
  if [ -L "$_c" ]; then
    case $(readlink "$_c") in
      "$hlg_B"/*) rm -f "$_c" && hlg_say "removed the command $_c" ;;
      *) hlg_say "kept $_c: it is another halugraph's command" ;;
    esac
  elif [ -e "$_c" ]; then
    hlg_say "kept $_c: it is another halugraph's command"
  fi

  # the app entry, the desktop icon and the icons (Linux): <XDG data> is the folder <B> is in
  _data=${hlg_B%/*}
  if hlg_entry_exec "$hlg_B/halugraph"; then
    hlg_exec_line="Exec=$hlg_r --desktop"
    hlg_rm_entry 'the app entry' "$_data/applications/halugraph.desktop"
    _d1=$(xdg-user-dir DESKTOP 2>/dev/null) || _d1=
    _d2=$HOME/Desktop
    [ "$_d1" != "$_d2" ] || _d1=
    for _d in "$_d1" "$_d2"; do
      [ -n "$_d" ] && [ -e "$_d/halugraph.desktop" ] && hlg_rm_entry 'the desktop icon' "$_d/halugraph.desktop"
    done
  fi
  for _f in scalable/apps/halugraph.svg 48x48/apps/halugraph.png 128x128/apps/halugraph.png 256x256/apps/halugraph.png; do
    [ -f "$_data/icons/hicolor/$_f" ] && rm -f "$_data/icons/hicolor/$_f"
  done

  # the macOS app, if its executable names <B>
  _app=$HOME/Applications/halugraph.app
  if [ -d "$_app" ] && [ ! -L "$_app" ]; then
    hlg_shquote "$hlg_B"
    if grep -F -x -q -e "exec $hlg_r/halugraph --desktop" "$_app/Contents/MacOS/halugraph" 2>/dev/null; then
      _r=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
      [ -x "$_r" ] || _r=$(command -v lsregister 2>/dev/null) || _r=
      [ -z "$_r" ] || "$_r" -u "$_app" >/dev/null 2>&1 || :
      rm -f "$_app/Contents/Info.plist" "$_app/Contents/MacOS/halugraph" "$_app/Contents/Resources/halugraph.icns"
      rmdir "$_app/Contents/MacOS" "$_app/Contents/Resources" "$_app/Contents" "$_app" 2>/dev/null
      if [ -e "$_app" ]; then hlg_say "kept $_app: it is not empty"; else hlg_say "removed the app $_app"; fi
    else
      hlg_say "kept $_app: it is not this halugraph's"
    fi
  fi

  # the desktop logs and the recent folders
  for _f in "$hlg_H"/desktop/logs/desktop-*.log "$hlg_H/desktop/recent.json"; do
    [ -f "$_f" ] && [ ! -L "$_f" ] && rm -f "$_f"
  done

  # the folders: each only when empty, deepest first
  rmdir "$hlg_B/versions" "$hlg_B" 2>/dev/null
  _more=1
  while [ -n "$_more" ]; do
    _more=
    eval "set -- $hlg_old"
    for _d do [ -d "$_d" ] && [ ! -L "$_d" ] && rmdir "$_d" 2>/dev/null && _more=1; done
  done
  if [ -e "$hlg_B" ]; then hlg_say "kept $hlg_B: it is not empty"; else hlg_say "removed $hlg_B"; fi
}

main() {
  LC_ALL=C
  export LC_ALL
  hlg_init
  _yes= _detached=
  for _a do
    case $_a in
      --yes | -y) _yes=1 ;;
      --detached) _yes=1 _detached=1 ;;
      *) hlg_err "unknown option $_a (halugraph uninstall [--yes])"; exit 1 ;;
    esac
  done
  if [ ! -f "$hlg_B/install.json" ]; then
    hlg_fill "$hlg_t_uninstallNotInstall" B "$hlg_B"
    hlg_err "$hlg_r"
    exit 1
  fi
  if [ -z "$_yes" ]; then
    if ! (: </dev/tty) 2>/dev/null; then
      hlg_err 'no terminal to ask on — nothing removed; to remove halugraph, run: halugraph uninstall --yes'
      exit 1
    fi
    hlg_fill "$hlg_t_uninstallConfirmPosix" B "$hlg_B"
    printf '%s ' "$hlg_r" >/dev/tty
    read -r _ans </dev/tty || _ans=
    case $_ans in [yY] | [yY][eE][sS]) ;; *) exit 1 ;; esac
  fi

  # inside halugraph's own terminal: go on detached, so stopping halugraph does not end this job; its log is a new
  # file of mktemp's (0600, an unpredictable name: never a name another user could have made in a shared /tmp)
  if [ -z "$_detached" ] && [ "${TERM_PROGRAM-}" = halugraph ] && hlg_find_node &&
    _log=$(mktemp "${TMPDIR:-/tmp}/halugraph-uninstall-XXXXXXXXXX" 2>/dev/null) && [ -f "$_log" ] && [ ! -L "$_log" ]; then
    if "$hlg_node" -e '
      const fs = require("fs"), cp = require("child_process");
      const fd = fs.openSync(process.argv[2], "a");
      cp.spawn("sh", [process.argv[1], "--yes", "--detached"], { detached: true, stdio: ["ignore", fd, fd] }).unref();
    ' -- "$hlg_B/uninstall.sh" "$_log"; then
      hlg_fill "$hlg_t_uninstallDetached" log "$_log"
      hlg_say "$hlg_r"
      exit 0
    fi
  fi

  hlg_json_read "$hlg_B/install.json"
  case ${HALUGRAPH_TEST_STOP_LIMIT-} in '' | *[!0-9]*) hlg_limit=15 ;; *) hlg_limit=$HALUGRAPH_TEST_STOP_LIMIT ;; esac
  hlg_stop
  hlg_remove
  hlg_say "$hlg_t_uninstallLeftovers"
  hlg_say "$hlg_t_uninstallDone"
  exit 0
}

main "$@"
