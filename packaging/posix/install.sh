#!/bin/sh
# halugraph's installer for Linux and macOS (docs/spec.md §14.4):
#   curl -fsSL https://halugraph.com/install.sh | sh
#   curl -fsSL https://halugraph.com/install.sh | sh -s -- --uninstall
# Installs halugraph for your user (no sudo) into ~/.local/share/halugraph (macOS: ~/Library/Application
# Support/halugraph) with the command ~/.local/bin/halugraph and an app entry. It installs nothing else: it checks
# Node.js, Git, Python and an AI agent and links each one. Everything runs from main(), called on the last line,
# so a download that was cut off runs nothing. The @@…@@ values are written in by scripts/package.mjs.

hlg_values() {
  hlg_release=@@RELEASE@@
  hlg_origin=@@ORIGIN@@
  hlg_linux_name=@@LINUX_NAME@@ hlg_linux_size=@@LINUX_SIZE@@ hlg_linux_sha256=@@LINUX_SHA256@@
  hlg_macos_name=@@MACOS_NAME@@ hlg_macos_size=@@MACOS_SIZE@@ hlg_macos_sha256=@@MACOS_SHA256@@
  hlg_node_min=@@NODE_MIN@@ hlg_python_min=@@PYTHON_MIN@@ hlg_macos_preview=@@MACOS_PREVIEW@@
  hlg_t_installForeign=@@TEXT_installForeign@@
  hlg_t_installRoot=@@TEXT_installRoot@@
  hlg_t_installWindowsOs=@@TEXT_installWindowsOs@@
  hlg_t_installWsl=@@TEXT_installWsl@@
  hlg_t_installMacosPreview=@@TEXT_installMacosPreview@@
  hlg_t_installChecksum=@@TEXT_installChecksum@@
  hlg_t_installOtherCommand=@@TEXT_installOtherCommand@@
  hlg_t_installSummary=@@TEXT_installSummary@@
  hlg_t_installCommand=@@TEXT_installCommand@@
  hlg_t_installAppMenu=@@TEXT_installAppMenu@@
  hlg_t_installDesktopIconLine=@@TEXT_installDesktopIconLine@@
  hlg_t_installUpdatesLine=@@TEXT_installUpdatesLine@@
  hlg_t_installUpdates=@@TEXT_installUpdates@@
  hlg_t_installNeedsHeading=@@TEXT_installNeedsHeading@@
  hlg_t_installOpen=@@TEXT_installOpen@@
  hlg_t_uninstallNotFound=@@TEXT_uninstallNotFound@@
  hlg_row_node=@@ROW_node_LABEL@@
  hlg_row_git=@@ROW_git_LABEL@@
  hlg_row_python=@@ROW_python_LABEL@@
  hlg_row_agent=@@ROW_agent_LABEL@@
  hlg_miss_node_linux=@@ROW_node_MISSING_linux@@ hlg_miss_node_macos=@@ROW_node_MISSING_macos@@
  hlg_miss_git_linux=@@ROW_git_MISSING_linux@@ hlg_miss_git_macos=@@ROW_git_MISSING_macos@@
  hlg_miss_python_linux=@@ROW_python_MISSING_linux@@ hlg_miss_python_macos=@@ROW_python_MISSING_macos@@
  hlg_miss_agent_linux=@@ROW_agent_MISSING_linux@@ hlg_miss_agent_macos=@@ROW_agent_MISSING_macos@@
  hlg_old_node_linux=@@ROW_node_OLD_linux@@ hlg_old_node_macos=@@ROW_node_OLD_macos@@
  hlg_old_python_linux=@@ROW_python_OLD_linux@@ hlg_old_python_macos=@@ROW_python_OLD_macos@@
}

# ---- shared with uninstall.sh (a test keeps these functions equal) ----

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

# ---- install.sh only ----

hlg_die() {
  hlg_err "$1"
  exit 1
}

hlg_say() {
  printf '%s\n' "$1"
}

# hlg_trim <path>: trailing slashes removed, / kept (installPaths) → hlg_r
hlg_trim() {
  hlg_r=$1
  while :; do case $hlg_r in */) hlg_r=${hlg_r%/} ;; *) break ;; esac; done
  [ -n "$hlg_r" ] || hlg_r=/
}

# hlg_join <base> <part>: installPaths' join → hlg_r
hlg_join() {
  hlg_trim "$1"
  case $hlg_r in */) hlg_r=$hlg_r$2 ;; *) hlg_r=$hlg_r/$2 ;; esac
}

# hlg_loopback <url>: the loopback http: URLs a test may use (LOOPBACK_HTTP_URL_RE, the same text rule)
hlg_loopback() {
  case $1 in http://*) _u=${1#http://} ;; *) return 1 ;; esac
  case $_u in '[::1]'*) _h='[::1]' ;; *) _h=${_u%%[:/]*} ;; esac
  _u=${_u#"$_h"}
  case $_h in
    localhost | 127.0.0.1 | '[::1]') ;;
    *.localhost) case ${_h%.localhost} in '' | [!a-z0-9]* | *[!a-z0-9.-]*) return 1 ;; esac ;;
    *) return 1 ;;
  esac
  case $_u in :*) _p=${_u#:} _p=${_p%%/*}
    case $_p in '' | *[!0-9]* | ??????*) return 1 ;; esac
    _u=${_u#:"$_p"} ;;
  esac
  case $_u in '' | /*) ;; *) return 1 ;; esac
  case $_u in *[!A-Za-z0-9._~/-]*) return 1 ;; esac
}

# hlg_render <template> <file>: the install-time values (B, H, EXEC and TRYEXEC between @@) written in — byte for
# byte what renderTemplate(text, installTimeValues(<B>, <H>)) gives (spec §14.9 Templates)
hlg_render() {
  {
    while :; do
      if IFS= read -r _l; then _e=$hlg_nl; else [ -n "$_l" ] || break; _e=; fi
      _o=
      while :; do
        case $_l in *@@*) ;; *) break ;; esac
        _o=$_o${_l%%@@*} _l=${_l#*@@}
        _n=${_l%%[!A-Za-z0-9_]*} _a=
        case ${_l#"$_n"} in @@*) [ -z "$_n" ] || _a=1 ;; esac
        if [ -n "$_a" ]; then
          _l=${_l#"$_n"@@}
          case $_n in
            B) _o=$_o$hlg_v_B ;; H) _o=$_o$hlg_v_H ;;
            EXEC) _o=$_o${hlg_v_EXEC-@@$_n@@} ;; TRYEXEC) _o=$_o${hlg_v_TRYEXEC-@@$_n@@} ;;
            *) _o=$_o@@$_n@@ ;;
          esac
        else
          _o=$_o@ _l=@$_l
        fi
      done
      printf '%s%s' "$_o$_l" "$_e"
      [ -n "$_e" ] || break
    done
  } <"$1" >"$2"
}

# hlg_put <template> <file> <mode> [render]: <file> from <template> (rendered or copied), through a temp file and a
# rename; nothing is written when the bytes are the same. hlg_wrote=1 when it wrote.
hlg_put() {
  _t=${2%/*}/.${2##*/}.tmp-$$
  if [ -n "${4-}" ]; then hlg_render "$1" "$_t"; else cp "$1" "$_t"; fi || { rm -f "$_t"; return 1; }
  if cmp -s "$_t" "$2" 2>/dev/null && [ ! -L "$2" ]; then rm -f "$_t"; return 0; fi
  chmod "$3" "$_t" && mv -f "$_t" "$2" || { rm -f "$_t"; return 1; }
  hlg_wrote=1
}

# hlg_write <file> <text>: through a temp file and a rename
hlg_write() {
  _t=${1%/*}/.${1##*/}.tmp-$$
  printf '%s' "$2" >"$_t" && mv -f "$_t" "$1" || { rm -f "$_t"; return 1; }
}

# hlg_json_str <value>: a JSON string as JSON.stringify writes it → hlg_r
hlg_json_str() {
  hlg_subst "$1" '\' '\\'
  hlg_subst "$hlg_r" '"' '\"'
  case $hlg_r in *[$hlg_ctl]*)
    _i=1
    while [ $_i -lt 32 ]; do
      case $_i in 8) _e='\b' ;; 9) _e='\t' ;; 10) _e='\n' ;; 12) _e='\f' ;; 13) _e='\r' ;; *) _e=$(printf '\\u%04x' $_i) ;; esac
      if [ $_i = 10 ]; then _c=$hlg_nl; else _c=$(printf "\\$(printf %o $_i)"); fi
      hlg_subst "$hlg_r" "$_c" "$_e"
      _i=$((_i + 1))
    done ;;
  esac
  hlg_r="\"$hlg_r\""
}

# hlg_missing <folder>: notes <folder> and each missing folder above it for install.json "created"
hlg_missing() {
  _d=$1
  while [ ! -e "$_d" ] && [ ! -L "$_d" ]; do
    if ! hlg_list_has "$hlg_new" "$_d"; then hlg_shquote "$_d"; hlg_new="$hlg_new $hlg_r"; fi
    _p=${_d%/*}
    [ -n "$_p" ] && [ "$_p" != "$_d" ] || break
    _d=$_p
  done
}

# hlg_tilde <path>: ~/… for a path in the home folder → hlg_r
hlg_tilde() {
  case $1 in "$hlg_home"/*) [ "$hlg_home" = / ] && hlg_r=$1 || hlg_r="~/${1#"$hlg_home"/}" ;; *) hlg_r=$1 ;; esac
}

hlg_line() {
  printf '  %-15s%s\n' "$1" "$2"
}

# hlg_row <ok|missing|old> <label> <detail>: one report row (reportLine)
hlg_row() {
  case $1 in ok) _s=ok ;; missing) _s=MISSING ;; *) _s='TOO OLD' ;; esac
  if [ ${#2} -ge 25 ]; then _l="$2 "; else _l=$(printf '%-25s' "$2"); fi
  printf '  %-9s%s%s\n' "$_s" "$_l" "$3"
}

# hlg_row_of <id> <status> [<found>]: a row with this OS's words
hlg_row_of() {
  eval "_lb=\$hlg_row_$1"
  case $2 in
    ok) hlg_row ok "$_lb" "$3" ;;
    missing) eval "_d=\$hlg_miss_$1_$hlg_os"; hlg_row missing "$_lb" "$_d" ;;
    old) eval "_d=\$hlg_old_$1_$hlg_os"; hlg_fill "$_d" found "$3"; hlg_row old "$_lb" "$hlg_r" ;;
  esac
}

# hlg_clt <path>: false when <path> is macOS's /usr/bin stub of the Command Line Tools and they are missing
hlg_clt() {
  [ "$hlg_os" = macos ] || return 0
  case $1 in /usr/bin/git | /usr/bin/python3) xcode-select -p >/dev/null 2>&1 ;; *) return 0 ;; esac
}

hlg_report() {
  hlg_say "$hlg_t_installNeedsHeading"
  _n=$(command -v node 2>/dev/null) _v=
  case $_n in /*) _v=$("$_n" --version 2>/dev/null) _v=${_v#v} ;; esac
  case $_v in
    [0-9]*) if [ "${_v%%.*}" -ge "$hlg_node_min" ] 2>/dev/null; then hlg_row_of node ok "$_v"; else hlg_row_of node old "$_v"; fi ;;
    *) hlg_row_of node missing ;;
  esac
  _g=$(command -v git 2>/dev/null) _v=
  [ -z "$_g" ] || ! hlg_clt "$_g" || _v=$("$_g" --version 2>/dev/null)
  case $_v in "git version "?*) hlg_row_of git ok "${_v#git version }" ;; *) hlg_row_of git missing ;; esac
  _py=${hlg_python_min%%.*} _pm=${hlg_python_min#*.} _old= _ok=
  _code="import sys; v = sys.version_info; sys.stdout.write('%d.%d.%d' % (v[0], v[1], v[2])); sys.exit(0 if v[:2] >= ($_py, $_pm) else 1)"
  for _c in "${HALUGRAPH_PYTHON:-}" python3 python; do
    _p=$(command -v "$_c" 2>/dev/null) || continue
    [ -n "$_c" ] && hlg_clt "$_p" || continue
    if command -v timeout >/dev/null 2>&1; then _v=$(timeout 5 "$_p" -S -c "$_code" 2>/dev/null); else _v=$("$_p" -S -c "$_code" 2>/dev/null); fi
    case $?:$_v in 0:[0-9]*) _ok=$_v; break ;; 1:[0-9]*) [ -n "$_old" ] || _old=$_v ;; esac
  done
  if [ -n "$_ok" ]; then hlg_row_of python ok "$_ok"; elif [ -n "$_old" ]; then hlg_row_of python old "$_old"; else hlg_row_of python missing; fi
  _a=
  for _c in claude codex opencode; do command -v $_c >/dev/null 2>&1 && _a=${_a:+$_a, }$_c; done
  if [ -n "$_a" ]; then hlg_row_of agent ok "$_a"; else hlg_row_of agent missing; fi
}

hlg_path_hint() {
  case :$PATH: in *:"$hlg_bin":* | *:"$hlg_bin"/:*) return 0 ;; esac
  _e="echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >>"
  case ${SHELL##*/}:$hlg_os in
    zsh:*) _e="$_e ~/.zprofile" ;;
    bash:macos) _e="$_e ~/.bash_profile" ;;
    fish:*) _e='fish_add_path ~/.local/bin' ;;
    *) _e="$_e ~/.profile" ;;
  esac
  hlg_say ''
  hlg_say '~/.local/bin is not on your PATH yet; to use the halugraph command, run:'
  hlg_say "  $_e"
}

hlg_help() {
  hlg_say "halugraph $hlg_release installer for Linux and macOS — no sudo, nothing else installed

  sh install.sh [--no-desktop-icon] [--file <archive>]   install, or repair, halugraph for this user
  sh install.sh --uninstall [--yes]                       remove it (your projects stay where they are)

HALUGRAPH_DOWNLOAD_URL replaces $hlg_origin (https, or a loopback http URL)."
}

hlg_uninstall() {
  _found= _rc=1 _seen=
  _t=$(readlink "$hlg_bin/halugraph" 2>/dev/null) _t=${_t%/halugraph}
  for _x in "$hlg_B" "$_t"; do
    case $_x in /*) ;; *) continue ;; esac
    [ "$_x" != "$_seen" ] && [ -f "$_x/install.json" ] && [ -f "$_x/current" ] && [ -f "$_x/uninstall.sh" ] || continue
    _seen=$_x _found=1
    sh "$_x/uninstall.sh" $hlg_yes
    _rc=$?
  done
  [ -n "$_found" ] || hlg_die "$hlg_t_uninstallNotFound"
  exit $_rc
}

main() {
  LC_ALL=C
  export LC_ALL
  hlg_values
  hlg_init
  hlg_icon=1 hlg_un= hlg_file= hlg_yes=
  while [ $# -gt 0 ]; do
    case $1 in
      --no-desktop-icon) hlg_icon= ;;
      --uninstall) hlg_un=1 ;;
      --yes) hlg_yes=--yes ;;
      --file=?*) hlg_file=${1#--file=} ;;
      --file) [ $# -ge 2 ] || hlg_die '--file needs an archive'; hlg_file=$2; shift ;;
      --help | -h) hlg_help; exit 0 ;;
      *) hlg_die "unknown option $1 (see --help)" ;;
    esac
    shift
  done

  # 1–2: not as root; the OS
  [ "$(id -u 2>/dev/null)" != 0 ] || hlg_die "$hlg_t_installRoot"
  case $(uname -s 2>/dev/null) in
    Linux) hlg_os=linux ;;
    Darwin) hlg_os=macos ;;
    *) hlg_fill "$hlg_t_installWindowsOs" P "$hlg_origin"; hlg_die "$hlg_r" ;;
  esac

  # the paths (installPaths): <B>, <H>, the command
  case ${HOME-} in /*) ;; *) hlg_die 'HOME is not an absolute folder — nothing was installed' ;; esac
  hlg_trim "$HOME"; hlg_home=$hlg_r
  if [ -n "${HALUGRAPH_HOME-}" ]; then
    case $HALUGRAPH_HOME in /*) hlg_trim "$HALUGRAPH_HOME"; hlg_H=$hlg_r ;; *) hlg_die 'HALUGRAPH_HOME must be an absolute folder — nothing was installed' ;; esac
  else
    hlg_join "$hlg_home" .halugraph; hlg_H=$hlg_r
  fi
  hlg_join "$hlg_home" .local/bin; hlg_bin=$hlg_r
  if [ $hlg_os = macos ]; then
    hlg_join "$hlg_home" 'Library/Application Support/halugraph'; hlg_B=$hlg_r
    hlg_join "$hlg_home" Applications; hlg_apps=$hlg_r
  else
    case ${XDG_DATA_HOME-} in /*) hlg_data=$XDG_DATA_HOME ;; *) hlg_join "$hlg_home" .local/share; hlg_data=$hlg_r ;; esac
    hlg_join "$hlg_data" halugraph; hlg_B=$hlg_r
    hlg_trim "$hlg_data"; hlg_data=$hlg_r
    hlg_join "$hlg_data" applications; hlg_apps=$hlg_r
  fi
  [ -z "$hlg_un" ] || hlg_uninstall

  if [ $hlg_os = macos ]; then
    [ -z "$hlg_macos_preview" ] || hlg_err "$hlg_t_installMacosPreview"
  else
    case "$(uname -r 2>/dev/null) $(cat /proc/version 2>/dev/null)" in
      *[Mm]icrosoft*) hlg_fill "$hlg_t_installWsl" P "$hlg_origin"; hlg_err "$hlg_r" ;;
    esac
  fi

  # HALUGRAPH_DOWNLOAD_URL: https, or a loopback http URL
  hlg_P=$hlg_origin hlg_proto='--proto =https --tlsv1.2'
  if [ -n "${HALUGRAPH_DOWNLOAD_URL-}" ]; then
    hlg_P=$HALUGRAPH_DOWNLOAD_URL
    while :; do case $hlg_P in */) hlg_P=${hlg_P%/} ;; *) break ;; esac; done
    case $hlg_P in
      https://?*) ;;
      *) hlg_loopback "$hlg_P" || hlg_die "HALUGRAPH_DOWNLOAD_URL must be https://… or a loopback http:// URL — nothing was installed"
        hlg_proto='--proto =http' ;;
    esac
  fi

  # 3: the tools
  if [ -z "$hlg_file" ]; then
    if command -v curl >/dev/null 2>&1; then hlg_dl=curl
    elif command -v wget >/dev/null 2>&1; then hlg_dl=wget
    else hlg_die 'install.sh needs curl or wget — nothing was installed'; fi
  fi
  if command -v sha256sum >/dev/null 2>&1; then hlg_sha=sha256sum
  elif command -v shasum >/dev/null 2>&1; then hlg_sha='shasum -a 256'
  else hlg_die 'install.sh needs sha256sum or shasum — nothing was installed'; fi
  for _t in tar gzip; do command -v $_t >/dev/null 2>&1 || hlg_die "install.sh needs $_t — nothing was installed"; done

  # 4: the archive, checked
  eval "_name=\$hlg_${hlg_os}_name _size=\$hlg_${hlg_os}_size _sum=\$hlg_${hlg_os}_sha256"
  hlg_tmp=$(mktemp -d 2>/dev/null) && [ -d "$hlg_tmp" ] || hlg_die 'cannot make a temporary folder — nothing was installed'
  trap 'rm -rf "$hlg_tmp"' EXIT
  trap 'exit 1' INT TERM HUP
  if [ -n "$hlg_file" ]; then
    case $hlg_file in /*) _arc=$hlg_file ;; *) _arc=$PWD/$hlg_file ;; esac
    [ -f "$_arc" ] || hlg_die "cannot read $hlg_file — nothing was installed"
  else
    _arc=$hlg_tmp/$_name
    _url=$hlg_P/_/dl/${_sum%"${_sum#????????????????}"}/$_name
    if [ $hlg_dl = curl ]; then curl -fsS $hlg_proto -o "$_arc" "$_url"; else wget -q -O "$_arc" "$_url"; fi ||
      hlg_die "the download failed ($_url) — nothing was installed"
    case $_arc in /*) ;; *) _arc=$PWD/$_arc ;; esac
  fi
  _got=$(($(wc -c <"$_arc")))
  _h=$($hlg_sha <"$_arc") _h=${_h%% *}
  [ "$_got" = "$_size" ] && [ "$_h" = "$_sum" ] || hlg_die "$hlg_t_installChecksum"

  # 5: <B> is ours or empty; the folders this install makes
  if [ -e "$hlg_B" ] || [ -L "$hlg_B" ]; then
    _ls=$(ls -A "$hlg_B" 2>/dev/null) || _ls=x
    if [ ! -f "$hlg_B/install.json" ] && { [ ! -d "$hlg_B" ] || [ -n "$_ls" ]; }; then
      hlg_fill "$hlg_t_installForeign" B "$hlg_B"; hlg_die "$hlg_r"
    fi
  fi
  hlg_json_read "$hlg_B/install.json"
  hlg_new=$hlg_old
  hlg_missing "$hlg_B"
  hlg_missing "$hlg_bin"
  hlg_missing "$hlg_apps"
  if [ $hlg_os = linux ]; then
    for _s in scalable 48x48 128x128 256x256; do hlg_missing "$hlg_data/icons/hicolor/$_s/apps"; done
  fi
  hlg_missing "$hlg_H/desktop/logs"

  # 6: the release's folder (an existing complete one is kept: a repair)
  _v=$hlg_B/versions/$hlg_release
  if [ ! -f "$_v/bin/halugraph.js" ]; then
    _p=$hlg_B/versions/.$hlg_release.partial
    _bad="the download is not a complete halugraph $hlg_release — nothing was installed"
    mkdir -p "$hlg_B/versions" && rm -rf "$_p" && mkdir "$_p" || hlg_die "cannot write $hlg_B — nothing was installed"
    # (not tar -C: GNU tar reads backslash escapes in that argument)
    if ! (cd "$_p" && tar -xzf "$_arc") || ! chmod -R u+w "$_p" || [ -n "$(find "$_p" ! -type f ! -type d)" ]; then
      rm -rf "$_p"; hlg_die "$_bad"
    fi
    for _f in bin/halugraph.js dist/server/cli.mjs dist/ui/index.html templates/project/AGENTS.md desktop/halugraph desktop/uninstall.sh; do
      [ -f "$_p/$_f" ] || { rm -rf "$_p"; hlg_die "$_bad"; }
    done
    grep -F -q -e "\"release\": \"$hlg_release\"" -e "\"release\":\"$hlg_release\"" "$_p/desktop/release.json" 2>/dev/null || { rm -rf "$_p"; hlg_die "$_bad"; }
    if [ -e "$_v" ] || [ -L "$_v" ]; then
      _f=$(find "$_v" -name .hlg 2>/dev/null) && [ -z "$_f" ] && [ ! -L "$_v" ] && rm -rf "$_v" || { rm -rf "$_p"; hlg_die "$_v is in the way — nothing was installed"; }
    fi
    mv "$_p" "$_v" || { rm -rf "$_p"; hlg_die "cannot write $hlg_B — nothing was installed"; }
  fi

  # 7: current and install.json (autoUpdate, other keys and the earlier "created" kept)
  _icon_file=
  hlg_write "$hlg_B/current" "$hlg_release$hlg_nl" || hlg_die "cannot write $hlg_B/current"
  hlg_auto=${hlg_auto:-true}
  # (written again at the end with "desktopIcon"; now, so that an interrupted install can be removed)
  hlg_install_json false

  # 8: the launcher, the uninstaller and the command
  hlg_shquote "$hlg_B"; hlg_v_B=$hlg_r
  hlg_shquote "$hlg_H"; hlg_v_H=$hlg_r
  if hlg_entry_exec "$hlg_B/halugraph"; then
    hlg_v_EXEC=$hlg_r
    hlg_subst "$hlg_B/halugraph" '\' '\\'; hlg_v_TRYEXEC=$hlg_r
  else
    unset hlg_v_EXEC hlg_v_TRYEXEC
  fi
  hlg_put "$_v/desktop/halugraph" "$hlg_B/halugraph" 755 render && hlg_put "$_v/desktop/uninstall.sh" "$hlg_B/uninstall.sh" 755 render ||
    hlg_die "cannot write $hlg_B"
  _cmd=
  if [ -L "$hlg_bin/halugraph" ] && [ "$(readlink "$hlg_bin/halugraph")" = "$hlg_B/halugraph" ]; then
    _cmd=1
  elif [ -e "$hlg_bin/halugraph" ] || [ -L "$hlg_bin/halugraph" ]; then
    hlg_fill "$hlg_t_installOtherCommand" B "$hlg_B"; hlg_err "$hlg_r"
  elif mkdir -p "$hlg_bin" && ln -s "$hlg_B/halugraph" "$hlg_bin/halugraph"; then
    _cmd=1
  fi

  # 9: the app entry, the icons, the desktop icon (Linux); the app (macOS)
  _entry=
  if [ $hlg_os = macos ]; then
    _app=$hlg_apps/halugraph.app hlg_wrote=
    if mkdir -p "$_app/Contents/MacOS" "$_app/Contents/Resources" &&
      hlg_put "$_v/desktop/Info.plist.in" "$_app/Contents/Info.plist" 644 &&
      hlg_put "$_v/desktop/app.sh.in" "$_app/Contents/MacOS/halugraph" 755 render &&
      hlg_put "$_v/desktop/halugraph.icns" "$_app/Contents/Resources/halugraph.icns" 644; then
      _entry=1
      _r=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
      [ -x "$_r" ] || _r=$(command -v lsregister 2>/dev/null) || _r=
      [ -z "$hlg_wrote" ] || [ -z "$_r" ] || "$_r" -f "$_app" >/dev/null 2>&1 || :
    fi
  elif [ -z "${hlg_v_EXEC+x}" ]; then
    hlg_err "no app entry: the install folder's path holds a control character or a %"
  elif ! mkdir -p "$hlg_apps" 2>/dev/null || ! hlg_put "$_v/desktop/halugraph.desktop.in" "$hlg_apps/halugraph.desktop" 644 render 2>/dev/null; then
    hlg_err "no app entry: $hlg_data cannot be written"
  else
    _entry=1
    for _k in scalable:svg 48x48:48 128x128:128 256x256:256; do
      _d=$hlg_data/icons/hicolor/${_k%:*}/apps _f=${_k#*:}
      case $_f in svg) _src=halugraph.svg _dst=halugraph.svg ;; *) _src=halugraph-$_f.png _dst=halugraph.png ;; esac
      [ -f "$_v/desktop/$_src" ] && mkdir -p "$_d" && hlg_put "$_v/desktop/$_src" "$_d/$_dst" 644
    done
    if [ -n "$hlg_icon" ]; then
      _desk=$(xdg-user-dir DESKTOP 2>/dev/null) || _desk=
      [ -n "$_desk" ] || _desk=$hlg_home/Desktop
      hlg_trim "$_desk"; _desk=$hlg_r
      if [ -d "$_desk" ] && [ "$_desk" != "$hlg_home" ] && [ "$(cd "$_desk" && pwd -P)" != "$(cd "$hlg_home" && pwd -P)" ] &&
        hlg_put "$_v/desktop/halugraph.desktop.in" "$_desk/halugraph.desktop" 755 render; then
        _icon_file=$_desk/halugraph.desktop
        ! command -v gio >/dev/null 2>&1 || gio set "$_icon_file" metadata::trusted true >/dev/null 2>&1 || :
      fi
    fi
  fi
  [ -z "$_icon_file" ] || hlg_install_json true

  # 10: the Node found, for the launcher
  _n=$(command -v node 2>/dev/null) _nv=
  case $_n in /*) _nv=$("$_n" -e 'process.stdout.write(process.versions.node)' 2>/dev/null) ;; esac
  case $_nv in [0-9]*) [ "${_nv%%.*}" -lt "$hlg_node_min" ] 2>/dev/null || hlg_write "$hlg_B/node-path" "$_n$hlg_nl" ;; esac

  # 11: the summary and the report
  hlg_fill "$hlg_t_installSummary" R "$hlg_release" B "$hlg_B"; hlg_say "$hlg_r"
  [ -z "$_cmd" ] || { hlg_tilde "$hlg_bin/halugraph"; hlg_line "$hlg_t_installCommand" "$hlg_r"; }
  if [ -n "$_entry" ]; then
    if [ $hlg_os = macos ]; then hlg_tilde "$_app"; else hlg_r=halugraph; fi
    hlg_line "$hlg_t_installAppMenu" "$hlg_r"
  fi
  [ -z "$_icon_file" ] || { hlg_tilde "$_icon_file"; hlg_line "$hlg_t_installDesktopIconLine" "$hlg_r"; }
  [ "$hlg_auto" != true ] || hlg_line "$hlg_t_installUpdatesLine" "$hlg_t_installUpdates"
  [ -z "$_cmd" ] || hlg_path_hint
  hlg_say ''
  hlg_report
  hlg_say ''
  hlg_say "$hlg_t_installOpen"
  exit 0
}

# hlg_install_json <desktopIcon>: <B>/install.json (spec §14.7), as JSON.stringify(value, null, 2) + LF writes it;
# "base" is <B> as written into the launcher and the uninstaller (the updater renders them with it again)
hlg_install_json() {
  hlg_json_str "$hlg_P"; _src=$hlg_r
  hlg_json_str "$hlg_B"; _base=$hlg_r
  hlg_json_str "$hlg_H"
  _j="{$hlg_nl  \"schema\": 1,$hlg_nl  \"source\": $_src,$hlg_nl  \"autoUpdate\": $hlg_auto,$hlg_nl  \"installer\": \"install.sh\",$hlg_nl  \"home\": $hlg_r,$hlg_nl  \"desktopIcon\": $1,$hlg_nl  \"base\": $_base"
  if [ -n "$hlg_new" ]; then
    _j="$_j,$hlg_nl  \"created\": [" _sep=
    eval "set -- $hlg_new"
    for _c do hlg_json_str "$_c"; _j="$_j$_sep$hlg_nl    $hlg_r" _sep=,; done
    _j="$_j$hlg_nl  ]"
  fi
  [ -z "$hlg_extra" ] || _j="$_j,$hlg_nl$hlg_extra"
  hlg_write "$hlg_B/install.json" "$_j$hlg_nl}$hlg_nl" || hlg_die "cannot write $hlg_B/install.json"
}

main "$@"
