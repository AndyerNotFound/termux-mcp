# Sent as a fixed rish command, not sourced from any user-controlled file.
# Android's system applets are used (never the Termux PATH).
PATH=/system/bin
export PATH
LC_ALL=C
export LC_ALL
umask 077
set -f

# The shared-storage filesystem can resolve case aliases even when the open
# descriptor reports the requested name. Compare with an actual directory entry.
assert_exact_name() (
  set +f
  folder=${1%/*}
  name=${1##*/}
  count=0
  for candidate in "$folder"/* "$folder"/.[!.]* "$folder"/..?*; do
    [ -e "$candidate" ] || [ -L "$candidate" ] || continue
    count=$((count + 1))
    [ "$count" -le 10000 ] || exit 1
    [ "${candidate##*/}" != "$name" ] || exit 0
  done
  exit 1
)

[ "$(id -u)" = 2000 ] || exit 20
[ "$1" != probe ] || { printf 'TMCP1:2000\n'; exit 0; }

action=$1
target=$2
limit=$3
case "$target" in /*) ;; *) exit 21 ;; esac
checked=''
oldifs=$IFS
IFS=/
set -- $target
IFS=$oldifs
for part do
  [ -n "$part" ] || continue
  [ "$part" != . ] && [ "$part" != .. ] || exit 21
  checked=$checked/$part
  [ ! -L "$checked" ] || exit 21
  case "$checked" in
    /storage/emulated/0/*) assert_exact_name "$checked" || exit 21 ;;
  esac
  if [ -d "$checked" ]; then
    for marker in installation.json rish_shizuku.dex; do
      [ ! -e "$checked/$marker" ] && [ ! -L "$checked/$marker" ] || exit 21
    done
  fi
done
[ -n "$checked" ] || exit 21
if [ "$action" = info ]; then
  if [ -d "$target" ]; then action=info_dir; else action=info_file; fi
fi

case "$action" in
  read_file|info_file)
    [ -f "$target" ] || exit 21
    before=$(stat -c '%d:%i:%h:%F' "$target") || exit 21
    case "$before" in *:1:regular\ file|*:1:regular\ empty\ file) ;; *) exit 21 ;; esac
    exec 3<"$target" || exit 21
    pinned=/proc/self/fd/3
    [ "$(readlink "$pinned")" = "$target" ] || exit 21
    [ "$(stat -L -c '%d:%i:%h:%F' "$pinned")" = "$before" ] || exit 21
    if [ "$action" = info_file ]; then
      stat -L -c 'file %s %a %Y' "$pinned"
    else
      [ "$(stat -L -c '%s' "$pinned")" -le "$limit" ] || exit 22
      head -c "$((limit + 1))" <&3
    fi
    ;;
  info_dir|list)
    [ -d "$target" ] || exit 21
    before=$(stat -c '%d:%i:%F' "$target") || exit 21
    case "$before" in *:directory) ;; *) exit 21 ;; esac
    cd -- "$target" || exit 21
    [ "$(pwd -P)" = "$target" ] || exit 21
    [ "$(stat -c '%d:%i:%F' .)" = "$before" ] || exit 21
    if [ "$action" = info_dir ]; then
      stat -c 'dir %s %a %Y' .
    else
      # Expand only fixed patterns. NUL framing preserves even names containing
      # spaces, newlines or glob metacharacters; JS validates each returned name.
      set +f
      count=0
      for entry in ./* ./.[!.]* ./..?*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        count=$((count + 1))
        [ "$count" -le "$limit" ] || exit 22
        [ ! -L "$entry" ] || continue
        if [ -f "$entry" ]; then
          [ "$(stat -c '%h' "$entry")" = 1 ] || continue
          row=$(stat -c 'file %s %Y' "$entry") || exit 21
        elif [ -d "$entry" ]; then
          protected=0
          for marker in installation.json rish_shizuku.dex; do
            if [ -e "$entry/$marker" ] || [ -L "$entry/$marker" ]; then protected=1; fi
          done
          [ "$protected" = 0 ] || continue
          row=$(stat -c 'dir %s %Y' "$entry") || exit 21
        else
          continue
        fi
        printf '%s\0%s\0' "${entry#./}" "$row"
      done
    fi
    ;;
  *) exit 21 ;;
esac
